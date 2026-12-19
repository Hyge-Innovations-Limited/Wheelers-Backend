/**
 * Own-key wallet swaps (19 Dec 2026): one coin for the other on the same chain,
 * back into the rider's own wallet. The checks with real keys and real signed
 * transactions, and the quotes with canned network answers. No network, no database.
 * Run: npm --workspace @wheleers/api-gateway run build && node --test test/own-wallet-swaps.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('crypto');
const sdk = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { Keypair, TransactionBuilder, Operation, Asset, Account, Networks } = sdk;
const { ed25519 } = require('@noble/curves/ed25519');
const { Wallet, Interface, Transaction } = require('ethers');
const { ownWalletConfigFromEnv } = require('../apps/api-gateway/dist/own-wallet/config.js');
const { base58Encode } = require('../apps/api-gateway/dist/own-wallet/proof.js');
const { stellarSwaps, baseSwaps, solanaSwaps, readJupiterSwap, tokenAccountOf, otherCoin, ROUTER } = require('../apps/api-gateway/dist/own-wallet/swaps.js');

const quiet = (fn) => { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } };
const config = ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'testers' });
const mainConfig = quiet(() =>
  ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_NETWORK: 'main', CRYPTO_OWN_HORIZON_URL: 'https://horizon.example', CRYPTO_OWN_SOLANA_RPC_URL: 'https://sol.example', CRYPTO_OWN_BASE_RPC_URL: 'https://base.example' }),
);

const refused = (code) => (e) => e.code === code;

test('pairs: each chain only swaps its own coin and USDC', () => {
  assert.equal(otherCoin('stellar', 'XLM'), 'USDC');
  assert.equal(otherCoin('base', 'USDC'), 'ETH');
  assert.equal(otherCoin('solana', 'ETH'), null);
  assert.equal(mainConfig.uniswap.router, '0x2626664c2603336E57B271c5C0b26F421741e481');
});

/* ---------------------------------------------------------------- Stellar */

const usdc = new Asset('USDC', config.usdc.stellarIssuer);
function stellarTx(kp, op, passphrase = Networks.TESTNET) {
  const tx = new TransactionBuilder(new Account(kp.publicKey(), '100'), { fee: '100', networkPassphrase: passphrase }).addOperation(op).setTimeout(120).build();
  tx.sign(kp);
  return tx.toXDR();
}

test('Stellar: a path payment to oneself, XLM ⇄ USDC, signed by the rider', async () => {
  const swaps = stellarSwaps(config, {});
  const kp = Keypair.random();
  const me = kp.publicKey();
  const ok = stellarTx(kp, Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '10', destination: me, destAsset: usdc, destMin: '1.2', path: [] }));
  const d = await swaps.inspect(me, [ok]);
  assert.deepEqual({ ...d, hash: undefined }, { hash: undefined, from: 'XLM', inUnits: 100000000n, to: 'USDC', minOutUnits: 12000000n });
  assert.match(d.hash, /^[0-9a-f]{64}$/);

  const back = stellarTx(kp, Operation.pathPaymentStrictSend({ sendAsset: usdc, sendAmount: '1', destination: me, destAsset: Asset.native(), destMin: '8', path: [new Asset('EURC', config.usdc.stellarIssuer)] }));
  assert.equal((await swaps.inspect(me, [back])).to, 'XLM');

  // Paying someone else, another coin, someone else's account, not signed, two at once: all refused.
  const other = Keypair.random().publicKey();
  await assert.rejects(swaps.inspect(me, [stellarTx(kp, Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '10', destination: other, destAsset: usdc, destMin: '1', path: [] }))]), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(me, [stellarTx(kp, Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '10', destination: me, destAsset: new Asset('USDC', Keypair.random().publicKey()), destMin: '1', path: [] }))]), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(me, [stellarTx(kp, Operation.payment({ asset: Asset.native(), amount: '1', destination: other }))]), refused('NOT_A_SWAP'));
  const stranger = Keypair.random();
  await assert.rejects(swaps.inspect(stranger.publicKey(), [ok]), refused('NOT_A_SWAP'));
  const unsigned = new TransactionBuilder(new Account(me, '100'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '10', destination: me, destAsset: usdc, destMin: '1', path: [] })).setTimeout(120).build().toXDR();
  await assert.rejects(swaps.inspect(me, [unsigned]), refused('NOT_SIGNED'));
  await assert.rejects(swaps.inspect(me, [ok, ok]), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(me, [stellarTx(kp, Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '10', destination: me, destAsset: usdc, destMin: '1', path: [] }), Networks.PUBLIC)]), refused('NOT_SIGNED'), 'another network: its signature is not valid here');
});

