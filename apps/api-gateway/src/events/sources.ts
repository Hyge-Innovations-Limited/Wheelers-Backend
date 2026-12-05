import type { EventFacts } from '@wheleers/db';

/**
 * The ticket sites the events worker reads (Timi, 5 Dec 2026), and only these. Each was checked on 5 Dec 2026:
 *
 *   Nairabox   terms say nothing against reading; no robots.txt. Read from the same public list its own pages load.
 *   Tivavo     terms say nothing against it; robots.txt allows every page and says search=yes (a link and a short
 *              excerpt). Read from its sitemap and each event page's own schema.org block.
 *
 * NOT read, because their terms forbid scripts or crawlers without written permission: DOT TIX (tix.dot360.co),
 * Cene, Eventbrite, membrs.xyz; and Luma, whose terms forbid showing its content elsewhere. Events from those stay
 * hand-listed on the website. To add a site here, read its terms first and write what they say above.
 *
 * Only what the page shows is taken: name, time, place, lowest price, poster address, link. Never an organiser's
 * name, email or phone, which Nairabox's event answer carries: those fields are not read.
 */
export interface FetchedPage { status: number; text: string }
export type Fetcher = (url: string) => Promise<FetchedPage>;

/** What one site said today. `complete` is false when part of it could not be read: then nothing is taken as gone. */
export interface SourceRead { events: EventFacts[]; complete: boolean }
export interface EventSource {
  name: string;
  /** Shown to the team: "Nairabox". */
  label: string;
  /** Read the site. `known` are the ids already kept, so only a new one costs a second request for its kind. */
  read(now: Date, known: ReadonlySet<string>): Promise<SourceRead>;
  /** Is this one still up? null when the site could not say. */
  stillThere(sourceId: string, now: Date): Promise<boolean | null>;
}

const NAIRABOX_API = 'https://nb-api-production-gtbjfgaydtdsccfn.westeurope-01.azurewebsites.net/api';
const TIVAVO = 'https://tivavo.com';
const ALLOWED_HOSTS = new Set([new URL(NAIRABOX_API).host, new URL(TIVAVO).host]);
const MAX_BYTES = 3_000_000;
/** Nothing further ahead than this is offered: dates that far out still move. */
const AHEAD_MS = 60 * 24 * 3600_000;
const SLUG = /^[a-z0-9][a-z0-9_-]{1,120}$/i;

