// Give a rider cash back after no-shows: npm run cash:reset -- +2348012345678
import { PrismaClient } from '@prisma/client';

const phone = (process.argv[2] ?? '').trim();
if (!/^\+?\d{10,15}$/.test(phone)) {
  console.error('Say whose: npm run cash:reset -- +2348012345678');
  process.exit(1);
}
const prisma = new PrismaClient();
const user = await prisma.user.findFirst({ where: { phone: phone.startsWith('+') ? phone : `+${phone}` }, select: { id: true } });
if (!user) {
  console.error('No rider with that number.');
} else {
  const { count } = await prisma.riderNoShow.updateMany({ where: { riderId: user.id, clearedAt: null }, data: { clearedAt: new Date() } });
  console.log(count > 0 ? `Cleared ${count}. They can pay cash again.` : 'Nothing to clear: they can already pay cash.');
}
await prisma.$disconnect();