test('Stellar quote: the best path, 0.5% off for the least it gets; needs USDC switched on', async () => {
  const me = Keypair.random().publicKey();
  let asked = '';
  const fetchImpl = async (url) => {
    asked = String(url);
    return new Response(JSON.stringify({ _embedded: { records: [
      { destination_amount: '1.2000000', path: [] },
      { destination_amount: '1.2500000', path: [{ asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: config.usdc.stellarIssuer }] },
    ] } }), { status: 200 });
  };
  const chain = {
    balance: async () => ({ exists: true, usdcReady: true, coins: {}, spendableNative: 0n }),
    sendInfo: async () => ({ sequence: '55', baseFee: '100' }),
  };
  const q = await stellarSwaps(config, chain, fetchImpl).quote(me, 'XLM', 100000000n);
  assert.match(asked, /source_asset_type=native&source_amount=10&destination_assets=USDC%3A/);
  assert.equal(q.outUnits, '12500000');
  assert.equal(q.minOutUnits, '12437500');
  assert.deepEqual(q.build.path, [{ code: 'EURC', issuer: config.usdc.stellarIssuer }]);
  assert.equal(q.build.sequence, '55');

  const noUsdc = { ...chain, balance: async () => ({ exists: true, usdcReady: false, coins: {}, spendableNative: 0n }) };
  await assert.rejects(stellarSwaps(config, noUsdc, fetchImpl).quote(me, 'XLM', 1n), refused('NEEDS_USDC'));
  const none = async () => new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
  await assert.rejects(stellarSwaps(config, chain, none).quote(me, 'XLM', 1n), refused('NO_ROUTE'));
});

/* ---------------------------------------------------------------- Base */

const TOKEN = new Interface(['function approve(address spender, uint256 amount) returns (bool)']);
const { router, weth } = config.uniswap;
const usdcToken = config.usdc.baseToken;
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
const deadline = 9999999999n;

async function baseTx(wallet, fields) {
  return wallet.signTransaction({ type: 2, chainId: 84532, nonce: 7, gasLimit: 300000n, maxFeePerGas: 1000n, maxPriorityFeePerGas: 1n, value: 0n, ...fields });
}
const single = (p) => ROUTER.encodeFunctionData('exactInputSingle', [[p.tokenIn, p.tokenOut, p.fee ?? 500, p.recipient, p.amountIn, p.minOut, p.limit ?? 0n]]);
const multicall = (calls) => ROUTER.encodeFunctionData('multicall', [deadline, calls]);

