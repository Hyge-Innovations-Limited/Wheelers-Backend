// The events worker (Timi, 5 Dec 2026): it reads only the ticket sites it may, takes only what a page shows, never puts
// a new event on the website without a person's yes, keeps the ones already there true by itself, takes one off only
// when the site says it is gone, and a site that does not answer changes nothing.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/events-worker.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma, eventListingClient, activityClient } = require('@wheleers/db');
const { createLocalAccessToken, createWalletPageToken } = require('../apps/api-gateway/dist/auth/local.js');
const S = require('../apps/api-gateway/dist/events/sources.js');
const W = require('../apps/api-gateway/dist/events/worker.js');
const { handleEventsRoute } = require('../apps/api-gateway/dist/http/events.route.js');
const { shownEvents } = require('../apps/api-gateway/dist/events/list.js');
const { LISTED_EVENTS } = require('../apps/api-gateway/dist/events/listed.js');
const sites = require('./fixtures/event-sites.json');

const RUN = `t${randomUUID().slice(0, 8)}`;
const SEEN_ON = new Date('2026-12-05T10:00:00Z'); // when the fixtures were taken
const KEY = 'events-test-admin-key';
const SECRET = 'events-test-secret-events-test-secret';
/** The counter the tap limit keeps, as Redis would: INCR and EXPIRE are all it asks for. */
const counts = new Map();
const redis = { send: async (command, key) => { if (command !== 'INCR') return 1; counts.set(key, (counts.get(key) ?? 0) + 1); return counts.get(key); } };
const tap = async (token, body) => {
  const res = await fetch(`${base}/events/tap`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const DAY = 86_400_000;
let server; let base;

const page = (body, status = 200) => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body) });
const tivavoHtml = (event) => `<html><head><script type="application/ld+json">${JSON.stringify(event)}</script></head><body></body></html>`;

