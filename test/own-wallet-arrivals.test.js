/**
 * Own-key wallet arrivals (19 Dec 2026): what went up is told once, in naira,
 * never more than arrived; dust is never told; the batched reads (Base
 * Multicall3, Solana batches) read each address right, and an address that
 * could not be read is never taken as zero.
 * Run: node --test test/own-wallet-arrivals.test.js (after the gateway build)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { Interface, AbiCoder } = require('ethers');
const { ownWalletConfigFromEnv } = require('../apps/api-gateway/dist/own-wallet/config.js');
const { arrivalText, increases, createBalanceReader, seenStore, MULTICALL3 } = require('../apps/api-gateway/dist/own-wallet/arrivals.js');

const config = ownWalletConfigFromEnv({ CRYPTO_OWN_KEYS: 'testers' });

test('the line: naira rounded down, nothing under ₦100; with no price the coin amount, cut, and dust still dropped', () => {
  assert.equal(arrivalText('base', 'USDC', 3_250_000n, 4875.9), '₦4,875 in USDC arrived in your crypto wallet.');
  assert.equal(arrivalText('stellar', 'XLM', 100_000_000n, 6000), '₦6,000 in XLM arrived in your crypto wallet.');
  assert.equal(arrivalText('base', 'USDC', 66_000n, 99.9), null, 'under ₦100');
  assert.equal(arrivalText('base', 'USDC', 66_000n, Number.NaN), null);
  // No price just now.
  assert.equal(arrivalText('stellar', 'USDC', 1_000_000n, null), '0.1 USDC arrived in your crypto wallet.', 'Stellar USDC has 7 places');
  assert.equal(arrivalText('stellar', 'USDC', 999_999n, null), null);
  assert.equal(arrivalText('base', 'USDC', 12_349_999n, null), '12.34 USDC arrived in your crypto wallet.', 'cut, never rounded up');
  assert.equal(arrivalText('solana', 'SOL', 1_234_567n, null), '0.0012 SOL arrived in your crypto wallet.');
  assert.equal(arrivalText('solana', 'SOL', 999_999n, null), null);
  assert.equal(arrivalText('base', 'ETH', 40_000_000_000_000n, null), null);
  assert.equal(arrivalText('base', 'ETH', 1_500_000_000_000_000_000n, null), '1.5 ETH arrived in your crypto wallet.');
});

test('only what went up, coin by coin; a coin missing from either read is left out', () => {
  assert.deepEqual(increases('base', { USDC: 1n, ETH: 10n }, { USDC: 5n, ETH: 3n }), [{ coin: 'USDC', units: 4n }]);
  assert.deepEqual(increases('stellar', { XLM: 1n }, { USDC: 7n, XLM: 2n }), [{ coin: 'XLM', units: 1n }], 'USDC was not read before');
  assert.deepEqual(increases('solana', { SOL: 5n, USDC: 5n }, { SOL: 5n, USDC: 5n }), []);
  assert.deepEqual(increases('solana', { SOL: 5n, USDC: 5n, ETH: 0n }, { SOL: 6n, USDC: 5n, ETH: 9n }), [{ coin: 'SOL', units: 1n }], 'only the chain\'s own coins');
});

test('where each address starts is kept and read back exactly (big numbers too)', async () => {
  const store = new Map();
  const redis = { get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v) };
  const seen = seenStore(redis, 'test');
  assert.equal(await seen.get('base', '0xabc'), null);
  await seen.set('base', '0xabc', { USDC: 3n, ETH: 123456789012345678901234567890n });
  assert.deepEqual(await seen.get('base', '0xabc'), { USDC: 3n, ETH: 123456789012345678901234567890n });
  store.set('own-wallet:seen:test:base:0xbad', '{not json');
  assert.equal(await seen.get('base', '0xbad'), null);
});

const MULTI = new Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);
const word = (n) => AbiCoder.defaultAbiCoder().encode(['uint256'], [n]);

test('Base: one Multicall3 call for many wallets, each read right; a failed inner call is "not read"', async () => {
  const a = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
  const b = '0x1111222233334444555566667777888899990000';
  const asked = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    asked.push(body);
    assert.equal(body.method, 'eth_call');
    assert.equal(body.params[0].to, MULTICALL3);
    const [calls] = MULTI.decodeFunctionData('aggregate3', body.params[0].data);
    assert.equal(calls.length, 4, 'ETH and USDC for each wallet');
    assert.equal(calls[1].target.toLowerCase(), config.usdc.baseToken.toLowerCase());
    const result = MULTI.encodeFunctionResult('aggregate3', [[
      [true, word(5n * 10n ** 17n)], [true, word(3_250_000n)],
      [true, word(1n)], [false, '0x'],
    ]]);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
  };
  const reader = createBalanceReader({ config, chains: {}, fetch: fetchImpl });
  const reads = await reader.base([a, b]);
  assert.equal(asked.length, 1);
  assert.deepEqual(reads.get(a), { ETH: 5n * 10n ** 17n, USDC: 3_250_000n });
  assert.equal(reads.get(b), null, 'its USDC could not be read: the whole address waits');
});

test('Base: a network error leaves every address "not read", never zero', async () => {
  const reader = createBalanceReader({ config, chains: {}, fetch: async () => { throw new Error('down'); } });
  const reads = await reader.base(['0x9858EfFD232B4033E47d90003D41EC34EcaEda94']);
  assert.equal(reads.get('0x9858EfFD232B4033E47d90003D41EC34EcaEda94'), null);
});

test('Solana: one batched request; USDC added across token accounts; a provider without batches is read one by one', async () => {
  const a = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk';
  const b = '7v91N7iZ9mNicL8WfG6cgSCKyRXydQjLh6UYBWwm6y1Q';
  let posts = 0;
  const batch = async (url, init) => {
    posts++;
    const body = JSON.parse(init.body);
    assert.equal(body.length, 4);
    assert.equal(body[1].params[1].mint, config.usdc.solanaMint);
    const acct = (n) => ({ account: { data: { parsed: { info: { tokenAmount: { amount: String(n) } } } } } });
    return new Response(JSON.stringify([
      { jsonrpc: '2.0', id: 3, result: { value: [] } },
      { jsonrpc: '2.0', id: 0, result: { value: 2_000_000 } },
      { jsonrpc: '2.0', id: 1, result: { value: [acct(1_000_000), acct(250_000)] } },
      { jsonrpc: '2.0', id: 2, error: { code: -32005, message: 'busy' } },
    ]), { status: 200 });
  };
  const reads = await createBalanceReader({ config, chains: {}, fetch: batch }).solana([a, b]);
  assert.equal(posts, 1);
  assert.deepEqual(reads.get(a), { SOL: 2_000_000n, USDC: 1_250_000n });
  assert.equal(reads.get(b), null, 'its SOL was not answered');

  const one = { solana: { balance: async (addr) => (addr === a ? { coins: { SOL: 7n, USDC: 0n } } : Promise.reject(new Error('down'))) } };
  const noBatch = async () => new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'batch not allowed' } }), { status: 200 });
  const fallback = await createBalanceReader({ config, chains: one, fetch: noBatch }).solana([a, b]);
  assert.deepEqual(fallback.get(a), { SOL: 7n, USDC: 0n });
  assert.equal(fallback.get(b), null);
});

test('Stellar: each account on its own; one that does not answer is "not read"', async () => {
  const chains = { stellar: { balance: async (addr) => (addr === 'GOOD' ? { coins: { USDC: 0n, XLM: 25_000_000n } } : Promise.reject(new Error('429'))) } };
  const reads = await createBalanceReader({ config, chains }).stellar(['GOOD', 'BUSY']);
  assert.deepEqual(reads.get('GOOD'), { USDC: 0n, XLM: 25_000_000n });
  assert.equal(reads.get('BUSY'), null);
});
