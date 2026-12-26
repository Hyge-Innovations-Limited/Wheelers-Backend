// Referral codes Wheelers owns (Timi, 26 Dec 2026: GENZFEST, in the QR codes of the poster; "nothing for them, bot
// stays quiet ... our laws don't apply to that code"). Wheelers mints as many as it wants; one works where a friend's
// code does (the WhatsApp link, the app link, typed) under the same rules, the person is counted under the Wheelers
// platform account, nobody earns anything, and the bot says nothing about the code. Real Postgres, built tree, the
// bot through its real webhook route.
//
//   npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/campaign-codes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { prisma, referralClient, campaignCodeClient } = require('@wheleers/db');
const { handleMetaWhatsappWebhookRoute } = require('../apps/api-gateway/dist/http/whatsapp.route.js');
const { rewardNotice } = require('../apps/api-gateway/dist/referrals/rewards.js');
const { referralWhatsappLink } = require('../apps/api-gateway/dist/whatsapp/referral.js');
const { joinCodeOf } = require('../apps/api-gateway/dist/referrals/join-page.js');

const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
const made = { users: [], rides: [], drivers: [], codes: [], phones: [] };
const realFetch = global.fetch;
const realConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };
const realEnv = { rewards: process.env.REFERRAL_REWARDS, form: process.env.WHATSAPP_WELCOME_FORM };

