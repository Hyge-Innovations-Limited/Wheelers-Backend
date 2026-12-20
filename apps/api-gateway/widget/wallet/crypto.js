/* The crypto wallet page for WhatsApp riders (19 Dec 2026): the app's Crypto
 * tab in a browser, READ ONLY. Signed in by the link (a 'crypto' page token,
 * 30 min). MetaMask style like the app (Timi, 19 Dec 2026): a network pill,
 * the naira total, Tokens (USDC one row across networks) and Activity, a page
 * per coin, and the addresses to receive on; nothing more. The wallet's 12 words live only on the rider's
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
  // Each coin's and network's own logo (the app's assets/coins, Trust Wallet's assets), on white.
  var COIN_LOGO = { USDC: 'usdc', XLM: 'xlm', SOL: 'sol', ETH: 'eth' };
  var CHAIN_LOGO = { stellar: 'xlm', solana: 'sol', base: 'base' };
  var TAKES = { base: ['USDC', 'ETH'], solana: ['USDC', 'SOL'], stellar: ['USDC', 'XLM'] };
  // Where a send can be looked at: only these sites, whatever the server says.
  var EXPLORER = /^https:\/\/(stellar\.expert|explorer\.solana\.com|(sepolia\.)?basescan\.org)\//;

  var CHAIN_NAME_ALL = { all: 'All networks', base: 'Base', solana: 'Solana', stellar: 'Stellar' };
  var DECIMALS = { stellar: { USDC: 7, XLM: 7 }, solana: { USDC: 6, SOL: 9 }, base: { USDC: 6, ETH: 18 } };
  var COIN_NAME = { USDC: 'USD Coin', XLM: 'Stellar Lumens', SOL: 'Solana', ETH: 'Ether' };
  var ORDER = ['USDC', 'SOL', 'ETH', 'XLM'];
  var HOME = { XLM: 'stellar', SOL: 'solana', ETH: 'base' };
  var FILTERS = ['all', 'base', 'solana', 'stellar'];

  var me = null;    // GET /wallet/own
  var rate = null;  // GET /wallet/own/rate
  var chain = 'base';
  var filter = 'all';
  var tab = 'tokens';
  var shownCoin = null;

  W.firstView = 'home';
  W.backFrom = { receive: 'home', 'receive-pick': 'home', asset: 'home' };

  /* ── small helpers (same text as the app: components/own-wallet-bits.tsx, lib/own-wallet/assets.ts, amounts.ts) ── */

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
  function digits(units) { return units != null && /^\d+$/.test(String(units)) ? String(units).replace(/^0+(?=\d)/, '') : null; }
  /** Whole units ("1500000", 6 decimals) → "1.5", grouped, at most 6 places; a speck shows as "<0.000001", never 0. String maths only. */
  function coinText(units, decimals) {
    var s = digits(units);
    if (s == null) return '—';
    while (s.length <= decimals) s = '0' + s;
    var whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var frac = s.slice(s.length - decimals).slice(0, 6).replace(/0+$/, '');
    if (!frac && /^0$/.test(whole) && /[1-9]/.test(s)) return '<0.000001';
    return whole + (frac ? '.' + frac : '');
  }
  /** Adds whole-unit strings of different decimals (USDC: 7 on Stellar, 6 elsewhere) in the finest; null if any is missing. */
  function addUp(parts) {
    if (parts.some(function (p) { return digits(p.units) == null; })) return null;
    var d = Math.max.apply(null, parts.map(function (p) { return p.decimals; }));
    var sum = '0';
    parts.forEach(function (p) { sum = addDigits(sum, digits(p.units) + new Array(d - p.decimals + 1).join('0')); });
    return { units: sum, decimals: d };
  }
  function addDigits(x, y) {
    var out = '', carry = 0, i = x.length - 1, j = y.length - 1;
    while (i >= 0 || j >= 0 || carry) {
      var t = (i >= 0 ? +x[i--] : 0) + (j >= 0 ? +y[j--] : 0) + carry;
      out = (t % 10) + out; carry = t >= 10 ? 1 : 0;
    }
    return out.replace(/^0+(?=\d)/, '');
  }
  function wallet() { return me && me.enabled && me.wallet ? me.wallet : null; }
  function row(c) { var w = wallet(); return w ? w.chains.filter(function (x) { return x.chain === c; })[0] : null; }
  function chainsOf(coin) { return coin === 'USDC' ? ['base', 'solana', 'stellar'] : [HOME[coin]]; }
  function decimalsOf(c, coin) { return (DECIMALS[c] && DECIMALS[c][coin]) || 6; }

  function logo(name, cls) {
    var dot = el('span', 'coin ' + (cls || ''));
    var img = el('img');
    img.src = '../shared/coins/' + name + '.png';
    img.alt = '';
    dot.appendChild(img);
    return dot;
  }
  function chainDot(c, cls) { return logo(CHAIN_LOGO[c], cls); }
  function coinDot(coin, onChain, cls) {
    var dot = logo(COIN_LOGO[coin] || 'usdc', cls);
    if (coin === 'USDC' && onChain) dot.appendChild(chainDot(onChain, 'badge'));
    return dot;
  }
  /** USDC on several networks: its mark with the networks' marks, small, behind. */
  function usdcStack(cls) {
    var box = coinDot('USDC', null, cls);
    var stack = el('span', 'stack');
    ['base', 'solana', 'stellar'].forEach(function (c) { stack.appendChild(chainDot(c)); });
    box.appendChild(stack);
    return box;
  }

  /** The coins for a network (or all), biggest naira first, as in the app (lib/own-wallet/assets.ts assetsOf). */
  function assetsOf(f) {
    var w = wallet();
    var list = [];
    ORDER.forEach(function (coin) {
      var holdings = chainsOf(coin).filter(function (c) { return f === 'all' || f === c; }).map(function (c) {
        var r = row(c);
        var k = r ? r.coins.filter(function (x) { return x.coin === coin; })[0] : null;
        return {
          chain: c,
          units: r && r.read && k && k.units != null ? String(k.units) : null,
          decimals: (k && k.decimals) || decimalsOf(c, coin),
          ngn: r && r.read && k && k.ngn != null ? k.ngn : null,
          usdcReady: r ? r.usdcReady : null,
        };
      });
      if (!holdings.length) return;
      var total = addUp(holdings);
      var known = holdings.every(function (h) { return h.ngn !== null; });
      list.push({
        coin: coin,
        amount: total ? coinText(total.units, total.decimals) : null,
        ngn: known ? holdings.reduce(function (s, h) { return s + h.ngn; }, 0) : null,
        holdings: holdings,
      });
    });
    return w ? list.sort(function (a, b) { return (b.ngn || 0) - (a.ngn || 0) || ORDER.indexOf(a.coin) - ORDER.indexOf(b.coin); }) : [];
  }
  function totalNgn(assets) { return assets.every(function (a) { return a.ngn !== null; }) ? assets.reduce(function (s, a) { return s + a.ngn; }, 0) : null; }
  function ngnPerCoin(coin) {
    var cs = chainsOf(coin);
    for (var i = 0; i < cs.length; i++) {
      var r = row(cs[i]);
      var k = r ? r.coins.filter(function (x) { return x.coin === coin; })[0] : null;
      if (k && k.ngn != null && /[1-9]/.test(String(k.units || ''))) return k.ngn / (Number(k.units) / Math.pow(10, k.decimals));
    }
    return null;
  }
  function movesFor(coin, c) {
    return wallet().history.filter(function (m) { return (!coin || m.coin === coin || m.toCoin === coin) && (!c || m.chain === c); });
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
      if (!me.wallet) { if (me.verifyFirst) showVerifyFirst(); W.firstView = 'empty'; W.showOnly('empty'); return; }
      renderHome();
      if (['loading', 'empty', 'home'].indexOf(currentViewName()) >= 0) W.showOnly('home');
    });
  }
  // The identity check is on and not passed (21 Dec 2026): it happens in the app, so this page sends them there.
  var APP_SCHEME = 'wheelersdriver';
  var ANDROID_PACKAGE = 'com.timmy133.wheelers.driver';
  var PLAY_STORE = 'https://play.google.com/store/apps/details?id=' + ANDROID_PACKAGE;
  var APP_STORE = 'https://apps.apple.com/ng/app/wheelers-driver/id6802810113';
  function showVerifyFirst() {
    $('empty-title').textContent = 'Crypto is in the Wheelers app';
    $('empty-sub').textContent = 'Open the app to verify and create your wallet.';
    var open = $('empty-open');
    var android = /Android/i.test(navigator.userAgent);
    open.href = android
      ? 'intent://#Intent;scheme=' + APP_SCHEME + ';package=' + ANDROID_PACKAGE + ';S.browser_fallback_url=' + encodeURIComponent(PLAY_STORE) + ';end'
      : APP_SCHEME + '://';
    if (!android) {
      // iPhone: no app to open it, so the page is still here after a moment: the App Store.
      open.addEventListener('click', function () {
        var left = false;
        var away = function () { left = true; };
        document.addEventListener('visibilitychange', away, { once: true });
        setTimeout(function () { if (!left && !document.hidden) window.location.href = APP_STORE; }, 1500);
      });
    }
    W.show(open, true);
    var showRate = rate && rate.enabled && rate.show && rate.ngnPerUsd;
    W.show($('empty-rate'), Boolean(showRate));
    if (showRate) $('empty-rate').textContent = '$1 = ₦' + Number(rate.ngnPerUsd).toLocaleString('en-NG', { maximumFractionDigits: 0 }) + ' today';
  }
  function currentViewName() {
    var v = document.querySelector('[data-view]:not([hidden])');
    return v ? v.getAttribute('data-view') : '';
  }

  /* ── the wallet (components/crypto-wallet-body.tsx) ────────────────── */

  var GLOBE = '<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-miterlimit="10" stroke-width="32" d="M256 48C141.13 48 48 141.13 48 256s93.13 208 208 208 208-93.13 208-208S370.87 48 256 48z"/><path fill="none" stroke="currentColor" stroke-miterlimit="10" stroke-width="32" d="M256 48c-58.07 0-112.67 93.13-112.67 208S197.93 464 256 464s112.67-93.13 112.67-208S314.07 48 256 48z"/><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="32" d="M117.33 117.33c38.24 27.15 86.38 43.34 138.67 43.34s100.43-16.19 138.67-43.34M394.67 394.67c-38.24-27.15-86.38-43.34-138.67-43.34s-100.43 16.19-138.67 43.34"/><path fill="none" stroke="currentColor" stroke-miterlimit="10" stroke-width="32" d="M256 48v416M464 256H48"/></svg>';
  var MOVE_ICON = {
    send: '<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="48" d="M112 244l144-144 144 144M256 120v292"/></svg>',
    swap: '<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="32" d="M304 48l112 112-112 112M398.87 160H96M208 464L96 352l112-112M114 352h302"/></svg>',
    usdc: '<svg viewBox="0 0 512 512" aria-hidden="true"><circle cx="352" cy="256" r="64" fill="none" stroke="currentColor" stroke-width="32"/><rect x="48" y="160" width="416" height="192" rx="96" fill="none" stroke="currentColor" stroke-width="32"/></svg>',
  };

  function netMark(f, size) {
    if (f === 'all') { var g = el('span', 'globe'); g.innerHTML = GLOBE; return g; } // fixed markup above
    return chainDot(f, size || 'xs');
  }

  function renderHome() {
    var w = wallet();
    W.show($('testnet'), me.network === 'test');
    var assets = assetsOf(filter);
    $('worth').textContent = nairaText(totalNgn(assets));
    $('net-label').textContent = CHAIN_NAME_ALL[filter];
    var mark = $('net-mark'); clear(mark); mark.appendChild(netMark(filter));

    // The first deposit: at least $3 across the three chains before the wallet can send.
    W.show($('start-row'), !w.started);
    if (!w.started) {
      $('start-title').textContent = 'First deposit: at least ' + dollars(me.minFirstDepositUsd);
      $('start-sub').textContent = w.addMoreUsd != null && w.addMoreUsd < me.minFirstDepositUsd ? 'Add ' + dollars(w.addMoreUsd) + ' more to start.' : 'It pays your network fees.';
    }

    var tabs = $('home-tabs').children;
    for (var i = 0; i < tabs.length; i++) tabs[i].setAttribute('aria-selected', String(tabs[i].getAttribute('data-tab') === tab));
    W.show($('tokens'), tab === 'tokens');
    W.show($('activity'), tab === 'activity');

    var tokens = $('tokens');
    clear(tokens);
    assets.forEach(function (a) {
      var only = filter !== 'all' ? filter : a.holdings.length === 1 ? a.holdings[0].chain : null;
      var item = el('button', 'token-row');
      item.type = 'button';
      item.setAttribute('data-coin', a.coin);
      item.appendChild(a.coin === 'USDC' && !only ? usdcStack('lg') : coinDot(a.coin, a.coin === 'USDC' ? only : null, 'lg'));
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold one-line', COIN_NAME[a.coin]));
      mid.appendChild(el('p', 'small muted one-line', (a.amount == null ? '—' : a.amount) + ' ' + a.coin));
      item.appendChild(mid);
      item.appendChild(el('span', 'body-bold tab', nairaText(a.ngn)));
      tokens.appendChild(item);
    });
    if (w.chains.some(function (c) { return !c.read; })) tokens.appendChild(el('p', 'small muted list-note', 'Some networks did not answer. Pull to refresh.'));

    fillMoves($('activity'), movesFor(null, filter === 'all' ? null : filter));

    var showRate = rate && rate.enabled && rate.show && rate.ngnPerUsd;
    W.show($('rate-row'), Boolean(showRate));
    if (showRate) {
      $('rate-value').textContent = '₦' + Number(rate.ngnPerUsd).toLocaleString('en-NG', { maximumFractionDigits: 2 }) + ' / $1';
      $('rate-sub').textContent = rate.feePercent + '% fee · next rate ' + new Date(rate.nextAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
    }
  }

  /** Sends, swaps and USDC switch-ons (components/own-wallet-bits.tsx MoveRow). Opens the network's explorer. */
  function fillMoves(box, moves) {
    clear(box);
    if (!moves.length) box.appendChild(el('p', 'small muted list-note', 'Nothing yet.'));
    moves.forEach(function (m) {
      var usdcOn = m.kind === 'enable-usdc';
      var swap = m.kind === 'swap';
      var link = typeof m.link === 'string' && EXPLORER.test(m.link) ? m.link : null;
      var item = el(link ? 'a' : 'div', 'move-row');
      if (link) { item.href = link; item.target = '_blank'; item.rel = 'noopener noreferrer'; }
      var icon = el('span', 'move-icon');
      icon.innerHTML = MOVE_ICON[usdcOn ? 'usdc' : swap ? 'swap' : 'send']; // fixed markup above
      item.appendChild(icon);
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold one-line', usdcOn ? 'USDC switched on' : swap ? 'Swapped ' + m.coin + ' for ' + (m.toCoin || '') : 'Sent ' + m.coin + ' to ' + short(m.to)));
      var when = new Date(m.at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      var status = m.status === 'SUBMITTED' ? 'On its way' : m.status === 'FAILED' ? 'Did not go through' : null;
      mid.appendChild(el('p', 'small one-line ' + (m.status === 'FAILED' ? 'bad' : 'muted'), status || when + ' · ' + (CHAIN_NAME[m.chain] || m.chain)));
      item.appendChild(mid);
      if (!usdcOn) {
        var right = el('div', 'right');
        right.appendChild(el('p', 'small-bold tab', '−' + coinText(m.units, decimalsOf(m.chain, m.coin)) + ' ' + m.coin));
        if (swap && m.toUnits && m.toCoin) right.appendChild(el('p', 'small tab good', '+' + coinText(m.toUnits, decimalsOf(m.chain, m.toCoin)) + ' ' + m.toCoin));
        item.appendChild(right);
      }
      box.appendChild(item);
    });
  }

  /* ── one coin (app/crypto-wallet/asset.tsx) ────────────────────────── */

  function openAsset(coin) {
    if (ORDER.indexOf(coin) < 0 || !wallet()) return;
    shownCoin = coin;
    var only = filter === 'all' ? null : filter;
    var asset = assetsOf(filter).filter(function (a) { return a.coin === coin; })[0];
    if (!asset) return;
    $('asset-title').textContent = COIN_NAME[coin];
    var mark = $('asset-mark'); clear(mark);
    mark.appendChild(coin === 'USDC' && !only ? usdcStack('xl') : coinDot(coin, coin === 'USDC' ? only : null, 'xl'));
    $('asset-amount').textContent = (asset.amount == null ? '—' : asset.amount) + ' ' + coin;
    $('asset-ngn').textContent = nairaText(asset.ngn);
    var per = ngnPerCoin(coin);
    W.show($('asset-rate'), Boolean(per));
    if (per) $('asset-rate').textContent = '1 ' + coin + ' ≈ ' + nairaText(per);

    var many = coin === 'USDC' && !only;
    W.show($('asset-networks-box'), many);
    var list = $('asset-networks'); clear(list);
    if (many) {
      asset.holdings.forEach(function (h) {
        var line = el('div', 'token-row');
        line.appendChild(chainDot(h.chain, 'md'));
        var mid = el('div', 'grow');
        mid.appendChild(el('p', 'body-bold', CHAIN_NAME[h.chain]));
        if (h.chain === 'stellar' && h.usdcReady === false) mid.appendChild(el('p', 'small muted', 'Not switched on'));
        line.appendChild(mid);
        var right = el('div', 'right');
        right.appendChild(el('p', 'body-bold tab', h.units == null ? '—' : coinText(h.units, h.decimals)));
        right.appendChild(el('p', 'small muted', nairaText(h.ngn)));
        line.appendChild(right);
        list.appendChild(line);
      });
    }
    fillMoves($('asset-activity'), movesFor(coin, only));
    W.go('asset');
  }
  /* ── the network sheet (components/own-wallet-bits.tsx NetworkPill) ── */

  function openSheet() {
    var list = $('net-list'); clear(list);
    FILTERS.forEach(function (f) {
      var b = el('button', 'sheet-row');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(f === filter));
      b.setAttribute('data-filter', f);
      b.appendChild(f === 'all' ? el('span', 'all-dot') : netMark(f, 'md'));
      if (f === 'all') b.firstChild.appendChild(netMark('all'));
      b.appendChild(el('span', 'body-bold grow', CHAIN_NAME_ALL[f]));
      if (f === filter) b.appendChild(el('span', 'tick', '✓'));
      list.appendChild(b);
    });
    W.show($('net-sheet'), true);
  }
  function closeSheet() { W.show($('net-sheet'), false); }
  $('net-pill').addEventListener('click', openSheet);
  $('net-sheet').addEventListener('click', function (event) {
    var b = event.target.closest ? event.target.closest('[data-filter]') : null;
    if (b) {
      var f = b.getAttribute('data-filter');
      if (FILTERS.indexOf(f) >= 0) { filter = f; renderHome(); }
      closeSheet();
    } else if (event.target === $('net-sheet')) closeSheet();
  });
  document.addEventListener('keydown', function (event) { if (event.key === 'Escape') closeSheet(); });

  $('home-tabs').addEventListener('click', function (event) {
    var b = event.target.closest ? event.target.closest('[data-tab]') : null;
    if (!b) return;
    var t = b.getAttribute('data-tab');
    if (t !== 'tokens' && t !== 'activity') return;
    tab = t;
    renderHome();
  });
  $('tokens').addEventListener('click', function (event) {
    var b = event.target.closest ? event.target.closest('[data-coin]') : null;
    if (b) openAsset(b.getAttribute('data-coin'));
  });

  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-go]') : null;
    if (!target || target.getAttribute('data-go') !== 'receive') return;
    var from = currentViewName() === 'asset' ? 'asset' : 'home';
    // One network already known (a network picked, or a coin on one network): straight to it; else the networks first.
    var one = filter !== 'all' ? filter : from === 'asset' && shownCoin !== 'USDC' ? HOME[shownCoin] : null;
    if (one) { W.backFrom.receive = from; openReceive(one); }
    else openPick(from);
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
    $('receive-title').textContent = 'Receive on ' + CHAIN_NAME[chain];
    $('address').textContent = r.address;
    var takes = $('receive-takes'); clear(takes);
    TAKES[chain].forEach(function (k) { takes.appendChild(coinDot(k, null, 'sm')); });
    takes.appendChild(el('span', 'small-bold muted', TAKES[chain].join(' · ')));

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
  function openReceive(c) {
    if (!wallet()) return;
    if (CHAINS.indexOf(c) >= 0) chain = c;
    paintReceive();
    W.go('receive');
  }
  /** The networks to receive on, each with its logo and the coins it takes. */
  function openPick(from) {
    var w = wallet();
    if (!w) return;
    W.backFrom['receive-pick'] = from;
    var list = $('receive-nets'); clear(list);
    ['base', 'solana', 'stellar'].forEach(function (c) {
      if (!row(c)) return;
      var b = el('button', 'token-row');
      b.type = 'button';
      b.setAttribute('data-pick', c);
      b.setAttribute('aria-label', CHAIN_NAME[c] + ': ' + TAKES[c].join(', '));
      b.appendChild(chainDot(c, 'lg'));
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold', CHAIN_NAME[c]));
      var coins = el('p', 'small muted takes-line');
      TAKES[c].forEach(function (k) { coins.appendChild(coinDot(k, null, 'xs')); });
      coins.appendChild(el('span', '', TAKES[c].join(' · ')));
      mid.appendChild(coins);
      b.appendChild(mid);
      b.appendChild(el('span', 'chev', '›'));
      list.appendChild(b);
    });
    W.go('receive-pick');
  }
  $('receive-nets').addEventListener('click', function (event) {
    var b = event.target.closest ? event.target.closest('[data-pick]') : null;
    if (!b) return;
    var c = b.getAttribute('data-pick');
    if (CHAINS.indexOf(c) < 0) return;
    W.backFrom.receive = 'receive-pick';
    openReceive(c);
  });
  function copyAddress() {
    var r = row(chain);
    if (!r) return;
    W.copy(r.address).then(function (ok) { W.toast(ok ? 'Address copied' : 'Could not copy. Press and hold the address.'); });
  }
  $('address-box').addEventListener('click', copyAddress);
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
