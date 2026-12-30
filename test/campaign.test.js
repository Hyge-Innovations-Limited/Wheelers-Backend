/**
 * Gen-Z Fest driver campaign: pure online-quest maths, exact campaign copy,
 * one-shot launch safeguards, per-recipient delivery outcomes and the admin
 * access switch. No database needed: delivery and routes use fakes.
 *
 *   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
 *   node --test test/campaign.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const progress = require('../packages/db/dist/clients/campaign-progress.js');
const db = require('../packages/db/dist/index.js');
const access = require('../apps/api-gateway/dist/admin/access.js');
const delivery = require('../apps/api-gateway/dist/campaign/delivery.js');
const job = require('../apps/api-gateway/dist/campaign/job.js');
const { handleAdminCampaignRoute } = require('../apps/api-gateway/dist/http/admin-campaign.route.js');

const lagos = (day, hhmm) => new Date(`${day}T${hhmm}:00+01:00`);

test('Lagos days, clipping and overlapping shifts: no second is ever counted twice', () => {
  const startsAt = lagos('2026-12-27', '00:00');
  const endsAt = new Date(lagos('2027-01-03', '00:00').getTime() - 1);
  const now = lagos('2026-12-28', '12:00');

  // 23:30–00:30 Lagos crosses midnight: 30 minutes on each side.
  const split = progress.computeQuestProgress({
    shifts: [{ startedAt: lagos('2026-12-27', '23:30'), endedAt: lagos('2026-12-28', '00:30') }],
    startsAt,
    endsAt,
    requiredHours: 6,
    requiredDays: 7,
    now,
  });
  const d27 = split.days.find((d) => d.day === '2026-12-27');
  const d28 = split.days.find((d) => d.day === '2026-12-28');
  assert.equal(d27.onlineSeconds, 1800);
  assert.equal(d28.onlineSeconds, 1800);
  assert.equal(split.days.length, 7);
  assert.equal(split.qualified, false);

  // Two overlapping shifts count as the union, not the sum.
  const merged = progress.computeQuestProgress({
    shifts: [
      { startedAt: lagos('2026-12-27', '09:00'), endedAt: lagos('2026-12-27', '12:00') },
      { startedAt: lagos('2026-12-27', '11:00'), endedAt: lagos('2026-12-27', '15:00') },
    ],
    startsAt,
    endsAt,
    requiredHours: 6,
    requiredDays: 7,
    now,
  });
  assert.equal(merged.days.find((d) => d.day === '2026-12-27').onlineSeconds, 6 * 3600);
  assert.equal(merged.days.find((d) => d.day === '2026-12-27').qualified, true);
  assert.equal(merged.daysQualified, 1);

  // Outside the campaign window is ignored; an open shift counts only until now.
  const clipped = progress.computeQuestProgress({
    shifts: [
      { startedAt: lagos('2026-12-26', '23:00'), endedAt: lagos('2026-12-27', '02:00') },
      { startedAt: lagos('2026-12-28', '08:00'), endedAt: null },
    ],
    startsAt,
    endsAt,
    requiredHours: 6,
    requiredDays: 7,
    now,
  });
  assert.equal(clipped.days.find((d) => d.day === '2026-12-26'), undefined);
  assert.equal(clipped.days.find((d) => d.day === '2026-12-27').onlineSeconds, 2 * 3600);
  assert.equal(clipped.days.find((d) => d.day === '2026-12-28').onlineSeconds, 4 * 3600);

  // Seven qualifying days pay the quest; daily qualifying time is capped at the target.
  const shifts = [];
  for (let i = 0; i < 7; i += 1) {
    const day = progress.lagosDayKey(new Date(lagos('2026-12-27', '08:00').getTime() + i * 86_400_000));
    shifts.push({ startedAt: lagos(day, '08:00'), endedAt: lagos(day, '16:00') });
  }
  const won = progress.computeQuestProgress({ shifts, startsAt, endsAt, requiredHours: 6, requiredDays: 7, now: new Date('2027-01-03T00:00:00+01:00') });
  assert.equal(won.daysQualified, 7);
  assert.equal(won.qualified, true);
  assert.equal(won.totalQualifyingSeconds, 7 * 6 * 3600);
  assert.equal(won.totalOnlineSeconds, 7 * 8 * 3600);
});

test('Gen-Z Fest copy matches the requirements word for word', () => {
  const preset = db.GEN_Z_FEST_CAMPAIGN;
  assert.equal(preset.pushTitle, 'Lekki Is Hot Today! 🔥');
  assert.equal(
    preset.pushBody,
    'Massive ride requests expected around Lekki for Gen-Z Fest from 3 PM till dawn. Go online now, accept rides and maximise your earnings!',
  );
  assert.equal(preset.popupEyebrow, 'GEN-Z FEST IS HERE! 🔥');
  assert.equal(preset.popupHeadline, 'Lekki is heating up!');
  assert.equal(preset.popupBody, 'Massive ride requests are expected today from 3 PM through dawn.');
  assert.equal(preset.popupSubline, 'Go online, accept rides and maximise your earnings.');
  assert.equal(preset.popupRewardText, 'EARN AN EXTRA ₦3,000');
  assert.equal(preset.popupQuestText, 'Stay online for 6 hours daily for 7 days and unlock your bonus.');
  assert.equal(preset.popupCtaLabel, 'VIEW MY QUEST');
  assert.equal(preset.popupDismissLabel, 'Maybe Later');
  assert.equal(preset.questTitle, 'Grab Your ₦3,000 Bonus!');
  assert.equal(preset.questDescription, 'Stay online for 6 hours daily for 7 days and earn an extra ₦3,000.');
  assert.equal(preset.rewardAmountNgn, 3000);
  assert.equal(preset.requiredHours, 6);
  assert.equal(preset.requiredDays, 7);
  assert.ok(('Wheelers: ' + preset.smsBody).length <= 160, 'SMS must stay one text');
});

test('phone normalisation and the default seven-day Lagos campaign window', () => {
  assert.equal(db.normalizeNgPhone('0803 123 4567'), '+2348031234567');
  assert.equal(db.normalizeNgPhone('+2348031234567'), '+2348031234567');
  assert.equal(db.normalizeNgPhone('2348031234567'), '+2348031234567');
  assert.equal(db.normalizeNgPhone('not a phone'), null);
  assert.equal(db.normalizeNgPhone(null), null);

  const now = new Date('2026-12-27T09:00:00+01:00');
  const window = db.defaultCampaignWindow(now);
  assert.equal(progress.lagosDayKey(window.startsAt), '2026-12-27');
  assert.equal(progress.lagosDayKey(window.endsAt), '2027-01-02');
  assert.equal(progress.campaignDays(window.startsAt, window.endsAt).length, 7);
  assert.ok(window.endsAt.getTime() > window.startsAt.getTime());
});

test('delivery: SMS outcome, push and in-app queueing, and no-device failures are all recorded per driver', async () => {
  const campaignId = randomUUID();
  const campaign = {
    id: campaignId, slug: 'gen-z-fest', name: 'Gen-Z Fest',
    pushTitle: 'Lekki Is Hot Today! 🔥', pushBody: 'Body', smsBody: 'SMS body',
    inAppTitle: 'Lekki Is Hot Today! 🔥', inAppBody: 'In-app body',
  };
  const recipients = [
    { id: 'r1', campaignId, driverId: 'd1', userId: 'u1', name: 'Ada', phone: '+2348031234567', campaign },
    { id: 'r2', campaignId, driverId: 'd2', userId: 'u2', name: 'Bayo', phone: null, campaign },
  ];
  const updated = [];
  const finished = [];
  const sending = [];
  const store = {
    pendingRecipients: async () => recipients,
    markLaunchSending: async (id) => { sending.push(id); },
    updateRecipientResult: async (id, data) => { updated.push({ id, data }); return data; },
    finishLaunchIfDone: async (id) => { finished.push(id); return 'DONE'; },
  };
  const events = [];
  const publisher = { publishNotificationEvent: async (event) => { events.push(event); } };
  const smsCalls = [];
  const sendSms = async (phone, body) => {
    smsCalls.push({ phone, body });
    if (!phone) return { ok: false, phone: null, error: 'No valid phone number' };
    return { ok: true, phone };
  };
  const activeDevices = async (userId) => (userId === 'u1' ? [{ expoPushToken: 'tok' }] : []);

  const count = await delivery.runCampaignDeliveryPass({ store, publisher, sendSms, activeDevices }, 25, new Date('2026-12-27T14:00:00Z'));
  assert.equal(count, 2);
  assert.deepEqual(sending, [campaignId, campaignId]);
  assert.deepEqual(finished, [campaignId]);
  assert.equal(smsCalls.length, 2);

  const first = updated.find((row) => row.id === 'r1').data;
  assert.equal(first.smsStatus, 'SENT');
  assert.equal(first.pushStatus, 'QUEUED');
  assert.equal(first.inAppStatus, 'QUEUED');
  assert.equal(first.smsError, null);
  assert.ok(first.processedAt instanceof Date);
  assert.ok(first.pushNotificationId && first.inAppNotificationId);

  const second = updated.find((row) => row.id === 'r2').data;
  assert.equal(second.smsStatus, 'FAILED');
  assert.equal(second.smsError, 'No valid phone number');
  assert.equal(second.pushStatus, 'FAILED');
  assert.equal(second.pushError, 'No push device registered');
  assert.equal(second.inAppStatus, 'QUEUED');
  assert.equal(second.pushNotificationId, null);

  // One push + one in-app for u1; only in-app for u2 (no device).
  assert.equal(events.filter((e) => e.eventType === 'PUSH_SEND').length, 1);
  assert.equal(events.filter((e) => e.eventType === 'IN_APP_SEND').length, 2);
  const push = events.find((e) => e.eventType === 'PUSH_SEND');
  assert.equal(push.userId, 'u1');
  assert.equal(push.title, 'Lekki Is Hot Today! 🔥');
  assert.deepEqual(push.data, { type: 'campaign', slug: 'gen-z-fest', campaignId });
  const inApp = events.find((e) => e.eventType === 'IN_APP_SEND' && e.userId === 'u2');
  assert.equal(inApp.category, 'system');
  assert.equal(inApp.title, campaign.inAppTitle);
});

test('delivery: a publisher failure is recorded instead of losing the row', async () => {
  const campaignId = randomUUID();
  const campaign = {
    id: campaignId, slug: 'gen-z-fest', name: 'Gen-Z Fest',
    pushTitle: 'T', pushBody: 'B', smsBody: 'S', inAppTitle: 'T', inAppBody: 'B',
  };
  const updated = [];
  const store = {
    pendingRecipients: async () => [{ id: 'r1', campaignId, driverId: 'd1', userId: 'u1', name: 'Ada', phone: '+2348031234567', campaign }],
    markLaunchSending: async () => {},
    updateRecipientResult: async (id, data) => { updated.push(data); return data; },
    finishLaunchIfDone: async () => 'PARTIAL',
  };
  const result = await delivery.runCampaignDeliveryPass({
    store,
    publisher: { publishNotificationEvent: async () => { throw new Error('broker down'); } },
    sendSms: async (phone) => ({ ok: true, phone }),
    activeDevices: async () => [{ expoPushToken: 'tok' }],
  });
  assert.equal(result, 1);
  assert.equal(updated[0].smsStatus, 'SENT');
  assert.equal(updated[0].pushStatus, 'FAILED');
  assert.equal(updated[0].pushError, 'broker down');
  assert.equal(updated[0].inAppStatus, 'FAILED');
});

test('reward notification tells the driver in-app and on their device', async () => {
  const events = [];
  await job.notifyRewardPaid(
    {
      publisher: { publishNotificationEvent: async (event) => { events.push(event); } },
      activeDevices: async () => [{ expoPushToken: 'tok' }],
    },
    { userId: 'u1', campaignId: 'c1', campaignSlug: 'gen-z-fest', campaignName: 'Gen-Z Fest', rewardAmountNgn: 3000 },
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].eventType, 'IN_APP_SEND');
  assert.match(events[0].title, /₦3,000/);
  assert.equal(events[1].eventType, 'PUSH_SEND');
  assert.deepEqual(events[1].data, { type: 'campaign', slug: 'gen-z-fest', campaignId: 'c1', screen: 'quests' });
});

test('online quest: fee credit win message never says wallet', async () => {
  const events = [];
  await job.notifyRewardPaid(
    {
      publisher: { publishNotificationEvent: async (event) => { events.push(event); } },
      activeDevices: async () => [{ expoPushToken: 'tok' }],
    },
    { userId: 'u1', campaignId: 'c1', campaignSlug: 'online-quest', campaignName: 'Online quest', rewardAmountNgn: 3000, rewardKind: 'FEE_CREDIT' },
  );
  assert.equal(events[0].title, 'You earned ₦3,000 fee credit! 🎉');
  assert.equal(events[0].body, 'Quest done. Your ₦3,000 fee credit pays your Wheelers fees.');
  assert.doesNotMatch(events[1].body, /wallet/);
});

test('online quest reminders: the every-3-hours beat in Lagos time, first half hour only', () => {
  const slot = (day, hhmm) => db.reminderSlot(lagos(day, hhmm), 3);
  assert.equal(slot('2026-12-30', '07:59'), null);
  assert.equal(slot('2026-12-30', '08:00'), '2026-12-30T08');
  assert.equal(slot('2026-12-30', '08:29'), '2026-12-30T08');
  assert.equal(slot('2026-12-30', '08:30'), null);
  assert.equal(slot('2026-12-30', '09:10'), null);
  assert.equal(slot('2026-12-30', '11:00'), '2026-12-30T11');
  assert.equal(slot('2026-12-30', '14:05'), '2026-12-30T14');
  assert.equal(slot('2026-12-30', '17:05'), '2026-12-30T17');
  assert.equal(slot('2026-12-30', '20:05'), '2026-12-30T20');
  assert.equal(slot('2026-12-30', '23:00'), null);
  assert.equal(slot('2026-12-31', '02:00'), null);
  assert.equal(db.reminderSlot(lagos('2026-12-30', '11:00'), null), null);
  assert.equal(db.reminderSlot(lagos('2026-12-30', '11:00'), 0), null);
});

test('online quest reminder words: what is left today and the days done', () => {
  const base = { rewardAmountNgn: 3000, rewardKind: 'FEE_CREDIT', targetSeconds: 6 * 3600, requiredDays: 7 };
  assert.deepEqual(job.questReminderMessage({ ...base, onlineTodaySeconds: 0, daysQualified: 2 }),
    { title: 'Earn ₦3,000 fee credit', body: 'Go online for 6h today. 2 of 7 days done.' });
  assert.deepEqual(job.questReminderMessage({ ...base, onlineTodaySeconds: 2 * 3600 - 600, daysQualified: 0 }),
    { title: 'Earn ₦3,000 fee credit', body: '4h 10m more online today. 0 of 7 days done.' });
  assert.equal(job.questReminderMessage({ ...base, onlineTodaySeconds: 6 * 3600 - 30, daysQualified: 6 }).body, '1m more online today. 6 of 7 days done.');
  assert.equal(job.questReminderMessage({ ...base, rewardKind: 'WALLET', onlineTodaySeconds: 0, daysQualified: 0 }).title, 'Earn ₦3,000');
});

test('online quest preset: the numbers Timi set', () => {
  const p = db.ONLINE_QUEST_CAMPAIGN;
  assert.equal(p.requiredHours, 6);
  assert.equal(p.requiredDays, 7);
  assert.equal(p.windowDays, 14);
  assert.equal(p.rewardAmountNgn, 3000);
  assert.equal(p.rewardKind, 'FEE_CREDIT');
  assert.equal(p.popupEveryOpen, true);
  assert.equal(p.reminderEveryHours, 3);
  assert.equal(db.GEN_Z_FEST_CAMPAIGN.rewardKind, 'WALLET');
  assert.equal(db.GEN_Z_FEST_CAMPAIGN.popupEveryOpen, false);
  assert.equal(db.GEN_Z_FEST_CAMPAIGN.reminderEveryHours, null);
});

test('crossover night preset: approved/verified drivers, Crossover copy and quest terms', () => {
  const p = db.CROSSOVER_NIGHT_CAMPAIGN;
  assert.equal(p.slug, 'crossover-night');
  assert.equal(p.pushTitle, 'Earn a ₦3,000 Bonus! 🎉');
  assert.equal(
    p.pushBody,
    'Crossover Night ride requests are pouring in across Lagos! Stay online 6 hours daily for 7 days and earn ₦3,000. Don\'t miss out!',
  );
  assert.equal(p.inAppTitle, p.pushTitle);
  assert.equal(p.inAppBody, p.pushBody);
  assert.equal(p.audience.type, 'APPROVED_DRIVERS');
  assert.equal(p.requiredHours, 6);
  assert.equal(p.requiredDays, 7);
  assert.equal(p.windowDays, 14);
  assert.equal(p.rewardAmountNgn, 3000);
  assert.equal(p.rewardKind, 'FEE_CREDIT');
  assert.equal(p.popupEveryOpen, true);
  assert.equal(p.reminderEveryHours, 3);
  assert.equal(db.CAMPAIGN_PRESETS['crossover-night'], p);
  assert.ok(('Wheelers: ' + p.smsBody).length <= 160, 'SMS must stay one text');
});

test('admin campaigns switch: owners and ticked staff only; support stays out', () => {
  assert.equal(access.switchFor('GET', '/admin/campaigns'), 'campaigns');
  assert.equal(access.switchFor('POST', '/admin/campaigns'), 'campaigns');
  assert.equal(access.switchFor('POST', `/admin/campaigns/${randomUUID()}/launch`), 'campaigns');
  assert.equal(access.switchFor('GET', `/admin/campaigns/${randomUUID()}/drivers`), 'campaigns');
  assert.equal(access.effectiveAccess('OWNER', null).campaigns, true);
  assert.equal(access.effectiveAccess('STAFF', null).campaigns, false);
  assert.equal(access.effectiveAccess('STAFF', { campaigns: true }).campaigns, true);
  assert.equal(access.effectiveAccess('SUPPORT', null).campaigns, false);
  assert.equal(access.effectiveAccess('SUPPORT', { campaigns: true }).campaigns, true);
  assert.ok(access.cleanAccess({ campaigns: true }).campaigns === true);
});

test('admin campaign routes: auth, validation, explicit launch and duplicate-launch 409', async () => {
  const warnings = [];
  const oldWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  const original = { ...db.campaignClient };
  const originalRecord = db.adminActivityClient.record;
  db.adminActivityClient.record = async () => {};
  const campaignId = randomUUID();
  const launchedAt = { value: null };
  let launchCalls = 0;
  db.campaignClient.list = async () => [];
  db.campaignClient.launch = async () => {
    launchCalls += 1;
    if (launchedAt.value) return { ok: false, reason: 'ALREADY_LAUNCHED' };
    launchedAt.value = new Date();
    return { ok: true, recipientCount: 2, launchStatus: 'QUEUED' };
  };
  db.campaignClient.setStatus = async (id, status) => ({ id, status, slug: 'gen-z-fest', rewardAmountNgn: 3000 });
  db.campaignClient.update = async (id, input) => ({ id, slug: 'gen-z-fest', rewardAmountNgn: 3000, ...input });
  db.campaignClient.findBySlug = async (slug) => ({ id: 'c1', slug, status: 'ACTIVE' });

  const DEPLOY = { adminApiKey: 'test-admin-key', jwtSecret: 'test-secret-that-is-at-least-32-characters-long' };
  const server = http.createServer((req, res) => {
    void handleAdminCampaignRoute(req, res, DEPLOY, new URL(req.url, 'http://x')).then((handled) => {
      if (!handled) { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, key = 'test-admin-key') => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(key ? { 'x-admin-key': key } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  try {
    // No credentials -> 401.
    assert.equal((await call('GET', '/admin/campaigns', undefined, null)).status, 401);
    // GET list with the bootstrap key (role OWNER, no DB read needed).
    assert.equal((await call('GET', '/admin/campaigns')).status, 200);
    // Invalid dates/reward/SMS length -> 400.
    assert.equal((await call('PATCH', `/admin/campaigns/${campaignId}`, { startsAt: '2026-12-28', endsAt: '2026-12-27' })).status, 400);
    assert.equal((await call('PATCH', `/admin/campaigns/${campaignId}`, { rewardAmountNgn: 0 })).status, 400);
    assert.equal((await call('PATCH', `/admin/campaigns/${campaignId}`, { smsBody: 'x'.repeat(161) })).status, 400);
    assert.equal((await call('PATCH', `/admin/campaigns/${campaignId}`, { requiredHours: 25 })).status, 400);
    // Launch without confirmation -> 400; with confirmation -> 200 once, then 409.
    assert.equal((await call('POST', `/admin/campaigns/${campaignId}/launch`, {})).status, 400);
    const first = await call('POST', `/admin/campaigns/${campaignId}/launch`, { confirm: true });
    assert.equal(first.status, 200);
    assert.equal(first.body.recipientCount, 2);
    const second = await call('POST', `/admin/campaigns/${campaignId}/launch`, { confirm: true });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'ALREADY_LAUNCHED');
    assert.equal(launchCalls, 2);
    // Activate/deactivate.
    const deactivated = await call('POST', `/admin/campaigns/${campaignId}/deactivate`);
    assert.equal(deactivated.status, 200);
    assert.equal(deactivated.body.campaign.status, 'PAUSED');
  } finally {
    server.close();
    Object.assign(db.campaignClient, original);
    db.adminActivityClient.record = originalRecord;
    await new Promise((resolve) => setTimeout(resolve, 10));
    console.warn = oldWarn;
  }
});

test('server campaign CLI exists and refuses to launch without --confirm', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const root = join(__dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.campaign, 'node scripts/run-with-env.cjs node scripts/campaign.mjs');
  const script = readFileSync(join(root, 'scripts/campaign.mjs'), 'utf8');
  assert.match(script, /flag\('--confirm'\)/);
  assert.match(script, /DRY RUN/);
  assert.match(script, /campaignClient\.launch\(campaign\.id, 'server-cli'\)/);
  assert.match(script, /ALREADY_LAUNCHED/);
  assert.match(script, /Nothing was sent/);
  assert.match(script, /campaignClient\.create\(\{ preset: preset\.slug \}\)/);
  assert.match(script, /CAMPAIGN_PRESETS\[ref \?\? 'gen-z-fest'\]/);
  const docs = readFileSync(join(root, 'docs/campaign.md'), 'utf8');
  assert.match(docs, /npm run campaign -- launch gen-z-fest --confirm/);
  assert.match(docs, /npm run db:migrate:deploy/);
  assert.match(docs, /npm run sms/);
});