/** A site the worker reads, played by the test. */
function site(name, state) {
  return {
    name: `${RUN}-${name}`,
    label: name,
    looks: [],
    async read() { if (state.down) throw new Error('down'); return { events: state.events.map((e) => ({ ...e, source: `${RUN}-${name}` })), complete: state.complete !== false }; },
    async stillThere(id) { this.looks.push(id); return id in (state.there ?? {}) ? state.there[id] : null; },
  };
}
const event = (id, days, over = {}) => ({
  sourceId: id, kind: 'party', name: `Party ${RUN} ${id}`, startsAt: new Date(Math.floor(Date.now() / DAY) * DAY + days * DAY + 16 * 3600_000),
  venue: 'The Hall', area: 'Lekki', lat: 6.44, lng: 3.47, priceNgn: 5000, soldOut: false, imageUrl: 'https://img.test/p.jpg',
  ticketUrl: `https://tickets.test/${RUN}/${id}`, ...over,
});
function teller(answers = true) {
  const t = { asked: [], notes: [], ask: async (row) => { if (!row.source.startsWith(RUN)) return false; t.asked.push(row.sourceId); return answers; }, note: async (html) => { t.notes.push(html); } };
  return t;
}
const rowOf = (s, id) => prisma.eventListing.findUnique({ where: { source_sourceId: { source: s.name, sourceId: id } } });
const run = (sources, tell, now = new Date()) => W.runEventsWorker({ now, sources, tell });
const call = async (method, path, body, key) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { 'x-admin-key': key }) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const adminApiKey = url.searchParams.get('nokey') ? '' : KEY;
    handleEventsRoute(req, res, { adminApiKey, jwtSecret: SECRET, redis }, url).then((done) => { if (!done) { res.statusCode = 404; res.end(); } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await prisma.eventListing.deleteMany({ where: { source: { startsWith: RUN } } });
  await prisma.userActivityEvent.deleteMany({ where: { userId: { startsWith: RUN } } });
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

/* ── what is read from a site ───────────────────────────────────────────── */

test('Nairabox: only events in person, in Lagos, at a named place, on a day, still to come', () => {
  const read = S.parseNairaboxList(sites.nairaboxList, SEEN_ON);
  assert.deepEqual(read.events.map((e) => e.sourceId).sort(), ['kizz-daniel-live', 'lagos-feat-paris-festival', 'lagos-featparis-festival', 'lagos-homecoming', 'the-captain-bnxn']);
  const bnxn = read.events.find((e) => e.sourceId === 'the-captain-bnxn');
  assert.equal(bnxn.startsAt.toISOString(), '2026-12-19T16:00:00.000Z');
  assert.equal(bnxn.priceNgn, 35000);
  assert.equal(bnxn.ticketUrl, 'https://www.nairabox.com/events/the-captain-bnxn');
  assert.match(bnxn.imageUrl, /^https:\/\//);
  assert.equal(read.events.find((e) => e.sourceId === 'lagos-homecoming').priceNgn, 0);
  // Only what a page shows: no field for an organiser exists to fill.
  assert.deepEqual(Object.keys(bnxn).sort(), ['area', 'imageUrl', 'kind', 'lat', 'lng', 'name', 'priceNgn', 'soldOut', 'source', 'sourceId', 'startsAt', 'ticketUrl', 'venue']);
  // Over by then: gone from the read.
  assert.equal(S.parseNairaboxList(sites.nairaboxList, new Date('2026-12-20T00:00:00Z')).events.some((e) => e.sourceId === 'the-captain-bnxn'), false);
});

test('Nairabox: what a site sends is never trusted as it comes', () => {
  const item = (over) => ({ ...sites.nairaboxList.data.items.find((i) => i.slug === 'the-captain-bnxn'), ...over });
  const read = (items) => S.parseNairaboxList({ success: true, data: { items, totalPages: 1 } }, SEEN_ON).events;
  assert.equal(read([item({ slug: '../../admin' })]).length, 0);
  assert.equal(read([item({ slug: 'a b<script>' })]).length, 0);
  assert.equal(read([item({ status: 'draft' })]).length, 0);
  assert.equal(read([item({ date: 'soon' })]).length, 0);
  assert.equal(read([item({ virtual: { url: 'https://meet.test' } })]).length, 0);
  const odd = read([item({ name: '  🔥🔥 BIG\n\nNIGHT <b>x</b> 🎉 ', bannerImageUrl: 'http://plain.test/a.jpg', thumbnailImageUrl: 'javascript:alert(1)', fromPrice: { amount: 12, currencyCode: 'USD' }, venue: { locationName: 'Hall', state: 'Lagos', city: 'Ikeja', latitude: 51.5, longitude: -0.1 } })])[0];
  assert.equal(odd.name, 'BIG NIGHT <b>x</b>');
  assert.equal(odd.imageUrl, null);
  assert.equal(odd.priceNgn, null);
  assert.deepEqual([odd.lat, odd.lng], [null, null]);
  for (const junk of [null, 'x', [], {}, { success: true }, { success: true, data: { items: 'no' } }]) assert.equal(S.parseNairaboxList(junk, SEEN_ON), null);
});

test('Nairabox reader: one polite look per new event, for its kind only; a known one costs nothing more', async () => {
  const asked = [];
  const get = async (url) => {
    asked.push(url);
    if (url.includes('/events/discover')) return page(sites.nairaboxList);
    if (url.endsWith('/events/kizz-daniel-live')) return page({ success: true, data: { status: 'published', categories: [{ name: 'Business & Career' }], organizer: { name: 'A Person', email: 'a@b.test' } } });
    return page(sites.nairaboxEvent);
  };
  const source = S.nairaboxSource(get, 0);
  const read = await source.read(SEEN_ON, new Set(['the-captain-bnxn', 'lagos-homecoming']));
  assert.equal(read.complete, true);
  assert.equal(read.events.find((e) => e.sourceId === 'kizz-daniel-live').kind, 'conference');
  assert.equal(read.events.find((e) => e.sourceId === 'the-captain-bnxn').kind, 'party');
  assert.equal(asked.some((u) => u.endsWith('/the-captain-bnxn') || u.endsWith('/lagos-homecoming')), false);
  assert.equal(JSON.stringify(read).includes('a@b.test') || JSON.stringify(read).includes('A Person'), false);
  // Gone only when the site says so; anything else is "cannot tell".
  assert.equal(await S.nairaboxSource(async () => page('', 404), 0).stillThere('x-y'), false);
  assert.equal(await S.nairaboxSource(async () => page({ success: true, data: { status: 'cancelled' } }), 0).stillThere('x-y'), false);
  assert.equal(await S.nairaboxSource(async () => page({ success: true, data: { status: 'published' } }), 0).stillThere('x-y'), true);
  assert.equal(await S.nairaboxSource(async () => page('oops', 500), 0).stillThere('x-y'), null);
  assert.equal(await S.nairaboxSource(async () => { throw new Error('timeout'); }, 0).stillThere('x-y'), null);
  // A list that will not read stops the read: nothing is taken as gone.
  await assert.rejects(S.nairaboxSource(async () => page('<html>busy</html>', 503), 0).read(SEEN_ON, new Set()));
});

test('Tivavo: the sitemap names the pages; each page gives the event, its lowest price, sold out, cancelled', async () => {
  const xml = '<urlset><url><loc>https://tivavo.com/discover</loc></url><url><loc>https://tivavo.com/events/a-party</loc></url><url><loc>https://evil.test/events/x</loc></url><url><loc>https://tivavo.com/events/a-party</loc></url><url><loc>https://tivavo.com/events/b_2</loc></url></urlset>';
  assert.deepEqual(S.parseTivavoSitemap(xml), ['a-party', 'b_2']);
  const real = S.parseTivavoPage(tivavoHtml(sites.tivavoEvent), 'party-like-lagos-with-dj-muziaskill', SEEN_ON);
  assert.equal(real.priceNgn, 2000);
  assert.equal(real.soldOut, false);
  assert.equal(real.startsAt.toISOString(), '2026-12-19T18:00:00.000Z');
  assert.equal(real.ticketUrl, 'https://tivavo.com/events/party-like-lagos-with-dj-muziaskill');
  assert.ok(real.lat > 6.2 && real.lng > 2.6);
  const with_ = (over) => S.parseTivavoPage(tivavoHtml({ ...sites.tivavoEvent, ...over }), 'x', SEEN_ON);
  assert.equal(with_({ eventStatus: 'https://schema.org/EventCancelled' }), 'off');
  assert.equal(with_({ eventStatus: 'https://schema.org/EventPostponed' }), 'off');
  assert.equal(with_({ eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode' }), null);
  assert.equal(with_({ location: { name: 'Hall', address: { addressLocality: 'Abuja', addressRegion: 'FCT' } } }), null);
  const sold = with_({ offers: sites.tivavoEvent.offers.map((o) => ({ ...o, availability: 'https://schema.org/SoldOut' })) });
  assert.deepEqual([sold.soldOut, sold.priceNgn], [true, 2000]);
  // The cheapest ticket still on sale, not one that is gone.
  const some = with_({ offers: sites.tivavoEvent.offers.map((o, i) => (i === 0 ? { ...o, availability: 'https://schema.org/SoldOut' } : o)) });
  assert.deepEqual([some.soldOut, some.priceNgn], [false, 5000]);
  assert.equal(with_({ offers: [] }).priceNgn, null);
  assert.equal(S.parseTivavoPage('<script type="application/ld+json">{not json</script>', 'x', SEEN_ON), null);
  assert.equal(S.parseTivavoPage('<html>nothing</html>', 'x', SEEN_ON), null);

  // The reader: a page that will not load makes the read incomplete (so nothing is taken as gone).
  const get = async (url) => (url.endsWith('sitemap.xml') ? page(xml) : url.endsWith('/a-party') ? page(tivavoHtml(sites.tivavoEvent)) : page('busy', 503));
  const read = await S.tivavoSource(get, 0).read(SEEN_ON, new Set());
  assert.deepEqual([read.events.length, read.complete], [1, false]);
});

test('only the allowed sites are ever fetched', async () => {
  for (const url of ['https://example.com/x', 'https://tix.dot360.co/events', 'https://cene.xyz/events', 'https://www.eventbrite.com/d/nigeria--lagos/events/', 'https://lu.ma/lagos', 'https://membrs.xyz/', 'https://tivavo.com.evil.test/events/x', 'http://169.254.169.254/latest/meta-data']) {
    await assert.rejects(S.fetchPage(url), /not a site the events worker reads/);
  }
});

/* ── what the worker does with it ───────────────────────────────────────── */

test('a new find waits for a yes; one a person already listed is live at once; a second listing of it is not a find', async () => {
  const listed = event('listed', 5, { ticketUrl: 'https://www.nairabox.com/events/blownboy' });
  const state = { events: [event('copy', 5, { name: listed.name.toUpperCase() + '!' }), listed, event('new', 6)] };
  const s = site('first', state);
  const tell = teller();
  const done = await run([s], tell);
  assert.deepEqual([done.live, done.found, done.asked], [1, 1, 1]);
  assert.equal((await rowOf(s, 'listed')).status, 'LIVE');
  assert.equal(await rowOf(s, 'copy'), null);
  const found = await rowOf(s, 'new');
  assert.equal(found.status, 'FOUND');
  assert.ok(found.askedAt);
  assert.deepEqual(tell.asked, ['new']);
  // Read again: nobody is asked twice, nothing is added twice.
  const again = teller();
  const second = await run([s], again);
  assert.deepEqual([second.live, second.found, second.asked, again.asked.length], [0, 0, 0, 0]);
  // The page: the live one only; the waiting one is nowhere on it.
  const list = (await call('GET', '/events')).body;
  assert.equal(list.events.some((e) => e.ticketUrl === listed.ticketUrl && e.source === s.name), true);
  assert.equal(list.events.some((e) => e.ticketUrl === found.ticketUrl), false);
  assert.equal(list.off.includes(found.ticketUrl), false);
});

test('a question nobody received is asked again; at most ten in one read, the soonest first', async () => {
  const state = { events: Array.from({ length: 12 }, (_, i) => event(`n${String(i).padStart(2, '0')}`, 40 - i)) };
  const s = site('many', state);
  const deaf = teller(false);
  assert.equal((await run([s], deaf)).asked, 0);
  assert.equal(deaf.asked.length, 10);
  assert.equal((await rowOf(s, 'n11')).askedAt, null);
  const tell = teller();
  assert.equal((await run([s], tell)).asked, 10);
  assert.deepEqual(tell.asked, ['n11', 'n10', 'n09', 'n08', 'n07', 'n06', 'n05', 'n04', 'n03', 'n02']);
  const rest = teller();
  await run([s], rest);
  assert.deepEqual(rest.asked, ['n01', 'n00']);
  const quiet = teller();
  await run([s], quiet);
  assert.equal(quiet.asked.length, 0);
});

test('the first answer counts; yes puts it on the page, no keeps it off for good', async () => {
  const state = { events: [event('yes', 7, { priceNgn: 0 }), event('no', 8, { priceNgn: null })] };
  const s = site('answers', state);
  await run([s], teller());
  const yes = await rowOf(s, 'yes'); const no = await rowOf(s, 'no');
  assert.equal((await call('POST', '/events/decide', { id: yes.id, yes: true, by: 'Timi' })).status, 401);
  assert.equal((await call('POST', '/events/decide', { id: yes.id, yes: true, by: 'Timi' }, 'wrong-key-of-same-size')).status, 401);
  assert.equal((await call('POST', '/events/decide?nokey=1', { id: yes.id, yes: true }, '')).status, 401);
  assert.equal((await rowOf(s, 'yes')).status, 'FOUND');
  assert.equal((await call('POST', '/events/decide', { id: 'x', yes: true }, KEY)).status, 400);
  assert.equal((await call('POST', '/events/decide', { id: yes.id, yes: 'true' }, KEY)).status, 400);
  assert.equal((await call('POST', '/events/decide', { id: randomUUID(), yes: true }, KEY)).status, 404);
  const first = await call('POST', '/events/decide', { id: yes.id, yes: true, by: 'Timi' }, KEY);
  assert.deepEqual([first.status, first.body.changed, first.body.status, first.body.by], [200, true, 'LIVE', 'Timi']);
  const late = await call('POST', '/events/decide', { id: yes.id, yes: false, by: 'Ada' }, KEY);
  assert.deepEqual([late.body.changed, late.body.status, late.body.by], [false, 'LIVE', 'Timi']);
  assert.equal((await call('POST', '/events/decide', { id: no.id, yes: false, by: 'Ada' }, KEY)).body.status, 'SKIPPED');

  const list = (await call('GET', '/events')).body;
  const card = list.events.find((e) => e.id === `${s.name}-yes`);
  const lagos = new Date(yes.startsAt.getTime() + 3600_000).toISOString();
  assert.deepEqual([card.date, card.time, card.price, card.priceNgn, card.soldOut, card.kind], [lagos.slice(0, 10), '17:00', 'Free', 0, false, 'party']);
  assert.equal(list.events.some((e) => e.id === `${s.name}-no`), false);
  assert.equal(list.off.includes(no.ticketUrl), true);
  // Seen again on the site: a no stays a no, and nobody is asked again.
  const tell = teller();
  await run([s], tell);
  assert.equal((await rowOf(s, 'no')).status, 'SKIPPED');
  assert.equal(tell.asked.length, 0);
  assert.equal((await call('PUT', '/events')).status, 405);
  assert.equal((await call('GET', '/events/decide')).status, 405);
});

test('one already on the page follows the site: a moved date, the price, sold out', async () => {
  const state = { events: [event('moves', 9)] };
  const s = site('follow', state);
  await run([s], teller());
  await eventListingClient.decide((await rowOf(s, 'moves')).id, true, 'Timi', new Date());
  const later = new Date(state.events[0].startsAt.getTime() + DAY + 2 * 3600_000);
  state.events = [event('moves', 9, { startsAt: later, priceNgn: 8000, soldOut: true })];
  const tell = teller();
  const done = await run([s], tell);
  assert.equal(done.moved, 1);
  assert.equal(tell.notes.length, 1);
  assert.match(tell.notes[0], /moved/);
  const card = (await call('GET', '/events')).body.events.find((e) => e.id === `${s.name}-moves`);
  assert.deepEqual([card.price, card.soldOut, card.time], ['From ₦8,000', true, '19:00']);
  // Nothing moved: nothing said.
  const quiet = teller();
  await run([s], quiet);
  assert.equal(quiet.notes.length, 0);
});

test('off the page only when the site says it is gone; back when it is back; a site that is down changes nothing', async () => {
  const state = { events: [event('stays', 10), event('goes', 11), event('unsure', 12)], there: {} };
  const s = site('gone', state);
  await run([s], teller());
  for (const id of ['stays', 'goes', 'unsure']) await eventListingClient.decide((await rowOf(s, id)).id, true, 'Timi', new Date());
  const all = state.events;

  // The site is down: nothing is touched, and it is named.
  state.down = true;
  const down = await run([s], teller());
  assert.deepEqual(down.failed, ['gone']);
  assert.equal((await rowOf(s, 'goes')).status, 'LIVE');
  state.down = false;

  // Part of the site did not answer: missing ones are not even looked up.
  state.events = [all[0]]; state.complete = false;
  await run([s], teller());
  assert.equal(s.looks.length, 0);
  assert.equal((await rowOf(s, 'goes')).status, 'LIVE');

  // A whole read without them: one the site says is gone, one it says is there, one it cannot say.
  state.complete = true; state.there = { goes: false, unsure: null };
  const tell = teller();
  const done = await run([s], tell);
  assert.equal(done.gone, 1);
  assert.deepEqual([(await rowOf(s, 'stays')).status, (await rowOf(s, 'goes')).status, (await rowOf(s, 'unsure')).status], ['LIVE', 'GONE', 'LIVE']);
  assert.equal(tell.notes.length, 1);
  assert.match(tell.notes[0], /no longer on gone/);
  const list = (await call('GET', '/events')).body;
  assert.equal(list.off.includes(all[1].ticketUrl), true);
  assert.equal(list.events.some((e) => e.id === `${s.name}-goes`), false);
  // A tap that comes after it is gone changes nothing.
  assert.deepEqual((await eventListingClient.decide((await rowOf(s, 'goes')).id, true, 'Ada', new Date())).changed, false);

  // Back on the site: back on the page, as the person had decided.
  state.events = all;
  const back = teller();
  await run([s], back);
  assert.equal((await rowOf(s, 'goes')).status, 'LIVE');
  assert.match(back.notes[0], /is back/);
});

test('an event that is over leaves the page by itself', async () => {
  const s = site('over', { events: [] });
  await eventListingClient.add({ ...event('old', 0, { startsAt: new Date(Date.now() - 2 * DAY) }), source: s.name }, true, new Date());
  await eventListingClient.add({ ...event('lastnight', 0, { startsAt: new Date(Date.now() - 6 * 3600_000) }), source: s.name }, true, new Date());
  const list = (await call('GET', '/events')).body;
  assert.equal(list.events.some((e) => e.id === `${s.name}-old`), false);
  // Last night's is still handed over: the website keeps a party until 6 the next morning.
  assert.equal(list.events.some((e) => e.id === `${s.name}-lastnight`), true);
});

test('the question: the facts, safe to show, two buttons that fit', async () => {
  const s = site('ask', { events: [event('q', 3, { name: `Rock & <b>Roll</b> ${RUN}`, kind: 'conference', soldOut: true })] });
  await run([s], teller());
  const m = W.askMessage(await rowOf(s, 'q'), 'Nairabox');
  assert.match(m.html, /Rock &amp; &lt;b&gt;Roll&lt;\/b&gt;/);
  assert.match(m.html, /From ₦5,000 · Conference · Sold out/);
  assert.match(m.html, /On Nairabox/);
  const buttons = m.extra.reply_markup.inline_keyboard[0];
  assert.deepEqual(buttons.map((b) => b.callback_data.slice(0, 5)), ['ev:y:', 'ev:n:']);
  for (const b of buttons) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
});

/* ── the one list a rider is shown ──────────────────────────────────────── */

test('the one list: the hand-checked events, kept true by the worker, the soonest first', async () => {
  const NOW = new Date('2026-12-05T11:00:00Z');
  const row = (ticketUrl, over = {}) => ({ source: 'nairabox', sourceId: 'x', kind: 'party', name: 'THE SITE NAME', startsAt: new Date('2026-12-19T16:00:00Z'), venue: 'THE SITE VENUE', area: 'Lagos', priceNgn: 35000, soldOut: false, imageUrl: 'https://x.test/p.webp', ticketUrl, status: 'LIVE', ...over });
  const get = (list, id) => list.find((e) => e.id === id);
  const BNXN = 'https://www.nairabox.com/events/the-captain-bnxn';

  // Nothing from the worker: the 24 as written, in order, none sold out.
  const plain = shownEvents(LISTED_EVENTS, [], [], NOW);
  assert.equal(plain.length, 24);
  assert.deepEqual([plain[0].id, plain[23].id], ['trade-shift', 'big-performer']);
  // Gen Z Fest (26 Dec 2026): on the list, before the event of its day that has no time, with the venue Book a ride types.
  assert.deepEqual(plain.filter((e) => e.date === '2026-12-27').map((e) => e.id), ['genz-fest', 'detty-summer-walker']);
  assert.deepEqual([get(plain, 'genz-fest').venue, get(plain, 'genz-fest').area, get(plain, 'genz-fest').time], ['Nautica Beach Resort', 'Elegushi, Lekki', '19:00']);
  assert.deepEqual(plain.filter((e) => e.date === '2026-12-21').map((e) => e.id), ['plug-the-ox', 'rhythm-unplugged', 'detty-lauryn-hill']);
  assert.equal(plain.every((e) => e.soldOut === false), true);
  assert.equal(new Set(plain.map((e) => e.id)).size, 24);
  for (const e of plain) { assert.match(e.ticketUrl, /^https:\/\//); assert.match(e.image, /^https:\/\//); assert.match(e.date, /^2026-12-\d\d$/); assert.ok(e.name && e.venue && e.area); }

  // Followed and unchanged: our words and poster, exactly as written.
  assert.deepEqual(get(shownEvents(LISTED_EVENTS, [row(BNXN)], [], NOW), 'captain-bnxn'), { ...get(plain, 'captain-bnxn') });
  // The site moved it, changed the price, sold out: the card follows; the name, act and place stay ours.
  const moved = get(shownEvents(LISTED_EVENTS, [row(BNXN, { startsAt: new Date('2026-12-20T17:30:00Z'), priceNgn: 40000, soldOut: true })], [], NOW), 'captain-bnxn');
  assert.deepEqual([moved.date, moved.time, moved.price, moved.soldOut, moved.name, moved.act, moved.venue], ['2026-12-20', '18:30', 'From ₦40,000', true, 'The Captain BNXN', 'BNXN', 'The Lekki Coliseum']);
  // "Free before 5:30 PM" stays while the site says free; a price where we wrote none is filled in; no price from the site keeps ours.
  const HOME = 'https://www.nairabox.com/events/lagos-homecoming';
  assert.equal(get(shownEvents(LISTED_EVENTS, [row(HOME, { startsAt: new Date('2026-12-23T15:00:00Z'), priceNgn: 0 })], [], NOW), 'lagos-homecoming').price, 'Free before 5:30 PM');
  assert.equal(get(shownEvents(LISTED_EVENTS, [row(HOME, { startsAt: new Date('2026-12-23T15:00:00Z'), priceNgn: 5000 })], [], NOW), 'lagos-homecoming').price, 'From ₦5,000');
  const RAVE = 'https://tivavo.com/events/party-like-lagos-with-dj-muziaskill';
  assert.equal(get(plain, 'voltage-rave').price, undefined);
  assert.equal(get(shownEvents(LISTED_EVENTS, [row(RAVE, { startsAt: new Date('2026-12-19T18:00:00Z'), priceNgn: 2000 })], [], NOW), 'voltage-rave').price, 'From ₦2,000');
  assert.equal(get(shownEvents(LISTED_EVENTS, [row(BNXN, { priceNgn: null })], [], NOW), 'captain-bnxn').price, 'From ₦35,000');
  // Taken down, cancelled or refused: it leaves.
  const off = shownEvents(LISTED_EVENTS, [], ['https://www.nairabox.com/events/blownboy'], NOW);
  assert.deepEqual([off.length, get(off, 'blownboy')], [23, undefined]);
  // One the team said yes to joins in its place by time, with what the site gives.
  const kizz = row('https://www.nairabox.com/events/kizz-daniel-live', { sourceId: 'kizz-daniel-live', name: 'KIZZ DANIEL LIVE', startsAt: new Date('2026-12-29T21:00:00Z'), venue: 'Eko Hotel And Suites', priceNgn: 50000 });
  const joined = shownEvents(LISTED_EVENTS, [kizz], [], NOW);
  assert.deepEqual(joined.slice(-2).map((e) => e.id), ['nairabox-kizz-daniel-live', 'big-performer']);
  assert.deepEqual(get(joined, 'nairabox-kizz-daniel-live'), { id: 'nairabox-kizz-daniel-live', kind: 'party', name: 'KIZZ DANIEL LIVE', date: '2026-12-29', time: '22:00', venue: 'Eko Hotel And Suites', area: 'Lagos', soldOut: false, ticketUrl: 'https://www.nairabox.com/events/kizz-daniel-live', price: 'From ₦50,000', image: 'https://x.test/p.webp' });
  // A party stays through its night and leaves at 6 the next morning in Lagos; after the last one, nothing.
  const ids = (at) => shownEvents(LISTED_EVENTS, [], [], new Date(at)).map((e) => e.id);
  assert.equal(ids('2026-12-12T04:59:00Z').includes('lagos-feat-paris'), true);
  assert.equal(ids('2026-12-12T05:00:00Z').includes('lagos-feat-paris'), false);
  assert.deepEqual(ids('2026-12-31T05:00:00Z'), []);

  // The route hands the same list over, beside what the website already reads.
  const s = site('all', { events: [event('far', 20, { priceNgn: 0 })] });
  await run([s], teller());
  await eventListingClient.decide((await rowOf(s, 'far')).id, true, 'Timi', new Date());
  const body = (await call('GET', '/events')).body;
  assert.deepEqual(Object.keys(body).sort(), ['all', 'events', 'off']);
  const far = body.all.find((e) => e.id === `${s.name}-far`);
  assert.deepEqual([far.kind, far.price, far.soldOut, far.venue, far.time], ['party', 'Free', false, 'The Hall', '17:00']);
  assert.deepEqual(body.all.map((e) => `${e.date} ${e.time ?? '23:59'}`), [...body.all.map((e) => `${e.date} ${e.time ?? '23:59'}`)].sort());
});

/* ── when it runs ───────────────────────────────────────────────────────── */

test('the daily read: off unless switched on, in waking hours, once a day; a site that failed is tried again sooner', async () => {
  const store = new Map();
  const redis = { setIfNotExists: async (k, v, ttl) => (store.has(k) ? false : (store.set(k, ttl), true)), set: async (k, v, ttl) => { store.set(k, ttl); } };
  const ok = { found: 0, live: 0, moved: 0, gone: 0, asked: 0, failed: [] };
  let runs = 0;
  const go = (at, result = ok) => W.eventsToday(redis, new Date(at), async () => { runs += 1; if (result instanceof Error) throw result; return result; });
  const before = process.env.EVENTS_WORKER;
  try {
    delete process.env.EVENTS_WORKER;
    assert.equal(await go('2026-12-07T10:00:00Z'), null);
    process.env.EVENTS_WORKER = 'on';
    assert.equal(await go('2026-12-07T06:30:00Z'), null); // 7:30 am in Lagos
    assert.equal(await go('2026-12-07T21:00:00Z'), null); // 10 pm in Lagos
    assert.equal(runs, 0);
    assert.deepEqual(await go('2026-12-07T08:05:00Z'), ok); // 9:05 am
    assert.equal(await go('2026-12-07T09:05:00Z'), null);
    assert.equal(runs, 1);
    assert.equal(store.get('events:worker:2026-12-07'), 86_400);
    assert.equal((await go('2026-12-08T10:00:00Z', { ...ok, failed: ['Nairabox'] })).failed.length, 1);
    assert.equal(store.get('events:worker:2026-12-08'), 7200);
    assert.equal(await go('2026-12-09T10:00:00Z', new Error('database away')), null);
    assert.equal(store.get('events:worker:2026-12-09'), 7200);
  } finally {
    if (before === undefined) delete process.env.EVENTS_WORKER; else process.env.EVENTS_WORKER = before;
  }
});

/* ── the tap on Telegram ────────────────────────────────────────────────── */

test('the buttons: only the team, the first tap decides, the buttons go once answered', async () => {
  const { eventButton, isEventButton } = await import('../scripts/event-buttons.mjs');
  const id = randomUUID();
  const tap = (data, chat = '111') => ({ id: 'q1', data, from: { first_name: 'Timi', last_name: 'O' }, message: { message_id: 9, chat: { id: Number(chat) } } });
  const world = (decide) => {
    const w = { calls: [], decided: [] };
    w.deps = { isMember: (chat) => chat === '111', decide: async (...args) => { w.decided.push(args); return decide(...args); }, api: async (method, body) => { w.calls.push([method, body]); return { ok: true }; } };
    return w;
  };
  assert.equal(isEventButton(tap(`ev:y:${id}`)), true);
  assert.equal(isEventButton({ data: 'other:1' }), false);

  const outsider = world(() => ({ changed: true, status: 'LIVE', by: 'X' }));
  await eventButton(tap(`ev:y:${id}`, '222'), outsider.deps);
  assert.equal(outsider.decided.length, 0);
  assert.deepEqual(outsider.calls.map((c) => c[0]), ['answerCallbackQuery']);

  const yes = world(() => ({ changed: true, status: 'LIVE', name: 'P', by: 'Timi O' }));
  await eventButton(tap(`ev:y:${id}`), yes.deps);
  assert.deepEqual(yes.decided, [[id, true, 'Timi O']]);
  assert.deepEqual(yes.calls.map((c) => c[0]), ['answerCallbackQuery', 'editMessageReplyMarkup']);
  assert.equal(yes.calls[1][1].reply_markup.inline_keyboard[0][0].text, '✅ Added by Timi O');
  assert.deepEqual([yes.calls[1][1].chat_id, yes.calls[1][1].message_id], ['111', 9]);

  const no = world(() => ({ changed: true, status: 'SKIPPED', by: 'Timi O' }));
  await eventButton(tap(`ev:n:${id}`), no.deps);
  assert.deepEqual(no.decided, [[id, false, 'Timi O']]);
  assert.equal(no.calls[1][1].reply_markup.inline_keyboard[0][0].text, '❌ Left out by Timi O');

  // Someone else had already answered: this tap is told so, and changes nothing.
  const late = world(() => ({ changed: false, status: 'LIVE', by: 'Ada' }));
  await eventButton(tap(`ev:n:${id}`), late.deps);
  assert.equal(late.calls[0][1].text, '✅ Added by Ada');

  // The gateway is away: the buttons stay, to tap again.
  const away = world(() => { throw new Error('ECONNREFUSED'); });
  await eventButton(tap(`ev:y:${id}`), away.deps);
  assert.deepEqual(away.calls.map((c) => c[0]), ['answerCallbackQuery']);

  // The line left after an answer, or anything not ours: nothing is decided.
  for (const data of ['ev:done', 'ev:y:not-an-id', `ev:x:${id}`, `ev:y:${id}; drop`]) {
    const w = world(() => ({ changed: true, status: 'LIVE' }));
    await eventButton(tap(data), w.deps);
    assert.equal(w.decided.length, 0);
  }
});

/* ── the taps ───────────────────────────────────────────────────────────── */

test('a tap on Get ticket or Book a ride is counted: from the app or the WhatsApp page, only for an event on the list', async () => {
  const s = site('taps', { events: [event('on', 5), event('waiting', 6)] });
  await run([s], teller());
  await call('POST', '/events/decide', { id: (await rowOf(s, 'on')).id, yes: true, by: 'Timi' }, KEY);
  const id = `${s.name}-on`;
  const ada = `${RUN}-ada`; const bola = `${RUN}-bola`;
  const app = (user) => createLocalAccessToken(user, SECRET);
  const page = (user) => createWalletPageToken(user, 'ride', SECRET);
  const kept = () => prisma.userActivityEvent.findMany({ where: { userId: { startsWith: RUN } }, orderBy: { createdAt: 'asc' } });

  // Nobody, a made-up token, another secret's token, a wallet link: not counted, and told so.
  assert.equal((await tap(null, { id, tap: 'get_ticket' })).status, 401);
  assert.equal((await tap('a.b.c', { id, tap: 'get_ticket' })).status, 401);
  assert.equal((await tap(createLocalAccessToken(ada, `${SECRET}-other`), { id, tap: 'get_ticket' })).status, 401);
  assert.equal((await tap(createWalletPageToken(ada, 'wallet', SECRET), { id, tap: 'get_ticket' })).status, 401);
  // Not a tap we count, no event named, not JSON.
  assert.equal((await tap(app(ada), { id, tap: 'follow' })).status, 400);
  assert.equal((await tap(app(ada), { id, tap: 'constructor' })).status, 400);
  assert.equal((await tap(app(ada), { tap: 'get_ticket' })).status, 400);
  assert.equal((await tap(app(ada), '{')).status, 400);
  assert.equal((await fetch(`${base}/events/tap`)).status, 405);
  // An event that is not on the list (never listed, or still waiting for a yes): answered, not kept.
  assert.deepEqual(await tap(app(ada), { id: 'no-such-event', tap: 'get_ticket' }), { status: 202, body: { ok: true, kept: false } });
  assert.deepEqual(await tap(app(ada), { id: `${s.name}-waiting`, tap: 'get_ticket' }), { status: 202, body: { ok: true, kept: false } });
  assert.equal((await kept()).length, 0);

  assert.deepEqual(await tap(app(ada), { id, tap: 'get_ticket', name: 'typed in', userId: bola }), { status: 202, body: { ok: true, kept: true } });
  assert.equal((await tap(app(ada), { id, tap: 'get_ticket' })).body.kept, true);
  assert.equal((await tap(app(ada), { id, tap: 'book_ride' })).body.kept, true);
  assert.equal((await tap(page(bola), { id, tap: 'get_ticket' })).body.kept, true);
  const rows = await kept();
  assert.deepEqual(rows.map((r) => [r.userId, r.eventType, r.source]), [
    [ada, 'events_get_ticket', 'app'], [ada, 'events_get_ticket', 'app'], [ada, 'events_book_ride', 'app'], [bola, 'events_get_ticket', 'events_page'],
  ]);
  assert.deepEqual(rows[0].metadata, { eventId: id, name: `Party ${RUN} on`, kind: 'party' }, 'the list\'s own name: nothing typed in is stored');
  assert.equal(rows.every((r) => r.rideId === null), true);

  // The count: per event, per tap, per place; taps and different people.
  const mine = (await activityClient.eventTaps(new Date(Date.now() - 60_000))).filter((r) => r.eventId === id);
  const line = (eventType, source) => { const r = mine.find((x) => x.eventType === eventType && x.source === source); return r ? [r.name, r.taps, r.people] : null; };
  assert.deepEqual(line('events_get_ticket', 'app'), [`Party ${RUN} on`, 2, 1]);
  assert.deepEqual(line('events_book_ride', 'app'), [`Party ${RUN} on`, 1, 1]);
  assert.deepEqual(line('events_get_ticket', 'events_page'), [`Party ${RUN} on`, 1, 1]);
  assert.equal(mine.length, 3);
  assert.equal((await activityClient.eventTaps(new Date(Date.now() + 60_000))).length, 0);

  // More than a thumb sends in a minute: answered all the same, no longer kept; another person is not held back.
  const before = (await kept()).length;
  counts.set(`events:tap:${ada}`, 30);
  assert.deepEqual(await tap(app(ada), { id, tap: 'get_ticket' }), { status: 202, body: { ok: true, kept: false } });
  assert.equal((await tap(page(bola), { id, tap: 'book_ride' })).body.kept, true);
  assert.equal((await kept()).length, before + 1);
});
