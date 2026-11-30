// A driver can take the rider's ended search (Timi, 30 Nov 2026): the card on the ride page's Home.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/ride-page-late-webview.test.js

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

const late = (extra = {}) => ({
  rideId: 'r1', pickupAddress: '31 Herbert Macaulay Way, Yaba, Lagos', destAddress: '12 Admiralty Way, Lekki, Lagos', offerNgn: 4200, searchedAt: new Date().toISOString(),
  offers: [{ bidId: 'b1', driverId: 'd1', driverName: 'Tunde Ade', driverRating: 4.8, vehicle: 'Toyota Corolla', plate: 'X', priceNgn: 4500, etaMin: 6, confirms: false }], ...extra,
});
const idle = (extra = {}) => ({ phase: 'idle', balanceNgn: 0, chatUrl: 'https://wa.me/1', lastSearch: { offerNgn: 4200, route: { pickupAddress: 'A', destAddress: 'B' } }, ...extra });
const offers = { phase: 'offers', rideId: 'r1', balanceNgn: 9000, offerNgn: 4200, minOfferNgn: 3000, route: { pickupAddress: 'A', destAddress: 'B', stopAddresses: [] }, offers: [] };
const shown = (page, id) => page.el(id).hidden === false;

test('no late offer (switch off, an older server): no card, and the ended search shows as before', async () => {
  const page = await loadPage(makeServer(idle()));
  assert.match(page.el('nd-title').textContent, /No driver accepted ₦4,200/);
  assert.ok(!shown(await loadPage(makeServer(idle({ lastSearch: null }))), 'home-late'));
});

test('the card: the route, when, the driver, the price; it takes the place of No driver accepted', async () => {
  const page = await loadPage(makeServer(idle({ late: late() })));
  assert.ok(shown(page, 'home-late'));
  assert.equal(page.el('nd-title').textContent, '');
  assert.match(page.el('late-route').textContent, /^31 Herbert Macaulay Way to 12 Admiralty Way · you searched at /);
  assert.equal(page.el('late-name').textContent, 'Tunde · 4.8');
  assert.equal(page.el('late-line').textContent, 'Toyota Corolla · 6 min away');
  assert.equal(page.el('late-price').textContent, '₦4,500');
  assert.equal(page.el('late-see').textContent, 'See offer');
});

test('two drivers: See offers, 1 more', async () => {
  const one = late().offers[0];
  const page = await loadPage(makeServer(idle({ late: late({ offers: [one, { ...one, bidId: 'b2', driverId: 'd2' }] }) })));
  assert.equal(page.el('late-see').textContent, 'See offers');
  assert.match(page.el('late-line').textContent, /1 more$/);
});

test('See offer: reopens that search once, and the page goes to its offers', async () => {
  const server = makeServer(idle({ late: late() }));
  const base = server.answer;
  server.answer = async (m, url, body) => (url === '/ride-page/late/reopen' ? { status: 200, json: (server.state = offers) } : base(m, url, body));
  const page = await loadPage(server);
  page.el('late-see').click(); page.el('late-see').click(); await page.settle();
  const sent = page.calls.filter((c) => c.url === '/ride-page/late/reopen');
  assert.equal(sent.length, 1, 'a double tap is one');
  assert.deepEqual(sent[0].body, { rideId: 'r1' });
  assert.equal(page.calls.some((c) => c.url === '/ride-page/accept'), false, 'nothing is booked by looking');
});

test('taken meanwhile: said, and the card goes when the server says so', async () => {
  const server = makeServer(idle({ late: late() }));
  const base = server.answer;
  server.answer = async (m, url, body) => {
    if (url === '/ride-page/late/reopen') { server.state = idle(); return { status: 409, json: { error: 'That ride is no longer open.', code: 'GONE' } }; }
    return base(m, url, body);
  };
  const page = await loadPage(server);
  await page.tap(page.el('late-see'));
  assert.ok(page.toasts().includes('That ride is no longer open.'));
  await page.poll();
  assert.match(page.el('nd-title').textContent, /No driver accepted/);
});

test('I don\'t need a ride: closed, and the card goes', async () => {
  const server = makeServer(idle({ late: late() }));
  const base = server.answer;
  server.answer = async (m, url, body) => (url === '/ride-page/late/close' ? { status: 200, json: (server.state = idle({ lastSearch: null })) } : base(m, url, body));
  const page = await loadPage(server);
  await page.tap(page.el('late-close'));
  assert.deepEqual(page.calls.find((c) => c.url === '/ride-page/late/close').body, { rideId: 'r1' });
  assert.ok(!shown(page, 'home-late'));
});
