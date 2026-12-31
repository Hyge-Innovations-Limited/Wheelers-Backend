#!/usr/bin/env node
/**
 * Move people who signed up to drive by mistake to riders (Timi, 31 Dec 2026: "they were drivers then they went to
 * rider screen ... migrate their accounts to riders"). Admin counts anyone with a driver profile as a driver, so the
 * move takes away the empty driver profile and makes the account a rider. Their account, wallet, rides as a rider,
 * referral code and history all stay. They can still sign up to drive later.
 *
 *   npm run move-to-rider -- +2348073279162 "Faith Ivie"        who would move, and why not if not (changes nothing)
 *   npm run move-to-rider -- +2348073279162 "Faith Ivie" --save  move them; a backup file is written first
 *   npm run move-to-rider -- --undo backups/move-to-rider-<time>.json   put them back as they were
 *
 * Each person is a phone number (any form: 0807…, +234807…) or a full name as on the account.
 * Moved only if they never got going as a driver: papers never sent (PENDING), no trip, bid, no-show, interstate
 * departure, trip recording, face check, escrow trip, split, rating or Feed post. Anyone else is left as they are.
 * Admin → Users shows a moved person as a rider tagged "Moved from Drive".
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL missing — run it as npm run move-to-rider');
  process.exit(1);
}
const { prisma } = require('../packages/db/dist/index.js');

const args = process.argv.slice(2);
const SAVE = args.includes('--save');
const undoAt = args.indexOf('--undo');
const UNDO = undoAt >= 0 ? args[undoAt + 1] : null;
const people = args.filter((a, i) => a !== '--save' && a !== '--undo' && !(undoAt >= 0 && i === undoAt + 1));

const lagos = (at) => (at ? new Date(at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

/** The tables a driver profile owns and that go with it, in the order to put them back. */
const OWNED = [
  ['kycSubmission', 'driverKycSubmission'],
  ['kycReviews', 'driverKycReview'],
  ['documents', 'driverDocument'],
  ['checks', 'driverCheck'],
  ['vehicleChanges', 'driverVehicleChange'],
  ['locationPoints', 'driverLocationPoint'],
  ['shifts', 'driverShift'],
  ['dispatchContacts', 'dispatchContact'],
];

/** Signs they got going as a driver: any one and they stay a driver. */
const DROVE = [
  ['trips', 'ride'],
  ['bids', 'driverBid'],
  ['no-shows reported', 'riderNoShow'],
  ['interstate departures', 'interstateDeparture'],
  ['trip recordings', 'tripRecording'],
  ['face checks', 'faceCheck'],
  ['escrow trips', 'escrowTrip'],
  ['fee splits', 'driverSplit'],
  ['ratings', 'driverReputation'],
  ['Feed posts', 'feedPost'],
];

async function find(given) {
  const digits = given.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length === given.replace(/[\s+()-]/g, '').length) {
    const last10 = digits.slice(-10);
    return prisma.user.findMany({ where: { phone: { endsWith: last10 } }, include: { driver: true } });
  }
  return prisma.user.findMany({ where: { name: { equals: given.trim(), mode: 'insensitive' } }, include: { driver: true } });
}

/** Why this person cannot be moved, or null. */
async function blockers(user) {
  const d = user.driver;
  if (!d) return [user.role === 'DRIVER' ? 'no driver profile but the account says DRIVER: fix by hand' : 'already a rider'];
  const why = [];
  if (d.kycStatus !== 'PENDING') why.push(`driver papers ${d.kycStatus} (they sent papers)`);
  for (const [label, model] of DROVE) {
    const n = await prisma[model].count({ where: { driverId: d.id } });
    if (n > 0) why.push(`${n} ${label}`);
  }
  return why;
}

async function show(user) {
  const went = await prisma.userActivityEvent.findFirst({
    where: { userId: user.id, eventType: 'phone_login', occurredAt: { gt: new Date(user.createdAt.getTime() + 10_000) } },
    orderBy: { occurredAt: 'asc' },
    select: { occurredAt: true },
  });
  const rides = await prisma.ride.count({ where: { riderId: user.id } });
  return `${user.name ?? '(no name)'}  ${user.phone ?? '(no number)'}  joined ${lagos(user.createdAt)}, rider side ${went ? lagos(went.occurredAt) : 'never'}, rides booked ${rides}`;
}

