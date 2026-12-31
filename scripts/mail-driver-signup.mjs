#!/usr/bin/env node
/**
 * Email the drivers who started signing up and never finished (Timi, 26 Dec 2026: "send to people that have not
 * completed their steps and onboarded as drivers and we have their mails ... track if they opened the mail").
 * The Friendly Casual email from mail.md, subject 1, no phone (replies come to support@), the button to
 * wheelersng.com/download. Opens and button taps are counted; see Admin → Mail → Sent.
 *
 *   npm run mail:driver-signup                          → who would get it, and the email (sends nothing)
 *   npm run mail:driver-signup -- --test you@x.com      → one copy to you, with the first driver's name and step
 *   npm run mail:driver-signup -- --send                → queue it for everyone; the gateway sends 100 at a time
 *
 * Who: drivers whose sign-up was never sent (PENDING) or was sent back to fix (REJECTED), with an email, not hidden.
 * Not those waiting for us to check them, and not anyone this went to in the last 7 days (--again sends anyway).
 * Not a driver who never sent anything and went to the rider side after signing up (Timi, 31 Dec 2026: they meant
 * to ride; admin tags them "Went to Ride"): "finish registering to drive" is the wrong email for them.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const SEND = args.includes('--send');
const AGAIN = args.includes('--again');
const testAt = args.indexOf('--test');
const TEST = testAt >= 0 ? (args[testAt + 1] ?? '').trim().toLowerCase() : null;
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run mail:driver-signup'); process.exit(1); }
if (testAt >= 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(TEST)) { console.error('--test needs your email: --test you@example.com'); process.exit(1); }
if (SEND && TEST) { console.error('Pick one: --test or --send.'); process.exit(1); }

const { prisma, mailBulkClient, WENT_TO_RIDE_AT } = require('../packages/db/dist/index.js');
const { emailFor, BULK_MAX } = require('../apps/api-gateway/dist/mail/bulk.js');
const { isEmail } = require('../apps/api-gateway/dist/mail/send.js');

const KIND = 'driver-signup';
const SUBJECT = '{name}, you\u2019re almost ready to drive with Wheelers';
const TEXT = [
  'Hi {name},',
  'You\u2019ve already started registering to drive with Wheelers, you just need to complete {step}.',
  'Once your registration and verification are complete, you\u2019ll be able to start receiving ride requests when you choose to go online. You can see the rider\u2019s offer before accepting and decide whether to accept or counter.',
  '[button]',
  'Stuck on a document or verification step? We can help. Reply to this email.',
  'See you on the road,\nWheelers',
].join('\n\n');
const CTA_LABEL = 'Complete my registration';
const CTA_URL = 'https://wheelersng.com/download';

// What is left, in the words of the email: "you just need to complete ___."
const WORDS = { licence: 'driver\u2019s licence', selfie: 'face check', vehicle: 'car details', vehiclePhotos: 'car photos' };
const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
function stepOf(status, rejectedFields) {
  if (status === 'REJECTED') {
    // The NIN is not asked for any more; an application sent back for it alone means the rest again.
    const back = (rejectedFields ?? []).filter((f) => WORDS[f]).map((f) => WORDS[f]);
    return back.length ? `the ${list(back)} we sent back` : 'the parts of your application we sent back';
  }
  return 'your driver\u2019s licence, face check and car details';
}

const rows = await prisma.$queryRaw`
  SELECT u.id AS "userId", NULLIF(TRIM(u.name), '') AS name,
         LOWER(TRIM(COALESCE(NULLIF(TRIM(u.email), ''), NULLIF(TRIM(u."contactEmail"), '')))) AS email,
         d."kycStatus"::text AS status, ks."rejectedFields" AS "rejectedFields", u."createdAt"
  FROM "Driver" d
  JOIN "User" u ON u.id = d."userId"
  LEFT JOIN "DriverKycSubmission" ks ON ks."driverId" = d.id
  WHERE d."kycStatus"::text IN ('PENDING', 'REJECTED') AND u."hiddenFromAdmin" = false
    AND COALESCE(NULLIF(TRIM(u.email), ''), NULLIF(TRIM(u."contactEmail"), '')) IS NOT NULL
    AND NOT (d."kycStatus"::text = 'PENDING' AND ${WENT_TO_RIDE_AT} IS NOT NULL)
  ORDER BY u."createdAt" ASC`;

const seen = new Set();
const bad = [];
let people = [];
for (const r of rows) {
  if (!isEmail(r.email)) { bad.push(r.email); continue; }
  if (seen.has(r.email)) continue;
  seen.add(r.email);
  people.push({ email: r.email, name: r.name, userId: r.userId, status: r.status, vars: { step: stepOf(r.status, r.rejectedFields) } });
}
const before = people.length;
const recent = AGAIN ? new Set() : await mailBulkClient.alreadySent(KIND, new Date(Date.now() - 7 * 86_400_000));
people = people.filter((p) => !recent.has(p.email));

const never = people.filter((p) => p.status === 'PENDING').length;
console.log(`Drivers who have not finished sign-up, with an email: ${before}`);
console.log(`  sign-up never sent: ${never}, sent back to fix: ${people.length - never}`);
if (before !== people.length) console.log(`  left out, emailed in the last 7 days: ${before - people.length} (--again to send anyway)`);
if (bad.length) console.log(`  left out, not a real address: ${bad.length} (${bad.slice(0, 5).join(', ')})`);
console.log(`Going to: ${people.length}\n`);
console.table(people.slice(0, 15).map((p) => ({ name: p.name ?? '(none)', email: p.email, step: p.vars.step })));
if (people.length > 15) console.log(`…and ${people.length - 15} more.\n`);

const sample = people[0];
if (sample) {
  const preview = emailFor({ id: 'preview', box: 'support', subject: SUBJECT, text: TEXT, ctaLabel: CTA_LABEL, ctaUrl: CTA_URL, tracked: false }, { id: 'preview', email: sample.email, name: sample.name, vars: sample.vars });
  console.log(`From: ${preview.from}\nTo: ${preview.to[0]}\nSubject: ${preview.subject}\n\n${preview.text}\n`);
}

if (!SEND && !TEST) {
  console.log('Nothing sent. --test you@example.com sends you one copy; --send queues it for everyone.');
  await prisma.$disconnect();
  process.exit(0);
}
if (people.length === 0 && !TEST) { console.log('Nobody to send to.'); await prisma.$disconnect(); process.exit(0); }
if (people.length > BULK_MAX) { console.error(`Over ${BULK_MAX}. Not sent.`); await prisma.$disconnect(); process.exit(1); }

const send = await mailBulkClient.createSend({
  box: 'support', subject: SUBJECT, text: TEXT, ctaLabel: CTA_LABEL, ctaUrl: CTA_URL, tracked: true,
  kind: TEST ? `${KIND}-test` : KIND,
  byName: TEST ? 'Driver sign-up script (test)' : 'Driver sign-up script', byId: null,
  people: TEST
    ? [{ email: TEST, name: sample?.name ?? null, userId: null, vars: sample?.vars ?? { step: stepOf('PENDING', []) } }]
    : people.map((p) => ({ email: p.email, name: p.name, userId: p.userId, vars: p.vars })),
});
console.log(TEST
  ? `Queued one copy to ${TEST}. It goes within a few seconds; see Admin → Mail → Sent.`
  : `Queued for ${send.total}. The gateway sends 100 at a time; follow it, with opens and taps, in Admin → Mail → Sent.`);
await prisma.$disconnect();
