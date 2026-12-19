// Better names for accounts whose name we made from their email (Timi, 18–19 Dec 2026):
// a driver's licence name first ("Ezekennedy" → "Kennedy Eze"), else the email name split
// ("Olojedeoluwaleke" → "Olojede Oluwaleke"), using the names learned from our own people.
// The gateway does the same once a night; this shows or runs it now.
//
//   npm run names:split              shows every change, writes nothing
//   npm run names:split -- --apply   writes them
//
// A name the person typed (or Google gave) is never changed, and a name the splitter is not
// sure of stays as it is. Needs `npm run build` first (it uses the gateway's own code).

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadLearnedNames, fixEmailNames } = require('../apps/api-gateway/dist/auth/learned-names.js');
const { prisma } = require('@wheleers/db');

const apply = process.argv.includes('--apply');

try {
  const learned = await loadLearnedNames();
  const { changes, leftAlone, written } = await fixEmailNames({ apply });
  for (const c of changes) console.log(`${String(c.from ?? '(none)').padEnd(22)} → ${c.to.padEnd(28)} ${c.role.padEnd(7)} ${c.why}`);
  console.log(`\n${learned} names learned from our people.`);
  console.log(`${changes.length} to change; ${leftAlone} made from an email but left as they are (not sure how to split).`);
  if (!apply) console.log(changes.length ? 'Nothing written. Run again with --apply to save these.' : 'Nothing to do.');
  else console.log(`Saved ${written} of ${changes.length}.`);
} finally {
  await prisma.$disconnect();
}