test('Base: ETH → USDC straight to the rider; USDC → ETH unwrapped to the rider after an exact approval', async () => {
  const swaps = baseSwaps(config);
  const w = Wallet.createRandom();
  const me = w.address;
  const other = Wallet.createRandom().address;

  const ethIn = await baseTx(w, { to: router, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 700000n })]) });
  const d = await swaps.inspect(me, [ethIn]);
  assert.equal(d.from, 'ETH');
  assert.equal(d.to, 'USDC');
  assert.equal(d.inUnits, 10n ** 15n);
  assert.equal(d.minOutUnits, 700000n);
  assert.equal(d.hash, Transaction.from(ethIn).hash);

  const swapOut = multicall([single({ tokenIn: usdcToken, tokenOut: weth, recipient: ADDRESS_THIS, amountIn: 1000000n, minOut: 5n * 10n ** 14n }), ROUTER.encodeFunctionData('unwrapWETH9', [5n * 10n ** 14n, me])]);
  const approve = await baseTx(w, { to: usdcToken, nonce: 6, data: TOKEN.encodeFunctionData('approve', [router, 1000000n]) });
  const swap = await baseTx(w, { to: router, data: swapOut });
  const both = await swaps.inspect(me, [approve, swap]);
  assert.equal(both.from, 'USDC');
  assert.equal(both.to, 'ETH');
  assert.equal(both.before, approve);
  assert.equal((await swaps.inspect(me, [swap])).before, undefined, 'already approved: the swap alone');

  const no = (signed) => assert.rejects(swaps.inspect(me, signed), refused('NOT_A_SWAP'));
  // USDC to someone else, ETH value not matching, a price limit, an unknown pool fee, another chain id.
  await no([await baseTx(w, { to: router, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: other, amountIn: 10n ** 15n, minOut: 1n })]) })]);
  await no([await baseTx(w, { to: router, value: 1n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 1n })]) })]);
  await no([await baseTx(w, { to: router, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 1n, limit: 5n })]) })]);
  await no([await baseTx(w, { to: router, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 1n, fee: 7 })]) })]);
  await no([await baseTx(w, { to: router, chainId: 8453, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 1n })]) })]);
  // Nothing at all to get back (minOut 0).
  await no([await baseTx(w, { to: router, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 0n })]) })]);
  // Unwrapped ETH to someone else, or a different least amount than the swap's.
  await no([await baseTx(w, { to: router, data: multicall([single({ tokenIn: usdcToken, tokenOut: weth, recipient: ADDRESS_THIS, amountIn: 1000000n, minOut: 5n }), ROUTER.encodeFunctionData('unwrapWETH9', [5n, other])]) })]);
  await no([await baseTx(w, { to: router, data: multicall([single({ tokenIn: usdcToken, tokenOut: weth, recipient: ADDRESS_THIS, amountIn: 1000000n, minOut: 5n }), ROUTER.encodeFunctionData('unwrapWETH9', [1n, me])]) })]);
  // WETH kept in the router with nothing unwrapping it; WETH sent somewhere else.
  await no([await baseTx(w, { to: router, data: multicall([single({ tokenIn: usdcToken, tokenOut: weth, recipient: ADDRESS_THIS, amountIn: 1000000n, minOut: 5n })]) })]);
  await no([await baseTx(w, { to: router, data: multicall([single({ tokenIn: usdcToken, tokenOut: weth, recipient: other, amountIn: 1000000n, minOut: 5n }), ROUTER.encodeFunctionData('unwrapWETH9', [5n, me])]) })]);
  // Approvals: more than the swap, to another spender, not just before it, an unlimited one.
  await no([await baseTx(w, { to: usdcToken, nonce: 6, data: TOKEN.encodeFunctionData('approve', [router, 1000001n]) }), swap]);
  await no([await baseTx(w, { to: usdcToken, nonce: 6, data: TOKEN.encodeFunctionData('approve', [other, 1000000n]) }), swap]);
  await no([await baseTx(w, { to: usdcToken, nonce: 5, data: TOKEN.encodeFunctionData('approve', [router, 1000000n]) }), swap]);
  await no([await baseTx(w, { to: usdcToken, nonce: 6, data: TOKEN.encodeFunctionData('approve', [router, 2n ** 256n - 1n]) }), swap]);
  // An approval in front of an ETH → USDC swap; anything sent to another contract; someone else's swap.
  await no([approve, ethIn]);
  await no([await baseTx(w, { to: other, value: 10n ** 15n, data: multicall([single({ tokenIn: weth, tokenOut: usdcToken, recipient: me, amountIn: 10n ** 15n, minOut: 1n })]) })]);
  await assert.rejects(swaps.inspect(other, [ethIn]), refused('NOT_A_SWAP'));
});

