// Mr James's in-app messages: who is due which one right now. Reads only; sends nothing.
//   npm run lifecycle            how many people each message would go to now
//   npm run lifecycle -- people  the same, with each person's phone and name
// The server sends them only with LIFECYCLE_MESSAGES=on (preview: the server logs these counts every 5 minutes).
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');
const { lifecycleDue, countByKey, lifecycleMode } = require('../apps/api-gateway/dist/lifecycle/job.js');
const { LIFECYCLE_MESSAGES } = require('../apps/api-gateway/dist/lifecycle/messages.js');

const now = new Date();
const due = await lifecycleDue(now);
console.log(`LIFECYCLE_MESSAGES is ${lifecycleMode()} on this machine. Due now (${now.toISOString()}): ${due.length}`);
const counts = countByKey(due);
console.table(Object.keys(LIFECYCLE_MESSAGES).map((key) => ({ key, title: LIFECYCLE_MESSAGES[key].title, people: counts[key] ?? 0 })));
if (process.argv.includes('people') && due.length > 0) {
  const users = await prisma.user.findMany({ where: { id: { in: due.map((d) => d.userId) } }, select: { id: true, phone: true, name: true } });
  const byId = new Map(users.map((u) => [u.id, u]));
  console.table(due.map((d) => ({ key: d.key, phone: byId.get(d.userId)?.phone ?? '', name: byId.get(d.userId)?.name ?? '' })));
}
await prisma.$disconnect();
