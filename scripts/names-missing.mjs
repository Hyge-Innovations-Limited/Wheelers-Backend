#!/usr/bin/env node
/**
 * Fill only missing account names from the account email.
 *
 *   npm run names:missing              → preview; writes nothing
 *   npm run names:missing -- --apply   → save reviewed suggestions
 *
 * Existing names are never changed. Emails without a usable name are skipped.
 * Build the API gateway first so the same name splitter used by the app is used here.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');
const { loadLearnedNames } = require('../apps/api-gateway/dist/auth/learned-names.js');
const { nameFromEmail } = require('../apps/api-gateway/dist/auth/display-name.js');
const apply = process.argv.includes('--apply');

try {
  await loadLearnedNames();
  const users = await prisma.user.findMany({
    where: {
      email: { not: null },
      OR: [{ name: null }, { name: '' }],
    },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { createdAt: 'asc' },
  });

  let proposed = 0;
  let written = 0;
  let skipped = 0;
  for (const user of users) {
    const name = nameFromEmail(user.email);
    if (!name) {
      skipped += 1;
      console.log(`SKIP  ${user.email ?? '(no email)'} — cannot derive a name`);
      continue;
    }

    proposed += 1;
    console.log(`${apply ? 'SET   ' : 'WOULD '} ${user.email} → ${name} (${user.role})`);
    if (apply) {
      const result = await prisma.user.updateMany({
        where: { id: user.id, name: user.name },
        data: { name },
      });
      written += result.count;
    }
  }

  console.log(`\n${proposed} name(s) ${apply ? `saved (${written} updated)` : 'proposed'}; ${skipped} skipped.`);
  if (!apply && proposed) console.log('Nothing changed. Review the suggestions, then run with --apply to save them.');
} finally {
  await prisma.$disconnect();
}
