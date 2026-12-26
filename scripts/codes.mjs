#!/usr/bin/env node
/**
 * Referral codes Wheelers owns (packages/db campaign-code.client.ts), by hand: GENZFEST in a poster's QR codes.
 * A person who joins with one is counted (joined, rode); nobody earns anything from it.
 *
 *   npm run codes                              every code: joined, rode, on or off, and its two links. Read only.
 *   npm run codes -- add GENZFEST              mint a code (4 to 12 letters or numbers, not a person's code).
 *   npm run codes -- add GENZFEST "Gen Z Fest poster"     ... with a note of what it is for (ours to read).
 *   npm run codes -- off GENZFEST              nobody new is counted (those already counted stay).
 *   npm run codes -- on GENZFEST               counting again.
 *
 * Who joined with a code: the admin Referrals page, search the code.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { campaignCodeClient, prisma } = require('@wheleers/db');
const { referralWhatsappLink } = require('../apps/api-gateway/dist/whatsapp/referral.js');
const { referralAppLink } = require('../apps/api-gateway/dist/referrals/join-page.js');

function links(code) {
  const lines = [`  WhatsApp QR / link   ${referralWhatsappLink(code)}`];
  const appBase = process.env.APP_BASE_URL;
  lines.push(`  App QR / link        ${appBase ? referralAppLink(code, appBase) : '(APP_BASE_URL is not set here)'}`);
  return lines.join('\n');
}

const day = (at) => (at ? at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' }) : 'never');

const [command, given, ...rest] = process.argv.slice(2);
let failed = false;
try {
  if (!command || command === 'list') {
    const codes = await campaignCodeClient.list();
    if (codes.length === 0) console.log('\nNo codes yet. Mint one:  npm run codes -- add GENZFEST\n');
    for (const c of codes) {
      console.log(`\n${c.code}${c.active ? '' : '  (off)'}${c.label ? `  ${c.label}` : ''}`);
      console.log(`  joined ${c.joined}, rode ${c.rode}; last joined ${day(c.lastJoinedAt)}; minted ${day(c.createdAt)}`);
      console.log(links(c.code));
    }
    if (codes.length) console.log('');
  } else if (command === 'add' && given) {
    const made = await campaignCodeClient.mint(given, rest.join(' ') || null);
    console.log(made.created
      ? `\n${made.code} is minted${made.label ? ` (${made.label})` : ''}. It counts people from now.`
      : `\n${made.code} was minted already${made.active ? '' : ' and is OFF (npm run codes -- on ' + made.code + ')'}. Nothing changed.`);
    console.log(`${links(made.code)}\n`);
  } else if ((command === 'off' || command === 'on') && given) {
    const found = await campaignCodeClient.setActive(given, command === 'on');
    if (found) console.log(`\n${given.toUpperCase()} is ${command === 'on' ? 'on: it counts people again' : 'off: nobody new is counted'}.\n`);
    else {
      console.log(`\nNo code ${given.toUpperCase()}. See them all:  npm run codes\n`);
      failed = true;
    }
  } else {
    console.log('npm run codes                         every code: joined, rode, links (read only)');
    console.log('npm run codes -- add GENZFEST         mint a code; add a note in quotes after it if you like');
    console.log('npm run codes -- off GENZFEST         stop counting new people; "on" starts again');
    failed = true;
  }
} catch (error) {
  console.log(`\n${error instanceof Error ? error.message : String(error)}\n`);
  failed = true;
} finally {
  await prisma.$disconnect();
}
process.exit(failed ? 1 : 0);
