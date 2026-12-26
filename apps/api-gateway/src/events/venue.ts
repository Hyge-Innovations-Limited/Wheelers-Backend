import { eventsNow } from './list';

/**
 * A place said as an event's name: "take me to The Captain BNXN", "Rhythm Unplugged", "Plug the OX" (Timi, 26 Dec
 * 2026: "make bot smarter, get events and get places of events"). The events on the list now (the app's and the
 * WhatsApp events page's one list, list.ts) are matched by name, and the lookup goes to where the event is held: its
 * venue and area, the words Book a ride on the events page types.
 *
 *   the whole name, or the part before a colon ("Detty December Fest")   matched as whole words in what was said
 *   what was said, two words or more, inside the name ("rhythm unplugged" in "Coca-Cola Rhythm Unplugged")
 *   one word only when it is the name run together ("genzfest" for Gen Z Fest)
 *
 * An event over (6 the next morning) is off the list, so its name is just words again.
 */
export interface EventPlace { name: string; venue: string; area: string }

const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '');
const has = (text: string, part: string) => part.length > 0 && ` ${text} `.includes(` ${part} `);

/** Pure: the venue words for what was said, or null. Exported for the test. */
export function eventVenueQuery(said: string, events: EventPlace[]): string | null {
  const q = words(said);
  if (!q) return null;
  const qWords = q.split(' ').length;
  for (const event of events) {
    const names = [...new Set([words(event.name), words(event.name.split(':')[0] ?? '')])].filter((name) => name.length >= 4);
    const hit = names.some((name) => has(q, name)
      || (qWords >= 2 && has(name, q))
      || q.replace(/ /g, '') === name.replace(/ /g, ''));
    if (!hit) continue;
    const area = event.area.trim();
    return area && !/^lagos$/i.test(area) ? `${event.venue.trim()}, ${area}` : event.venue.trim();
  }
  return null;
}

const KEEP_MS = 5 * 60_000;
const WAIT_MS = 800;
let kept: { at: number; events: EventPlace[] } | null = null;

/** The venue words for what was said, from the list as it is now (read once in five minutes; never waits long). */
export async function eventVenueFor(said: string, now = new Date()): Promise<string | null> {
  if (!kept || now.getTime() - kept.at > KEEP_MS) {
    const events = await Promise.race([
      eventsNow(now),
      new Promise<EventPlace[]>((resolve) => setTimeout(() => resolve([]), WAIT_MS).unref()),
    ]).catch(() => [] as EventPlace[]);
    kept = { at: now.getTime(), events };
  }
  return eventVenueQuery(said, kept.events);
}

/** Test hook: read the list again next time. */
export function forgetEventPlaces(): void {
  kept = null;
}