test.beforeEach(() => {
  process.env.REFERRAL_REWARDS = 'on';
  // The consent question as text (the Welcome form needs a published form id).
  process.env.WHATSAPP_WELCOME_FORM = 'off';
  if (!process.env.LOUD) console.log = console.info = console.warn = console.error = () => {};
});
test.afterEach(() => {
  Object.assign(console, realConsole);
  global.fetch = realFetch;
});
test.after(async () => {
  for (const [key, value] of [['REFERRAL_REWARDS', realEnv.rewards], ['WHATSAPP_WELCOME_FORM', realEnv.form]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const chatUsers = await prisma.user.findMany({ where: { OR: made.phones.map((p) => ({ phone: { contains: p.slice(-10) } })) }, select: { id: true } });
  const users = [...made.users, ...chatUsers.map((u) => u.id)];
  await prisma.referralCashback.deleteMany({ where: { OR: [{ userId: { in: users } }, { sourceReferral: { referredUserId: { in: users } } }] } });
  await prisma.referralReward.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.referral.deleteMany({ where: { OR: [{ referrerId: { in: users } }, { referredUserId: { in: users } }] } });
  await prisma.ride.deleteMany({ where: { id: { in: made.rides } } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.referralCode.deleteMany({ where: { userId: { in: users } } });
  await prisma.campaignCode.deleteMany({ where: { code: { in: made.codes } } });
  // The people made here by hand; the ones the chat made stay, as in the other chat tests.
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const newCode = (prefix = 'GZ') => `${prefix}${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
/** A code Wheelers minted for this test. */
async function minted(label) {
  const code = newCode();
  made.codes.push(code);
  await campaignCodeClient.mint(code, label);
  return code;
}
async function person(role = 'RIDER') {
  const id = randomUUID();
  await prisma.user.create({ data: { id, privyDid: `test:campaign:${id}`, role, name: `Ada ${role}` } });
  made.users.push(id);
  return id;
}
async function driver() {
  const userId = await person('DRIVER');
  const d = await prisma.driver.create({ data: { userId, kycStatus: 'APPROVED', status: 'ONLINE', vehicleModel: 'Corolla', vehiclePlate: 'KJA1' } });
  made.drivers.push(d.id);
  return { id: d.id, userId };
}
/** A cash ride that has ended (a cash ride counts as a first ride once it has ended). */
async function endedRide(riderId, driverId) {
  const r = await prisma.ride.create({
    data: {
      riderId, driverId, status: 'COMPLETED', paymentMethod: 'CASH', channel: 'WHATSAPP',
      pickupLat: 6.5, pickupLng: 3.38, pickupAddress: 'Yaba', destLat: 6.45, destLng: 3.43, destAddress: 'Ikoyi',
      fareEstimateNgn: 5000, riderOfferNgn: 5000, agreedFareNgn: 5000, fareFinalNgn: 5000, completedAt: new Date(),
    },
  });
  made.rides.push(r.id);
  return r;
}
const platformMoney = async () => {
  const wallet = await prisma.wallet.findUnique({ where: { userId: PLATFORM_USER_ID } });
  return {
    balance: Number(wallet?.balanceNgn ?? 0),
    lines: wallet ? await prisma.transaction.count({ where: { walletId: wallet.id } }) : 0,
    credit: await prisma.referralCashback.count({ where: { userId: PLATFORM_USER_ID } }),
  };
};

// ── minting ──────────────────────────────────────────────────────────────

test('Wheelers mints a code: tidied, 4 to 12 letters or numbers, as many as it wants, and minting one twice changes nothing', async () => {
  const wanted = newCode();
  made.codes.push(wanted);
  const first = await campaignCodeClient.mint(` ${wanted.toLowerCase().slice(0, 4)}-${wanted.toLowerCase().slice(4)} `, 'Gen Z Fest poster');
  assert.deepEqual(first, { code: wanted, label: 'Gen Z Fest poster', active: true, created: true });
  const again = await campaignCodeClient.mint(wanted, 'another note');
  assert.deepEqual(again, { code: wanted, label: 'Gen Z Fest poster', active: true, created: false }, 'the first note is kept');
  assert.equal(await prisma.campaignCode.count({ where: { code: wanted } }), 1);

  const second = await minted();
  assert.notEqual(second, wanted, 'a second code beside the first: Wheelers is not held to one');
  assert.equal(await campaignCodeClient.isOne(second.toLowerCase()), true);
  assert.equal(await campaignCodeClient.isOne('NOTACODE1'), false);

  await assert.rejects(() => campaignCodeClient.mint('ABC'), /4 to 12 letters or numbers/);
  await assert.rejects(() => campaignCodeClient.mint('ABCDEFGHIJKLM'), /4 to 12 letters or numbers/);
  assert.equal('GENZFEST'.length, 8);
  assert.equal(joinCodeOf('genzfest'), 'GENZFEST', 'the app link reads it');
  assert.equal(referralWhatsappLink('genzfest', '2348141979106'), 'https://wa.me/2348141979106?text=REF-GENZFEST', 'the WhatsApp QR link');
});

test("a person's code cannot be minted, and nobody can take a code Wheelers owns (on or off)", async () => {
  const someone = await person();
  const theirs = newCode('PX');
  await referralClient.setCustomCode(someone, theirs);
  await assert.rejects(() => campaignCodeClient.mint(theirs), /already a person's referral code/);
  assert.equal(await prisma.campaignCode.count({ where: { code: theirs } }), 0);

  const ours = await minted();
  const other = await person();
  await assert.rejects(() => referralClient.setCustomCode(other, ours.toLowerCase()), /That code is taken/);
  await campaignCodeClient.setActive(ours, false);
  await assert.rejects(() => referralClient.setCustomCode(other, ours), /That code is taken/, 'still Wheelers\' when switched off');
  assert.equal(await prisma.referralCode.count({ where: { userId: other } }), 0);
});

// ── the same rules as a friend's code, counted under Wheelers ────────────

test('someone new joins with it: a referral of the Wheelers account, with the code; once per person', async () => {
  const code = await minted();
  const newcomer = await person();
  const { referral } = await referralClient.applyCode({ referredUserId: newcomer, code: code.toLowerCase() });
  assert.equal(referral.referrerId, PLATFORM_USER_ID);
  assert.equal(referral.code, code);
  assert.equal(referral.status, 'PENDING');
  assert.ok(await prisma.user.findUnique({ where: { id: PLATFORM_USER_ID } }), 'the Wheelers account exists');

  await assert.rejects(() => referralClient.applyCode({ referredUserId: newcomer, code }), /already been applied/);
  const friend = await person();
  const friendsCode = newCode('FR');
  await referralClient.setCustomCode(friend, friendsCode);
  await assert.rejects(() => referralClient.applyCode({ referredUserId: newcomer, code: friendsCode }), /already been applied/, 'one code per person');

  const invited = await person();
  await referralClient.applyCode({ referredUserId: invited, code: friendsCode });
  await assert.rejects(() => referralClient.applyCode({ referredUserId: invited, code }), /already been applied/, "a friend's code first: ours is not added on top");
});

test('only before their first ride, and not while the code is switched off', async () => {
  const code = await minted();
  const old = await person();
  const d = await driver();
  await endedRide(old, d.id);
  await assert.rejects(() => referralClient.applyCode({ referredUserId: old, code }), /before your first ride/);
  await assert.rejects(() => referralClient.applyCode({ referredUserId: d.userId, code }), /before your first ride/, 'a driver who has driven, too');

  const newcomer = await person();
  assert.equal(await campaignCodeClient.setActive(code, false), true);
  await assert.rejects(() => referralClient.applyCode({ referredUserId: newcomer, code }), /not found/);
  assert.equal(await campaignCodeClient.setActive(code, true), true);
  await referralClient.applyCode({ referredUserId: newcomer, code });
  assert.equal(await campaignCodeClient.setActive('NOSUCHCODE1', false), false);
});

// ── nobody earns anything ────────────────────────────────────────────────

test('their first ride ends, rewards on: counted as rode, nothing given to anyone, no money moves', async () => {
  const code = await minted();
  const newcomer = await person();
  const { referral } = await referralClient.applyCode({ referredUserId: newcomer, code });
  const d = await driver();
  const before = await platformMoney();
  const r = await endedRide(newcomer, d.id);

  const granted = await referralClient.rewardForRide(r.id);
  assert.equal(granted.length, 1);
  assert.equal(granted[0].kind, 'NONE');
  assert.equal(granted[0].amountNgn, 0);
  assert.equal(rewardNotice(granted[0]), null, 'nobody is told anything');
  assert.equal((await referralClient.rewardForRide(r.id)).length, 0, 'once');

  const row = await prisma.referral.findUniqueOrThrow({ where: { id: referral.id }, include: { reward: true } });
  assert.equal(row.status, 'QUALIFIED_RIDE');
  assert.equal(row.firstRideId, r.id);
  assert.equal(row.reward.kind, 'NONE');
  assert.equal(Number(row.reward.amountNgn), 0);
  assert.equal(await prisma.referralCashback.count({ where: { sourceReferralId: referral.id } }), 0, 'no credit for this referral');
  assert.equal(await prisma.referralCashback.count({ where: { userId: newcomer } }), 0, 'nothing for the person who joined');
  assert.deepEqual(await platformMoney(), before, 'the Wheelers account: no credit, no wallet line');
});

test("the control: a friend's code on the same kind of ride still earns the friend ₦500 ride credit", async () => {
  const friend = await person();
  const friendsCode = newCode('FR');
  await referralClient.setCustomCode(friend, friendsCode);
  const newcomer = await person();
  await referralClient.applyCode({ referredUserId: newcomer, code: friendsCode });
  const d = await driver();
  const r = await endedRide(newcomer, d.id);
  const granted = await referralClient.rewardForRide(r.id);
  assert.equal(granted[0].kind, 'RIDE_CREDIT');
  assert.equal(granted[0].amountNgn, 500);
});

test('a new driver who joined with it: first trip counted, no ₦500 cash to anyone', async () => {
  const code = await minted();
  const d = await driver();
  const { referral } = await referralClient.applyCode({ referredUserId: d.userId, code });
  const someRider = await person();
  const before = await platformMoney();
  const r = await endedRide(someRider, d.id);
  const granted = await referralClient.rewardForRide(r.id);
  assert.deepEqual(granted.map((g) => [g.role, g.kind, g.amountNgn]), [['DRIVER', 'NONE', 0]]);
  assert.equal((await prisma.referral.findUniqueOrThrow({ where: { id: referral.id } })).status, 'QUALIFIED_RIDE');
  assert.deepEqual(await platformMoney(), before);
});

test('rewards switched off: the person is still counted as rode, and no reward row is written', async () => {
  process.env.REFERRAL_REWARDS = 'off';
  const code = await minted();
  const newcomer = await person();
  const { referral } = await referralClient.applyCode({ referredUserId: newcomer, code });
  const d = await driver();
  const r = await endedRide(newcomer, d.id);
  assert.equal((await referralClient.rewardForRide(r.id)).length, 0);
  const row = await prisma.referral.findUniqueOrThrow({ where: { id: referral.id }, include: { reward: true } });
  assert.equal(row.status, 'QUALIFIED_RIDE');
  assert.equal(row.reward, null);
});

test('the list: each code with how many joined and how many of them rode', async () => {
  const code = await minted('Gen Z Fest poster');
  const quiet = await minted();
  const [a, b, c] = [await person(), await person(), await person()];
  for (const who of [a, b, c]) await referralClient.applyCode({ referredUserId: who, code });
  const d = await driver();
  await referralClient.rewardForRide((await endedRide(a, d.id)).id);

  const list = await campaignCodeClient.list();
  const mine = list.find((row) => row.code === code);
  assert.equal(mine.label, 'Gen Z Fest poster');
  assert.equal(mine.active, true);
  assert.equal(mine.joined, 3);
  assert.equal(mine.rode, 1);
  assert.ok(mine.lastJoinedAt instanceof Date);
  const other = list.find((row) => row.code === quiet);
  assert.deepEqual([other.joined, other.rode, other.lastJoinedAt], [0, 0, null]);
});

// ── the bot stays quiet ──────────────────────────────────────────────────

function memoryRedis() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); },
    async del(k) { store.delete(k); },
    async setIfNotExists(k, v) { if (store.has(k)) return false; store.set(k, v); return true; },
    async send() { return null; },
  };
}
function world() {
  const sent = [];
  global.fetch = async (url, init) => {
    const href = String(url);
    if (!href.includes('graph.facebook.com')) throw new Error(`unexpected fetch ${href}`);
    const body = JSON.parse(init.body);
    if (body.type === 'text' || body.type === 'interactive') sent.push(body);
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.${sent.length}` }] }), text: async () => '' };
  };
  return sent;
}
function makeDeps() {
  return {
    jwtSecret: 'test-secret-that-is-at-least-32-characters-long', redisClient: memoryRedis(), metaAccessToken: 'meta-token', metaPhoneNumberId: '1234567890',
    publisher: new Proxy({}, { get: () => async () => {} }),
    paymentsClient: { createCustomer: async () => ({ id: 'c' }), findCustomerByReference: async () => null, updateCustomer: async () => ({}), createVirtualAccount: async () => ({ id: 'v', bank_name: 'B', account_number: '1', account_name: 'T', currency: 'NGN', country: 'NG' }) },
  };
}
let n = 0;
function chatRider() {
  const phone = `23481${String(Date.now()).slice(-5)}${String(Math.floor(Math.random() * 900) + 100)}`;
  made.phones.push(phone);
  return { phone, name: 'Fest Rider' };
}
async function say(deps, who, text) {
  n += 1;
  const message = { id: `wamid.c.${Date.now()}.${n}`, from: who.phone, type: 'text', text: { body: text } };
  const payload = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { contacts: [{ profile: { name: who.name }, wa_id: who.phone }], messages: [message] } }] }] };
  const raw = Buffer.from(JSON.stringify(payload));
  await handleMetaWhatsappWebhookRoute({ method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield raw; } }, { statusCode: 0, setHeader() {}, writeHead() { return this; }, end() {} }, deps);
}
const find = (who) => prisma.user.findFirstOrThrow({ where: { phone: { contains: who.phone.slice(-10) } } });
/** Every word the rider was sent, whatever kind of message carried it. */
const words = (sent) => JSON.stringify(sent);
/** A message with what differs from one send to the next (nothing here) left in: compared whole. */
const shape = (sent) => sent.map((m) => JSON.stringify({ ...m, to: undefined }));
const referralOf = async (who) => prisma.referral.findUnique({ where: { referredUserId: (await find(who)).id } });

