#!/usr/bin/env node
/**
 * Bring back the drivers who said Yes to Always online and then tapped Go Offline (Timi, 1 Jan 2027: most of those
 * taps were habit, the big button read Go Offline after the app put them online). The tap set
 * autoOnlineOffByDriverAt, and the wake job skips anyone with it set until they tap Go Online. This clears it, so
 * the wake job puts them online again when riders nearby are searching. Their Yes (autoOnlineAt) is untouched.
 *
 * Run it after the OTA with the Go Offline question is out, or the same habit tap sets it again.
 *
 *   npm run drivers:auto-online-reset             (shows who, changes nothing)
 *   npm run drivers:auto-online-reset -- --apply  (clears the mark for exactly those drivers)
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');
const where = { kycStatus: 'APPROVED', autoOnlineAt: { not: null }, autoOnlineOffByDriverAt: { not: null } };

const drivers = await prisma.driver.findMany({
  where,
  select: { id: true, status: true, autoOnlineOffByDriverAt: true, autoOnlineReadiness: true, user: { select: { name: true } } },
  orderBy: { autoOnlineOffByDriverAt: 'desc' },
});

const fmt = (d) => d.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
console.table(drivers.map((d) => {
  const r = d.autoOnlineReadiness ?? {};
  return {
    name: (d.user?.name ?? '—').slice(0, 24),
    tappedOff: fmt(d.autoOnlineOffByDriverAt),
    now: d.status,
    phone: r.platform ? `${r.platform} ${r.brand ?? ''}`.trim() : 'no report',
    // No "all the time": they come back online, but drop again once the app is closed (the Home banner asks).
    allTime: r.platform ? (r.locationAlways ? 'yes' : 'NO') : '',
    wakeable: r.backgroundCapable === true ? 'yes' : 'no',
  };
}));

if (!apply) {
  console.log(`${drivers.length} driver(s) said Yes and are marked tapped off. Nothing changed. Add -- --apply to clear them.`);
} else if (drivers.length > 0) {
  // Only the drivers listed above, and only if still marked (a Go Online tap meanwhile already cleared it).
  const { count } = await prisma.driver.updateMany({
    where: { ...where, id: { in: drivers.map((d) => d.id) } },
    data: { autoOnlineOffByDriverAt: null },
  });
  console.log(`Cleared the tapped-off mark for ${count} driver(s). The wake job picks them up on its next pass.`);
} else {
  console.log('Nobody to clear.');
}
await prisma.$disconnect();
