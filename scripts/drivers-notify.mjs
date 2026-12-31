#!/usr/bin/env node
/**
 * One SMS and one push to every approved driver (Timi, 31 Dec 2026: "tell them to come online, we have an event at
 * Harvesters Gbagada"). SMS through the driver SMS providers (as drivers:sms), push through Expo (as the
 * notification worker). Tapping the push opens the driver's Home (Go online) on apps that know `lifecycle` pushes;
 * older apps just open.
 * Run after `npm run build`.
 *
 *   npm run drivers:notify                     → how many get each, and the words (sends nothing)
 *   npm run drivers:notify -- --send           → send both
 *   npm run drivers:notify -- --send --only sms   (or --only push)
 *   --title "…" --body "…" --sms "…"            other words; in --sms, {name} is the driver's first name
 *
 * Every number texted and every driver pushed is written to ~/drivers-notify-<day>.txt: run it again after a stop
 * and those are skipped, so nobody gets two that day. Other words the same day: move that file away first.
 */
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { deliverOtp, smsChannels } = require('../apps/api-gateway/dist/otp/channels.js');
const { smsPhone, smsText } = require('../apps/api-gateway/dist/sms/driver-sms.js');
const { firstName } = require('../apps/api-gateway/dist/sms/driver-nudge.js');
const { sendPush } = require('../apps/notification-worker/dist/expo-push.js');

const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? String(args[at + 1] ?? '') : null; };
const SEND = args.includes('--send');
const ONLY = flag('--only');
if (ONLY !== null && ONLY !== 'sms' && ONLY !== 'push') { console.error('--only takes sms or push'); process.exit(1); }
const TITLE = flag('--title') ?? 'Event at Harvesters Gbagada today';
const BODY = flag('--body') ?? 'Lots of riders. Go online now to get trips.';
const SMS = flag('--sms') ?? 'Hi {name}, there is an event at Harvesters Gbagada today. Lots of riders. Open Wheelers and go online now.';
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run drivers:notify'); process.exit(1); }

const smsConfig = {
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  twilioFromNumber: process.env.TWILIO_FROM_NUMBER,
  termiiApiKey: process.env.TERMII_API_KEY,
  termiiSenderId: process.env.TERMII_SENDER_ID,
  termiiBaseUrl: process.env.TERMII_BASE_URL || undefined,
  termiiChannel: process.env.TERMII_CHANNEL || undefined,
  smsProvider: process.env.SMS_PROVIDER,
};
const expoToken = (() => { const t = process.env.EXPO_ACCESS_TOKEN?.trim(); return t && t !== 'dev' ? t : undefined; })();
const smsFor = (name) => smsText(SMS.replace('{name}', firstName(name) ?? 'there'));
const mask = (phone) => `${phone.slice(0, 7)}•••${phone.slice(-2)}`;
const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
const logFile = join(homedir(), `drivers-notify-${day}.txt`);
const done = new Set(existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { prisma } = require('@wheleers/db');
try {
  const drivers = await prisma.driver.findMany({
    where: { kycStatus: 'APPROVED' },
    select: {
      userId: true, verifiedPhone: true, legalName: true,
      user: { select: { phone: true, name: true, notificationDevices: { where: { enabled: true }, select: { expoPushToken: true, androidChannelId: true } } } },
    },
  });

  // One text per number, one push per driver account (to each of its phones).
  const texts = new Map();
  let noPhone = 0;
  for (const d of drivers) {
    const phone = smsPhone(d.verifiedPhone) ?? smsPhone(d.user?.phone);
    if (!phone) { noPhone += 1; continue; }
    if (!texts.has(phone)) texts.set(phone, smsFor(d.user?.name ?? d.legalName));
  }
  const pushes = drivers.filter((d) => (d.user?.notificationDevices ?? []).length > 0);
  const smsLeft = ONLY === 'push' ? [] : [...texts].filter(([phone]) => !done.has(`sms:${phone}`));
  const pushLeft = ONLY === 'sms' ? [] : pushes.filter((d) => !done.has(`push:${d.userId}`));

  console.log(`${drivers.length} approved drivers.`);
  console.log(`SMS:  ${texts.size} numbers (${noPhone} with no usable number), ${smsLeft.length} still to send today.`);
  console.log(`  e.g. ${[...texts.values()][0] ?? smsFor(null)}`);
  console.log(`Push: ${pushes.length} with the app's notifications on, ${pushLeft.length} still to send today.`);
  console.log(`  ${TITLE}\n  ${BODY}\n`);
  if (!SEND) {
    console.log(`Nothing sent. To send: npm run drivers:notify -- --send${ONLY ? ` --only ${ONLY}` : ''}`);
    process.exit(0);
  }
  if (smsLeft.length && !(smsConfig.termiiApiKey && smsConfig.termiiSenderId) && !(smsConfig.twilioAccountSid && smsConfig.twilioAuthToken)) {
    console.error('No SMS provider is set up in .env (Termii or Twilio). Nothing sent.');
    process.exit(1);
  }

  let pushed = 0;
  const pushFailed = [];
  const receipts = [];
  const pushDeps = {
    fetch,
    accessToken: expoToken,
    markDelivered: (token) => prisma.notificationDevice.updateMany({ where: { expoPushToken: token }, data: { lastDeliveredAt: new Date() } }),
    disable: (token) => prisma.notificationDevice.updateMany({ where: { expoPushToken: token }, data: { enabled: false } }),
    log: () => {},
    warn: (message) => console.warn(`  ${message}`),
    later: (fn, ms) => { receipts.push(sleep(ms).then(fn)); },
  };
  for (const d of pushLeft) {
    try {
      await sendPush(pushDeps, d.userId, d.user.notificationDevices, {
        title: TITLE, body: BODY, priority: 'high', data: { type: 'lifecycle', open: 'driver_home' },
      });
      appendFileSync(logFile, `push:${d.userId}\n`);
      pushed += 1;
    } catch (error) {
      pushFailed.push(d.userId);
      console.warn(`  push not sent to ${d.userId}: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
    }
    await sleep(50);
  }
  if (pushLeft.length) console.log(`Push sent to ${pushed}. Failed ${pushFailed.length}.`);

  let texted = 0;
  const smsFailed = [];
  for (const [phone, text] of smsLeft) {
    try {
      await deliverOtp(smsConfig, { phone, code: '', body: text, order: smsChannels(smsConfig) });
      appendFileSync(logFile, `sms:${phone}\n`);
      texted += 1;
      if (texted % 25 === 0) console.log(`  ${texted} of ${smsLeft.length} texts sent…`);
    } catch (error) {
      smsFailed.push(phone);
      console.warn(`  SMS not sent to ${mask(phone)}: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
    }
    await sleep(300);
  }
  if (smsLeft.length) console.log(`SMS sent to ${texted}. Failed ${smsFailed.length}.`);

  if (receipts.length) {
    console.log('Reading push receipts (phones Expo could not reach are listed above/below)…');
    await Promise.allSettled(receipts);
  }
  if (pushFailed.length || smsFailed.length) console.log('Run the same command again to try the failed ones once more.');
} finally {
  await prisma.$disconnect();
}
