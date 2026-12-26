import type { EventListing } from '@prisma/client';
import { alertChats, lagosClock, sendTelegram } from '@wheleers/config';
import { eventListingClient } from '@wheleers/db';
import type { RedisClient } from '../redis/client';
import { eventSources, type EventSource } from './sources';
import { notifyAdminsLater } from '../admin/push';

/**
 * The events worker (Timi, 5 Dec 2026): once a day it reads the ticket sites it is allowed to read (sources.ts)
 * and keeps the website's /event page true without anyone typing.
 *
 *   already on the page   its date, time, price and sold-out follow the ticket site by themselves; one taken down
 *                         or cancelled comes off the page, and the team is told
 *   new                   goes to the team on Telegram (where the alerts already come) with Add / Leave out; it is
 *                         on the page only after a yes. Nothing new is ever shown without one.
 *
 * There is no admin page: the two buttons are the whole of it (scripts/watchdog.mjs answers the tap).
 *
 * Careful by design: a site that does not answer changes nothing; an event missing from a list is taken off only
 * after its own page says it is gone; a find nobody could be asked about is asked again tomorrow.
 *
 * Off unless EVENTS_WORKER=on. `npm run events -- check` shows what the sites give today: nothing saved or sent.
 */

/** The Nairabox and Tivavo events a person put on the page before the worker existed: live at once, never asked. */
export const ALREADY_LISTED: ReadonlySet<string> = new Set([
  'https://www.nairabox.com/events/lagos-feat-paris-festival',
  'https://www.nairabox.com/events/the-captain-bnxn',
  'https://www.nairabox.com/events/theowambeparty',
  'https://www.nairabox.com/events/plug-the-ox-concert',
  'https://www.nairabox.com/events/blownboy',
  'https://www.nairabox.com/events/lagos-homecoming',
  'https://www.nairabox.com/events/the-og-thank-you-concert',
  'https://www.nairabox.com/events/the-big-performer-tickets',
  'https://www.nairabox.com/events/gen-z-fest',
  'https://tivavo.com/events/party-like-lagos-with-dj-muziaskill',
]);

/** At most this many questions in one read: the rest wait for the next, the soonest events first. */
export const ASK_A_DAY = 10;
/** At most this many "is it really gone?" looks per site a day. */
const GONE_LOOKS = 10;

export interface Tell {
  /** Ask the team about one new find. True when at least one person got the question. */
  ask(row: EventListing, site: string): Promise<boolean>;
  /** Tell the team something that happened by itself. */
  note(html: string): Promise<void>;
}

