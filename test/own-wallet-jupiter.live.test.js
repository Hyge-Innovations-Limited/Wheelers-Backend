/**
 * Live, read only (19 Dec 2026): is Jupiter still building swaps our check
 * takes? Asks Jupiter for real swaps (nothing is signed or sent) and reads
 * Jupiter's program IDL on Solana: every standard swap that takes an exact
 * amount in must be one we read. If Jupiter adds a new one, this fails and
 * names it, before riders see "That swap is not one to sign here."
 * Run: npm --workspace @wheleers/api-gateway run build && node --test test/own-wallet-jupiter.live.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { readJupiterSwap, JUPITER_ROUTES } = require('../apps/api-gateway/dist/own-wallet/swaps.js');
const jup = require('./fixtures/jupiter-swaps.json');

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
// Jupiter v6's IDL account (Anchor: created from the program's address with the seed "anchor:idl").
const JUPITER_IDL = 'C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa';
// Standard, but not taken on purpose: exact out (never asked for) and token ledger (amount in not in the swap).
const LEFT_OUT = /exact_out|token_ledger/;

test("Jupiter's IDL: every standard exact-in swap is one our check reads", async () => {
  const r = await (await fetch('https://api.mainnet-beta.solana.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [JUPITER_IDL, { encoding: 'base64' }] }) })).json();
  const d = Buffer.from(r.result.value.data[0], 'base64');
  const idl = JSON.parse(zlib.inflateSync(d.subarray(44, 44 + d.readUInt32LE(40))).toString());
  const swaps = idl.instructions.filter((x) => /route/.test(x.name) && x.name !== 'set_token_ledger' && !LEFT_OUT.test(x.name));
  assert.ok(swaps.length >= 6);
  for (const x of swaps) assert.ok(JUPITER_ROUTES[Buffer.from(x.discriminator).toString('hex')], `new Jupiter swap not read yet: ${x.name}`);
});

test('Jupiter now: real swaps both ways, at several sizes, pass our check', async () => {
  for (const [from, units] of [['SOL', 3_000_000n], ['SOL', 50_000_000n], ['SOL', 2_000_000_000n], ['USDC', 1_000_000n], ['USDC', 20_000_000n], ['USDC', 500_000_000n]]) {
    const [i, o] = from === 'SOL' ? [WSOL, USDC] : [USDC, WSOL];
    await new Promise((r) => setTimeout(r, 2_500)); // Jupiter's free API answers 429 to quick bursts
    const q = await (await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${i}&outputMint=${o}&amount=${units}&slippageBps=50&restrictIntermediateTokens=true`)).json();
    const s = await (await fetch('https://lite-api.jup.ag/swap/v1/swap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quoteResponse: q, userPublicKey: jup.owner, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 200000, priorityLevel: 'medium' } } }) })).json();
    assert.equal(typeof s.swapTransaction, 'string', `${from} ${units}: Jupiter built no swap: ${JSON.stringify(s).slice(0, 200)}`);
    const tx = Buffer.from(s.swapTransaction, 'base64');
    const read = readJupiterSwap(tx, jup.owner, USDC);
    const kinds = Object.keys(JUPITER_ROUTES).filter((k) => tx.includes(Buffer.from(k, 'hex')));
    assert.ok(read, `${from} ${units}: refused (Jupiter instruction ${kinds.join(',') || 'unknown'})`);
    assert.equal(read.from, from);
    assert.equal(read.inUnits, units);
  }
});
