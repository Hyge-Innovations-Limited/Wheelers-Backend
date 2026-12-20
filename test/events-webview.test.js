// The events page WhatsApp opens (Timi, 5 Dec 2026), on the page's real script: the server's one list drawn as the
// app's cards, no ticket link anywhere (20 Dec 2026), Book a ride to the ride page with the venue in its link.
//   node --test test/events-webview.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WIDGET = path.join(__dirname, '../apps/api-gateway/widget');
const COMMON = fs.readFileSync(path.join(WIDGET, 'wallet/common.js'), 'utf8');
const EVENTS = fs.readFileSync(path.join(WIDGET, 'events/events.js'), 'utf8');
const HTML = fs.readFileSync(path.join(WIDGET, 'events/events.html'), 'utf8');

function makeElement(tag, id) {
  const listeners = {};
  const node = {
    tag, id, children: [], attrs: {}, className: '', textContent: '', hidden: false,
    set innerHTML(v) { if (v === '') node.children = []; },
    appendChild(child) { node.children.push(child); return child; },
    setAttribute(k, v) { node.attrs[k] = String(v); }, getAttribute(k) { return node.attrs[k] === undefined ? null : node.attrs[k]; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type) { (listeners[type] || []).forEach((fn) => fn({})); },
    click() { node.fire('click'); },
    querySelectorAll() { return node.children; },
  };
  return node;
}
const all = (node, test, out = []) => { (node.children || []).forEach((c) => { if (test(c)) out.push(c); all(c, test, out); }); return out; };
const byClass = (node, name) => all(node, (c) => c.className.split(' ').includes(name));
const text = (node, name) => byClass(node, name).map((c) => c.textContent).join(' ');

/** The page, opened with `hash`; `answer()` is what GET /events says each time it is asked. */
async function openPage(answer, hash = '#t=ride-token') {
  const views = ['loading', 'list', 'empty', 'failed', 'fatal'].map((name) => { const s = makeElement('section'); s.attrs['data-view'] = name; s.hidden = name !== 'loading'; return s; });
  const elements = { chips: makeElement('div', 'chips'), list: makeElement('div', 'list'), retry: makeElement('button', 'retry'), 'fatal-message': makeElement('p', 'fatal-message') };
  elements.chips.hidden = true;
  for (const show of ['all', 'party', 'conference']) { const b = makeElement('button'); b.attrs['data-show'] = show; elements.chips.children.push(b); }
  const asked = [];
  const taps = [];
  let tapsFail = false;
  const stored = {};
  const window = { location: { hash, pathname: '/widget/events/events.html' }, addEventListener() {}, scrollTo() { window.scrolled = (window.scrolled || 0) + 1; } };
  const document = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: (q) => (q === '[data-view]' ? views : []),
    createElement: (tag) => makeElement(tag),
    addEventListener() {},
  };
  const sandbox = {
    window, document, console, Promise, JSON, Math, Date, Object, Array, String, Number, Boolean, Error, RegExp, encodeURIComponent, decodeURIComponent,
    history: { replaceState() { window.location.hash = ''; }, pushState() {} },
    sessionStorage: { getItem: (k) => stored[k] || null, setItem: (k, v) => { stored[k] = v; } },
    fetch: async (url, init) => {
      if (url === '/events/tap') {
        taps.push({ ...init, body: JSON.parse(init.body) });
        if (tapsFail) throw new Error('offline');
        return { ok: true, status: 202, json: async () => ({ ok: true, kept: true }) };
      }
      asked.push({ url, headers: (init && init.headers) || null });
      const said = await answer();
      return { ok: said.status === 200, status: said.status, json: async () => said.json };
    },
  };
  window.window = window;
  vm.createContext(sandbox);
  vm.runInContext(COMMON, sandbox);
  vm.runInContext(EVENTS, sandbox);
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  return {
    elements, asked, taps, settle, window,
    failTaps: () => { tapsFail = true; },
    view: () => views.filter((v) => !v.hidden).map((v) => v.attrs['data-view']).join(','),
    cards: () => byClass(elements.list, 'event'),
    names: () => byClass(elements.list, 'event-name').map((n) => n.textContent),
    chip: (show) => elements.chips.children.find((b) => b.attrs['data-show'] === show),
  };
}

