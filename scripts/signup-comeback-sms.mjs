#!/usr/bin/env node
/**
 * One text to the people the sign-in name bug turned away (Timi, 31 Dec 2026: "tell them to come back"). From
 * 30 Dec the server answered every new number's sign-in code with "Enter your full name to finish signing in."
 * and the app had no box for it (fixed in e5907261). This finds each number that hit it and has not signed in
 * since, and texts it once. Same SMS providers as sign-in codes (SMS_PROVIDER first, the other behind it).
 * Run after the fix is deployed (npm run build && npm run pm2:restart), or they will hit it again.
 *
 *   npm run signup:comeback              → the numbers and the text (sends nothing)
 *   npm run signup:comeback -- --send    → send it
 *
 * Every number sent to is written to ~/signup-comeback-sms.txt: running it again never texts anyone twice.
 */
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const SEND = process.argv.includes('--send');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run signup:comeback'); process.exit(1); }

const fixed = readFileSync(new URL('../apps/api-gateway/dist/http/phone-login.route.js', import.meta.url), 'utf8').includes('askName');
if (!fixed) {
  console.error('This build does not have the sign-in fix (e5907261). Pull, npm run build, npm run pm2:restart, then run this.');
  process.exit(1);
}

const { deliverOtp, smsChannels } = require('../apps/api-gateway/dist/otp/channels.js');
const { smsPhone } = require('../apps/api-gateway/dist/sms/driver-sms.js');
const { prisma } = require('@wheleers/db');

const TEXT = 'Wheelers: Sorry, signing up had a problem today. It is fixed now. Open the Wheelers app and sign in with your number again: wheelersng.com/download';

const config = {
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  twilioFromNumber: process.env.TWILIO_FROM_NUMBER,
  termiiApiKey: process.env.TERMII_API_KEY,
  termiiSenderId: process.env.TERMII_SENDER_ID,
  termiiBaseUrl: process.env.TERMII_BASE_URL || undefined,
  termiiChannel: process.env.TERMII_CHANNEL || undefined,
  smsProvider: process.env.SMS_PROVIDER,
};
const lagos = (at) => new Date(at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const logFile = join(homedir(), 'signup-comeback-sms.txt');
const alreadySent = new Set(existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);

try {
  // Each number turned away for a name, with its last try and its last sign-in that worked (any account on that number).
  const rows = await prisma.$queryRaw`
    WITH stuck AS (
      SELECT e.metadata->>'phone' AS phone, COUNT(*)::int AS tries, MAX(e."occurredAt") AS "lastTry"
      FROM "UserActivityEvent" e
      WHERE e."eventType" = 'request_failed'
        AND e.metadata->>'path' = '/auth/phone/login/verify-otp'
        AND e.metadata->>'message' ILIKE '%full name%'
        AND e."occurredAt" >= '2026-12-30'
        AND e.metadata->>'phone' IS NOT NULL
      GROUP BY 1
    )
    SELECT s.phone, s.tries, s."lastTry",
           (SELECT MAX(p."occurredAt") FROM "UserActivityEvent" p JOIN "User" u ON u.id = p."userId"
             WHERE p."eventType" = 'phone_login' AND RIGHT(u.phone, 10) = RIGHT(s.phone, 10)) AS "signedInAt"
    FROM stuck s
    ORDER BY s."lastTry" DESC`;

  const people = [];
  let since = 0;
  for (const r of rows) {
    const phone = smsPhone(r.phone);
    if (!phone) continue;
    if (r.signedInAt && new Date(r.signedInAt) > new Date(r.lastTry)) { since += 1; continue; }
    if (!people.some((p) => p.phone === phone)) people.push({ phone, tries: r.tries, lastTry: r.lastTry });
  }
  const toSend = people.filter((p) => !alreadySent.has(p.phone));

  console.log(`Turned away for a name since 30 Dec: ${rows.length} numbers; signed in since: ${since}; still out: ${people.length}.`);
  if (alreadySent.size) console.log(`Already texted: ${people.length - toSend.length} (${logFile}).`);
  console.table(toSend.map((p) => ({ number: p.phone, tries: p.tries, 'last try': lagos(p.lastTry) })));
  console.log(`\nThe text (${TEXT.length} characters):\n  ${TEXT}\n`);
  if (!SEND) {
    console.log(`Nothing sent. To send to ${toSend.length}: npm run signup:comeback -- --send`);
    process.exit(0);
  }
  if (!(config.termiiApiKey && config.termiiSenderId) && !(config.twilioAccountSid && config.twilioAuthToken)) {
    console.error('No SMS provider is set up in .env (Termii or Twilio). Nothing sent.');
    process.exit(1);
  }

  let sent = 0;
  const failed = [];
  for (const { phone } of toSend) {
    try {
      await deliverOtp(config, { phone, code: '', body: TEXT, order: smsChannels(config) });
      appendFileSync(logFile, `${phone}\n`);
      sent += 1;
    } catch (error) {
      failed.push(phone);
      console.warn(`  not sent to ${phone}: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  console.log(`\nSent ${sent}. Failed ${failed.length}.${failed.length ? ' Run the same command again to try those once more.' : ''}`);
} finally {
  await prisma.$disconnect();
}
