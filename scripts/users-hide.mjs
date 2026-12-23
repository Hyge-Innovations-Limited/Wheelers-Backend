#!/usr/bin/env node
/**
 * Test and staff accounts out of the admin Users list (Timi, 23 Dec 2026: "don't wanna see these people, they're
 * fake users"). They keep working as before: sign in, ride, drive, go online. Only the list and its counts skip them.
 *
 *   npm run users:hide -- 09015205215 john@x.com          → who matches (changes nothing)
 *   npm run users:hide -- 09015205215 john@x.com --save   → hide them
 *   npm run users:hide -- 09015205215 --unhide --save     → show them again
 *   npm run users:hide -- --list                          → everyone hidden now
 *
 * Each one is a phone (any shape, matched on its last 10 digits), an email, a username, a user ID,
 * or name:"Exact Name" (for accounts with no phone or email, like "Deleted User").
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const SAVE = args.includes('--save');
const UNHIDE = args.includes('--unhide');
const LIST = args.includes('--list');
const wanted = args.filter((a) => !a.startsWith('--'));
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL missing — run it as npm run users:hide'); process.exit(1); }
if (!LIST && wanted.length === 0) { console.error('Give phones, emails, usernames, IDs or name:"Exact Name". --list shows who is hidden.'); process.exit(1); }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const select = {
  id: true, name: true, phone: true, email: true, username: true, role: true, hiddenFromAdmin: true,
  driver: { select: { kycStatus: true } },
};
const show = (u) =>
  `  ${(u.name || u.username || '(no name)').padEnd(24)} ${(u.phone || 'no phone').padEnd(16)} ${(u.email || '').padEnd(32)} ` +
  `${u.driver ? `driver ${u.driver.kycStatus}` : 'rider'}${u.hiddenFromAdmin ? '  [hidden]' : ''}`;

const { prisma } = require('@wheleers/db');
try {
  if (LIST) {
    const hidden = await prisma.user.findMany({ where: { hiddenFromAdmin: true }, select, orderBy: { createdAt: 'desc' } });
    console.log(`${hidden.length} hidden from the admin Users list`);
    hidden.forEach((u) => console.log(show(u)));
  } else {
    const found = new Map();
    for (const who of wanted) {
      let users = [];
      if (who.startsWith('name:')) {
        users = await prisma.user.findMany({ where: { name: { equals: who.slice(5).trim(), mode: 'insensitive' } }, select });
      } else if (who.includes('@')) {
        users = await prisma.user.findMany({ where: { email: { equals: who.trim(), mode: 'insensitive' } }, select });
      } else if (UUID.test(who)) {
        users = await prisma.user.findMany({ where: { id: who }, select });
      } else if (/^\+?[\d\s-]{7,}$/.test(who)) {
        const last10 = who.replace(/\D/g, '').slice(-10);
        const ids = await prisma.$queryRaw`SELECT id FROM "User" WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') LIKE ${`%${last10}`}`;
        users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids.map((r) => r.id) } }, select }) : [];
      } else {
        users = await prisma.user.findMany({ where: { username: { equals: who.trim(), mode: 'insensitive' } }, select });
      }
      if (users.length === 0) console.log(`No account for ${who}`);
      users.forEach((u) => found.set(u.id, u));
    }
    const people = [...found.values()];
    console.log(`\n${people.length} account(s) to ${UNHIDE ? 'show again' : 'hide'}:`);
    people.forEach((u) => console.log(show(u)));
    if (!SAVE) {
      console.log('\nNothing changed. Add --save to do it.');
    } else if (people.length) {
      const { count } = await prisma.user.updateMany({ where: { id: { in: people.map((u) => u.id) } }, data: { hiddenFromAdmin: !UNHIDE } });
      console.log(`\nDone: ${count} ${UNHIDE ? 'back in' : 'hidden from'} the admin Users list.`);
    }
  }
} finally {
  await prisma.$disconnect();
}
