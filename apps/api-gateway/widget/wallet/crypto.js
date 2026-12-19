/* The crypto wallet page for WhatsApp riders (19 Dec 2026): the app's Crypto
 * tab in a browser, READ ONLY. Signed in by the link (a 'crypto' page token,
 * 30 min). It shows the balance on Stellar, Solana and Base and the addresses
 * to receive on; nothing more. The wallet's 12 words live only on the rider's
 * phone, in the app, so making the wallet and sending are app only (the server
 * refuses both to a link). Everything from the server is written as text,
 * never as HTML. */
(function () {
  'use strict';
  var W = window.Wheelers;
  var $ = W.$;
  var STORE = 'wheelers.crypto.page.token';
  var token = W.takeToken(STORE);

  var CHAINS = ['stellar', 'solana', 'base'];
  var CHAIN_NAME = { stellar: 'Stellar', solana: 'Solana', base: 'Base' };
  var CHAIN_MARK = { stellar: '✦', solana: '◎', base: 'B' };
  var COIN_LOOK = { USDC: ['usdc', '$'], XLM: ['xlm', '✦'], SOL: ['sol', '◎'], ETH: ['eth', 'Ξ'] };
  // Where a send can be looked at: only these sites, whatever the server says.
  var EXPLORER = /^https:\/\/(stellar\.expert|explorer\.solana\.com|(sepolia\.)?basescan\.org)\//;

  var me = null;    // GET /wallet/own
  var rate = null;  // GET /wallet/own/rate
  var chain = 'stellar';

  W.firstView = 'home';
  W.backFrom = { receive: 'home' };

  /* ── small helpers (same text as the app: components/crypto-wallet-body.tsx, lib/own-wallet/amounts.ts) ── */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function short(addr, keep) { keep = keep || 4; return addr && addr.length > keep * 2 + 1 ? addr.slice(0, keep) + '…' + addr.slice(-keep) : (addr || ''); }
  function nairaText(v) { return v == null ? '₦—' : '₦' + Math.round(v).toLocaleString('en-NG'); }
  function dollars(n) { return '$' + n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 }); }
  /** Whole units ("1500000", 6 decimals) → "1.5", grouped, at most 6 places. String maths: no BigInt needed. */
  function coinText(units, decimals) {
    if (units == null || !/^\d+$/.test(String(units))) return '—';
    var s = String(units).replace(/^0+(?=\d)/, '');
    while (s.length <= decimals) s = '0' + s;
    var whole = s.slice(0, s.length - decimals);
    var frac = s.slice(s.length - decimals);
    return Number(whole + '.' + frac).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 6 });
  }
  function wallet() { return me && me.enabled && me.wallet ? me.wallet : null; }
  function row(c) { var w = wallet(); return w ? w.chains.filter(function (x) { return x.chain === c; })[0] : null; }

  function coinDot(coin, onChain, cls) {
    var look = COIN_LOOK[coin] || ['xlm', '•'];
    var dot = el('span', 'coin ' + (cls || 'sm') + ' ' + look[0], look[1]);
    if (coin === 'USDC' && onChain) dot.appendChild(el('span', 'badge coin ' + onChain, CHAIN_MARK[onChain]));
    return dot;
  }

  /* ── loading ───────────────────────────────────────────────────────── */

  function linkProblem(e) {
    W.fatal((e && e.message) || 'Something went wrong. Please try again.');
  }

  function load() {
    return Promise.all([
      W.api('GET', '/wallet/own'),
      W.api('GET', '/wallet/own/rate').catch(function () { return null; }),
    ]).then(function (r) {
      me = r[0]; rate = r[1];
      if (!me || !me.enabled) { W.fatal('The crypto wallet is not on for you yet.'); return; }
      if (!me.wallet) { W.firstView = 'empty'; W.showOnly('empty'); return; }
      renderHome();
      if (['loading', 'empty', 'home'].indexOf(currentViewName()) >= 0) W.showOnly('home');
    });
  }
  function currentViewName() {
    var v = document.querySelector('[data-view]:not([hidden])');
    return v ? v.getAttribute('data-view') : '';
  }

  /* ── the wallet ────────────────────────────────────────────────────── */

  function renderHome() {
    var w = wallet();
    W.show($('testnet'), me.network === 'test');
    $('worth').textContent = nairaText(w.totalNgn);

    // The first deposit: at least $3 across the three chains before the wallet can send.
    W.show($('start-row'), !w.started);
    if (!w.started) {
      $('start-title').textContent = 'First deposit: at least ' + dollars(me.minFirstDepositUsd);
      $('start-sub').textContent = w.addMoreUsd != null && w.addMoreUsd < me.minFirstDepositUsd ? 'Add ' + dollars(w.addMoreUsd) + ' more to start.' : 'It pays your network fees.';
    }

    var chains = $('chains');
    clear(chains);
    w.chains.forEach(function (c) {
      var card = el('div', 'card');
      var head = el('div', 'chain-head');
      head.appendChild(el('span', 'coin chain ' + c.chain, CHAIN_MARK[c.chain] || '•'));
      head.appendChild(el('p', 'body-bold grow', CHAIN_NAME[c.chain] || c.chain));
      head.appendChild(el('p', 'small muted', c.read ? short(c.address, 4) : 'Not read just now'));
      card.appendChild(head);
      c.coins.forEach(function (k) {
        var line = el('div', 'coin-row');
        line.appendChild(coinDot(k.coin, c.chain));
        line.appendChild(el('p', 'body-bold grow', k.coin));
        var right = el('div', 'right');
        right.appendChild(el('p', 'body-bold tab', coinText(k.units, k.decimals)));
        right.appendChild(el('p', 'small muted', nairaText(k.ngn)));
        line.appendChild(right);
        card.appendChild(line);
      });
      chains.appendChild(card);
    });

    var showRate = rate && rate.enabled && rate.show && rate.ngnPerUsd;
    W.show($('rate-row'), Boolean(showRate));
    if (showRate) {
      $('rate-value').textContent = '₦' + Number(rate.ngnPerUsd).toLocaleString('en-NG', { maximumFractionDigits: 2 }) + ' / $1';
      $('rate-sub').textContent = rate.feePercent + '% fee · next rate ' + new Date(rate.nextAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
    }

    var history = $('history');
    clear(history);
    if (!w.history.length) history.appendChild(el('p', 'small muted', 'Nothing yet.'));
    w.history.forEach(function (m) {
      var usdcOn = m.kind === 'enable-usdc';
      var link = typeof m.link === 'string' && EXPLORER.test(m.link) ? m.link : null;
      var item = el(link ? 'a' : 'div', 'move-row');
      if (link) { item.href = link; item.target = '_blank'; item.rel = 'noopener noreferrer'; }
      item.appendChild(el('span', 'move-icon', usdcOn ? '⇄' : '↑'));
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold one-line', usdcOn ? 'USDC switched on' : 'Sent to ' + short(m.to)));
      var when = new Date(m.at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      var status = m.status === 'SUBMITTED' ? 'On its way' : m.status === 'FAILED' ? 'Did not go through' : null;
      mid.appendChild(el('p', 'small one-line ' + (m.status === 'FAILED' ? 'bad' : 'muted'), status || when + ' · ' + (CHAIN_NAME[m.chain] || m.chain)));
      item.appendChild(mid);
      if (!usdcOn) {
        var held = row(m.chain);
        var k = held ? held.coins.filter(function (x) { return x.coin === m.coin; })[0] : null;
        item.appendChild(el('span', 'small-bold tab', '−' + (k ? coinText(m.units, k.decimals) : m.amount) + ' ' + m.coin));
      }
      history.appendChild(item);
    });
  }

  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-go]') : null;
    if (target && target.getAttribute('data-go') === 'receive') openReceive();
  });

  /* ── receive (app/crypto-wallet/receive.tsx) ───────────────────────── */

  /** What to send on each chain, before the first deposit ($3) and after. Same words as the app. */
  function notes(c, started, min, usdcOn) {
    var only = c === 'base' ? 'Send on Base only, not Ethereum.' : 'Send on ' + CHAIN_NAME[c] + ' only.';
    if (c === 'stellar') {
      if (!started) return [only, 'First deposit: at least ' + dollars(min) + ', with about 2 XLM in it. Stellar opens your wallet with XLM.'];
      return usdcOn === false ? [only, 'Switch on USDC in your wallet before sending USDC here.'] : [only];
    }
    if (!started) return [only, 'First deposit: at least ' + dollars(min) + ', with some ' + (c === 'solana' ? 'SOL' : 'ETH on Base') + ' in it for fees.'];
    return [only];
  }

  var WARN_ICON = '<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="32" d="M85.57 446.25h340.86a32 32 0 0028.17-47.17L284.18 82.58c-12.09-22.44-44.27-22.44-56.36 0L57.4 399.08a32 32 0 0028.17 47.17z"/><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="32" d="M250.26 195.39l5.74 122 5.73-121.95a5.74 5.74 0 00-5.79-6h0a5.74 5.74 0 00-5.68 5.95z"/><circle cx="256" cy="373.5" r="20" fill="currentColor"/></svg>';

  var qrs = {}; // chain → the PNG the server drew from that chain's own address
  function paintReceive() {
    var r = row(chain);
    if (!r) return;
    var tabs = $('chain-tabs').children;
    for (var i = 0; i < tabs.length; i++) tabs[i].setAttribute('aria-selected', String(tabs[i].getAttribute('data-chain') === chain));
    $('address-label').textContent = 'Your ' + CHAIN_NAME[chain] + ' address';
    $('address').textContent = r.address;

    var img = $('address-qr');
    var want = chain;
    var shown = qrs[chain];
    var ready = Boolean(shown && shown.address === r.address);
    W.show(img, ready);
    if (ready) img.src = shown.qr;
    else {
      W.api('GET', '/wallet/own/page/qr?chain=' + encodeURIComponent(chain)).then(function (q) {
        // Only a PNG of this chain's own address (the one on screen) is ever shown.
        if (!q || q.chain !== want || q.address !== r.address || typeof q.qr !== 'string' || q.qr.indexOf('data:image/png;base64,') !== 0) return;
        qrs[want] = { address: q.address, qr: q.qr };
        if (chain === want) { img.src = q.qr; W.show(img, true); }
      }, function () {});
    }

    var box = $('notes');
    clear(box);
    notes(chain, wallet().started, me.minFirstDepositUsd, r.usdcReady).forEach(function (n) {
      var note = el('div', 'note');
      note.innerHTML = WARN_ICON; // fixed markup above, never server text
      note.appendChild(el('p', 'small grow', n));
      box.appendChild(note);
    });
  }
  function openReceive() {
    if (!wallet()) return;
    paintReceive();
    W.go('receive');
  }
  $('chain-tabs').addEventListener('click', function (event) {
    var b = event.target.closest ? event.target.closest('[data-chain]') : null;
    if (!b) return;
    var c = b.getAttribute('data-chain');
    if (CHAINS.indexOf(c) < 0 || c === chain) return;
    chain = c;
    paintReceive();
  });
  $('copy-address').addEventListener('click', function () {
    var r = row(chain);
    if (!r) return;
    W.copy(r.address).then(function (ok) { W.toast(ok ? 'Address copied' : 'Could not copy. Press and hold the address.'); });
  });
  $('share-address').addEventListener('click', function () {
    var r = row(chain);
    if (!r) return;
    if (navigator.share) navigator.share({ text: r.address }).catch(function () {});
    else W.copy(r.address).then(function () { W.toast('Address copied'); });
  });

  /* ── start ─────────────────────────────────────────────────────────── */

  if (!token) { W.fatal('This link is not valid. Go back to WhatsApp for a new one.'); return; }
  load().catch(linkProblem);
})();