test('a new person scans the WhatsApp QR: counted, told nothing about the code, and met exactly as if they said Hi', async () => {
  const code = await minted();
  const scanned = chatRider();
  const deps = makeDeps();
  const sent = world();
  await say(deps, scanned, `REF-${code}`);

  const referral = await referralOf(scanned);
  assert.equal(referral?.referrerId, PLATFORM_USER_ID, 'counted under Wheelers');
  assert.equal(referral.code, code);
  assert.ok(sent.length > 0, 'they are answered');
  assert.ok(!/referral|code/i.test(words(sent)) && !words(sent).includes(code), `nothing about the code: ${words(sent)}`);

  // Someone else, new too, who just says Hi: the same messages.
  const plain = chatRider();
  const plainDeps = makeDeps();
  const plainSent = world();
  await say(plainDeps, plain, 'Hi');
  assert.deepEqual(shape(sent), shape(plainSent), 'the same first messages as a plain Hi');
  assert.equal(await referralOf(plain), null);

  // And on from there as anyone: they agree, and are greeted with the menu.
  const sentAfter = world();
  await say(deps, scanned, 'Continue');
  assert.equal((await find(scanned)).privacyConsent, 'AGREED');
  assert.match(words(sentAfter), /where are you headed/);
  assert.ok(!/referral/i.test(words(sentAfter)) && !words(sentAfter).includes(code), 'still nothing about the code after they agree');
  assert.equal(await prisma.referral.count({ where: { referredUserId: referral.referredUserId } }), 1, 'counted once');
});

