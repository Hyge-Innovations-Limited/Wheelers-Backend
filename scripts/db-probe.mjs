// Read only. Where does a database read's time go on THIS machine?
//
//   node scripts/run-with-env.cjs node scripts/db-probe.mjs
//
// The Health page (6 Dec 2026) showed reads that take 1 ms inside Postgres costing 60 to 250 ms on screens
// that are opened rarely (bids, earnings, history, wallet). This prints, for the machine it runs on: what
// a new connection costs, what the first run of a query costs on a connection against later runs, and how
// busy the machine is. It reads a handful of rows that do not exist and changes nothing.
import os from 'node:os';
import { PrismaClient } from '@prisma/client';

const base = process.env.DATABASE_URL;
if (!base) { console.log('No DATABASE_URL.'); process.exit(1); }
const withParams = (params) => `${base}${base.includes('?') ? '&' : '?'}${params}`;
const ms = async (fn) => { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
const show = (n) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`;

console.log(`machine: ${os.cpus().length} cores, load ${os.loadavg().map((n) => n.toFixed(2)).join(' ')}, memory free ${Math.round(os.freemem() / 1048576)} of ${Math.round(os.totalmem() / 1048576)} MB`);

// 1. A new connection: five opened one after another, each timed with its first SELECT 1.
const opens = [];
for (let i = 0; i < 5; i += 1) {
  const one = new PrismaClient({ datasourceUrl: withParams('connection_limit=1') });
  await one.$connect();                      // the engine starts here; not counted
  await one.$disconnect();
  opens.push(await ms(async () => { await one.$queryRaw`SELECT 1`; }));
  await one.$disconnect();
}
console.log(`a new connection + SELECT 1: ${opens.map(show).join(', ')}`);

// 2. One connection: the first run of each read against the next two.
const prisma = new PrismaClient({ datasourceUrl: withParams('connection_limit=1') });
await prisma.$queryRaw`SELECT 1`;
const reads = {
  'wallet by user': () => prisma.wallet.findFirst({ where: { userId: 'x' } }),
  'transactions': () => prisma.transaction.findMany({ where: { walletId: 'x' }, orderBy: { createdAt: 'desc' }, take: 20 }),
  'driver bids': () => prisma.driverBid.findMany({ where: { driverUserId: 'x' }, orderBy: { createdAt: 'desc' }, take: 20 }),
  'ride history': () => prisma.ride.findMany({ where: { driverId: 'x', status: 'COMPLETED' }, orderBy: { createdAt: 'desc' }, take: 20 }),
  'driver + user': () => prisma.driver.findUnique({ where: { userId: 'x' }, include: { user: true } }),
  'kyc count': () => prisma.driverKycSubmission.count({ where: { status: 'PENDING' } }),
};
for (const [name, run] of Object.entries(reads)) {
  const first = await ms(run); const second = await ms(run); const third = await ms(run);
  console.log(`${name.padEnd(15)} first ${show(first).padStart(7)}   then ${show(second)}, ${show(third)}`);
}
// 3. How many connections the apps hold open right now, and how many are in use.
const held = await prisma.$queryRaw`SELECT count(*)::int AS open, count(*) FILTER (WHERE state = 'active')::int AS busy FROM pg_stat_activity WHERE datname = current_database()`.catch(() => null);
if (held?.[0]) console.log(`connections to this database: ${held[0].open} open, ${held[0].busy} busy`);
await prisma.$disconnect();
