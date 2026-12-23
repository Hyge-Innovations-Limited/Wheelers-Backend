// Pick on the map on the ride page (Timi, 23 Dec 2026), as the app's: FROM, stops and TO each have a map button; the map
// moves under a fixed pin, the spot is named (/ride-page/spot), and Confirm makes it the field's place, its exact point.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/ride-page-map-pin-webview.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WIDGET = path.join(__dirname, '../apps/api-gateway/widget');
const COMMON = fs.readFileSync(path.join(WIDGET, 'wallet/common.js'), 'utf8');
const RIDE = fs.readFileSync(path.join(WIDGET, 'ride/ride.js'), 'utf8');
const HTML = fs.readFileSync(path.join(WIDGET, 'ride/ride.html'), 'utf8');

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
  for (const field of ['pickup', 'destination']) { elements['map-' + field] = makeElement('map-' + field); elements['map-' + field].attrs['data-plan-map'] = field; elements['map-' + field].hidden = true; }
  elements['pin-pick'] = makeElement('pin-pick'); elements['pin-pick'].hidden = true;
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
    // Plan your trip's map buttons (ride.html): found by their data-plan-map, as the page looks them up.
    querySelector(sel) { const m = /^\[data-plan-map="([^"]+)"\]$/.exec(sel); return m ? (elements['map-' + m[1]] || null) : makeElement('q'); },
    querySelectorAll(sel) { return sel === '[data-plan-map]' ? ['map-pickup', 'map-destination'].map((id) => elements[id]) : []; },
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
    sandbox, timers,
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


const A = { lat: 6.5, lng: 3.37, address: 'Yaba, Lagos' };
const MOVED = { lat: 6.4412, lng: 3.4219 };
const idle = (extra = {}) => ({ phase: 'idle', balanceNgn: 0, chatUrl: 'https://wa.me/1', lastSearch: null, pinned: A, ...extra });

function makeServer(state, spot) {
  const server = {
    state,
    async answer(method, url) {
      if (url.startsWith('/ride-page/state')) return { status: 200, json: server.state };
      if (url.startsWith('/ride-page/spot')) {
        const q = new URL(url, 'https://x').searchParams;
        return { status: 200, json: spot(Number(q.get('lat')), Number(q.get('lng'))) };
      }
      return { status: 200, json: {} };
    },
  };
  return server;
}

/** Google's map, as much of it as the page uses: its events fired by the test. */
function fakeGoogle() {
  const maps = [];
  function Map(node, options) {
    const handlers = {};
    let centre = options.center;
    const map = {
      addListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
      getCenter() { return { lat: () => centre.lat, lng: () => centre.lng }; },
      setCenter(c) { centre = c; }, setZoom() {}, panTo(c) { centre = c; },
      fire(type) { (handlers[type] || []).forEach((fn) => fn()); },
      drag(to) { map.fire('dragstart'); centre = to; map.fire('idle'); },
    };
    maps.push(map);
    return map;
  }
  function OverlayView() {}
  OverlayView.prototype.setMap = function () {};
  return { maps, google: { maps: { Map, OverlayView, TrafficLayer: function () { return { setMap() {} }; }, LatLng: function () {}, Polyline: function () {} } } };
}

async function openOnMap(page, field) {
  const { maps, google } = fakeGoogle();
  await page.tap(page.el('map-' + field));
  page.sandbox.window.google = google;
  page.sandbox.window.__wheelersMapsReady();
  await page.settle();
  const map = maps[0];
  map.fire('idle');
  page.runTimers();
  await page.settle();
  return map;
}

test('the map buttons show only when the page has a map to show', async () => {
  const off = await loadPage(makeServer(idle(), () => ({ place: null, inArea: true })), '#t=tok&go=plan');
  assert.equal(off.el('map-destination').hidden, true);
  const on = await loadPage(makeServer(idle({ mapsKey: 'k' }), () => ({ place: null, inArea: true })), '#t=tok&go=plan');
  assert.equal(on.el('map-destination').hidden, false);
  assert.equal(on.el('map-pickup').hidden, false);
});

