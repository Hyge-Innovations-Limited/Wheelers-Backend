#!/usr/bin/env node
// Our own router beside the route prices are made from (ROUTE_COMPARE=on): how close ours is, from RouteCompare. Read only.
//   npm run routes:compare            # the last 7 days
//   npm run routes:compare -- 30      # the last 30 days
// Distance and minutes as ours ÷ the main one (TomTom, or Google; 1.00 = the same), the middle trip and the spread, then minutes by Lagos hour
// of the day: what a traffic table would have to make up before prices could move to ours.
import { createRequire } from 'node:module';
const { prisma } = createRequire(import.meta.url)('@wheleers/db');

const days = Math.max(1, Number.parseInt(process.argv[2] ?? '7', 10) || 7);
const since = new Date(Date.now() - days * 86_400_000);
const rows = await prisma.routeCompare.findMany({ where: { createdAt: { gte: since } }, select: { hourOfWeek: true, provider: true, mainKm: true, mainSeconds: true, ownKm: true, ownSeconds: true, ownMs: true, ownError: true } });
await prisma.$disconnect();

const answered = rows.filter((r) => r.ownKm !== null && r.ownSeconds !== null && r.mainKm > 0.3 && r.mainSeconds > 0);
const q = (list, p) => { if (!list.length) return NaN; const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const f = (x) => (Number.isFinite(x) ? x.toFixed(2) : '–');
const within = (list, d) => (list.length ? `${Math.round((100 * list.filter((x) => Math.abs(x - 1) <= d).length) / list.length)}%` : '–');

const by = Object.entries(rows.reduce((m, r) => ((m[r.provider] = (m[r.provider] ?? 0) + 1), m), {})).map(([p, n]) => `${p} ${n}`).join(', ');
console.log(`Last ${days} day(s): ${rows.length} trips compared (${by || 'none'}), ${answered.length} answered by ours, ${rows.filter((r) => r.ownError).length} not (router down or no road).`);
if (!answered.length) process.exit(0);
const km = answered.map((r) => r.ownKm / r.mainKm);
const min = answered.map((r) => r.ownSeconds / r.mainSeconds);
console.log(`Distance ours ÷ main: middle ${f(q(km, 0.5))} (half between ${f(q(km, 0.25))} and ${f(q(km, 0.75))}); within 5%: ${within(km, 0.05)}, within 10%: ${within(km, 0.1)}`);
console.log(`Minutes  ours ÷ main: middle ${f(q(min, 0.5))} (half between ${f(q(min, 0.25))} and ${f(q(min, 0.75))}); within 10%: ${within(min, 0.1)}, within 20%: ${within(min, 0.2)}`);
console.log(`Our router's answer time: middle ${q(answered.map((r) => r.ownMs ?? 0), 0.5)} ms, slowest 5% ${q(answered.map((r) => r.ownMs ?? 0), 0.95)} ms`);
console.log('\nMinutes ours ÷ main by Lagos hour (all days): hour  trips  middle');
for (let h = 0; h < 24; h++) {
  const at = answered.filter((r) => r.hourOfWeek % 24 === h).map((r) => r.ownSeconds / r.mainSeconds);
  if (at.length) console.log(`  ${String(h).padStart(2, '0')}:00  ${String(at.length).padStart(5)}  ${f(q(at, 0.5))}`);
}
