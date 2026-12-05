// Where the chat's button opens the ride page (Timi, 30 Nov 2026): the trip's edit boxes, Plan your trip (from a shared
// pin), or whatever is true now instead; and an expired link asks for a fresh one to the rider's own WhatsApp.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/ride-page-go-step-webview.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WIDGET = path.join(__dirname, '../apps/api-gateway/widget');
const COMMON = fs.readFileSync(path.join(WIDGET, 'wallet/common.js'), 'utf8');
const RIDE = fs.readFileSync(path.join(WIDGET, 'ride/ride.js'), 'utf8');

function makeElement(id) {
  const listeners = {};
  const node = {
    id, lastChild: { textContent: '' }, parentNode: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } }, children: [], style: {}, dataset: {}, textContent: '', get innerHTML() { return ''; }, set innerHTML(v) { if (v === '') node.children.length = 0; }, value: '', disabled: false,
    hidden: /^(sheet-|overlay)/.test(id || ''), className: '', onclick: null, scrollTop: 0, attrs: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    appendChild(child) {
      const old = child.parentNode;
      if (old && old.children && old !== node) { const i = old.children.indexOf(child); if (i >= 0) old.children.splice(i, 1); }
      node.children.push(child); child.parentNode = node; return child;
    },
    removeChild() {}, insertBefore(child) { node.children.push(child); return child; },
    setAttribute(k, v) { node.attrs[k] = v; }, getAttribute(k) { return node.attrs[k] === undefined ? null : node.attrs[k]; },
    removeAttribute() {}, focus() {}, blur() {}, select() {}, scrollIntoView() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; },
    click() { (listeners.click || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, target: node })); if (node.onclick) node.onclick(); },
    fire(type, event) { (listeners[type] || []).forEach((fn) => fn(event || {})); },
    listeners,
  };
  return node;
}