test('a rider who has already ridden scans it: not counted, not told why, the same answer as Hi', async () => {
  const code = await minted();
  const who = chatRider();
  const deps = makeDeps();
  world();
  await say(deps, who, 'Hi');
  await say(deps, who, 'Continue');
  const user = await find(who);
  const d = await driver();
  await endedRide(user.id, d.id);

  const afterHi = world();
  await say(deps, who, 'Hi');
  const afterScan = world();
  await say(deps, who, `REF-${code}`);
  assert.equal(await referralOf(who), null, 'not counted: they had ridden');
  assert.ok(afterScan.length > 0);
  assert.ok(!/referral|first ride|code/i.test(words(afterScan)) && !words(afterScan).includes(code), `nothing about the code: ${words(afterScan)}`);
  assert.deepEqual(shape(afterScan), shape(afterHi), 'the same answer as Hi');

  // Scanned again, and typed the long way a referral link used to: the same quiet.
  const again = world();
  await say(deps, who, `Hi Wheelers. My referral code is ${code}`);
  assert.deepEqual(shape(again), shape(afterHi));
});

test("a code switched off is still met quietly; a friend's code and an unknown code are answered as before", async () => {
  const code = await minted();
  await campaignCodeClient.setActive(code, false);
  const who = chatRider();
  const deps = makeDeps();
  const sent = world();
  await say(deps, who, `REF-${code}`);
  assert.equal(await referralOf(who), null, 'off: not counted');
  assert.ok(!/referral|not found/i.test(words(sent)), `quiet: ${words(sent)}`);

  const friend = await person();
  const friendsCode = newCode('FR');
  await referralClient.setCustomCode(friend, friendsCode);
  const invited = chatRider();
  const invitedSent = world();
  await say(makeDeps(), invited, `REF-${friendsCode}`);
  assert.match(words(invitedSent), new RegExp(`Referral code \\*${friendsCode}\\* has been added to your account`));
  assert.equal((await referralOf(invited)).referrerId, friend);

  const lost = chatRider();
  const lostSent = world();
  await say(makeDeps(), lost, 'REF-NOSUCHCODE1');
  assert.match(words(lostSent), /That referral code was not found/);
});
