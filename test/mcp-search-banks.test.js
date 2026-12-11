// The AI tool search_banks keeps the old 20 banks when no limit is given (adversary, 11 Dec 2026):
// the gateway route now answers no limit with the whole list (275), too much for an agent's context.
// Run: npm -w @wheleers/mcp-server run build && node --test test/mcp-search-banks.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerWalletTools } = require('../apps/mcp-server/dist/tools/wallet.js');

function setup() {
  const tools = new Map();
  const calls = [];
  const server = { registerTool: (name, _meta, handler) => tools.set(name, handler) };
  const ctx = { gw: { get: async (path, query) => { calls.push({ path, query }); return { items: [] }; } } };
  registerWalletTools(server, ctx);
  return { search: tools.get('search_banks'), calls };
}

test('search_banks with no limit asks the gateway for 20', async () => {
  const { search, calls } = setup();
  await search({ query: 'opay' });
  assert.equal(calls[0].path, '/wallet/withdrawals/bank-networks');
  assert.deepEqual(calls[0].query, { query: 'opay', limit: 20 });
});

test('search_banks keeps a limit the agent asks for', async () => {
  const { search, calls } = setup();
  await search({ limit: 50, country: 'NG' });
  assert.deepEqual(calls[0].query, { limit: 50, country: 'NG' });
});
