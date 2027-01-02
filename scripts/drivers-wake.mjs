#!/usr/bin/env node
/**
 * Wake one driver now (Timi, 2 Jan 2027: "can we wake him from the server?"). The same silent push the wake job
 * sends every 15 minutes, sent at once, then watched for 90 s: did the phone come online by itself?
 * On app 1.0.10 (wakeable) the silent push runs the app in the background and it goes online. --visible sends the
 * "Tap to go online" push instead (any app version; the driver has to tap it).
 * The wake is recorded like the job's, so the job's spacing and "answered" counting include it.
 * Run after `npm run build`.
 *
 *   npm run drivers:wake -- +2348027461575        (a phone, or part of a name: -- kingsley)
 *   npm run drivers:wake -- kingsley --visible
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sendPush } = require('../apps/notification-worker/dist/expo-push.js');
const { NUDGE_PUSH, inWakeHours, wakeHours } = require('../apps/api-gateway/dist/drivers/auto-online-job.js');
const { autoOnlineMode } = require('../apps/api-gateway/dist/drivers/auto-online-mode.js');
const { prisma } = require('@wheleers/db');

const args = process.argv.slice(2);
const visible = args.includes('--visible');
const who = args.find((a) => !a.startsWith('--'));
if (!who) { console.error('Say who: npm run drivers:wake -- +234… (or part of a name)'); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run drivers:wake'); process.exit(1); }

const digits = who.replace(/\D/g, '');
const phoneWhere = digits.length >= 10 ? { phone: { endsWith: digits.slice(-10) } } : null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const drivers = await prisma.driver.findMany({
    where: { user: phoneWhere ?? { name: { contains: who, mode: 'insensitive' } } },
    select: {
      id: true, userId: true, status: true, kycStatus: true, autoOnlineAt: true, autoOnlineOffByDriverAt: true,
      autoOnlinePausedUntil: true, autoOnlineReadiness: true,
      user: { select: { name: true, phone: true, notificationDevices: { where: { enabled: true }, select: { expoPushToken: true, androidChannelId: true } } } },
    },
  });
  if (drivers.length === 0) { console.log(`No driver matches "${who}".`); process.exit(0); }
  if (drivers.length > 1) {
    console.log(`${drivers.length} drivers match "${who}". Use their phone:`);
    for (const d of drivers) console.log(`  ${d.user?.name}  ${d.user?.phone}  ${d.status}`);
    process.exit(0);
  }
  const d = drivers[0];
  const r = d.autoOnlineReadiness ?? {};
  console.log(`${d.user?.name} ${d.user?.phone} · now ${d.status} · ${r.platform ?? 'no report'} ${r.brand ?? ''} app ${r.appVersion ?? '?'} · wakeable ${r.backgroundCapable === true ? 'yes' : 'no'}`);

  // What would make the phone refuse to go online even when it wakes (the app checks the same).
  const blocks = [];
  if (d.kycStatus !== 'APPROVED') blocks.push('not approved');
  // --visible is a push he taps: going online is then his own tap, so Always online need not be on.
  if (!visible) {
    if (!d.autoOnlineAt) blocks.push('Always online is off on his account (--visible still works: he taps it)');
    if (d.autoOnlineOffByDriverAt) blocks.push('marked tapped off (npm run drivers:auto-online-reset -- --apply)');
    if (d.autoOnlinePausedUntil && d.autoOnlinePausedUntil > new Date()) blocks.push(`paused until ${d.autoOnlinePausedUntil.toISOString()}`);
    if (autoOnlineMode() !== 'on') blocks.push(`AUTO_ONLINE is ${autoOnlineMode()}`);
  }
  if (!visible && !inWakeHours(new Date(), wakeHours())) blocks.push('outside AUTO_ONLINE_HOURS (the phone will not go online)');
  if (!visible && r.backgroundCapable !== true) blocks.push('phone cannot be woken (app before 1.0.10): use --visible');
  if (r.platform === 'android' && r.batteryUnrestricted !== true) console.log('Note: battery is not Unrestricted on this phone; Xiaomi/Tecno/Infinix may drop the wake.');
  const devices = d.user?.notificationDevices ?? [];
  if (devices.length === 0) blocks.push('no push token (he must open the app once with notifications allowed)');
  if (d.status !== 'OFFLINE') { console.log(`Already ${d.status}. Nothing sent.`); process.exit(0); }
  if (blocks.length) {
    console.log('Not sent:');
    for (const b of blocks) console.log(`  - ${b}`);
    process.exit(0);
  }

  const kind = visible ? 'visible' : 'silent';
  await prisma.driverWake.create({
    data: { driverId: d.id, userId: d.userId, kind, platform: r.platform ?? null, brand: r.brand ?? null, osVersion: r.osVersion ?? null, appVersion: r.appVersion ?? null },
  });
  const expoToken = (() => { const t = process.env.EXPO_ACCESS_TOKEN?.trim(); return t && t !== 'dev' ? t : undefined; })();
  const sent = await sendPush({
    fetch,
    accessToken: expoToken,
    markDelivered: (token) => prisma.notificationDevice.updateMany({ where: { expoPushToken: token }, data: { lastDeliveredAt: new Date() } }),
    disable: (token) => prisma.notificationDevice.updateMany({ where: { expoPushToken: token }, data: { enabled: false } }),
    log: () => {},
    warn: (message) => console.warn(`  ${message}`),
    // Receipts come back after 15 s, inside the 90 s watch: a dead token or a refused push is printed then.
    later: (fn, ms) => { setTimeout(() => void fn(), ms).unref(); },
  }, d.userId, devices, visible
    ? { title: NUDGE_PUSH.title, body: NUDGE_PUSH.body, priority: 'high', data: { type: 'auto_online', open: 'driver_home' } }
    : { title: '', body: '', priority: 'high', silent: true, data: { type: 'auto_online' } });
  console.log(`${visible ? 'Tap-to-go-online push' : 'Silent wake'} sent to ${sent} phone(s). Watching for 90 s…`);

  const started = Date.now();
  while (Date.now() - started < 90_000) {
    await sleep(5_000);
    const now = await prisma.driver.findUnique({ where: { id: d.id }, select: { status: true } });
    if (now?.status !== 'OFFLINE') {
      console.log(`Came online after ${Math.round((Date.now() - started) / 1000)} s (${now.status}).`);
      process.exit(0);
    }
  }
  console.log(visible
    ? 'Not online after 90 s: he has not tapped it yet.'
    : 'Not online after 90 s: the phone did not answer. On Android: Battery saver → No restrictions, Autostart on. On iPhone: swiped-away apps often miss silent pushes.');
} finally {
  await prisma.$disconnect();
}
