// Split names this server made from emails with no dots in them (Timi, 18 Dec 2026):
// "Olojedeoluwaleke" → "Olojede Oluwaleke", "Johnndubusi" → "John Ndubusi".
//
//   npm run names:split              shows every change, writes nothing
//   npm run names:split -- --apply   writes them
//
// Only a name equal to the one we made from that person's email is touched. A name the
// person typed (or Google gave) is never changed, and a name the splitter is not sure of
// stays as it is. Needs `npm run build` first (it uses the gateway's own splitter).

import { createRequire } from 'node:module';
import { PrismaClient } from '@prisma/client';

const require = createRequire(import.meta.url);
const { joinedNameFromEmail, nameFromEmail } = require('../apps/api-gateway/dist/auth/display-name.js');

const apply = process.argv.includes('--apply');
const prisma = new PrismaClient();

try {
  const users = await prisma.user.findMany({
    where: { email: { not: null }, name: { not: null } },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { createdAt: 'asc' },
  });

  const changes = [];
  let leftAlone = 0;
  for (const user of users) {
    const made = joinedNameFromEmail(user.email);
    if (!made || user.name !== made) continue; // they typed it, or Google gave it
    const split = nameFromEmail(user.email);
    if (!split || split === user.name) { leftAlone += 1; continue; }
    changes.push({ id: user.id, role: user.role, from: user.name, to: split });
  }

  for (const c of changes) console.log(`${c.from.padEnd(22)} → ${c.to.padEnd(28)} ${c.role}`);
  console.log(`\n${changes.length} to split; ${leftAlone} made from an email but left as they are (not sure how to split).`);

  if (!apply) {
    console.log(changes.length ? 'Nothing written. Run again with --apply to save these.' : 'Nothing to do.');
  } else {
    let written = 0;
    for (const c of changes) {
      // Only if the name is still the one we read: someone who just changed theirs keeps theirs.
      const { count } = await prisma.user.updateMany({ where: { id: c.id, name: c.from }, data: { name: c.to } });
      written += count;
    }
    console.log(`Saved ${written} of ${changes.length}.`);
  }
} finally {
  await prisma.$disconnect();
}