/** The page, loaded. `server.state` is what /ride-page/state answers; `server.accept` answers /ride-page/accept. */
async function loadPage(server, hash = '#t=tok') {
  const elements = {};
  // The two boxes of Plan your trip say which they are in the page's own markup (ride.html).
  for (const [id, field] of [['plan-from', 'pickup'], ['plan-to', 'destination']]) { elements[id] = makeElement(id); elements[id].attrs['data-plan-input'] = field; }
  const timers = [];
  const clock = { skew: 0 };
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + clock.skew); }
    static now() { return RealDate.now() + clock.skew; }
  }
  const calls = [];
  const copied = [];
  // A history that remembers every step: entries pushed, and how far back() / go(n) moved.
  const history = {
    stack: [null], moves: [],
    get state() { return this.stack[this.stack.length - 1]; },
    pushState(s) { this.stack.push(s); }, replaceState(s) { this.stack[this.stack.length - 1] = s; },
    under: false,
    // Like a browser, back() lands later: the state read in the meantime is still the old one.
    back() { this.go(-1); },
    go(n) { this.moves.push(n); setImmediate(() => { for (let i = 0; i < -n; i++) { if (this.stack.length > 1) this.stack.pop(); else this.under = true; } if (this.onMove) this.onMove(); }); },
    // Every entry this page pushed has been stepped back over, once, and none further.
    settled() { return this.stack.length === 1 && !this.under; },
  };
  const docListeners = {};
  const winListeners = {};
  history.onMove = () => (winListeners.popstate || []).forEach((fn) => fn({ state: history.state }));
  const document = {
    hidden: false, activeElement: null, body: makeElement('body'), head: makeElement('head'),
    getElementById(id) { return (elements[id] = elements[id] || makeElement(id)); },
    createElement() { return makeElement(''); },
    createElementNS() { return makeElement(''); },
    createTextNode(t) { return { textContent: t }; },
    querySelector() { return makeElement('q'); },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
  };
  const fetchStub = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method || 'GET', url, body, keepalive: Boolean(init.keepalive) });
    const answer = await server.answer(init.method || 'GET', url, body);
    return { ok: answer.status === 200, status: answer.status, json: async () => answer.json };
  };
  const window = {
    location: { hash, pathname: '/widget/ride/', search: '' },
    __wheelersToken: 'tok', document, scrollTo() {}, innerHeight: 800, innerWidth: 400,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const sandbox = {
    window, document, fetch: fetchStub, console, Promise, JSON, Math, Date: FakeDate, Object, Array, String, Number, Boolean, Error, RegExp, isFinite, parseFloat, parseInt, encodeURIComponent, decodeURIComponent,
    history,
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } }, geolocation: null, userAgent: 'test' },
    sessionStorage: { getItem() { return null; }, setItem() {} },
    location: window.location,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: (fn) => { timers.push({ fn, ms: 0 }); return 1; },
    URL, Intl, Symbol, Map, Set, parseFloat: parseFloat,
  };
  sandbox.window.window = window;
  vm.createContext(sandbox);
  // The window's own globals the scripts read bare (like a browser).
  Object.assign(sandbox, { addEventListener: window.addEventListener, scrollTo() {} });
  vm.runInContext(COMMON, sandbox);
  vm.runInContext(RIDE, sandbox);
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  const page = {
    calls, elements, settle, document, history, copied,
    toasts: () => document.getElementById('toasts').children.map((c) => c.textContent),
    el: (id) => document.getElementById(id),
    paying: () => calls.filter((c) => c.url === '/ride-page/paying').map((c) => `${c.body.offerKey}:${c.body.open ? 'open' : 'close'}`),
    async tap(target) { target.click(); await settle(); },
    /** The Accept button the page drew for an offer (the nth offer card). */
    acceptButtons() {
      const out = [];
      const walk = (node) => { (node.children || []).forEach((c) => { if (c.className && /accept/.test(c.className) && /^Accept/.test(c.textContent)) out.push(c); walk(c); }); };
      walk(document.getElementById('offer-list'));
      return out;
    },
    async poll() { page.runTimers(); await settle(); },
    // The page's own timers (polls, swipes); the 8 s limit on a paying request waits for fireLimit().
    runTimers() { const due = timers.filter((t) => t.ms !== 8000 && t.ms !== 20000); due.forEach((t) => timers.splice(timers.indexOf(t), 1)); due.forEach((t) => { try { t.fn(); } catch (e) { /* a timer of the page */ } }); },
    // The page's 20 s limit on its own requests (a hung accept).
    async fireRequestLimit() { const due = timers.filter((t) => t.ms === 20000); due.forEach((t) => timers.splice(timers.indexOf(t), 1)); due.forEach((t) => t.fn()); await settle(); },
    async advanceClock(ms) { clock.skew += ms; },
    async fireLimit() { const due = timers.filter((t) => t.ms === 8000); due.forEach((t) => timers.splice(timers.indexOf(t), 1)); due.forEach((t) => t.fn()); await settle(); },
    fireWindow(type, event) { (winListeners[type] || []).forEach((fn) => fn(event || {})); },
  };
  return page;
}

function makeServer(state) {
  const server = {
    state,
    async answer(method, url) {
      if (url.startsWith('/ride-page/state')) return { status: 200, json: server.state };
      return { status: 200, json: {} };
    },
  };
  return server;
}

const A = { lat: 6.5, lng: 3.37, address: 'Yaba, Lagos' };
const B = { lat: 6.44, lng: 3.47, address: 'Lekki Phase 1, Lagos' };
const price = () => ({
  phase: 'price', balanceNgn: 0, canEditTrip: true, minOfferNgn: 3000, chatUrl: 'https://wa.me/1',
  route: { pickupAddress: A.address, destAddress: B.address, stopAddresses: [], distanceKm: 12, durationMin: 30, suggestedFareNgn: 4200 },
  places: { pickup: A, destination: B, stops: [] },
});
const idle = (extra = {}) => ({ phase: 'idle', balanceNgn: 0, chatUrl: 'https://wa.me/1', lastSearch: null, ...extra });

test('go=pickup on a trip to price: its edit boxes open, the trip in them', async () => {
  const page = await loadPage(makeServer(price()), '#t=tok&go=pickup');
  assert.equal(page.el('plan-from').value, A.address);
  assert.equal(page.el('plan-to').value, B.address);
});

test('no go step: the price, not the edit boxes; and go=plan never opens over a trip to price', async () => {
  for (const hash of ['#t=tok', '#t=tok&go=plan', '#t=tok&go=nonsense']) {
    const page = await loadPage(makeServer(price()), hash);
    assert.notEqual(page.el('plan-to').value, B.address, hash);
    assert.match(page.el('find').textContent, /Find drivers/);
  }
});

test('go=plan with a pin shared in the chat: Plan your trip starts from the pin', async () => {
  const page = await loadPage(makeServer(idle({ pinned: A })), '#t=tok&go=plan');
  assert.equal(page.el('plan-from').value, A.address);
  assert.equal(page.el('plan-to').value, '');
});