test('TO on the map: drag, the spot is named, Confirm plans the trip to that exact point', async () => {
  const page = await loadPage(makeServer(idle({ mapsKey: 'k' }), (lat, lng) => ({ place: { lat, lng, address: 'Admiralty Way, Lekki Phase 1', name: 'Admiralty Way', area: 'Lekki Phase 1' }, inArea: true })), '#t=tok&go=plan');
  const map = await openOnMap(page, 'destination');
  assert.equal(page.el('pin-pick').hidden, false);
  assert.equal(page.el('pin-label').textContent, 'DESTINATION');
  assert.equal(page.el('pin-go').textContent, 'Confirm destination');
  assert.equal(page.history.state.pin, true, 'its own history entry, for the phone\'s Back');

  map.drag(MOVED);
  assert.equal(page.el('pin-go').disabled, true, 'nothing to confirm until the moved spot is named');
  page.runTimers();
  await page.settle();
  assert.equal(page.el('pin-name').textContent, 'Admiralty Way, Lekki Phase 1');
  assert.equal(page.el('pin-go').disabled, false);
  const spots = page.calls.filter((c) => c.url.startsWith('/ride-page/spot'));
  assert.match(spots[spots.length - 1].url, /lat=6\.4412&lng=3\.4219/);

  await page.tap(page.el('pin-go'));
  await page.settle();
  assert.equal(page.el('pin-pick').hidden, true);
  assert.equal(page.el('plan-to').value, 'Admiralty Way, Lekki Phase 1');
  const route = page.calls.find((c) => c.url === '/ride-page/route');
  assert.ok(route, 'the destination was the last thing missing: on to the price');
  assert.deepEqual([route.body.destination.lat, route.body.destination.lng], [MOVED.lat, MOVED.lng]);
  assert.equal(route.body.pickup.address, A.address);
});

test('a spot nothing names is a pinned spot by its numbers; outside Lagos it cannot be confirmed', async () => {
  let inArea = true;
  const page = await loadPage(makeServer(idle({ mapsKey: 'k' }), () => ({ place: null, inArea })), '#t=tok&go=plan');
  const map = await openOnMap(page, 'pickup');
  assert.equal(page.el('pin-label').textContent, 'PICKUP');
  assert.match(page.el('pin-name').textContent, /^Pinned spot \(6\.5000, 3\.3700\)$/);
  assert.equal(page.el('pin-go').disabled, false);
  inArea = false;
  map.drag({ lat: 7.1475, lng: 3.3619 });
  page.runTimers();
  await page.settle();
  assert.equal(page.el('pin-outside').hidden, false);
  assert.equal(page.el('pin-go').disabled, true);
});

test('the phone\'s Back closes the map and fills nothing', async () => {
  const page = await loadPage(makeServer(idle({ mapsKey: 'k' }), (lat, lng) => ({ place: { lat, lng, address: 'Somewhere, Yaba', name: 'Somewhere', area: 'Yaba' }, inArea: true })), '#t=tok&go=plan');
  await openOnMap(page, 'destination');
  page.history.back();
  await page.settle();
  assert.equal(page.el('pin-pick').hidden, true);
  assert.equal(page.el('plan-to').value, '');
  assert.equal(page.calls.some((c) => c.url === '/ride-page/route'), false);
});

test('the page has the map buttons on FROM and TO, and the picker; stop rows make their own', () => {
  assert.match(HTML, /data-plan-map="pickup" aria-label="Pick pickup on the map"/);
  assert.match(HTML, /data-plan-map="destination" aria-label="Pick destination on the map"/);
  assert.match(HTML, /id="pin-pick" hidden/);
  assert.match(RIDE, /'Pick stop ' \+ \(index \+ 1\) \+ ' on the map'/);
});