const DAY = 86400e3;
const lagosDate = (at) => new Date(at + 3600e3).toISOString().slice(0, 10);
const captain = {
  id: 'the-captain-bnxn', kind: 'party', name: 'The Captain BNXN', act: 'BNXN', date: lagosDate(Date.now() + 3 * DAY), time: '17:00',
  venue: 'The Lekki Coliseum', area: 'Lekki Phase 1', price: 'From ₦35,000', soldOut: false,
  image: 'https://cdn.nairabox.com/posters/captain.jpg', ticketUrl: 'https://www.nairabox.com/events/the-captain-bnxn',
};
const headstart = {
  id: 'the-headstart-2027', kind: 'conference', name: 'The Headstart 2027', date: lagosDate(Date.now() + 2 * DAY), time: '10:00',
  venue: 'The Green Arena', area: 'Gbagada', price: 'Free', soldOut: false, ticketUrl: 'https://tix.africa/headstart',
};
const says = (events) => async () => ({ status: 200, json: { events: [], off: [], all: events } });

test('the page keeps to our own files: one stylesheet, two scripts, nothing inline', () => {
  assert.deepEqual([...HTML.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]), ['../wallet/common.js', 'events.js']);
  assert.doesNotMatch(HTML, /<script(?![^>]*src=)|<style|style="|onclick=|https?:\/\//, 'the page rule (CSP) allows no inline script or style');
});

test('the list as the app draws it: the day, the name, who is on, the time and place, the price, Book a ride', async () => {
  const page = await openPage(says([headstart, captain]));
  assert.equal(page.view(), 'list');
  assert.equal(page.asked.length, 1);
  assert.equal(page.asked[0].url, '/events');
  assert.equal(page.asked[0].headers, null, 'the list is public: the link token is not sent for it');
  assert.deepEqual(page.names(), ['The Headstart 2027', 'The Captain BNXN'], 'in the server\'s order');

  const [conference, party] = page.cards();
  assert.equal(text(conference, 'tag'), 'CONFERENCE');
  assert.equal(text(conference, 'price-figure'), 'Free');
  assert.equal(text(conference, 'price-lead'), '');
  assert.equal(byClass(conference, 'poster-img').length, 0, 'no poster given: the name on ink');
  assert.equal(text(conference, 'poster-name'), 'The Headstart 2027');

  assert.equal(text(party, 'tag'), '');
  assert.equal(text(party, 'act'), 'BNXN');
  assert.equal(text(party, 'where'), '5 PM · The Lekki Coliseum, Lekki Phase 1');
  assert.deepEqual([text(party, 'price-lead'), text(party, 'price-figure')], ['FROM', '₦35,000']);
  const day = byClass(party, 'day')[0];
  assert.match(day.attrs['aria-label'], /^(SUN|MON|TUE|WED|THU|FRI|SAT) \d{1,2} [A-Z]{3}$/);
  const poster = byClass(party, 'poster-img')[0];
  assert.equal(poster.attrs.src, captain.image);
  assert.equal(poster.attrs.referrerpolicy, 'no-referrer');
  poster.fire('error');
  assert.equal(poster.hidden, true, 'a poster that does not load leaves the name on ink');
});

test('the one button is Book a ride, opening the ride page on Plan your trip with the venue in its link; no ticket link', async () => {
  const page = await openPage(says([captain]), '#t=ride%2Btoken');
  const buttons = byClass(page.cards()[0], 'btn');
  assert.equal(buttons.length, 1, 'Book a ride only: Get ticket is gone');
  const [ride] = buttons;
  const all = (node) => [node, ...node.children.flatMap(all)];
  const shown = page.cards().flatMap(all).flatMap((n) => [n.textContent, ...Object.values(n.attrs)]);
  assert.ok(!shown.some((v) => v.includes(captain.ticketUrl) || /ticket/i.test(v)), 'no ticket seller and no ticket word on the card');
  assert.equal(ride.textContent, 'Book a ride');
  assert.equal(ride.attrs.href, `../ride/ride.html#t=${encodeURIComponent('ride+token')}&go=plan&to=${encodeURIComponent('The Lekki Coliseum, Lekki Phase 1')}`);
  assert.equal(page.window.location.hash, '', 'the token is wiped from the address');
  assert.ok(!byClass(page.cards()[0], 'btn').some((b) => /follow/i.test(b.textContent)), 'nothing is asked first');
});

