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
const { stellarSwaps, baseSwaps, solanaSwaps, splitSolanaTx, otherCoin, ROUTER } = require('../apps/api-gateway/dist/own-wallet/swaps.js');

const quiet = (fn) => { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } };
const config = ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'testers' });
const mainConfig = quiet(() =>
  ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_NETWORK: 'main', CRYPTO_OWN_HORIZON_URL: 'https://horizon.example', CRYPTO_OWN_SOLANA_RPC_URL: 'https://sol.example', CRYPTO_OWN_BASE_RPC_URL: 'https://base.example' }),
);

function fakeRedis() {
  const m = new Map();
  return { m, async set(k, v) { m.set(k, v); }, async get(k) { return m.has(k) ? m.get(k) : null; }, async setIfNotExists(k, v) { if (m.has(k)) return false; m.set(k, v); return true; } };
}
const refused = (code) => (e) => e.code === code;

test('pairs: each chain only swaps its own coin and USDC; Jupiter only on main', () => {
  assert.equal(otherCoin('stellar', 'XLM'), 'USDC');
  assert.equal(otherCoin('base', 'USDC'), 'ETH');
  assert.equal(otherCoin('solana', 'ETH'), null);
  assert.equal(config.jupiter, null);
  assert.equal(mainConfig.jupiter.url, 'https://lite-api.jup.ag/swap/v1');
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

/** A v0 transaction with one signer and a lookup table section (what Jupiter sends). */
function v0(feePayer, extra = 0) {
  const keys = [feePayer, ...Array.from({ length: 2 }, () => ed25519.getPublicKey(ed25519.utils.randomPrivateKey()))];
  const message = Buffer.concat([
    Buffer.from([0x80, 1, 0, 1, keys.length]),
    ...keys.map(Buffer.from),
    Buffer.alloc(32, 7 + extra), // blockhash
    Buffer.from([1, 2, 1, 1, 1, 9]), // one instruction
    Buffer.from([1]), Buffer.alloc(32, 3), Buffer.from([1, 0, 1, 1]), // one lookup table
  ]);
  return message;
}
const withSig = (message, sig) => Buffer.concat([Buffer.from([1]), Buffer.from(sig), message]).toString('base64');

test('Solana: exactly the transaction fetched from Jupiter for this rider, signed by the rider, within 2 minutes', async () => {
  const secret = ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(secret);
  const me = base58Encode(pub);
  const message = v0(pub);
  const unsigned = withSig(message, new Uint8Array(64));
  assert.equal(splitSolanaTx(Buffer.from(unsigned, 'base64')).feePayer, me);

  const redis = fakeRedis();
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/quote')) {
      return new Response(JSON.stringify({ inputMint: 'So11111111111111111111111111111111111111112', outputMint: mainConfig.usdc.solanaMint, inAmount: '10000000', outAmount: '600000', otherAmountThreshold: '597000' }), { status: 200 });
    }
    assert.equal(JSON.parse(init.body).userPublicKey, me);
    return new Response(JSON.stringify({ swapTransaction: unsigned, prioritizationFeeLamports: 1000 }), { status: 200 });
  };
  const swaps = solanaSwaps(mainConfig, redis, fetchImpl);
  const q = await swaps.quote(me, 'SOL', 10000000n);
  assert.equal(q.minOutUnits, '597000');
  assert.equal(q.feeUnits, '6000');

  const signed = withSig(message, ed25519.sign(message, secret));
  const d = await swaps.inspect(me, [signed], q.build.quoteId);
  assert.deepEqual({ from: d.from, to: d.to, inUnits: d.inUnits, minOutUnits: d.minOutUnits }, { from: 'SOL', to: 'USDC', inUnits: 10000000n, minOutUnits: 597000n });

  // Another message (even one byte), someone else's signature, an unknown or used-up price: refused.
  const changed = v0(pub, 1);
  await assert.rejects(swaps.inspect(me, [withSig(changed, ed25519.sign(changed, secret))], q.build.quoteId), refused('NOT_A_SWAP'));
  await assert.rejects(swaps.inspect(me, [withSig(message, ed25519.sign(message, ed25519.utils.randomPrivateKey()))], q.build.quoteId), refused('NOT_SIGNED'));
  await assert.rejects(swaps.inspect(me, [signed], 'ab'.repeat(12)), refused('QUOTE_EXPIRED'));
  redis.m.clear();
  await assert.rejects(swaps.inspect(me, [signed], q.build.quoteId), refused('QUOTE_EXPIRED'));

  // A Jupiter answer paid by someone else is never offered.
  const other = v0(ed25519.getPublicKey(ed25519.utils.randomPrivateKey()));
  const wrong = async (url) => String(url).includes('/quote')
    ? new Response(JSON.stringify({ inputMint: 'So11111111111111111111111111111111111111112', outputMint: mainConfig.usdc.solanaMint, inAmount: '10000000', outAmount: '1', otherAmountThreshold: '1' }), { status: 200 })
    : new Response(JSON.stringify({ swapTransaction: withSig(other, new Uint8Array(64)) }), { status: 200 });
  await assert.rejects(solanaSwaps(mainConfig, fakeRedis(), wrong).quote(me, 'SOL', 10000000n), refused('NO_ROUTE'));
  // On the test network: no Jupiter.
  await assert.rejects(solanaSwaps(config, fakeRedis()).quote(me, 'SOL', 1n), refused('NOT_ON_TEST'));
  assert.equal(createHash('sha256').update(message).digest('hex').length, 64);
});