test('Base quote: the best of the four pools; USDC → ETH asks for an approval only when needed', async () => {
  const Q = new Interface(['function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)']);
  const outs = { 100: 600n, 500: 700n, 3000: 650n };
  let allowance = 0n;
  const fetchImpl = async (_url, init) => {
    const { method, params, id } = JSON.parse(init.body);
    const ok = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200 });
    if (method === 'eth_call' && params[0].to === config.uniswap.quoter) {
      const fee = Number(Q.decodeFunctionData('quoteExactInputSingle', params[0].data)[0][3]);
      if (!outs[fee]) return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { message: 'execution reverted' } }), { status: 200 });
      return ok(Q.encodeFunctionResult('quoteExactInputSingle', [outs[fee], 0n, 0, 90000n]));
    }
    if (method === 'eth_call' && params[0].to === config.usdc.baseToken) return ok('0x' + allowance.toString(16).padStart(64, '0'));
    if (method === 'eth_call') return ok('0x' + (5n).toString(16).padStart(64, '0'));
    if (method === 'eth_getTransactionCount') return ok('0x7');
    if (method === 'eth_getBlockByNumber') return ok({ baseFeePerGas: '0x10' });
    if (method === 'eth_maxPriorityFeePerGas') return ok('0x1');
    throw new Error(method);
  };
  const me = Wallet.createRandom().address;
  const q = await baseSwaps(config, fetchImpl).quote(me, 'USDC', 1000000n);
  assert.equal(q.outUnits, '700');
  assert.equal(q.build.poolFee, 500);
  assert.equal(q.minOutUnits, '696');
  assert.equal(q.build.needsApproval, true);
  assert.equal(q.build.nonce, '7');
  allowance = 1000000n;
  assert.equal((await baseSwaps(config, fetchImpl).quote(me, 'USDC', 1000000n)).build.needsApproval, false);
  assert.equal((await baseSwaps(config, fetchImpl).quote(me, 'ETH', 1000n)).build.needsApproval, false);
});

/* ---------------------------------------------------------------- Solana */

// Two real Jupiter swaps, built for a throwaway key and never sent (test/fixtures/jupiter-swaps.json).
const jup = require('./fixtures/jupiter-swaps.json');
const jupSecret = createHash('sha256').update('wheelers jupiter fixture').digest();
const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

/** Where each instruction sits in a transaction's bytes (to change one thing and sign again). */
function layout(bytes) {
  let at = 1 + 64;
  const sv = () => { let v = 0; for (let s = 0; ; s += 7) { const b = bytes[at++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) return v; } };
  const start = at;
  at += bytes[at] & 0x80 ? 4 : 3;
  const keyCount = sv();
  const keysAt = at;
  at += keyCount * 32 + 32;
  const keys = Array.from({ length: keyCount }, (_, i) => base58Encode(bytes.subarray(keysAt + i * 32, keysAt + i * 32 + 32)));
  const ixs = Array.from({ length: sv() }, () => {
    const programAt = at++;
    const n = sv(); const accountsAt = at; at += n;
    const len = sv(); const dataAt = at; at += len;
    return { program: keys[bytes[programAt]], programAt, accountsAt, n, dataAt, len };
  });
  return { start, keys, ixs };
}
const signedTx = (bytes, secret = jupSecret) => {
  const out = Buffer.from(bytes);
  const { start } = layout(out);
  Buffer.from(ed25519.sign(out.subarray(start), secret)).copy(out, 1);
  return out.toString('base64');
};
const unsignedOf = (s) => Buffer.from(s.tx, 'base64');

test('Solana: token account addresses come out as the network works them out', () => {
  // Read off a real Jupiter swap for the owner below.
  assert.equal(tokenAccountOf('DBndnfays8dAArRfmCVFcDJpoEnEnMQASXL5akAjhng6', mainConfig.usdc.solanaMint), '8SSDADMsjYsyRgAqPhqFVFPgMJFQJpVU6LiC9BuEQqXs');
  assert.equal(tokenAccountOf('DBndnfays8dAArRfmCVFcDJpoEnEnMQASXL5akAjhng6', 'So11111111111111111111111111111111111111112'), '6kWqLWsuEsPiPmmcWqjaM2Bas5hyU15X5E7zYQkBgc1Q');
});

