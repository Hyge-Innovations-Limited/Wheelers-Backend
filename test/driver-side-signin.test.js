// Signing in on the driver side (Timi, 22 Dec 2026, from the admin Activity page):
//  - a rider who tapped Drive with Wheelers and continued with Google got "Driver record not found" on every sign-up
//    step (8 tries to send a phone code), because Google/Apple sign-in never made a Driver record for an account that
//    already existed. Now it does, as sign-up by email already did, and the account becomes both.
//  - email sign-in only ever said "Invalid email or password"; now it says why: no account, a Google/Apple account
//    with no password, or a wrong password.
//
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/driver-side-signin.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const social = require('../apps/api-gateway/dist/http/social-auth.route.js');
const auth = require('../apps/api-gateway/dist/http/auth.route.js');

const SECRET = 'test-secret-for-driver-side-signin';
const made = [];
let server;
let base;
const email = () => `signin-${randomUUID().slice(0, 8)}@example.test`;
async function user(data) {
  const row = await prisma.user.create({ data: { privyDid: `did:test:${randomUUID()}`, role: 'RIDER', name: 'Sulaimon Test', ...data } });
  made.push(row.id);
  return row;
}
const signin = async (identifier, password) => {
  const res = await fetch(`${base}/auth/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: identifier, password }) });
  return { status: res.status, body: await res.json() };
};

test.before(async () => {
  console.info = () => {};
  console.warn = () => {};
  server = http.createServer((req, res) => void auth.handleUsernamePasswordSigninRoute(req, res, { jwtSecret: SECRET }));
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  const users = await prisma.user.findMany({ where: { OR: [{ id: { in: made } }, { email: { endsWith: '@example.test' }, privyDid: { startsWith: 'google:signin-' } }] }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.driver.deleteMany({ where: { userId: { in: ids } } });
  await prisma.wallet.deleteMany({ where: { userId: { in: ids } } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

test('a rider continuing with Google on the driver side gets a Driver record and becomes both; again changes nothing', async () => {
  const mail = email();
  const rider = await user({ email: mail });
  const first = await social.findOrCreateSocialUser('google', `signin-${randomUUID()}`, mail, 'Sulaimon Test', true, SECRET, undefined, undefined, 'DRIVER');
  assert.equal(first.userId, rider.id, 'the same account, not a twin');
  assert.equal(first.user.role, 'BOTH');
  assert.equal((await prisma.user.findUnique({ where: { id: rider.id } })).role, 'BOTH');
  assert.equal(await prisma.driver.count({ where: { userId: rider.id } }), 1);
  const again = await social.findOrCreateSocialUser('google', `signin-${randomUUID()}`, mail, 'Sulaimon Test', true, SECRET, undefined, undefined, 'DRIVER');
  assert.equal(again.user.role, 'BOTH');
  assert.equal(await prisma.driver.count({ where: { userId: rider.id } }), 1, 'one Driver record');
});

test('a driver account with no Driver record (older sign-ups) gets one; its role stays DRIVER', async () => {
  const mail = email();
  const d = await user({ email: mail, role: 'DRIVER' });
  const out = await social.findOrCreateSocialUser('apple', `signin-${randomUUID()}`, mail, undefined, true, SECRET, undefined, undefined, 'DRIVER');
  assert.equal(out.user.role, 'DRIVER');
  assert.equal(await prisma.driver.count({ where: { userId: d.id } }), 1);
});

test('the rider side is unchanged: a rider continuing with Google stays a rider with no Driver record', async () => {
  const mail = email();
  const rider = await user({ email: mail });
  const out = await social.findOrCreateSocialUser('google', `signin-${randomUUID()}`, mail, undefined, true, SECRET, undefined, undefined, 'RIDER');
  assert.equal(out.user.role, 'RIDER');
  assert.equal(await prisma.driver.count({ where: { userId: rider.id } }), 0);
});

test('email sign-in says why it failed; the right password still signs in', async () => {
  const withPassword = email();
  await user({ email: withPassword, role: 'DRIVER', passwordHash: await local.hashPassword('right-pass-123') });
  const google = email();
  await user({ email: google, privyDid: `google:signin-${randomUUID()}` });
  const apple = email();
  await user({ email: apple, privyDid: `apple:signin-${randomUUID()}` });

  const ok = await signin(withPassword, 'right-pass-123');
  assert.equal(ok.status, 200);
  assert.ok(ok.body.accessToken);
  assert.deepEqual(await signin(withPassword, 'wrong-pass-123'), { status: 401, body: { error: 'Wrong password. Check it and try again.' } });
  assert.equal((await signin(withPassword.toUpperCase(), 'wrong-pass-123')).body.error, 'Wrong password. Check it and try again.', 'any case');
  assert.deepEqual(await signin(email(), 'whatever-123'), { status: 401, body: { error: 'No account with this email. Check it, or tap Sign up to make one.' } });
  assert.equal((await signin(google, 'whatever-123')).body.error, 'This email signs in with Google. Tap Continue with Google.');
  assert.equal((await signin(apple, 'whatever-123')).body.error, 'This email signs in with Apple. Tap Continue with Apple.');
  assert.equal((await signin(`nobody${randomUUID().slice(0, 6)}`, 'whatever-123')).body.error, 'No account with that username. Check it, or sign up.');
});