test('go=plan with a search already on: the search is shown, nothing opens over it', async () => {
  const page = await loadPage(makeServer({ phase: 'confirmed', rideId: 'r', balanceNgn: 0, offerNgn: 1, route: { pickupAddress: 'A', destAddress: 'B', stopAddresses: [] }, driver: { name: 'T', rating: 5, fareNgn: 1 }, trip: { status: 'DRIVER_EN_ROUTE' } }), '#t=tok&go=plan');
  assert.equal(page.el('plan-from').value, '');
});

test('an expired link asks once for a fresh one and says so only when it went', async () => {
  for (const sent of [true, false]) {
    const server = makeServer(idle());
    server.answer = async (m, url) => (url.startsWith('/ride-page/state') ? { status: 401, json: { error: 'x', code: 'LINK_EXPIRED', chatUrl: 'https://wa.me/1' } } : { status: 200, json: url === '/ride-page/fresh-link' ? { sent } : {} });
    const page = await loadPage(server);
    page.el('expired-sent');
    assert.equal(page.calls.filter((c) => c.url === '/ride-page/fresh-link').length, 1);
    if (sent) assert.equal(page.el('expired-sent').hidden, false);
    assert.equal(page.el('expired-back').attrs.href, 'https://wa.me/1', 'the way back is always there');
  }
});


// Book a ride on the events page (Timi, 5 Dec 2026): the link names where they are going, in words.
const VENUE = 'The Lekki Coliseum, Lekki Phase 1';
const toVenue = `#t=tok&go=plan&to=${encodeURIComponent(VENUE)}`;
const searched = (page) => page.calls.filter((c) => c.url.startsWith('/ride-page/suggest')).map((c) => new URL(c.url, 'https://x').searchParams.get('q'));

test('go=plan with to=: Plan your trip opens with the venue typed in the To box, and its places are looked up', async () => {
  const page = await loadPage(makeServer(idle({ pinned: A })), toVenue);
  assert.equal(page.el('plan-from').value, A.address, 'the pickup is theirs, as always');
  assert.equal(page.el('plan-to').value, VENUE);
  await page.poll();
  assert.deepEqual(searched(page), [VENUE], 'looked up once, as if they had typed it');
});

test('go=plan with to= over a trip waiting for its price: its own boxes, the venue typed over its destination; nothing is dropped', async () => {
  const page = await loadPage(makeServer(price()), toVenue);
  assert.equal(page.el('plan-from').value, A.address);
  assert.equal(page.el('plan-to').value, VENUE);
  assert.ok(!page.calls.some((c) => c.method !== 'GET' && /discard|cancel|clear/.test(c.url)), 'the trip is still theirs until they pick a place');
});

test('to= with a search or a ride already on: that is shown, and nothing is typed anywhere', async () => {
  const page = await loadPage(makeServer({ phase: 'confirmed', rideId: 'r', balanceNgn: 0, offerNgn: 1, route: { pickupAddress: 'A', destAddress: 'B', stopAddresses: [] }, driver: { name: 'T', rating: 5, fareNgn: 1 }, trip: { status: 'DRIVER_EN_ROUTE' } }), toVenue);
  assert.equal(page.el('plan-to').value || '', '');
  await page.poll();
  assert.deepEqual(searched(page), []);
});

test('to= that is not words (broken, empty, or without go=plan) changes nothing; a long one is cut', async () => {
  for (const hash of ['#t=tok&go=plan&to=%E0%A4%A', '#t=tok&go=plan&to=', '#t=tok&go=plan&to=%20%20']) {
    const page = await loadPage(makeServer(idle({ pinned: A })), hash);
    assert.equal(page.el('plan-from').value, A.address, hash);
    assert.equal(page.el('plan-to').value, '', hash);
    await page.poll();
    assert.deepEqual(searched(page), [], hash);
  }
  const alone = await loadPage(makeServer(idle()), `#t=tok&to=${encodeURIComponent(VENUE)}`);
  assert.equal(alone.el('plan-to').value || '', '', 'no go=plan: Home, nothing typed');
  const long = await loadPage(makeServer(idle()), `#t=tok&go=plan&to=${encodeURIComponent('x'.repeat(400))}`);
  assert.equal(long.el('plan-to').value.length, 160);
});