test('each tap on Book a ride is counted, signed with the link, sent to outlive the page; a count that fails changes nothing', async () => {
  const page = await openPage(says([headstart, captain]), '#t=ride-token');
  assert.equal(page.taps.length, 0, 'opening the page counts nothing');
  const [ride] = byClass(page.cards()[1], 'btn');
  ride.click();
  await page.settle();
  assert.deepEqual(page.taps.map((t) => t.body), [{ id: 'the-captain-bnxn', tap: 'book_ride' }]);
  for (const tap of page.taps) {
    assert.equal(tap.method, 'POST');
    assert.equal(tap.keepalive, true, 'the tap leaves the page: the count must outlive it');
    assert.deepEqual({ ...tap.headers }, { Authorization: 'Bearer ride-token', 'Content-Type': 'application/json' });
  }
  assert.match(ride.attrs.href, /^\.\.\/ride\/ride\.html#/, 'the button still goes where it went');

  page.failTaps();
  byClass(page.cards()[0], 'btn')[0].click();
  await page.settle();
  assert.equal(page.taps.length, 2);
  assert.equal(page.view(), 'list', 'a count that did not send shows nothing');
  assert.equal(page.asked.length, 1, 'and the list is not asked for again');
});

test('All / Parties / Conferences only when there is something of each; a tap filters without jumping to the top', async () => {
  const page = await openPage(says([headstart, captain]));
  assert.equal(page.elements.chips.hidden, false);
  const scrolls = page.window.scrolled;
  page.chip('party').click();
  assert.deepEqual(page.names(), ['The Captain BNXN']);
  assert.deepEqual(['all', 'party', 'conference'].map((s) => page.chip(s).attrs['aria-pressed']), ['false', 'true', 'false']);
  page.chip('conference').click();
  assert.deepEqual(page.names(), ['The Headstart 2027']);
  page.chip('all').click();
  assert.equal(page.names().length, 2);
  assert.equal(page.window.scrolled, scrolls);

  const one = await openPage(says([captain]));
  assert.equal(one.elements.chips.hidden, true);
});

test('each line is checked: only https links, a known kind, a real day; one that ended is left out; sold out says so', async () => {
  const page = await openPage(says([
    { ...captain, id: 'script', ticketUrl: 'javascript:alert(1)' },
    { ...captain, id: 'plain', ticketUrl: 'http://www.nairabox.com/events/x' },
    { ...captain, id: 'kind', kind: 'rave' },
    { ...captain, id: 'day', date: '19 Dec' },
    { ...captain, id: 'no-venue', venue: ' ' },
    { ...captain, id: 'over', name: 'Over', date: lagosDate(Date.now() - 3 * DAY) },
    { ...captain, id: 'sold', name: 'Sold', soldOut: true, image: 'http://cdn.example.com/a.jpg', time: '5pm' },
    captain, { ...captain }, null, 'an event',
  ]));
  assert.deepEqual(page.names(), ['Sold', 'The Captain BNXN']);
  const sold = page.cards()[0];
  assert.equal(text(sold, 'price-figure'), 'Sold out');
  assert.equal(byClass(sold, 'poster-img').length, 0, 'a poster that is not https is not asked for');
  assert.equal(text(sold, 'where'), 'The Lekki Coliseum, Lekki Phase 1', 'a time that is not a time is left out');
});

test('nothing on, an older server, not loaded and Try again, a link with no token', async () => {
  assert.equal((await openPage(says([]))).view(), 'empty');
  assert.equal((await openPage(async () => ({ status: 200, json: { events: [], off: [] } }))).view(), 'empty');

  let up = false;
  const page = await openPage(async () => (up ? { status: 200, json: { all: [captain] } } : { status: 503, json: {} }));
  assert.equal(page.view(), 'failed');
  up = true;
  page.elements.retry.click();
  await page.settle();
  assert.equal(page.view(), 'list');
  assert.deepEqual(page.names(), ['The Captain BNXN']);

  const bare = await openPage(says([captain]), '');
  assert.equal(bare.view(), 'fatal');
  assert.equal(bare.elements['fatal-message'].textContent, 'This link is not valid.');
  assert.equal(bare.asked.length, 0);
});

test('the page rule: posters may come from any https address; scripts, styles and requests stay ours', () => {
  const { eventsPageCsp } = require('../apps/api-gateway/dist/events/page-csp.js');
  const ours = "default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: https://*.tile.openstreetmap.org; connect-src 'self' wss://app.wheelersng.com; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const rule = eventsPageCsp(ours);
  assert.match(rule, /img-src 'self' data: https:;/);
  assert.equal(rule.replace(/img-src [^;]+;/, ''), ours.replace(/img-src [^;]+;/, ''), 'nothing else is loosened');
  assert.doesNotMatch(rule, /script-src|unsafe-inline|unsafe-eval/);
});