test('Solana: a real Jupiter swap reads back as what it swaps and the least it gets, from the swap itself', () => {
  assert.equal(base58Encode(ed25519.getPublicKey(jupSecret)), jup.owner);
  for (const s of jup.swaps) {
    const r = readJupiterSwap(unsignedOf(s), jup.owner, mainConfig.usdc.solanaMint);
    assert.ok(r, s.from);
    assert.equal(r.from, s.from);
    assert.equal(r.to, s.from === 'SOL' ? 'USDC' : 'SOL');
    assert.equal(r.inUnits, BigInt(s.inUnits));
    assert.equal(r.quotedOutUnits, BigInt(s.outAmount));
    assert.ok(r.minOutUnits <= BigInt(s.otherAmountThreshold) && r.minOutUnits >= BigInt(s.otherAmountThreshold) - 1n, `${r.minOutUnits} vs ${s.otherAmountThreshold}`);
    assert.ok(r.priorityLamports - BigInt(s.prioritizationFeeLamports) <= 1n && r.priorityLamports <= 200_000n);
    // Built for someone else, or with another USDC: not this rider's swap.
    assert.equal(readJupiterSwap(unsignedOf(s), 'DBndnfays8dAArRfmCVFcDJpoEnEnMQASXL5akAjhng6', mainConfig.usdc.solanaMint), null);
    assert.equal(readJupiterSwap(unsignedOf(s), jup.owner, config.usdc.solanaMint), null);
  }
});

test('Solana: our server passes on a Jupiter swap signed by the rider; it builds none, and none on test', async () => {
  const swaps = solanaSwaps(mainConfig);
  const [sol, usd] = jup.swaps;
  const d = await swaps.inspect(jup.owner, [signedTx(unsignedOf(sol))]);
  assert.deepEqual({ from: d.from, to: d.to, inUnits: d.inUnits }, { from: 'SOL', to: 'USDC', inUnits: 10_000_000n });
  assert.equal(d.hash, base58Encode(Buffer.from(signedTx(unsignedOf(sol)), 'base64').subarray(1, 65)));
  const back = await swaps.inspect(jup.owner, [signedTx(unsignedOf(usd))]);
  assert.equal(back.from, 'USDC');
  assert.equal(back.to, 'SOL');

  await assert.rejects(swaps.inspect(jup.owner, [sol.tx]), refused('NOT_SIGNED')); // not signed at all
  await assert.rejects(swaps.inspect(jup.owner, [signedTx(unsignedOf(sol), ed25519.utils.randomPrivateKey())]), refused('NOT_SIGNED'));
  await assert.rejects(swaps.inspect('DBndnfays8dAArRfmCVFcDJpoEnEnMQASXL5akAjhng6', [signedTx(unsignedOf(sol))]), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(jup.owner, [signedTx(unsignedOf(sol)), signedTx(unsignedOf(usd))]), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(jup.owner, ['not a swap']), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.quote(jup.owner, 'SOL', 1n), refused('UPDATE_APP'));
  await assert.rejects(solanaSwaps(config).quote(jup.owner, 'SOL', 1n), refused('NOT_ON_TEST'));
  await assert.rejects(solanaSwaps(config).inspect(jup.owner, [signedTx(unsignedOf(sol))]), refused('NOT_ON_TEST'));
});

