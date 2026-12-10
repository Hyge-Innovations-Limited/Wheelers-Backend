/**
 * Regression (10 Dec 2026, commit 72a9479): AdminUser.access rows saved before the five new
 * switches (only the six old keys) must give exactly the access they gave before.
 * Expected values were taken from the code before 72a9479 (built apart, same requests, same answers).
 *
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/regression-admin-switches-old-rows.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, adminClient } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const auth = require('../apps/api-gateway/dist/http/admin-auth.route.js');
const access = require('../apps/api-gateway/dist/admin/access.js');

const SECRET = 'regression-old-rows-secret-long-enough-jwt';
const made = [];
async function mk(role, acc) {
  const r = await adminClient.create({ username: `t${randomUUID().replace(/-/g, '').slice(0, 12)}`, passwordHash: 'x', name: `R ${role}`, role });
  if (acc) await adminClient.setAccess(r.id, acc);
  made.push(r.id);
  return { token: local.createLocalAccessToken(r.id, SECRET, 3600) };
}
const refused = async (a, method, path) => {
  const rq = { method, url: path, headers: { authorization: `Bearer ${a.token}` } };
  return (await auth.supportDeskRefuses(rq, SECRET)) || (await auth.adminAccessRefuses(rq, SECRET));
};
const FIVE = ['/admin/health', '/admin/health/sql', '/admin/usage/services', '/admin/analytics/app-activity', '/admin/alerts', '/admin/alerts/count'];
const OLD6_FALSE = { users: false, 'user-details': false, 'user-actions': false, 'trip-recordings': false, feed: false, stellar: false };

test.after(async () => {
  await prisma.adminUser.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

test('staff rows with only the old six keys keep Usage and Health, Activity, Alerts (even all six off)', async () => {
  for (const acc of [null, {}, OLD6_FALSE, { users: true, feed: false }]) {
    const staff = await mk('STAFF', acc);
    for (const p of FIVE) assert.equal(await refused(staff, 'GET', p), false, `staff ${JSON.stringify(acc)} ${p}`);
  }
});

test('support rows with only the old six keys: Activity only, as before', async () => {
  for (const acc of [null, OLD6_FALSE, { users: true }]) {
    const sup = await mk('SUPPORT', acc);
    assert.equal(await refused(sup, 'GET', '/admin/analytics/app-activity'), false);
    for (const p of FIVE.filter((x) => x !== '/admin/analytics/app-activity')) assert.equal(await refused(sup, 'GET', p), true, `support ${p}`);
  }
});

test('effective access: old six keys unchanged, new five keys are the old behaviour', () => {
  const s = access.effectiveAccess('STAFF', { users: false });
  assert.equal(s.users, false);
  assert.deepEqual([s['usage-health'], s.activity, s.alerts, s.studio, s.downloads], [true, true, true, false, false]);
  const p = access.effectiveAccess('SUPPORT', null);
  assert.deepEqual([p['usage-health'], p.activity, p.alerts, p.studio, p.downloads], [false, true, false, false, false]);
  assert.ok(Object.values(access.effectiveAccess('OWNER', { users: false })).every(Boolean));
});
