/**
 * Own-key crypto wallet (19 Dec 2026): switches, address proofs and the send
 * checks, with real keys and real signed transactions on all three chains.
 * No network and no database.
 * Run: npm --workspace @wheleers/api-gateway run build && node --test test/own-wallet.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const sdk = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');
const { Keypair, TransactionBuilder, Operation, Asset, Account, Networks } = sdk;
const solana = require('@solana/web3.js');
const spl = require('@solana/spl-token');
const { ed25519 } = require('@noble/curves/ed25519');
const { Wallet, Interface } = require('ethers');
const { ownWalletConfigFromEnv, USDC } = require('../apps/api-gateway/dist/own-wallet/config.js');
const { proofMessage, proves, normalAddress, stellarMessageHash, base58Encode, base58Decode } = require('../apps/api-gateway/dist/own-wallet/proof.js');
const { stellarClient, solanaClient, baseClient, readSolanaTx, unitsFromDecimal } = require('../apps/api-gateway/dist/own-wallet/chains.js');

const config = ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'testers' });
/** What a send does, without its id (checked on its own). */
const what = async (p) => { const { hash, ...rest } = await p; assert.match(hash, /^(0x)?[0-9a-fA-F]{64}$|^[1-9A-HJ-NP-Za-km-z]{80,90}$/); return rest; };

test('off by default; main never falls back to a test address; a test network never points at main', () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(ownWalletConfigFromEnv({}), null);
    assert.equal(ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'yes' }), null);
    assert.equal(ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_NETWORK: 'main' }), null, 'main needs its three addresses set');
    assert.equal(
      ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_NETWORK: 'main', CRYPTO_OWN_HORIZON_URL: 'https://horizon-testnet.stellar.org', CRYPTO_OWN_SOLANA_RPC_URL: 'https://x.example', CRYPTO_OWN_BASE_RPC_URL: 'https://y.example' }),
      null,
    );
    assert.equal(ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_BASE_RPC_URL: 'https://mainnet.base.org' }), null, 'test with a main RPC');
    assert.equal(ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'on', CRYPTO_OWN_SOLANA_RPC_URL: 'http://api.devnet.solana.com' }), null, 'https only');
  } finally {
    console.error = quiet;
  }
  assert.equal(config.network, 'test');
  assert.equal(config.baseChainId, 84532);
  assert.equal(config.minFirstDepositUsd, 3);
  assert.equal(config.usdc.baseToken, USDC.test.baseToken);
  const main = ownWalletConfigFromEnv({
    CRYPTO_OWN_KEYS: 'on',
    CRYPTO_OWN_NETWORK: 'main',
    CRYPTO_OWN_HORIZON_URL: 'https://horizon.stellar.org',
    CRYPTO_OWN_SOLANA_RPC_URL: 'https://rpc.example.com',
    CRYPTO_OWN_BASE_RPC_URL: 'https://base.example.com',
  });
  assert.equal(main.baseChainId, 8453);
  assert.equal(main.stellarPassphrase, Networks.PUBLIC);
  assert.equal(main.usdc.solanaMint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
});