test('Solana: a Jupiter swap changed in any way that could cost the rider is refused, even signed', () => {
  const read = (bytes) => readJupiterSwap(Buffer.from(signedTx(bytes), 'base64'), jup.owner, mainConfig.usdc.solanaMint);
  for (const s of jup.swaps) {
    const base = unsignedOf(s);
    const { keys, ixs } = layout(base);
    const jupIx = ixs.find((i) => i.program === JUP);
    const edit = (fn) => { const b = Buffer.from(base); fn(b); return read(b); };
    assert.ok(read(base), 'the swap as Jupiter built it');
    // A platform fee, more slippage, or a bigger quoted amount on the same "least" (the least is worked out, so it follows).
    assert.equal(edit((b) => { b[jupIx.dataAt + jupIx.len - 1] = 50; }), null);
    assert.equal(edit((b) => { b.writeUInt16LE(100, jupIx.dataAt + jupIx.len - 3); }), null);
    // The coins sent somewhere else: the destination pointed at another account in the swap.
    const dest = Buffer.from(base.subarray(jupIx.dataAt, jupIx.dataAt + 8)).toString('hex') === 'e517cb977ae3ad2a' ? 3 : 6;
    const riders = [jup.owner, tokenAccountOf(jup.owner, mainConfig.usdc.solanaMint), tokenAccountOf(jup.owner, 'So11111111111111111111111111111111111111112')];
    const elsewhere = keys.findIndex((k) => !riders.includes(k) && !ixs.some((i) => i.program === k));
    assert.ok(elsewhere > 0);
    assert.equal(edit((b) => { b[jupIx.accountsAt + dest] = elsewhere; }), null);
    // Another program called instead of Jupiter.
    const notJupiter = keys.indexOf('11111111111111111111111111111111');
    assert.equal(edit((b) => { b[jupIx.programAt] = notJupiter; }), null);
    // A token instruction turned into something else (an unwrap that is not back to the rider).
    const close = ixs.find((i) => i.program === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' && base[i.dataAt] === 9);
    assert.equal(edit((b) => { b[close.dataAt] = 3; }), null);
    assert.equal(edit((b) => { b[close.accountsAt + 1] = elsewhere; }), null);
    // A priority fee over the cap.
    const price = ixs.find((i) => i.program === 'ComputeBudget111111111111111111111111111111' && base[i.dataAt] === 3);
    assert.equal(edit((b) => { b.writeBigUInt64LE(10_000_000n, price.dataAt + 1); }), null);
    // Another signer.
    assert.equal(edit((b) => { b[layout(base).start + (base[layout(base).start] & 0x80 ? 1 : 0)] = 2; }), null);
    if (s.from === 'SOL') {
      // Wrapping more SOL than the swap uses.
      const wrap = ixs.find((i) => i.program === '11111111111111111111111111111111');
      assert.equal(edit((b) => { b.writeBigUInt64LE(BigInt(s.inUnits) + 1n, wrap.dataAt + 4); }), null);
    }
  }
});

/* Jupiter's newer standard swaps (route_v2, shared_accounts_route_v2, from its IDL): the real swaps above, rebuilt with
   their Jupiter instruction in the v2 layout (same route, same accounts), so every rule is tried on them too. */
function rebuild(bytes, change) {
  let at = 1 + 64;
  const sv = () => { let v = 0; for (let s = 0; ; s += 7) { const b = bytes[at++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) return v; } };
  const enc = (n) => { const o = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) o.push(b | 0x80); else { o.push(b); return Buffer.from(o); } } };
  const start = at;
  at += bytes[at] & 0x80 ? 4 : 3;
  const keyCount = sv();
  at += keyCount * 32 + 32;
  const head = bytes.subarray(start, at);
  const ixs = Array.from({ length: sv() }, () => { const p = bytes[at++]; const n = sv(); const a = [...bytes.subarray(at, at + n)]; at += n; const l = sv(); const d = Buffer.from(bytes.subarray(at, at + l)); at += l; return { p, a, d }; });
  const tail = bytes.subarray(at);
  const keys = Array.from({ length: keyCount }, (_, i) => base58Encode(bytes.subarray(start + (bytes[start] & 0x80 ? 4 : 3) + 1 + i * 32, start + (bytes[start] & 0x80 ? 4 : 3) + 33 + i * 32)));
  change(ixs, keys);
  const body = Buffer.concat([head, enc(ixs.length), ...ixs.map((x) => Buffer.concat([Buffer.of(x.p), enc(x.a.length), Buffer.from(x.a), enc(x.d.length), x.d]))]);
  return Buffer.concat([Buffer.of(1), Buffer.alloc(64), body, tail]);
}
const u64b = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u16b = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
/** One real swap's Jupiter instruction rewritten as route_v2 (from `route`) or shared_accounts_route_v2 (from `shared_accounts_route`). */
function asV2(s, edit = {}) {
  return rebuild(unsignedOf(s), (ixs, keys) => {
    const j = ixs.find((x) => keys[x.p] === JUP);
    const disc = j.d.subarray(0, 8).toString('hex');
    const t = j.d.length - 19;
    const inUnits = j.d.readBigUInt64LE(t);
    const quoted = j.d.readBigUInt64LE(t + 8);
    const amounts = Buffer.concat([u64b(edit.in ?? inUnits), u64b(quoted), u16b(edit.slippage ?? 50), u16b(edit.fee ?? 0), u16b(0)]);
    if (disc === 'e517cb977ae3ad2a') {
      // route: [token, user, src, dst, destTA?, dstMint, fee?, event, program, ...] → route_v2: [user, src, dst, srcMint, dstMint, srcTP, dstTP, destTA?, event, program, ...]
      const [tp, user, src, dst, destTa, dstMint, , ev, prog, ...rest] = j.a;
      j.a = [user, src, edit.destination ?? dst, dstMint, dstMint, edit.tokenProgram ?? tp, tp, edit.destTa ?? destTa, ev, prog, ...rest];
      j.d = Buffer.concat([Buffer.from(edit.disc ?? 'bb64facc31c4af14', 'hex'), amounts, j.d.subarray(8, t)]);
    } else {
      // shared: [token, auth, user, src, pSrc, pDst, dst, srcMint, dstMint, fee?, t22?, event, program, ...] → v2: [auth, user, src, pSrc, pDst, dst, srcMint, dstMint, srcTP, dstTP, event, program, ...]
      const [tp, auth, user, src, pSrc, pDst, dst, srcMint, dstMint, , , ev, prog, ...rest] = j.a;
      j.a = [auth, user, src, pSrc, pDst, edit.destination ?? dst, srcMint, dstMint, edit.tokenProgram ?? tp, tp, ev, prog, ...rest];
      j.d = Buffer.concat([Buffer.from(edit.disc ?? 'd19853937cfed8e9', 'hex'), j.d.subarray(8, 9), amounts, j.d.subarray(9, t)]);
    }
  });
}