export interface WorkerRun {
  found: number;
  live: number;
  moved: number;
  gone: number;
  asked: number;
  /** Sites that did not answer: nothing of theirs was changed. */
  failed: string[];
}

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** "Sat 19 Dec, 5:00 pm", Lagos time. */
export const eventWhen = (at: Date) => at.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
/** "Free", "From ₦35,000", or nothing when the site gives no price. */
export const eventPrice = (priceNgn: number | null): string | null => (priceNgn === null ? null : priceNgn === 0 ? 'Free' : `From ₦${priceNgn.toLocaleString('en-NG')}`);
/** Two listings of one event (the same name at the same time), however each site writes it. */
const sameEvent = (name: string, at: Date) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}@${at.getTime()}`;

/** The question, as Telegram shows it: the facts, the ticket page, two buttons. */
export function askMessage(row: EventListing, site: string): { html: string; extra: Record<string, unknown> } {
  const html = [
    `🎟 <b>${esc(row.name)}</b>`,
    `${esc(eventWhen(row.startsAt))} · ${esc(row.venue)}, ${esc(row.area)}`,
    [eventPrice(row.priceNgn), row.kind === 'conference' ? 'Conference' : null, row.soldOut ? 'Sold out' : null].filter(Boolean).join(' · '),
    `<a href="${esc(row.ticketUrl)}">On ${esc(site)}</a>`,
    'Add it to the events page?',
  ].filter(Boolean).join('\n');
  return {
    html,
    extra: { reply_markup: { inline_keyboard: [[{ text: '✅ Add', callback_data: `ev:y:${row.id}` }, { text: '❌ Leave out', callback_data: `ev:n:${row.id}` }]] } },
  };
}

/** The team's Telegram chats: the same people who get the alerts. */
export function telegramTell(): Tell {
  const toAll = async (html: string, extra: Record<string, unknown> = {}) => {
    const sent = await Promise.all(alertChats().map((chat) => sendTelegram(chat, html, extra)));
    return sent.some(Boolean);
  };
  return {
    ask: (row, site) => { const m = askMessage(row, site); return toAll(m.html, m.extra); },
    note: async (html) => { await toAll(html); },
  };
}

export async function runEventsWorker(deps: { now?: Date; sources?: EventSource[]; tell?: Tell } = {}): Promise<WorkerRun> {
  const now = deps.now ?? new Date();
  const sources = deps.sources ?? eventSources();
  const tell = deps.tell ?? telegramTell();
  const run: WorkerRun = { found: 0, live: 0, moved: 0, gone: 0, asked: 0, failed: [] };
  const labels = new Map(sources.map((s) => [s.name, s.label]));
  // Every event kept, from any site: a second listing of one already kept is not a new find.
  const kept = new Set<string>();
  const rowsOf = new Map<string, EventListing[]>();
  for (const source of sources) {
    const rows = await eventListingClient.ofSource(source.name);
    rowsOf.set(source.name, rows);
    for (const row of rows) kept.add(sameEvent(row.name, row.startsAt));
  }

  for (const source of sources) {
    const rows = new Map((rowsOf.get(source.name) ?? []).map((r) => [r.sourceId, r]));
    let read;
    try {
      read = await source.read(now, new Set(rows.keys()));
    } catch (error) {
      run.failed.push(source.label);
      console.warn('[events] a site did not read', { site: source.name, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const seen = new Set<string>();
    // Those a person already listed go first, so a site's second listing of one of them is known for a copy.
    const events = [...read.events].sort((a, b) => Number(ALREADY_LISTED.has(b.ticketUrl)) - Number(ALREADY_LISTED.has(a.ticketUrl)));
    for (const event of events) {
      if (seen.has(event.sourceId)) continue;
      seen.add(event.sourceId);
      const row = rows.get(event.sourceId);
      if (!row) {
        const key = sameEvent(event.name, event.startsAt);
        if (kept.has(key)) continue;
        kept.add(key);
        const listed = ALREADY_LISTED.has(event.ticketUrl);
        await eventListingClient.add(event, listed, now);
        if (listed) run.live += 1; else run.found += 1;
        continue;
      }
      const moved = row.status === 'LIVE' && row.startsAt.getTime() !== event.startsAt.getTime();
      const back = row.status === 'GONE' && row.decidedBy !== null;
      await eventListingClient.seen(row, event, now);
      if (moved) {
        run.moved += 1;
        await tell.note(`📅 <b>${esc(event.name)}</b> moved: ${esc(eventWhen(row.startsAt))} → ${esc(eventWhen(event.startsAt))}. The events page follows.`);
      }
      if (back) await tell.note(`↩️ <b>${esc(event.name)}</b> is back on ${esc(source.label)}, and back on the events page.`);
    }

    // Missing from a whole read: off the page only once its own page says it is gone.
    if (!read.complete) continue;
    const missing = [...rows.values()].filter((r) => (r.status === 'LIVE' || r.status === 'FOUND') && r.startsAt > now && !seen.has(r.sourceId));
    for (const row of missing.slice(0, GONE_LOOKS)) {
      if ((await source.stillThere(row.sourceId, now).catch(() => null)) !== false) continue;
      await eventListingClient.markGone(row.id);
      run.gone += 1;
      if (row.status === 'LIVE') await tell.note(`🚫 <b>${esc(row.name)}</b> (${esc(eventWhen(row.startsAt))}) is no longer on ${esc(source.label)}. Taken off the events page.`);
    }
  }

  for (const row of await eventListingClient.waitingToAsk(now, ASK_A_DAY)) {
    if (!(await tell.ask(row, labels.get(row.source) ?? row.source).catch(() => false))) continue;
    await eventListingClient.markAsked(row.id, now);
    run.asked += 1;
  }
  if (run.asked > 0) notifyAdminsLater('event-found', { title: 'New event found', body: 'Open Feed to add or leave it out.', url: '/admin/dashboard/feed' });
  return run;
}

/** The first hour of the day it may run, Lagos time: questions arrive when someone is awake to answer. */
const FROM_HOUR = 9;
const TO_HOUR = 21;

/** Run today's read, unless it is switched off, not time, or already done. Exported for the test. */
export async function eventsToday(redis: Pick<RedisClient, 'setIfNotExists' | 'set'>, now = new Date(), run: () => Promise<WorkerRun> = () => runEventsWorker({ now })): Promise<WorkerRun | null> {
  if (process.env['EVENTS_WORKER'] !== 'on') return null;
  const clock = lagosClock(now);
  if (clock.hour < FROM_HOUR || clock.hour >= TO_HOUR) return null;
  const key = `events:worker:${clock.date}`;
  if (!(await redis.setIfNotExists(key, '1', 86_400))) return null;
  const done = await run().catch(async (error) => {
    console.warn('[events] the read failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  // A site that did not answer is tried again in two hours, not tomorrow.
  if (!done || done.failed.length > 0) await redis.set(key, '1', 2 * 3600);
  if (done) console.info('[events] read', done);
  return done;
}

export function startEventsJob(redis: RedisClient, shouldRun: () => Promise<boolean>, everyMs = 10 * 60_000): () => void {
  const timer = setInterval(() => {
    void (async () => {
      if (!(await shouldRun().catch(() => false))) return;
      await eventsToday(redis).catch((error) => console.warn('[events] not read today', { error: error instanceof Error ? error.message : String(error) }));
    })();
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