async function move(entries) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = resolve(`backups/move-to-rider-${stamp}.json`);
  const backup = { kind: 'move-to-rider', at: new Date().toISOString(), people: [] };
  for (const { user } of entries) {
    const d = user.driver;
    const owned = {};
    for (const [key, model] of OWNED) {
      const rows = await prisma[model].findMany({ where: { driverId: d.id } });
      // A location point's id is a database counter: a new one is made on the way back.
      owned[key] = rows.map((row) => (model === 'driverLocationPoint' ? { ...row, id: undefined } : row));
    }
    backup.people.push({ userId: user.id, role: user.role, eventKey: `moved_to_rider:${user.id}:${stamp}`, driver: d, owned });
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(backup, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  console.log(`Backup written: ${file}`);

  for (const person of backup.people) {
    const d = person.driver;
    await prisma.$transaction(async (tx) => {
      await tx.driverKycReview.deleteMany({ where: { driverId: d.id } });
      await tx.driverKycSubmission.deleteMany({ where: { driverId: d.id } });
      // The rest (documents, checks, car changes, location points, shifts, dispatch contacts) go with the profile.
      await tx.driver.delete({ where: { id: d.id } });
      await tx.user.update({ where: { id: person.userId }, data: { role: 'RIDER' } });
      await tx.userActivityEvent.create({
        data: {
          id: randomUUID(),
          userId: person.userId,
          eventType: 'moved_to_rider',
          source: 'script',
          metadata: { driverId: d.id, was: person.role, backup: file },
          dedupKey: person.eventKey,
          occurredAt: new Date(),
        },
      });
    });
  }
  console.log(`Moved ${backup.people.length} to riders. Undo: npm run move-to-rider -- --undo ${file}`);
}

async function undo(path) {
  const backup = JSON.parse(readFileSync(path, 'utf8'));
  if (backup.kind !== 'move-to-rider') throw new Error(`${path} is not a move-to-rider backup`);
  for (const person of backup.people) {
    const now = await prisma.driver.findUnique({ where: { userId: person.userId } });
    if (now) {
      console.log(`  ${person.userId}: has a driver profile again (signed up since?), left as it is`);
      continue;
    }
    await prisma.$transaction(async (tx) => {
      await tx.driver.create({ data: person.driver });
      for (const [key, model] of OWNED) {
        const rows = person.owned[key] ?? [];
        if (key === 'kycSubmission' || rows.length === 0) continue;
        await tx[model].createMany({ data: rows });
      }
      // The submission after its reviews' driver exists; it is one row at most.
      for (const row of person.owned.kycSubmission ?? []) await tx.driverKycSubmission.create({ data: row });
      await tx.user.update({ where: { id: person.userId }, data: { role: person.role } });
      await tx.userActivityEvent.deleteMany({ where: { dedupKey: person.eventKey } });
    });
    console.log(`  ${person.userId}: back as a driver (${person.role})`);
  }
}

let failed = false;
try {
  if (UNDO) {
    await undo(UNDO);
  } else {
    if (people.length === 0) {
      console.log('Who? npm run move-to-rider -- +2348073279162 "Faith Ivie"   (add --save to move them)');
    }
    const ready = [];
    for (const given of people) {
      const found = await find(given);
      if (found.length !== 1) {
        console.log(`\n✗ ${given}: ${found.length === 0 ? 'nobody with that number or name' : `${found.length} people match, use their number`}`);
        for (const u of found) console.log(`    ${await show(u)}`);
        continue;
      }
      const user = found[0];
      const why = await blockers(user);
      if (why.length) {
        console.log(`\n✗ ${given}: stays as is (${why.join('; ')})\n    ${await show(user)}`);
        continue;
      }
      if (ready.some((r) => r.user.id === user.id)) continue;
      ready.push({ given, user });
      console.log(`\n✓ ${given}: moves to rider\n    ${await show(user)}`);
    }
    if (ready.length === 0) console.log('\nNobody to move.');
    else if (!SAVE) console.log(`\n${ready.length} would move. Nothing changed: add --save to move them.`);
    else await move(ready);
  }
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await prisma.$disconnect();
}
process.exit(failed ? 1 : 0);
