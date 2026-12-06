#!/usr/bin/env node
/**
 * The events worker, by hand (apps/api-gateway/src/events):
 *
 *   npm run events -- check    what the ticket sites give today, as the worker would read them. Read only:
 *                              nothing is saved, nothing is sent to Telegram, the database is not opened.
 *
 *   npm run events -- taps     how many times riders tapped Get ticket and Book a ride on each event in the last
 *   npm run events -- taps 7   30 days (or the days given), in the app and on the WhatsApp page, and how many
 *                              different people that was. Read only.
 *
 * The worker itself runs inside the gateway once a day when EVENTS_WORKER=on.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { eventSources } = require('../apps/api-gateway/dist/events/sources.js');
const { ALREADY_LISTED, eventWhen, eventPrice } = require('../apps/api-gateway/dist/events/worker.js');

const [command, given] = process.argv.slice(2);
if (command === 'taps') {
  const days = given === undefined ? 30 : Number(given);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    console.log('npm run events -- taps 7    the days to count: a whole number, 1 or more');
    process.exit(1);
  }
  const { activityClient, prisma } = require('@wheleers/db');
  try {
    const rows = await activityClient.eventTaps(new Date(Date.now() - days * 86_400_000));
    // One line per event: each tap, in the app and on the WhatsApp page, as taps (different people).
    const events = new Map();
    for (const row of rows) {
      const event = events.get(row.eventId) ?? { name: row.name || row.eventId, total: 0, cells: {} };
      event.total += row.taps;
      event.cells[`${row.eventType}:${row.source}`] = `${row.taps} (${row.people})`;
      events.set(row.eventId, event);
    }
    const cell = (event, key) => (event.cells[key] ?? '0').padEnd(12);
    console.log(`\nTaps on events, last ${days} day${days === 1 ? '' : 's'}: taps (different people)\n`);
    if (events.size === 0) console.log('  None yet.');
    else {
      console.log(`  ${'Get ticket'.padEnd(24)}${'Book a ride'.padEnd(24)}`);
      console.log(`  ${'app'.padEnd(12)}${'WhatsApp'.padEnd(12)}${'app'.padEnd(12)}${'WhatsApp'.padEnd(12)}`);
      for (const event of [...events.values()].sort((a, b) => b.total - a.total)) {
        console.log(`  ${cell(event, 'events_get_ticket:app')}${cell(event, 'events_get_ticket:events_page')}${cell(event, 'events_book_ride:app')}${cell(event, 'events_book_ride:events_page')}${event.name}`);
      }
    }
    console.log('');
  } finally {
    await prisma.$disconnect();
  }
  process.exit(0);
}
if (command !== 'check') {
  console.log('npm run events -- check    what the ticket sites give today (read only)');
  console.log('npm run events -- taps     taps on Get ticket and Book a ride, per event, last 30 days (read only)');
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