/** One polite GET to an allowed site: named, short, small. */
export const fetchPage: Fetcher = async (url) => {
  if (!ALLOWED_HOSTS.has(new URL(url).host)) throw new Error('not a site the events worker reads');
  const res = await fetch(url, {
    headers: { 'user-agent': 'WheelersEvents/1.0 (+https://wheelersng.com/event)', accept: 'application/json,text/html,application/xml' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('answer too large');
  return { status: res.status, text };
};

/** Words from a site, made safe to show: no emoji or control characters, one space between words, not too long. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Extended_Pictographic}\p{Cc}‍️]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 600) return null;
  try { return new URL(value).protocol === 'https:' ? value : null; } catch { return null; }
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
/** A pin is kept only when it falls in or around Lagos: a wrong pin is worse than none. */
const lagosPin = (lat: unknown, lng: unknown): { lat: number | null; lng: number | null } => {
  const a = num(lat); const b = num(lng);
  return a !== null && b !== null && a > 6.2 && a < 6.8 && b > 2.6 && b < 4.4 ? { lat: a, lng: b } : { lat: null, lng: null };
};
const upcoming = (startsAt: Date, now: Date) => Number.isFinite(startsAt.getTime()) && startsAt.getTime() > now.getTime() && startsAt.getTime() < now.getTime() + AHEAD_MS;
const TALKS = /\b(summit|conference|masterclass|workshop|seminar|forum|symposium|bootcamp)\b/i;
const kindOf = (name: string, categories: string[] = []): EventFacts['kind'] =>
  categories.some((c) => /business|career|education/i.test(c)) || TALKS.test(name) ? 'conference' : 'party';

/* ── Nairabox ───────────────────────────────────────────────────────────── */

/** The events on one page of Nairabox's public list that are in person, in Lagos, with a named place, still to come. */
export function parseNairaboxList(body: unknown, now: Date): { events: EventFacts[]; pages: number } | null {
  const data = isRecord(body) && body['success'] === true && isRecord(body['data']) ? body['data'] : null;
  if (!data || !Array.isArray(data['items'])) return null;
  const events: EventFacts[] = [];
  for (const item of data['items']) {
    if (!isRecord(item) || item['status'] !== 'published') continue;
    const slug = typeof item['slug'] === 'string' ? item['slug'] : '';
    const venue = isRecord(item['venue']) ? item['venue'] : {};
    const name = cleanText(item['name'], 140);
    const place = cleanText(venue['locationName'], 120);
    const startsAt = new Date(typeof item['date'] === 'string' ? item['date'] : NaN);
    if (!SLUG.test(slug) || !name || !place || !upcoming(startsAt, now)) continue;
    if (!/^lagos$/i.test(cleanText(venue['state'], 40))) continue;
    if (isRecord(item['virtual']) && Object.keys(item['virtual']).length > 0) continue;
    // A pass sold for many days (a beach, a park) is not an event with a day.
    if ((num(item['sessionCount']) ?? 1) > 3) continue;
    const from = isRecord(item['fromPrice']) ? item['fromPrice'] : {};
    const amount = from['currencyCode'] === 'NGN' ? num(from['amount']) : null;
    events.push({
      source: 'nairabox', sourceId: slug, kind: kindOf(name), name, startsAt,
      venue: place, area: cleanText(venue['city'], 60) || 'Lagos',
      ...lagosPin(venue['latitude'], venue['longitude']),
      priceNgn: amount !== null && amount >= 0 && amount < 50_000_000 ? Math.round(amount) : null,
      soldOut: false,
      imageUrl: httpsUrl(item['bannerImageUrl']) ?? httpsUrl(item['thumbnailImageUrl']),
      ticketUrl: `https://www.nairabox.com/events/${slug}`,
    });
  }
  return { events, pages: Math.max(1, Math.floor(num(data['totalPages']) ?? 1)) };
}

/** From one event's own answer: is it up, and is it a talk or a party. The organiser's details in it are not read. */
export function parseNairaboxEvent(body: unknown): { published: boolean; categories: string[] } | null {
  const data = isRecord(body) && isRecord(body['data']) ? body['data'] : null;
  if (!data) return null;
  const categories = Array.isArray(data['categories']) ? data['categories'].map((c) => (isRecord(c) ? cleanText(c['name'], 60) : '')).filter(Boolean) : [];
  return { published: data['status'] === 'published', categories };
}

export function nairaboxSource(get: Fetcher = fetchPage, pauseMs = 400): EventSource {
  const pause = () => new Promise((resolve) => setTimeout(resolve, pauseMs));
  const json = (page: FetchedPage): unknown => { try { return JSON.parse(page.text); } catch { return null; } };
  const one = async (slug: string) => {
    const page = await get(`${NAIRABOX_API}/events/${encodeURIComponent(slug)}`);
    return { status: page.status, event: page.status === 200 ? parseNairaboxEvent(json(page)) : null };
  };
  return {
    name: 'nairabox',
    label: 'Nairabox',
    async read(now, known) {
      const events: EventFacts[] = [];
      let complete = true;
      for (let page = 1, pages = 1; page <= pages && page <= 5; page += 1) {
        const got = await get(`${NAIRABOX_API}/events/discover?page=${page}&pageSize=100`);
        const list = got.status === 200 ? parseNairaboxList(json(got), now) : null;
        if (!list) throw new Error(`Nairabox's list did not read (HTTP ${got.status})`);
        events.push(...list.events);
        pages = list.pages;
        if (pages > 5) complete = false;
      }
      for (const event of events) {
        if (known.has(event.sourceId)) continue;
        const detail = await one(event.sourceId).catch(() => null);
        if (detail?.event) event.kind = kindOf(event.name, detail.event.categories);
        await pause();
      }
      return { events, complete };
    },
    async stillThere(sourceId) {
      const detail = await one(sourceId).catch(() => null);
      if (!detail) return null;
      if (detail.status === 404) return false;
      return detail.event ? detail.event.published : null;
    },
  };
}

/* ── Tivavo ─────────────────────────────────────────────────────────────── */

/** The event pages named in Tivavo's sitemap. */
export function parseTivavoSitemap(xml: string): string[] {
  const slugs = new Set<string>();
  for (const loc of xml.matchAll(/<loc>\s*https:\/\/tivavo\.com\/events\/([^<\s/]+)\s*<\/loc>/g)) {
    if (SLUG.test(loc[1]!)) slugs.add(loc[1]!);
  }
  return [...slugs].slice(0, 80);
}

/**
 * One Tivavo event page, from its schema.org block. 'off' when the page says cancelled or postponed; null when it is
 * not an event for us (not Lagos, online, over, or nothing to read).
 */
export function parseTivavoPage(html: string, slug: string, now: Date): EventFacts | 'off' | null {
  for (const block of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let parsed: unknown;
    try { parsed = JSON.parse(block[1]!); } catch { continue; }
    const event = (Array.isArray(parsed) ? parsed : [parsed]).find((e) => isRecord(e) && e['@type'] === 'Event');
    if (!isRecord(event)) continue;
    if (/cancel|postpon/i.test(String(event['eventStatus'] ?? ''))) return 'off';
    if (/online/i.test(String(event['eventAttendanceMode'] ?? '')) && !/offline|mixed/i.test(String(event['eventAttendanceMode']))) return null;
    const location = isRecord(event['location']) ? event['location'] : {};
    const address = isRecord(location['address']) ? location['address'] : {};
    const geo = isRecord(location['geo']) ? location['geo'] : {};
    const name = cleanText(event['name'], 140);
    const place = cleanText(location['name'], 120);
    const startsAt = new Date(typeof event['startDate'] === 'string' ? event['startDate'] : NaN);
    const where = `${cleanText(address['addressRegion'], 60)} ${cleanText(address['addressLocality'], 60)}`;
    if (!name || !place || !upcoming(startsAt, now) || !/\blagos\b/i.test(where)) return null;
    const offers = (Array.isArray(event['offers']) ? event['offers'] : []).filter(isRecord)
      .map((o) => ({ price: Number(o['price']), naira: o['priceCurrency'] === 'NGN', open: !/soldout|outofstock|discontinued/i.test(String(o['availability'] ?? '')) }))
      .filter((o) => o.naira && Number.isFinite(o.price) && o.price >= 0 && o.price < 50_000_000);
    const open = offers.filter((o) => o.open);
    const priced = open.length > 0 ? open : offers;
    const image = Array.isArray(event['image']) ? event['image'][0] : event['image'];
    return {
      source: 'tivavo', sourceId: slug, kind: kindOf(name), name, startsAt,
      venue: place, area: cleanText(address['addressLocality'], 60) || 'Lagos',
      ...lagosPin(geo['latitude'], geo['longitude']),
      priceNgn: priced.length > 0 ? Math.round(Math.min(...priced.map((o) => o.price))) : null,
      soldOut: offers.length > 0 && open.length === 0,
      imageUrl: httpsUrl(image),
      ticketUrl: `${TIVAVO}/events/${slug}`,
    };
  }
  return null;
}

export function tivavoSource(get: Fetcher = fetchPage, pauseMs = 800): EventSource {
  const pause = () => new Promise((resolve) => setTimeout(resolve, pauseMs));
  return {
    name: 'tivavo',
    label: 'Tivavo',
    async read(now) {
      const map = await get(`${TIVAVO}/sitemap.xml`);
      if (map.status !== 200) throw new Error(`Tivavo's sitemap did not read (HTTP ${map.status})`);
      const events: EventFacts[] = [];
      let complete = true;
      for (const slug of parseTivavoSitemap(map.text)) {
        const page = await get(`${TIVAVO}/events/${slug}`).catch(() => null);
        if (!page || (page.status !== 200 && page.status !== 404)) complete = false;
        const event = page?.status === 200 ? parseTivavoPage(page.text, slug, now) : null;
        if (event && event !== 'off') events.push(event);
        await pause();
      }
      return { events, complete };
    },
    async stillThere(sourceId, now) {
      if (!SLUG.test(sourceId)) return false;
      const page = await get(`${TIVAVO}/events/${sourceId}`).catch(() => null);
      if (!page) return null;
      if (page.status === 404) return false;
      if (page.status !== 200) return null;
      const event = parseTivavoPage(page.text, sourceId, now);
      return event === 'off' ? false : event ? true : null;
    },
  };
}

export const eventSources = (): EventSource[] => [nairaboxSource(), tivavoSource()];
