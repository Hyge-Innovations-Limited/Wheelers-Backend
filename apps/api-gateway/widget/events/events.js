/*
 * Events in Lagos, the page WhatsApp opens (Timi, 5 Dec 2026). No dependencies, no build step.
 *
 * The rider app's Events screen for the web: Wheelersapp app/events.tsx and lib/events.ts. The same list (GET /events,
 * `all`: hand-checked events kept true by the events worker), the same card, the same two buttons. Change both together.
 *
 *   Get ticket    the organiser's own page. Wheelers sells no ticket, and nothing is asked first.
 *   Book a ride   the ride page's Plan your trip with the venue in the To box (its link's `to`). Nothing goes to the chat.
 *
 * The link's token is the ride page's own: this page hands it on, and signs the tap count with it. The list is public.
 *
 * Each tap on the two buttons is counted (POST /events/tap), so an organiser can be told what their listing did.
 * The count never holds the tap up: it is sent as the page leaves, and a count that fails is dropped.
 */
(function () {
  'use strict';

  var W = window.Wheelers;
  var token = W.takeToken('wheelers.events.page.token');
  if (!token) { W.fatal('This link is not valid.'); return; }

  var WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  var MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  /* ── the list, each line checked ───────────────────────────────────── */

  function words(value, max) {
    return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
  }
  /** An https address, or null: nothing else is ever opened or shown. */
  function httpsUrl(value) {
    if (typeof value !== 'string' || value.length > 800 || /\s/.test(value)) return null;
    var match = /^https:\/\/([a-z0-9.-]+)(?:[/?#]|$)/i.exec(value);
    return match && match[1].indexOf('.') !== -1 ? value : null;
  }
  function readEvent(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = words(raw.id, 160), name = words(raw.name, 140), venue = words(raw.venue, 120), area = words(raw.area, 80);
    var ticketUrl = httpsUrl(raw.ticketUrl);
    if (!id || !name || !venue || !area || !ticketUrl) return null;
    if (raw.kind !== 'party' && raw.kind !== 'conference') return null;
    if (typeof raw.date !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(raw.date)) return null;
    return {
      id: id, kind: raw.kind, name: name, date: raw.date, venue: venue, area: area, ticketUrl: ticketUrl,
      time: typeof raw.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time) ? raw.time : null,
      act: words(raw.act, 120), price: words(raw.price, 40), image: httpsUrl(raw.image), soldOut: raw.soldOut === true
    };
  }
  /** What the server sent, a line that is not as expected left out; a server with no list: nothing. */
  function readEvents(body) {
    var all = body && typeof body === 'object' ? body.all : null;
    if (!Array.isArray(all)) return [];
    var seen = {}, out = [];
    all.slice(0, 200).forEach(function (raw) {
      var event = readEvent(raw);
      if (!event || seen[event.id]) return;
      seen[event.id] = true;
      out.push(event);
    });
    return out;
  }
  /** Shown until 6 the next morning in Lagos (an hour ahead of UTC all year): a page left open can be old. */
  function stillOn(event, now) {
    return now < Date.parse(event.date + 'T06:00:00+01:00') + 86400000;
  }

  /* ── what a card says ──────────────────────────────────────────────── */

  /** SAT / 19 / DEC, from the day itself: the phone's own time zone changes nothing. */
  function eventDay(date) {
    var parts = date.split('-').map(Number);
    return { weekday: WEEKDAYS[new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay()], day: String(parts[2]), month: MONTHS[parts[1] - 1] };
  }
  /** "17:00" as 5 PM, "17:30" as 5:30 PM. */
  function eventTime(time) {
    var parts = time.split(':').map(Number);
    return (parts[0] % 12 || 12) + (parts[1] ? ':' + (parts[1] < 10 ? '0' : '') + parts[1] : '') + (parts[0] < 12 ? ' AM' : ' PM');
  }
  function eventWhere(event) {
    return (event.time ? eventTime(event.time) + ' · ' : '') + event.venue + ', ' + event.area;
  }
  /** "From ₦35,000" as a small From and the figure; "Free" and the rest as they are. */
  function eventPrice(price) {
    var from = /^From\s+(.+)$/.exec(price);
    return from ? { lead: 'FROM', amount: from[1] } : { lead: '', amount: price };
  }
  /** Book a ride: the ride page, on Plan your trip, with the venue and its area in the To box. */
  function rideUrl(event) {
    return '../ride/ride.html#t=' + encodeURIComponent(token) + '&go=plan&to=' + encodeURIComponent(event.venue + ', ' + event.area);
  }

  /* ── drawing ───────────────────────────────────────────────────────── */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** Count one tap. Sent to outlive the page it leaves; nothing waits for it and nothing is shown if it fails. */
  function countTap(event, tap) {
    try {
      fetch('/events/tap', {
        method: 'POST',
        keepalive: true,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: event.id, tap: tap })
      }).catch(function () {});
    } catch (error) { /* an old browser: the tap still goes where it was going */ }
  }

  function card(event) {
    var day = eventDay(event.date);
    var box = el('article', 'event');
    var top = el('div', 'event-top');

    var poster = el('div', 'poster');
    poster.appendChild(el('span', 'poster-name', event.name));
    if (event.image) {
      var img = el('img', 'poster-img');
      img.setAttribute('alt', '');
      img.setAttribute('loading', 'lazy');
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.addEventListener('error', function () { img.hidden = true; });
      img.setAttribute('src', event.image);
      poster.appendChild(img);
    }
    var tile = el('div', 'day');
    tile.setAttribute('aria-label', day.weekday + ' ' + day.day + ' ' + day.month);
    tile.appendChild(el('span', 'day-small week', day.weekday));
    tile.appendChild(el('span', 'day-figure', day.day));
    tile.appendChild(el('span', 'day-small', day.month));
    poster.appendChild(tile);
    top.appendChild(poster);

    var facts = el('div', 'facts');
    if (event.kind === 'conference') facts.appendChild(el('span', 'tag', 'CONFERENCE'));
    facts.appendChild(el('h2', 'event-name', event.name));
    if (event.act) facts.appendChild(el('p', 'act', event.act));
    facts.appendChild(el('p', 'where', eventWhere(event)));
    if (event.soldOut) {
      var out = el('p', 'price');
      out.appendChild(el('span', 'price-figure out', 'Sold out'));
      facts.appendChild(out);
    } else if (event.price) {
      var price = eventPrice(event.price);
      var row = el('p', 'price');
      if (price.lead) row.appendChild(el('span', 'price-lead', price.lead));
      row.appendChild(el('span', 'price-figure', price.amount));
      facts.appendChild(row);
    }
    top.appendChild(facts);
    box.appendChild(top);

    var actions = el('div', 'actions');
    var ticket = el('a', 'btn dark', 'Get ticket');
    ticket.setAttribute('href', event.ticketUrl);
    ticket.setAttribute('rel', 'noopener noreferrer');
    ticket.setAttribute('aria-label', 'Get ticket for ' + event.name);
    ticket.addEventListener('click', function () { countTap(event, 'get_ticket'); });
    actions.appendChild(ticket);
    var ride = el('a', 'btn', 'Book a ride');
    ride.setAttribute('href', rideUrl(event));
    ride.setAttribute('aria-label', 'Book a ride to ' + event.venue);
    ride.addEventListener('click', function () { countTap(event, 'book_ride'); });
    actions.appendChild(ride);
    box.appendChild(actions);
    return box;
  }

  var events = [];
  var show = 'all';
  var chips = W.$('chips');
  var chipButtons = Array.prototype.slice.call(chips.querySelectorAll('[data-show]'));

  function draw() {
    var on = events.filter(function (event) { return stillOn(event, Date.now()); });
    var both = on.some(function (e) { return e.kind === 'party'; }) && on.some(function (e) { return e.kind === 'conference'; });
    // The filter is offered only when there is something of each kind to pick between.
    if (!both) show = 'all';
    W.show(chips, both);
    chipButtons.forEach(function (button) { button.setAttribute('aria-pressed', button.getAttribute('data-show') === show ? 'true' : 'false'); });
    var list = W.$('list');
    list.innerHTML = '';
    on.filter(function (e) { return show === 'all' || e.kind === show; }).forEach(function (event) { list.appendChild(card(event)); });
    showView(on.length ? 'list' : 'empty');
  }

  /** The view, without moving the page: a filter tap must not jump to the top. */
  var shown = null;
  function showView(view) {
    if (shown === view) return;
    shown = view;
    W.showOnly(view);
  }

  chipButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      show = button.getAttribute('data-show');
      draw();
    });
  });

  var loading = false;
  function load() {
    if (loading) return;
    loading = true;
    W.show(chips, false);
    showView('loading');
    fetch('/events', { cache: 'no-store' })
      .then(function (res) { if (!res.ok) throw new Error('not ok'); return res.json(); })
      .then(function (body) { loading = false; events = readEvents(body); draw(); },
        function () { loading = false; showView('failed'); });
  }
  W.$('retry').addEventListener('click', load);
  load();
})();
