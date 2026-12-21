#!/usr/bin/env node
/**
 * One text to every driver, by where they stand (Timi, 21 Dec 2026: drivers never read the emails), with their
 * first name and the link that opens the app (wheelersng.com/download). The words: apps/api-gateway/src/sms/driver-nudge.ts.
 *   approved                       you have been approved, open the app and go online
 *   sent, being checked            we are checking, we will text you once approved
 *   sent back                      what needs a fix, open the app to send it again
 *   not started (just downloaded)  finish signing up, send your documents
 * Nothing about papers: the app tells drivers what is missing when they go online.
 * Same SMS providers as the driver texts (Termii's DND route first when SMS_PROVIDER=termii, Twilio behind it).
 * Run after `npm run build`.
 *
 *   npm run drivers:sms                          → how many in each group and a sample of each (sends nothing)
 *   npm run drivers:sms -- --send                → send them all
 *   npm run drivers:sms -- --only needs-fix      → one group only (with --send to send)
 *
 * One text per number (the number the driver proved first, else the one on the account). Every number sent to
 * is written to ~/drivers-sms-<day>.txt: run it again after a stop and those are skipped, so nobody gets two that day.
 */
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { deliverOtp, smsChannels } = require('../apps/api-gateway/dist/otp/channels.js');
const { smsPhone } = require('../apps/api-gateway/dist/sms/driver-sms.js');
const { nudgeGroup, nudgeText } = require('../apps/api-gateway/dist/sms/driver-nudge.js');

const GROUPS = ['approved', 'submitted', 'needs-fix', 'not-started'];
const args = process.argv.slice(2);
const SEND = args.includes('--send');
const onlyAt = args.indexOf('--only');
const ONLY = onlyAt >= 0 ? String(args[onlyAt + 1] ?? '') : null;
if (ONLY !== null && !GROUPS.includes(ONLY)) { console.error(`--only takes one of: ${GROUPS.join(', ')}`); process.exit(1); }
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
  const drivers = await prisma.driver.findMany({
    select: {
      id: true, kycStatus: true, verifiedPhone: true, legalName: true,
      user: { select: { phone: true, name: true } },
      kycSubmission: { select: { rejectedFields: true, fieldStatuses: true } },
    },
  });
  // One text per number: the driver furthest along keeps it (an approved account over a forgotten second one).
  const rank = { APPROVED: 0, SUBMITTED: 1, REJECTED: 2 };
  drivers.sort((x, y) => (rank[x.kycStatus] ?? 3) - (rank[y.kycStatus] ?? 3));
  const byPhone = new Map();
  let noPhone = 0;
  for (const d of drivers) {
    const phone = smsPhone(d.verifiedPhone) ?? smsPhone(d.user?.phone);
    if (!phone) { noPhone += 1; continue; }
    if (byPhone.has(phone)) continue;
    const who = {
      kycStatus: String(d.kycStatus),
      name: d.user?.name ?? d.legalName ?? null,
      rejectedFields: d.kycSubmission?.rejectedFields ?? [],
      fieldStatuses: d.kycSubmission?.fieldStatuses ?? null,
    };
    byPhone.set(phone, { group: nudgeGroup(who), text: nudgeText(who) });
  }
  const chosen = [...byPhone].filter(([, m]) => ONLY === null || m.group === ONLY);
  const toSend = chosen.filter(([p]) => !alreadySent.has(p));

  console.log(`${drivers.length} drivers; ${byPhone.size} numbers; ${noPhone} with no usable number.\n`);
  for (const g of GROUPS) {
    if (ONLY !== null && g !== ONLY) continue;
    const inGroup = chosen.filter(([, m]) => m.group === g);
    if (!inGroup.length) { console.log(`${g}: 0\n`); continue; }
    console.log(`${g}: ${inGroup.length}\n  e.g. ${inGroup[0][1].text}\n`);
  }
  if (alreadySent.size) console.log(`${chosen.length - toSend.length} already sent today (${logFile}); ${toSend.length} left.`);
  if (!SEND) {
    console.log(`Nothing sent. To send to ${toSend.length}: npm run drivers:sms -- --send${ONLY ? ` --only ${ONLY}` : ''}`);
    process.exit(0);
  }
  if (!(config.termiiApiKey && config.termiiSenderId) && !(config.twilioAccountSid && config.twilioAuthToken)) {
    console.error('No SMS provider is set up in .env (Termii or Twilio). Nothing sent.');
    process.exit(1);
  }

  let sent = 0;
  const failed = [];
  for (const [phone, { text }] of toSend) {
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