test('Solana: Jupiter\'s newer standard swaps (route_v2, shared_accounts_route_v2) are read and checked the same way', async () => {
  const swaps = solanaSwaps(mainConfig);
  for (const s of jup.swaps) {
    const v2 = asV2(s);
    const r = readJupiterSwap(v2, jup.owner, mainConfig.usdc.solanaMint);
    assert.ok(r, `${s.from} as v2`);
    assert.equal(r.from, s.from);
    assert.equal(r.inUnits, BigInt(s.inUnits));
    assert.equal(r.quotedOutUnits, BigInt(s.outAmount));
    assert.equal(r.minOutUnits, (BigInt(s.outAmount) * 9950n) / 10000n);
    const d = await swaps.inspect(jup.owner, [signedTx(v2)]);
    assert.equal(d.inUnits, BigInt(s.inUnits));
    // The same refusals as the older swaps.
    const no = (edit, why) => assert.equal(readJupiterSwap(asV2(s, edit), jup.owner, mainConfig.usdc.solanaMint), null, why);
    no({ fee: 1 }, 'a platform fee');
    no({ slippage: 100 }, 'more slippage');
    const system = layout(unsignedOf(s)).keys.indexOf('11111111111111111111111111111111');
    no({ tokenProgram: system }, 'another token program');
    no({ disc: '9d8ab85215f4f324' }, 'exact out (never asked for)');
    no({ disc: '96564774a75d0e68' }, 'token ledger: the amount in is not in the swap');
    const { keys, ixs } = layout(unsignedOf(s));
    const riders = [jup.owner, tokenAccountOf(jup.owner, mainConfig.usdc.solanaMint), tokenAccountOf(jup.owner, 'So11111111111111111111111111111111111111112')];
    const elsewhere = keys.findIndex((k) => !riders.includes(k) && !ixs.some((i) => i.program === k));
    no({ destination: elsewhere }, 'coins sent elsewhere');
    const isRoute = Buffer.from(unsignedOf(s).subarray(ixs.find((i) => i.program === JUP).dataAt, ixs.find((i) => i.program === JUP).dataAt + 8)).toString('hex') === 'e517cb977ae3ad2a';
    if (isRoute) no({ destTa: elsewhere }, 'coins sent to another account through the optional slot');
  }
});