test('base58 round trip; addresses are checked per chain', () => {
  const k = solana.Keypair.generate().publicKey;
  assert.equal(base58Encode(k.toBytes()), k.toBase58());
  assert.deepEqual(Buffer.from(base58Decode(k.toBase58())), Buffer.from(k.toBytes()));
  assert.equal(base58Encode(new Uint8Array(32)), '11111111111111111111111111111111');
  assert.equal(normalAddress('solana', k.toBase58()), k.toBase58());
  assert.equal(normalAddress('solana', '0OIl'), null);
  const g = Keypair.random().publicKey();
  assert.equal(normalAddress('stellar', g), g);
  assert.equal(normalAddress('stellar', 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'), null, 'a contract is not a wallet');
  const w = Wallet.createRandom();
  assert.equal(normalAddress('base', w.address.toLowerCase()), w.address, 'all one case: taken, written with its checksum');
  const flipped = w.address.slice(0, 2) + [...w.address.slice(2)].map((c) => (/[a-f]/.test(c) ? c.toUpperCase() : /[A-F]/.test(c) ? c.toLowerCase() : c)).join('');
  if (flipped !== w.address && /[a-fA-F]/.test(w.address.slice(2))) assert.equal(normalAddress('base', flipped), null, 'a wrong checksum is refused');
});

test('proof: each chain key signs the message as its own wallet app would; wrong code, key or network fails', async () => {
  const code = 'a'.repeat(32);
  // Stellar: SEP-53, as Freighter.
  const kp = Keypair.random();
  const sm = proofMessage('stellar', 'test', kp.publicKey(), code);
  const ssig = kp.sign(stellarMessageHash(sm)).toString('base64');
  assert.equal(proves('stellar', kp.publicKey(), sm, ssig), true);
  assert.equal(proves('stellar', kp.publicKey(), proofMessage('stellar', 'test', kp.publicKey(), 'b'.repeat(32)), ssig), false, 'another code');
  assert.equal(proves('stellar', kp.publicKey(), proofMessage('stellar', 'main', kp.publicKey(), code), ssig), false, 'another network');
  assert.equal(proves('stellar', kp.publicKey(), sm, kp.sign(Buffer.from(sm)).toString('base64')), false, 'raw text is not SEP-53');
  assert.equal(proves('stellar', Keypair.random().publicKey(), sm, ssig), false, 'another key');
  // Solana: the message bytes, as Phantom.
  const sk = ed25519.utils.randomPrivateKey();
  const pub = base58Encode(ed25519.getPublicKey(sk));
  const om = proofMessage('solana', 'test', pub, code);
  const osig = Buffer.from(ed25519.sign(Buffer.from(om), sk)).toString('base64');
  assert.equal(proves('solana', pub, om, osig), true);
  assert.equal(proves('solana', pub, om, osig.replace(/^./, osig[0] === 'A' ? 'B' : 'A')), false);
  assert.equal(proves('solana', pub, om, 'not base64!'), false);
  // Base: EIP-191, as MetaMask.
  const w = Wallet.createRandom();
  const bm = proofMessage('base', 'test', w.address, code);
  const bsig = await w.signMessage(bm);
  assert.equal(proves('base', w.address, bm, bsig), true);
  assert.equal(proves('base', Wallet.createRandom().address, bm, bsig), false);
  assert.equal(proves('base', w.address, bm, '0x1234'), false);
  assert.match(bm, /This does not move any coins/);
});

/* ----------------------------------------------------------- Stellar sends */

const usdcS = new Asset('USDC', config.usdc.stellarIssuer);
function stellarTx(source, ops, signer = source) {
  const b = new TransactionBuilder(new Account(source.publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).setTimeout(60);
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  if (signer) tx.sign(signer);
  return tx.toXDR();
}

test('Stellar: plain sends from the rider pass; anything else is refused', async () => {
  const c = stellarClient(config, async () => { throw new Error('no network in this test'); });
  const me = Keypair.random();
  const them = Keypair.random().publicKey();
  assert.deepEqual(await what(c.inspect(me.publicKey(), stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '2.5' })]))), { kind: 'send', coin: 'XLM', units: 25_000_000n, to: them });
  assert.deepEqual(await what(c.inspect(me.publicKey(), stellarTx(me, [Operation.payment({ destination: them, asset: usdcS, amount: '1.25' })]))), { kind: 'send', coin: 'USDC', units: 12_500_000n, to: them });
  assert.deepEqual(await what(c.inspect(me.publicKey(), stellarTx(me, [Operation.createAccount({ destination: them, startingBalance: '1' })]))), { kind: 'send', coin: 'XLM', units: 10_000_000n, to: them });
  assert.deepEqual(await what(c.inspect(me.publicKey(), stellarTx(me, [Operation.changeTrust({ asset: usdcS })]))), { kind: 'enable-usdc', coin: 'USDC', units: 0n, to: me.publicKey() });

  const one = stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })]);
  assert.equal((await c.inspect(me.publicKey(), one)).hash, TransactionBuilder.fromXDR(one, Networks.TESTNET).hash().toString('hex'), 'the id is the network\'s transaction hash');
  const refused = async (xdr, address = me.publicKey(), code = 'NOT_A_SEND') => assert.rejects(c.inspect(address, xdr), (e) => e.code === code);
  const other = Keypair.random();
  await refused(stellarTx(other, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })]), me.publicKey());
  await refused(stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })], null), me.publicKey(), 'NOT_SIGNED');
  await refused(stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })], other), me.publicKey(), 'NOT_SIGNED');
  await refused(stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1', source: other.publicKey() })]));
  await refused(stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' }), Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })]));
  await refused(stellarTx(me, [Operation.payment({ destination: them, asset: new Asset('USDC', Keypair.random().publicKey()), amount: '1' })]), me.publicKey());
  await refused(stellarTx(me, [Operation.changeTrust({ asset: new Asset('USDC', Keypair.random().publicKey()) })]));
  await refused(stellarTx(me, [Operation.setOptions({ signer: { ed25519PublicKey: other.publicKey(), weight: 1 } })]));
  await refused(stellarTx(me, [Operation.accountMerge({ destination: them })]));
  await refused(stellarTx(me, [Operation.payment({ destination: me.publicKey(), asset: Asset.native(), amount: '1' })]));
  await refused('AAAA');
  const inner = TransactionBuilder.fromXDR(stellarTx(me, [Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })]), Networks.TESTNET);
  await refused(TransactionBuilder.buildFeeBumpTransaction(me, '200', inner, Networks.TESTNET).toXDR());
  const mainTx = new TransactionBuilder(new Account(me.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.PUBLIC }).addOperation(Operation.payment({ destination: them, asset: Asset.native(), amount: '1' })).setTimeout(60).build();
  mainTx.sign(me);
  await refused(mainTx.toXDR(), me.publicKey(), 'NOT_SIGNED');
});

