#!/usr/bin/env node
/**
 * The events worker, by hand (apps/api-gateway/src/events):
 *
 *   npm run events -- check    what the ticket sites give today, as the worker would read them. Read only:
 *                              nothing is saved, nothing is sent to Telegram, the database is not opened.
 *
 * The worker itself runs inside the gateway once a day when EVENTS_WORKER=on.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { eventSources } = require('../apps/api-gateway/dist/events/sources.js');
const { ALREADY_LISTED, eventWhen, eventPrice } = require('../apps/api-gateway/dist/events/worker.js');

const [command] = process.argv.slice(2);
if (command !== 'check') {
  console.log('npm run events -- check    what the ticket sites give today (read only)');
  process.exit(command ? 1 : 0);
}

const now = new Date();
let failed = false;
for (const source of eventSources()) {
  try {
    const read = await source.read(now, new Set());
    console.log(`\n${source.label}: ${read.events.length} in Lagos, still to come${read.complete ? '' : ' (part of the site did not answer)'}`);
    for (const e of [...read.events].sort((a, b) => a.startsAt - b.startsAt)) {
      console.log(`  ${ALREADY_LISTED.has(e.ticketUrl) ? 'on the page' : 'would ask  '}  ${eventWhen(e.startsAt).padEnd(22)} ${e.kind.padEnd(10)} ${(eventPrice(e.priceNgn) ?? 'no price').padEnd(14)}${e.soldOut ? ' SOLD OUT' : ''} ${e.name} · ${e.venue}, ${e.area}`);
    }
  } catch (error) {
    failed = true;
    console.log(`\n${source.label}: did not read (${error instanceof Error ? error.message : error})`);
  }
}
process.exit(failed ? 1 : 0);
