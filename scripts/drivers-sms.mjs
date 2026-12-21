#!/usr/bin/env node
/**
 * One text to every driver (Timi, 21 Dec 2026), through the same SMS providers as the driver texts
 * (Termii's DND route first when SMS_PROVIDER=termii, Twilio behind it). Run after `npm run build`.
 *
 *   npm run drivers:sms                       → who would get it and the text (sends nothing)
 *   npm run drivers:sms -- --send             → send it
 *   npm run drivers:sms -- --text "…"         → another text (with --send to send it)
 *
 * One text per number (the number the driver proved first, else the one on the account). Every number
 * sent to is written to ~/drivers-sms-<day>.txt: run it again after a stop and those are skipped, so
 * nobody gets it twice that day.
 */
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { deliverOtp, smsChannels } = require('../apps/api-gateway/dist/otp/channels.js');
const { smsPhone, smsText } = require('../apps/api-gateway/dist/sms/driver-sms.js');

const DEFAULT_TEXT = 'Please update the app, then send your vehicle registration in Settings > Your papers. Roadworthiness must be issued within the last 6 months.';

const args = process.argv.slice(2);
const SEND = args.includes('--send');
const textAt = args.indexOf('--text');
const body = textAt >= 0 ? String(args[textAt + 1] ?? '').trim() : DEFAULT_TEXT;
if (!body) { console.error('--text needs the words after it.'); process.exit(1); }
const text = smsText(body);
if (text.length > 160 || text.endsWith('...')) { console.error(`Too long for one text (${`Wheelers: ${body}`.length} of 160). Make it shorter.`); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run drivers:sms'); process.exit(1); }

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
const mask = (phone) => `${phone.slice(0, 7)}•••${phone.slice(-2)}`;
const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
const logFile = join(homedir(), `drivers-sms-${day}.txt`);
const alreadySent = new Set(existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);

const { prisma } = require('@wheleers/db');
try {
  const drivers = await prisma.driver.findMany({ select: { kycStatus: true, verifiedPhone: true, user: { select: { phone: true } } } });
  const byPhone = new Map();
  let noPhone = 0;
  for (const d of drivers) {
    const phone = smsPhone(d.verifiedPhone) ?? smsPhone(d.user?.phone);
    if (!phone) { noPhone += 1; continue; }
    if (!byPhone.has(phone)) byPhone.set(phone, d.kycStatus);
  }
  const counts = {};
  for (const status of byPhone.values()) counts[status] = (counts[status] ?? 0) + 1;
  const toSend = [...byPhone.keys()].filter((p) => !alreadySent.has(p));

  console.log(`Text (${text.length} of 160):\n  ${text}\n`);
  console.log(`${drivers.length} drivers; ${byPhone.size} numbers (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}); ${noPhone} with no usable number.`);
  if (alreadySent.size) console.log(`${byPhone.size - toSend.length} already sent today (${logFile}); ${toSend.length} left.`);
  if (!SEND) {
    console.log(`\nNothing sent. To send to ${toSend.length}: npm run drivers:sms -- --send${textAt >= 0 ? ' --text "…"' : ''}`);
    process.exit(0);
  }
  if (!(config.termiiApiKey && config.termiiSenderId) && !(config.twilioAccountSid && config.twilioAuthToken)) {
    console.error('No SMS provider is set up in .env (Termii or Twilio). Nothing sent.');
    process.exit(1);
  }

  let sent = 0;
  const failed = [];
  for (const phone of toSend) {
    try {
      await deliverOtp(config, { phone, code: '', body: text, order: smsChannels(config) });
      appendFileSync(logFile, `${phone}\n`);
      sent += 1;
      if (sent % 25 === 0) console.log(`  ${sent} of ${toSend.length} sent…`);
    } catch (error) {
      failed.push(phone);
      console.warn(`  not sent to ${mask(phone)}: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  console.log(`\nSent ${sent}. Failed ${failed.length}.${failed.length ? ' Run the same command again to try those once more.' : ''}`);
} finally {
  await prisma.$disconnect();
}
