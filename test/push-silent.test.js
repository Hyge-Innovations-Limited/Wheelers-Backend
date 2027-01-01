// Silent wake pushes for always-online drivers (plan 2027-01-01 step 3): data-only, nothing shown,
// high priority, iOS content-available. Visible pushes must stay exactly as before.
//
//   npm -w @wheleers/kafka-schemas run build && npm -w @wheleers/notification-worker run build && node --test test/push-silent.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { sendPush, SILENT_PUSH_TYPE } = require('../apps/notification-worker/dist/expo-push.js');
const { PushSendEvent } = require('../packages/kafka-schemas/dist/events/notification.events.js');

function fakeExpo({ ticket = { status: 'ok', id: 'ticket-1' }, receipt = { status: 'ok' } } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const data = url.endsWith('/getReceipts') ? { 'ticket-1': receipt } : [ticket];
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
  return { calls, fetch };
}
function deps(fetch) {
  const said = { log: [], warn: [], delivered: [], disabled: [] };
  return {
    said,
    deps: {
      fetch,
      markDelivered: async (t) => said.delivered.push(t),
      disable: async (t) => said.disabled.push(t),
      log: (m) => said.log.push(m),
      warn: (m) => said.warn.push(m),
      later: (fn) => fn(),
    },
  };
}
const token = 'ExponentPushToken[abc123def456ghi789jkl]';

test('silent: data-only auto_online, high priority, content-available, no title/body/sound', async () => {
  const expo = fakeExpo();
  const { said, deps: d } = deps(expo.fetch);
  await sendPush(d, 'user-1', [{ expoPushToken: token }], { title: '', body: '', silent: true });
  const [message] = expo.calls[0].body;
  assert.deepEqual(message, { to: token, data: { type: 'auto_online' }, priority: 'high', _contentAvailable: true });
  assert.equal(SILENT_PUSH_TYPE, 'auto_online');
  assert.match(said.log[0], /silent push sent/);
});

test('silent: the type cannot be changed by the sender; other data rides along; channel only when declared', async () => {
  const expo = fakeExpo();
  const { deps: d } = deps(expo.fetch);
  await sendPush(d, 'user-1', [
    { expoPushToken: token, androidChannelId: 'rides' },
    { expoPushToken: 'ExponentPushToken[zzz]', androidChannelId: null },
  ], { title: 'ignored', body: 'ignored', data: { type: 'ride_request', wakeId: 'w1' }, priority: 'normal', silent: true });
  const [a, b] = expo.calls[0].body;
  assert.deepEqual(a.data, { type: 'auto_online', wakeId: 'w1' });
  assert.equal(a.channelId, 'rides');
  assert.equal('channelId' in b, false);
  for (const m of [a, b]) {
    assert.equal(m.priority, 'high');
    assert.equal('title' in m || 'body' in m || 'sound' in m, false);
  }
});

test('visible push unchanged (no silent, silent false)', async () => {
  for (const silent of [undefined, false]) {
    const expo = fakeExpo();
    const { deps: d } = deps(expo.fetch);
    await sendPush(d, 'user-1', [{ expoPushToken: token }], { title: 'Ride near you', body: 'Akoka → Yaba', data: { type: 'ride' }, priority: 'high', silent });
    assert.deepEqual(expo.calls[0].body[0], { to: token, title: 'Ride near you', body: 'Akoka → Yaba', data: { type: 'ride' }, priority: 'high', sound: 'default' });
  }
});

test('silent: receipts read, delivered noted, uninstalled token switched off', async () => {
  const ok = fakeExpo();
  const a = deps(ok.fetch);
  await sendPush(a.deps, 'user-1', [{ expoPushToken: token }], { title: '', body: '', silent: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(ok.calls[1].url.endsWith('/getReceipts'), true);
  assert.deepEqual(a.said.delivered, [token]);

  const gone = fakeExpo({ receipt: { status: 'error', details: { error: 'DeviceNotRegistered' } } });
  const b = deps(gone.fetch);
  await sendPush(b.deps, 'user-1', [{ expoPushToken: token }], { title: '', body: '', silent: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(b.said.disabled, [token]);
});

test('event schema: silent optional; old events still parse; title/body may be empty for a silent one', () => {
  const base = { notificationId: randomUUID(), userId: randomUUID(), timestamp: new Date().toISOString(), eventType: 'PUSH_SEND' };
  const old = PushSendEvent.parse({ ...base, title: 'Hi', body: 'There' });
  assert.equal(old.silent, undefined);
  assert.equal(old.priority, 'normal');
  const silent = PushSendEvent.parse({ ...base, title: '', body: '', silent: true, priority: 'high' });
  assert.equal(silent.silent, true);
  assert.throws(() => PushSendEvent.parse({ ...base, title: '', body: '', silent: 'yes' }));
});
