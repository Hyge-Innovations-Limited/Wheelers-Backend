import type { EventListing } from '@prisma/client';
import { eventListingClient } from '@wheleers/db';
import { LISTED_EVENTS, type ListedEvent } from './listed';
import { eventPrice } from './worker';

/**
 * The events a rider is shown, in one list (GET /events, `all`): the hand-checked ones (listed.ts) kept true by what
 * the events worker follows, plus the ones the team said yes to on Telegram.
 *
 *   the same ticket link in both   our words and poster stay; the day, time, price and sold-out are the ticket site's
 *                                  ("Free before 5:30 PM" stays while the site says free)
 *   taken down, cancelled, refused it leaves
 *   only the worker's              it joins, with what the site gives
 *   over                           an event stays until 6 the next morning in Lagos: the parties run past midnight
 *
 * The soonest first; on one day the earlier start first, and one without a time last.
 */
export interface ShownEvent extends ListedEvent { soldOut: boolean }

/** Lagos is an hour ahead of UTC all year. */
const lagos = (date: string, time: string) => Date.parse(`${date}T${time}:00+01:00`);
const stillOn = (event: { date: string }, now: Date) => now.getTime() < lagos(event.date, '06:00') + 86_400_000;

/** The figure in a price as written: "From ₦35,000" is 35000, "Free before 5:30 PM" is 0. */
function amountOf(price: string): number | null {
  if (/^free/i.test(price)) return 0;
  const naira = /₦\s*([\d,]+)/.exec(price);
  return naira ? Number(naira[1]!.replace(/,/g, '')) : null;
}

function priceNow(written: string | undefined, row: EventListing): string | undefined {
  const said = eventPrice(row.priceNgn);
  if (said === null || row.priceNgn === null) return written;
  if (!written) return said;
  const was = amountOf(written);
  return was === null || was === row.priceNgn ? written : said;
}

const lagosDay = (at: Date) => new Date(at.getTime() + 3600_000).toISOString();

/** Pure: the list, from the hand-checked events and what the worker keeps. Exported for the test. */
export function shownEvents(listed: ListedEvent[], live: EventListing[], off: string[], now: Date): ShownEvent[] {
  const followed = new Map(live.map((row) => [row.ticketUrl, row]));
  const gone = new Set(off);
  const written = new Set(listed.map((event) => event.ticketUrl));
  const kept = listed.filter((event) => !gone.has(event.ticketUrl)).map((event): ShownEvent => {
    const row = followed.get(event.ticketUrl);
    if (!row) return { ...event, soldOut: false };
    const at = lagosDay(row.startsAt);
    const price = priceNow(event.price, row);
    return { ...event, date: at.slice(0, 10), time: at.slice(11, 16), soldOut: row.soldOut, ...(price ? { price } : {}) };
  });
  const joined = live.filter((row) => !written.has(row.ticketUrl) && !gone.has(row.ticketUrl)).map((row): ShownEvent => {
    const at = lagosDay(row.startsAt);
    const price = eventPrice(row.priceNgn);
    return {
      id: `${row.source}-${row.sourceId}`, kind: row.kind === 'conference' ? 'conference' : 'party', name: row.name,
      date: at.slice(0, 10), time: at.slice(11, 16), venue: row.venue, area: row.area, soldOut: row.soldOut, ticketUrl: row.ticketUrl,
      ...(price ? { price } : {}), ...(row.imageUrl ? { image: row.imageUrl } : {}),
    };
  });
  return [...kept, ...joined]
    .filter((event) => stillOn(event, now))
    .sort((a, b) => lagos(a.date, a.time ?? '23:59') - lagos(b.date, b.time ?? '23:59'));
}

/** The one list as it is now, for the bot's menu and button; empty when it could not be read (then no Events row). */
export async function eventsNow(now = new Date()): Promise<ShownEvent[]> {
  return eventsPage(now).then((page) => page.all, () => []);
}

/** What GET /events answers: the worker's own two lists (the website merges them itself), and the one list. */
export async function eventsPage(now: Date): Promise<{ live: EventListing[]; off: string[]; all: ShownEvent[] }> {
  const { live, off } = await eventListingClient.page(now);
  return { live, off, all: shownEvents(LISTED_EVENTS, live, off, now) };
}
