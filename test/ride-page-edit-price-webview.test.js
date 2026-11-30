// Finding drivers on the ride page (Timi, 30 Nov 2026): the price can be edited whatever the search says, and the panel
// pulls down to show the map.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/ride-page-edit-price-webview.test.js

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
async function loadPage(server) {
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
    location: { hash: '#t=tok', pathname: '/widget/ride/', search: '' },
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
    state, sent: [],
    async answer(method, url, body) {
      if (url === '/ride-page/offer') { server.sent.push(body); server.state = { ...server.state, offerNgn: body.amountNgn }; return { status: 200, json: server.state }; }
      if (url.startsWith('/ride-page/state')) return { status: 200, json: server.state };
      return { status: 200, json: {} };
    },
  };
  return server;
}
const searching = (extra = {}) => ({
  phase: 'offers', rideId: 'r1', balanceNgn: 0, offerNgn: 16000, minOfferNgn: 12000, chatUrl: null, offers: [],
  bidsCloseAt: new Date(Date.now() + 200000).toISOString(),
  route: { pickupAddress: 'UNILAG Gate House, Yaba', destAddress: 'Meiran Road, Lagos', stopAddresses: [], suggestedFareNgn: 16000 }, ...extra,
});
const noneNear = { kind: 'none_near', title: 'No drivers near you right now', line: 'We keep looking.' };

test('no drivers near: the raise buttons stay hidden, Edit price and the figure both open Change your price', async () => {
  for (const id of ['edit-price', 'finding-offer']) {
    const page = await loadPage(makeServer(searching({ situation: noneNear })));
    assert.equal(page.el('raise').hidden, true, 'as before');
    assert.equal(page.el('searching').hidden, false);
    assert.equal(page.el('finding-offer').textContent, '₦16,000');
    await page.tap(page.el(id));
    assert.equal(page.el('sheet-offer').hidden, false, id);
    assert.equal(page.el('offer-figure').textContent, '₦16,000', 'at their own price');
  }
});

test('their own figure, up or down, goes to the server once and the search goes on', async () => {
  for (const figure of [14500, 18200]) {
    const server = makeServer(searching({ situation: noneNear }));
    const page = await loadPage(server);
    await page.tap(page.el('edit-price'));
    page.el('offer-input').value = String(figure);
    const save = page.el('offer-save');
    save.listeners.click[0].call(save); save.listeners.click[0].call(save); await page.settle();
    assert.deepEqual(server.sent, [{ amountNgn: figure }]);
    assert.equal(page.el('sheet-offer').hidden, true);
    assert.match(page.el('finding-offer').textContent, new RegExp(figure.toLocaleString('en-NG')));
    assert.equal(page.calls.some((c) => c.url === '/ride-page/cancel'), false);
  }
});

test('drivers near: the raise buttons are there as before, beside Edit price', async () => {
  const page = await loadPage(makeServer(searching({ situation: { kind: 'waiting', title: '4 drivers have your request' } })));
  assert.equal(page.el('raise').hidden, false);
  await page.tap(page.el('edit-price'));
  assert.equal(page.el('sheet-offer').hidden, false);
});

test('pull down: with no map there is nothing to pull; nothing is stuck when drivers reply', async () => {
  const server = makeServer(searching({ situation: noneNear }));
  const page = await loadPage(server);
  assert.equal(page.el('find-map-wrap').hidden, true);
  // A touch on the panel does nothing without a map.
  page.el('offers-view').fire('touchstart', { touches: [{ clientX: 5, clientY: 5 }], target: {} });
  page.el('offers-view').fire('touchmove', { touches: [{ clientX: 5, clientY: 205 }], target: {}, cancelable: true, preventDefault() { throw new Error('the page must scroll as before'); } });
  page.el('offers-view').fire('touchend', {});
  server.state = searching({ offers: [{ key: 'k', driverName: 'Tunde', priceNgn: 16500, rating: 4.8 }] });
  await page.poll();
  assert.equal(page.el('searching').hidden, true);
  assert.equal(page.el('offers-foot').hidden, false, 'Change my price is there once drivers reply');
});

test('the map\'s own limit in ride.css is lifted while it is pulled', () => {
  const css = fs.readFileSync(path.join(WIDGET, 'ride/ride.css'), 'utf8');
  assert.match(css, /\.find-map\.pulled \{ max-height: none; \}/);
  assert.match(RIDE, /toggle\('pulled', px !== null\)/);
  assert.match(RIDE.slice(RIDE.indexOf('function hideMaps'), RIDE.indexOf('function hideMaps') + 220), /closeFind\(\)/, 'the maps fail: the page is not left locked');
});

test('a pull, measured: opens past half, closes back, and is undone when drivers reply', async () => {
  const server = makeServer(searching({ situation: noneNear, mapsKey: 'k' }));
  const page = await loadPage(server);
  const wrap = page.el('find-map-wrap');
  const body = page.document.body;
  const classes = new Set();
  body.classList.toggle = (name, on) => { if (on) classes.add(name); else classes.delete(name); };
  body.classList.remove = (...names) => names.forEach((n) => classes.delete(n));
  let height = 272;
  Object.defineProperty(wrap.style, 'height', { set(v) { height = v === '' ? 272 : parseFloat(v); }, get() { return String(height); } });
  wrap.hidden = false;
  wrap.contains = () => false; page.el('find-handle').contains = () => false; page.el('offers-back').contains = () => false;
  wrap.getBoundingClientRect = () => ({ height, bottom: height });
  const peek = () => ({ bottom: height + 250 });
  page.el('finding-card').getBoundingClientRect = peek; page.el('search-stats').getBoundingClientRect = peek;
  page.el('find-handle').hidden = false;
  const view = page.el('offers-view');
  const drag = (from, to) => {
    view.fire('touchstart', { touches: [{ clientX: 5, clientY: from }], target: {} });
    for (let i = 1; i <= 4; i++) view.fire('touchmove', { touches: [{ clientX: 5, clientY: from + (to - from) * i / 4 }], target: {}, cancelable: true, preventDefault() {} });
    view.fire('touchend', {});
  };
  drag(300, 560);
  page.runTimers(); await page.settle();
  assert.ok(classes.has('find-down'));
  assert.equal(height, 800 - 250 - 12, 'the price and the clock stay in view');
  drag(600, 300);
  page.runTimers(); await page.settle();
  assert.ok(!classes.has('find-down'));
  assert.equal(height, 272, 'back to the page\'s own height');
  drag(300, 560);
  page.runTimers(); await page.settle();
  server.state = searching({ offers: [{ key: 'k', driverName: 'Tunde', priceNgn: 16500, rating: 4.8 }] });
  await page.poll(); await page.poll();
  assert.ok(!classes.has('find-down'), 'drivers replied: the page scrolls again');
  assert.equal(height, 272);
});