test('Stellar: balance keeps the locked minimum aside; a missing account is not started', async () => {
  const me = Keypair.random().publicKey();
  const fake = async (url) => {
    if (url.endsWith(`/accounts/${me}`)) {
      return new Response(JSON.stringify({
        sequence: '5',
        subentry_count: 1,
        balances: [
          { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: config.usdc.stellarIssuer, balance: '3.5000000' },
          { asset_type: 'native', balance: '2.0000000', selling_liabilities: '0.0000000' },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const c = stellarClient(config, fake);
  const b = await c.balance(me);
  assert.equal(b.exists, true);
  assert.equal(b.usdcReady, true);
  assert.equal(b.coins.USDC, 35_000_000n);
  assert.equal(b.spendableNative, 5_000_000n, '2 XLM less (2 + 1 entry) × 0.5 locked');
  const none = await c.balance(Keypair.random().publicKey());
  assert.deepEqual(none, { exists: false, coins: { USDC: 0n, XLM: 0n }, usdcReady: false, spendableNative: 0n });
  await assert.rejects(c.sendInfo(Keypair.random().publicKey(), {}), (e) => e.code === 'NOT_STARTED');
  assert.equal(unitsFromDecimal('0.0000001', 7), 1n);
  assert.equal(unitsFromDecimal('12', 6), 12_000_000n);
});

/* ------------------------------------------------------------ Solana sends */

const mint = new solana.PublicKey(config.usdc.solanaMint);
const blockhash = solana.Keypair.generate().publicKey.toBase58();
function solTx(payer, ixs, signers = [payer]) {
  const tx = new solana.Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
  tx.add(...ixs);
  if (signers.length) tx.sign(...signers);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
}
const ownerLookup = (map) => async (url, init) => {
  const body = JSON.parse(init.body);
  if (body.method === 'getAccountInfo') {
    const owner = map[body.params[0]];
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { value: owner ? { data: { parsed: { info: { mint: mint.toBase58(), owner } } } } : null } }));
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { message: 'not in this test' } }));
};

test('Solana: SOL and USDC sends from the rider pass, with who it went to; anything else is refused', async () => {
  const me = solana.Keypair.generate();
  const them = solana.Keypair.generate().publicKey;
  const myAta = spl.getAssociatedTokenAddressSync(mint, me.publicKey);
  const theirAta = spl.getAssociatedTokenAddressSync(mint, them);
  const c = solanaClient(config, ownerLookup({ [theirAta.toBase58()]: them.toBase58() }));
  const addr = me.publicKey.toBase58();

  const sol = solTx(me, [solana.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), solana.SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: them, lamports: 1_500_000 })]);
  assert.deepEqual(await what(c.inspect(addr, sol)), { kind: 'send', coin: 'SOL', units: 1_500_000n, to: them.toBase58() });
  const usdc = solTx(me, [spl.createTransferCheckedInstruction(myAta, mint, theirAta, me.publicKey, 2_000_000n, 6)]);
  assert.deepEqual(await what(c.inspect(addr, usdc)), { kind: 'send', coin: 'USDC', units: 2_000_000n, to: them.toBase58() }, 'shown as the person, not their token account');
  // Their USDC account does not exist yet: the rider opens it in the same send.
  const fresh = solana.Keypair.generate().publicKey;
  const freshAta = spl.getAssociatedTokenAddressSync(mint, fresh);
  const opening = solTx(me, [
    spl.createAssociatedTokenAccountIdempotentInstruction(me.publicKey, freshAta, fresh, mint),
    spl.createTransferCheckedInstruction(myAta, mint, freshAta, me.publicKey, 3_000_000n, 6),
  ]);
  assert.deepEqual(await what(c.inspect(addr, opening, fresh.toBase58())), { kind: 'send', coin: 'USDC', units: 3_000_000n, to: fresh.toBase58() });
  assert.equal(readSolanaTx(Buffer.from(opening, 'base64')).keys[0], addr);

  assert.equal((await c.inspect(addr, sol)).hash, base58Encode(solana.Transaction.from(Buffer.from(sol, 'base64')).signature), 'the id is the signature, as explorers show it');
  const refused = async (b64, code = 'NOT_A_SEND', claimed) => assert.rejects(c.inspect(addr, b64, claimed), (e) => e.code === code);
  const other = solana.Keypair.generate();
  await refused(solTx(other, [solana.SystemProgram.transfer({ fromPubkey: other.publicKey, toPubkey: them, lamports: 1 })]));
  await refused(solTx(me, [solana.SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: them, lamports: 1 })], []), 'NOT_SIGNED');
  await refused(solTx(me, [solana.SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: them, lamports: 1 }), solana.SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: them, lamports: 1 })]), 'NOT_A_SEND');
  await refused(solTx(me, [spl.createApproveInstruction(myAta, them, me.publicKey, 5n)]));
  await refused(solTx(me, [spl.createSetAuthorityInstruction(myAta, me.publicKey, spl.AuthorityType.AccountOwner, them)]));
  await refused(solTx(me, [spl.createTransferCheckedInstruction(myAta, solana.Keypair.generate().publicKey, theirAta, me.publicKey, 1n, 6)]), 'NOT_A_SEND');
  await refused(solTx(me, [spl.createTransferInstruction(myAta, theirAta, me.publicKey, 1n)]), 'NOT_A_SEND', undefined);
  await refused(usdc, 'NOT_A_SEND', solana.Keypair.generate().publicKey.toBase58());
  await refused(solTx(me, [spl.createTransferCheckedInstruction(myAta, mint, solana.Keypair.generate().publicKey, me.publicKey, 1n, 6)]), 'BAD_RECIPIENT');
  // An account opened for someone else than the one paid.
  await refused(solTx(me, [
    spl.createAssociatedTokenAccountIdempotentInstruction(me.publicKey, freshAta, fresh, mint),
    spl.createTransferCheckedInstruction(myAta, mint, theirAta, me.publicKey, 1n, 6),
  ]));
  // Two signers (someone else's key in the same transaction).
  await refused(solTx(me, [solana.SystemProgram.transfer({ fromPubkey: other.publicKey, toPubkey: them, lamports: 1 })], [me, other]));
  // Lookup tables are refused: every account must be visible.
  const msg = new solana.TransactionMessage({ payerKey: me.publicKey, recentBlockhash: blockhash, instructions: [solana.SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: them, lamports: 1 })] });
  const table = new solana.AddressLookupTableAccount({ key: solana.Keypair.generate().publicKey, state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [them] } });
  const v0 = new solana.VersionedTransaction(msg.compileToV0Message([table]));
  v0.sign([me]);
  await refused(Buffer.from(v0.serialize()).toString('base64'));
  // v0 with no tables passes.
  const plain = new solana.VersionedTransaction(msg.compileToV0Message());
  plain.sign([me]);
  assert.equal((await c.inspect(addr, Buffer.from(plain.serialize()).toString('base64'))).coin, 'SOL');
  await refused('not a transaction');
});

