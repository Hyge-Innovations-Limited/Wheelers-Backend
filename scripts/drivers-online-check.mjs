#!/usr/bin/env node
/**
 * Why drivers drop offline (Timi, 1 Jan 2027: "they went online today and gave permission, is our code bad?").
 * Read-only: changes nothing. For every driver on shift in the last N hours (24 by default):
 *   how their shifts ended  manual = they tapped Go Offline · inactivity = the phone stopped checking in (killed in
 *                            the background, no "Allow all the time", a battery killer) · stale = found dead on the
 *                            next online · admin
 *   what their phone said   Always online Yes/no, location all the time, battery unrestricted, app version (the
 *                            readiness report the setup popups send; none = setup never finished on the new app)
 *
 *   npm run drivers:online-check            (last 24 h)
 *   npm run drivers:online-check -- 6       (last 6 h)
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const hours = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 24;
const since = new Date(Date.now() - hours * 3_600_000);

const shifts = await prisma.driverShift.findMany({
  where: { OR: [{ startedAt: { gte: since } }, { endedAt: { gte: since } }, { endedAt: null }] },
  select: { driverId: true, startedAt: true, endedAt: true, endReason: true },
});
const ids = [...new Set(shifts.map((s) => s.driverId))];
const drivers = await prisma.driver.findMany({
  where: { id: { in: ids } },
  select: { id: true, status: true, autoOnlineAt: true, autoOnlineOffByDriverAt: true, autoOnlineReadiness: true, lastSeenAt: true, user: { select: { name: true } } },
});

const now = Date.now();
const fmtH = (ms) => (ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const totals = { manual: 0, inactivity: 0, stale: 0, admin: 0, app_closed: 0, open: 0 };
const rows = [];
for (const d of drivers) {
  const mine = shifts.filter((s) => s.driverId === d.id);
  const ends = {};
  let ms = 0;
  let longest = 0;
  for (const s of mine) {
    const from = Math.max(s.startedAt.getTime(), since.getTime());
    const to = (s.endedAt ?? new Date()).getTime();
    const len = Math.max(0, to - from);
    ms += len;
    longest = Math.max(longest, len);
    const why = s.endedAt ? s.endReason ?? 'unknown' : 'open';
    ends[why] = (ends[why] ?? 0) + 1;
    totals[why] = (totals[why] ?? 0) + 1;
  }
  const r = (d.autoOnlineReadiness ?? {});
  rows.push({
    name: (d.user?.name ?? '—').slice(0, 24),
    shifts: mine.length,
    online: fmtH(ms),
    longest: fmtH(longest),
    ended: Object.entries(ends).map(([k, v]) => `${k} ${v}`).join(', '),
    yes: d.autoOnlineAt ? 'yes' : 'no',
    tappedOff: d.autoOnlineOffByDriverAt ? 'yes' : '',
    phone: r.platform ? `${r.platform} ${r.brand ?? ''}`.trim() : 'no report',
    app: r.appVersion ?? '',
    allTime: r.platform ? (r.locationAlways ? 'yes' : 'NO') : '',
    battery: r.platform === 'android' ? (r.batteryUnrestricted === true ? 'yes' : r.batteryUnrestricted === false ? 'NO' : '?') : '',
    now: d.status,
  });
}
rows.sort((a, b) => a.name.localeCompare(b.name));
console.log(`Drivers on shift in the last ${hours} h: ${rows.length}`);
console.table(rows);
console.log('How shifts ended:', totals);
console.log(`Said Yes to Always online: ${rows.filter((r) => r.yes === 'yes').length} · phone report from the new app: ${rows.filter((r) => r.phone !== 'no report').length} · "Allow all the time" missing: ${rows.filter((r) => r.allTime === 'NO').length} · battery not unrestricted (Android): ${rows.filter((r) => r.battery === 'NO').length}`);
console.log('Reading it: mostly "inactivity" = phones stop checking in once in the background (the store build and battery setting fix this); mostly "manual" = drivers tapping Go Offline; "no report" = the setup popups never finished on that phone.');
await prisma.$disconnect();
