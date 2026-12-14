// The old referral cashback (₦1,000 for a ride, ₦500 for no ride; before 14 Dec 2026), closed (D1).
//
//   node scripts/run-with-env.cjs node scripts/close-old-referral-cashback.mjs           counts only, changes nothing
//   node scripts/run-with-env.cjs node scripts/close-old-referral-cashback.mjs --apply   closes them (EXPIRED)
//
// Since referral rewards, nothing spends old cashback (only ride credit and fee credit are spent), so what is left
// of it is a number on the Invite friends screen and nothing more. This counts it: rows still to spend or frozen,
// how much, and how many people. With --apply it marks them EXPIRED, keeping what was left on each row, so the
// history and the admin page still show it. Run the count first and show Timi; --apply only after he says so.
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');
const OLD_TYPES = ['RIDE_QUALIFIED', 'NO_RIDE_EXPIRED'];
const OPEN = ['AVAILABLE', 'FROZEN'];

try {
  const rows = await prisma.referralCashback.groupBy({
    by: ['status'],
    where: { type: { in: OLD_TYPES }, status: { in: OPEN }, remainingAmountNgn: { gt: 0 } },
    _count: { _all: true },
    _sum: { remainingAmountNgn: true },
  });
  const people = await prisma.referralCashback.findMany({
    where: { type: { in: OLD_TYPES }, status: { in: OPEN }, remainingAmountNgn: { gt: 0 } },
    distinct: ['userId'],
    select: { userId: true },
  });
  const naira = (n) => `₦${Math.round(Number(n ?? 0)).toLocaleString('en-NG')}`;
  let count = 0;
  let total = 0;
  for (const row of rows) {
    count += row._count._all;
    total += Number(row._sum.remainingAmountNgn ?? 0);
    console.log(`${row.status.padEnd(9)} ${String(row._count._all).padStart(5)} rows  ${naira(row._sum.remainingAmountNgn)}`);
  }
  console.log(`open old cashback: ${count} rows, ${naira(total)}, ${people.length} people`);

  if (!apply) {
    console.log('Nothing changed. Add --apply to close them.');
  } else if (count === 0) {
    console.log('Nothing to close.');
  } else {
    const closed = await prisma.referralCashback.updateMany({
      where: { type: { in: OLD_TYPES }, status: { in: OPEN }, remainingAmountNgn: { gt: 0 } },
      data: { status: 'EXPIRED' },
    });
    console.log(`closed ${closed.count} rows (EXPIRED, amounts kept).`);
  }
} finally {
  await prisma.$disconnect();
}