/* -------------------------------------------------------------- Base sends */

const ERC20 = new Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
const evm = (w, tx) => w.signTransaction({ type: 2, chainId: 84532, nonce: 0, gasLimit: 80000, maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000_000n, value: 0n, data: '0x', ...tx });

test('Base: ETH and USDC sends from the rider pass; approvals, other contracts and other chains are refused', async () => {
  const c = baseClient(config, async () => { throw new Error('no network in this test'); });
  const me = Wallet.createRandom();
  const them = Wallet.createRandom().address;
  assert.deepEqual(await what(c.inspect(me.address, await evm(me, { to: them, value: 10n ** 15n }))), { kind: 'send', coin: 'ETH', units: 10n ** 15n, to: them });
  assert.deepEqual(await what(c.inspect(me.address, await evm(me, { to: config.usdc.baseToken, data: ERC20.encodeFunctionData('transfer', [them, 4_000_000n]) }))), { kind: 'send', coin: 'USDC', units: 4_000_000n, to: them });
  assert.equal((await c.inspect(me.address.toLowerCase(), await evm(me, { to: them, value: 1n }))).coin, 'ETH', 'address case does not matter');

  const signedEth = await evm(me, { to: them, value: 2n });
  assert.equal((await c.inspect(me.address, signedEth)).hash, require('ethers').Transaction.from(signedEth).hash);
  const refused = async (raw, address = me.address) => assert.rejects(c.inspect(address, raw), (e) => e.code === 'NOT_A_SEND');
  await refused(await evm(me, { to: them, value: 1n }), Wallet.createRandom().address);
  await refused(await evm(me, { to: config.usdc.baseToken, data: ERC20.encodeFunctionData('approve', [them, 10n ** 30n]) }));
  await refused(await evm(me, { to: them, data: ERC20.encodeFunctionData('transfer', [them, 1n]) }), me.address);
  await refused(await evm(me, { to: config.usdc.baseToken, value: 1n, data: ERC20.encodeFunctionData('transfer', [them, 1n]) }));
  await refused(await evm(me, { to: them, value: 1n, chainId: 8453 }));
  await refused(await me.signTransaction({ type: 0, chainId: 84532, nonce: 0, gasLimit: 21000, gasPrice: 1n, to: them, value: 1n }));
  await refused(await evm(me, { to: null, data: '0x6000' }));
  await refused(await evm(me, { to: me.address, value: 1n }));
  await refused('0xzz');
});
