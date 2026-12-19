/* The crypto wallet page for WhatsApp riders (19 Dec 2026): the app's Crypto
 * tab in a browser. Signed in by the link (a 'crypto' page token, 30 min).
 * Every move is signed by a passkey in this browser (Face ID or a
 * fingerprint); making a passkey or the wallet here also needs the wallet PIN,
 * because a link can be forwarded and a PIN can't. Wheelers holds no key that
 * can move these coins. Everything from the server is written as text, never
 * as HTML. */
(function () {
  'use strict';
  var W = window.Wheelers;
  var $ = W.$;
  var PIN_LENGTH = 4;
  var STORE = 'wheelers.crypto.page.token';

  // "Open in Chrome" carries the link in ?t= (an Android intent can't carry a #fragment): move it out of the address at once.
  (function moveQueryToken() {
    var m = /[?&]t=([^&#]+)/.exec(window.location.search);
    if (m) history.replaceState(null, '', window.location.pathname + '#t=' + m[1]);
  })();
  var token = W.takeToken(STORE);

  var isIos = /iPhone|iPad/i.test(navigator.userAgent);
  var isAndroid = /Android/i.test(navigator.userAgent);
  var unlock = isIos ? 'Face ID' : 'fingerprint';

  var me = null;        // GET /wallet/crypto
  var page = null;      // GET /wallet/crypto/page
  var rate = null;      // GET /wallet/crypto/rate
  var coin = 'USDC';
  var requestId = W.uuid();
  var prepared = null;
  var pinFor = null;    // what the PIN pad is for: 'create' | 'add-phone'

  W.firstView = 'home';
  W.backFrom = { receive: 'home', send: 'home', confirm: 'send', phones: 'home', update: 'home', pin: 'create', 'create-pin': 'create' };

  /* ── small helpers ─────────────────────────────────────────────────── */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function short(addr, keep) { keep = keep || 4; return addr && addr.length > keep * 2 + 1 ? addr.slice(0, keep) + '…' + addr.slice(-keep) : (addr || ''); }
  function coinText(v) { return Number(v).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 4 }); }
  function nairaOrDash(v) { return v == null ? '₦—' : W.naira(Math.round(v)); }
  function inHours(iso) {
    if (!iso) return 'soon';
    var ms = new Date(iso).getTime() - Date.now();
    if (ms <= 60000) return 'any moment';
    var h = Math.floor(ms / 3600000);
    return h >= 1 ? 'in ' + h + ' h' : 'in ' + Math.ceil(ms / 60000) + ' min';
  }
  function showError(id, message) { var e = $(id); if (!e) return; e.textContent = message || ''; W.show(e, Boolean(message)); }
  function busy(button, on) { button.disabled = on; button.classList.toggle('busy', on); }
  function wallet() { return me && me.enabled && me.wallet && me.wallet.status === 'READY' ? me.wallet : null; }

  /* ── passkeys in the browser (WebAuthn, base64url JSON ⇄ bytes) ─────── */

  function fromB64u(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  function toB64u(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function passkeysHere() {
    if (!window.PublicKeyCredential || !navigator.credentials) return Promise.resolve(false);
    if (!PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) return Promise.resolve(true);
    return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(function () { return false; });
  }
  function isCancel(e) { return e && (e.name === 'NotAllowedError' || e.name === 'AbortError'); }

  function makePasskey(o) {
    var publicKey = Object.assign({}, o, {
      challenge: fromB64u(o.challenge),
      user: Object.assign({}, o.user, { id: fromB64u(o.user.id) }),
      excludeCredentials: (o.excludeCredentials || []).map(function (c) { return Object.assign({}, c, { id: fromB64u(c.id) }); }),
    });
    return navigator.credentials.create({ publicKey: publicKey }).then(function (c) {
      return {
        id: c.id,
        rawId: toB64u(c.rawId),
        type: c.type,
        response: {
          clientDataJSON: toB64u(c.response.clientDataJSON),
          attestationObject: toB64u(c.response.attestationObject),
          transports: c.response.getTransports ? c.response.getTransports() : [],
        },
        clientExtensionResults: c.getClientExtensionResults ? c.getClientExtensionResults() : {},
        authenticatorAttachment: c.authenticatorAttachment || undefined,
      };
    });
  }

  function signWithPasskey(o) {
    var publicKey = {
      challenge: fromB64u(o.challenge),
      rpId: o.rpId,
      allowCredentials: (o.allowCredentials || []).map(function (c) { return { id: fromB64u(c.id), type: 'public-key' }; }),
      userVerification: o.userVerification || 'required',
      timeout: o.timeout || 120000,
    };
    return navigator.credentials.get({ publicKey: publicKey }).then(function (c) {
      return {
        id: c.id,
        authenticatorData: toB64u(c.response.authenticatorData),
        clientDataJSON: toB64u(c.response.clientDataJSON),
        signature: toB64u(c.response.signature),
      };
    });
  }

  /**
   * One tap, then `action` (which opens the passkey prompt) runs inside that
   * tap. Resolves with what the action gives; Cancel rejects as a cancel.
   */
  var tapAction = null;
  var tapCancel = null;
  function askTap(o, action) {
    return new Promise(function (resolve, reject) {
      $('ap-title').textContent = o.title;
      $('ap-text').textContent = o.text || '';
      $('ap-go').textContent = o.button || 'Continue with ' + unlock;
      W.backFrom.approve = o.back || 'home';
      tapAction = function () { return action().then(resolve, reject); };
      tapCancel = function () { reject({ name: 'AbortError' }); };
      W.go('approve');
    });
  }
  $('ap-go').addEventListener('click', function () {
    var a = tapAction;
    if (!a) return;
    tapAction = null;
    var button = $('ap-go');
    busy(button, true);
    a().then(function () { busy(button, false); }, function () { busy(button, false); });
  });
  $('ap-cancel').addEventListener('click', function () {
    var c = tapCancel;
    tapAction = null;
    tapCancel = null;
    W.back();
    if (c) c();
  });

  /* ── loading ───────────────────────────────────────────────────────── */

  function linkProblem(e) {
    if (e && (e.status === 401 || e.status === 403)) W.fatal(e.message);
    else W.fatal((e && e.message) || 'Something went wrong. Please try again.');
  }

  function load() {
    return Promise.all([
      W.api('GET', '/wallet/crypto'),
      W.api('GET', '/wallet/crypto/page'),
      W.api('GET', '/wallet/crypto/rate').catch(function () { return null; }),
    ]).then(function (r) {
      me = r[0]; page = r[1]; rate = r[2];
      if (!me.enabled) { W.fatal('The crypto wallet is not on for you yet.'); return; }
      render();
    });
  }

  var pollTimer = null;
  function render() {
    clearTimeout(pollTimer);
    var status = me.wallet ? me.wallet.status : null;
    if (!me.wallet || status === 'FAILED') {
      $('create-go').textContent = status === 'FAILED' ? 'Try again' : 'Create with ' + (isIos ? 'Face ID' : 'fingerprint');
      $('create-lede').textContent = 'Only your ' + unlock + ' can move these coins. Wheelers can\'t.';
      if (status === 'FAILED') showError('create-error', 'Your wallet could not be made just now.');
      W.firstView = 'create';
      W.showOnly('create');
      return;
    }
    if (status === 'CREATING') {
      W.showOnly('making');
      pollTimer = setTimeout(function () { W.api('GET', '/wallet/crypto').then(function (m) { me = m; render(); }, function () { render(); }); }, 3000);
      return;
    }
    W.firstView = 'home';
    renderHome();
    if (['home', 'loading', 'making', 'create', 'pin', 'create-pin'].indexOf(currentViewName()) >= 0) W.showOnly('home');
  }
  function currentViewName() {
    var v = document.querySelector('[data-view]:not([hidden])');
    return v ? v.getAttribute('data-view') : '';
  }

  /* ── the wallet ────────────────────────────────────────────────────── */

  function renderHome() {
    var w = wallet();
    W.show($('testnet'), me.network === 'testnet');
    $('worth').textContent = nairaOrDash(w.totalNgn);

    var coins = $('coins');
    clear(coins);
    w.coins.forEach(function (c) {
      var row = el('div', 'coin-row');
      row.appendChild(el('span', 'coin sm ' + (c.coin === 'USDC' ? 'usdc' : 'xlm'), c.coin === 'USDC' ? '$' : '✦'));
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold', c.coin));
      mid.appendChild(el('p', 'small muted', c.coin === 'USDC' ? 'Dollar coin' : 'Stellar'));
      row.appendChild(mid);
      var right = el('div', 'right');
      right.appendChild(el('p', 'body-bold tab', coinText(c.amount)));
      right.appendChild(el('p', 'small muted', nairaOrDash(c.ngn)));
      row.appendChild(right);
      coins.appendChild(row);
    });

    var pending = w.update && w.update.pending;
    W.show($('update-row'), Boolean(pending || (w.update && w.update.available)));
    $('update-row').classList.toggle('strong', !pending);
    $('update-title').textContent = pending ? 'Wallet update approved' : 'Wallet update ready';
    $('update-sub').textContent = pending ? 'Updates ' + inHours(pending.readyAt) + '. Same address, same coins' : 'Same address, same coins';

    var showRate = rate && rate.enabled && rate.show && rate.ngnPerUsd;
    W.show($('rate-row'), Boolean(showRate));
    if (showRate) {
      $('rate-value').textContent = '₦' + Number(rate.ngnPerUsd).toLocaleString('en-NG', { maximumFractionDigits: 2 }) + ' / $1';
      $('rate-sub').textContent = rate.feePercent + '% fee · next rate ' + new Date(rate.nextAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
    }

    var signing = w.phones.filter(function (p) { return p.status !== 'ADDING'; }).length;
    var waiting = w.phones.filter(function (p) { return p.status === 'ADDING'; })[0];
    $('phones-count').textContent = String(signing);
    W.show($('phones-sub'), Boolean(waiting));
    if (waiting) $('phones-sub').textContent = 'A new phone can sign ' + inHours(waiting.readyAt);

    var history = $('history');
    clear(history);
    if (!w.history.length) history.appendChild(el('p', 'small muted', 'Nothing yet.'));
    w.history.forEach(function (m) {
      var line = historyLine(m);
      var row = el(m.tx ? 'a' : 'div', 'move-row');
      if (m.tx && /^https:\/\/stellar\.expert\//.test(m.tx)) { row.href = m.tx; row.target = '_blank'; row.rel = 'noopener noreferrer'; }
      row.appendChild(el('span', 'move-icon', line.icon));
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold one-line', line.title));
      var when = new Date(m.at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      mid.appendChild(el('p', 'small muted one-line', m.status === 'SUBMITTED' ? 'On its way' : (line.sub ? when + ' · ' + line.sub : when)));
      row.appendChild(mid);
      if (line.amount) row.appendChild(el('span', 'small-bold tab', line.amount));
      history.appendChild(row);
    });

    var explorer = $('explorer');
    explorer.textContent = short(w.address, 6) + ' · View on stellar.expert';
    if (/^https:\/\/stellar\.expert\//.test(w.explorer)) explorer.href = w.explorer;
  }

  function historyLine(m) {
    switch (m.kind) {
      case 'create': return { title: 'Wallet made', sub: 'Fee paid by Wheelers', icon: '+' };
      case 'send': return { title: m.to ? 'Sent to ' + short(m.to) : 'Sent', amount: m.amount && m.coin ? '−' + coinText(m.amount) + ' ' + m.coin : null, icon: '↑' };
      case 'add-phone': return { title: 'Phone added', sub: 'Can sign 24 hours later', icon: '＋' };
      case 'remove-phone': return { title: 'Phone removal started', sub: 'Stops 24 hours later', icon: '−' };
      case 'upgrade': return { title: 'Update approved', sub: 'Takes effect 48 hours later', icon: '↻' };
      case 'apply-upgrade': return { title: 'Wallet updated', icon: '↻' };
      default: return { title: 'Wallet change', icon: '•' };
    }
  }

  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-go]') : null;
    if (!target) return;
    var view = target.getAttribute('data-go');
    if (view === 'receive') openReceive();
    if (view === 'send') openSend();
    if (view === 'phones') openPhones();
    if (view === 'update') openUpdate();
  });
  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-back]') : null;
    if (target) W.back();
  });

  /* ── making the wallet: PIN → a passkey in this browser → the wallet ─ */

  function pad(container, entry) {
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'].forEach(function (key) {
      var b = el('button', key === '' || key === 'del' ? 'fn' : '', key === 'del' ? 'Delete' : key);
      b.type = 'button';
      if (key === '') { b.disabled = true; b.setAttribute('aria-hidden', 'true'); }
      if (key === 'del') b.setAttribute('aria-label', 'Delete');
      b.addEventListener('click', function () { if (key === 'del') entry.del(); else if (key !== '') entry.digit(key); });
      container.appendChild(b);
    });
  }
  function pinEntry(dotsId, msgId, onComplete) {
    var value = '';
    var dots = $(dotsId).children;
    function paint() { for (var i = 0; i < dots.length; i++) dots[i].className = i < value.length ? 'on' : ''; }
    return {
      digit: function (d) {
        if (value.length >= PIN_LENGTH) return;
        $(msgId).textContent = '';
        value += d; paint();
        if (value.length === PIN_LENGTH) { var pin = value; setTimeout(function () { onComplete(pin); }, 120); }
      },
      del: function () { value = value.slice(0, -1); paint(); },
      clear: function () { value = ''; paint(); },
      fail: function (message) {
        value = ''; paint();
        $(msgId).textContent = message;
        var box = $(dotsId); box.classList.remove('shake'); void box.offsetWidth; box.classList.add('shake');
      },
    };
  }
  var enter = pinEntry('pin-dots', 'pin-msg', onPin);
  var choose = pinEntry('cp-dots', 'cp-msg', onNewPin);
  pad(document.querySelector('[data-pad="pin"]'), enter);
  pad(document.querySelector('[data-pad="create"]'), choose);

  var firstPin = null;
  function onNewPin(pin) {
    if (!firstPin) {
      firstPin = pin; choose.clear();
      $('cp-title').textContent = 'Enter it again';
      $('cp-lede').textContent = 'The same four digits.';
      return;
    }
    if (pin !== firstPin) {
      firstPin = null;
      $('cp-title').textContent = 'Create your wallet PIN';
      $('cp-lede').textContent = 'Four digits. Nobody can set up your wallet without it.';
      choose.fail('Those didn\'t match. Start again.');
      return;
    }
    W.api('POST', '/wallet/crypto/page/pin', { pin: pin }).then(function () {
      page.hasPin = true;
      firstPin = null;
      onPin(pin);
    }, function (e) {
      firstPin = null;
      $('cp-title').textContent = 'Create your wallet PIN';
      choose.fail(e.message);
    });
  }

  function askPin(forWhat) {
    pinFor = forWhat;
    if (page.pinLockedUntil && new Date(page.pinLockedUntil).getTime() > Date.now()) {
      showError(forWhat === 'create' ? 'create-error' : 'phones-error', 'Too many wrong PINs. Try again in ' + W.until(page.pinLockedUntil) + '.');
      return;
    }
    W.backFrom.pin = forWhat === 'create' ? 'create' : 'phones';
    W.backFrom['create-pin'] = W.backFrom.pin;
    if (page.hasPin) { enter.clear(); W.go('pin'); } else { choose.clear(); W.go('create-pin'); }
  }

  $('create-go').addEventListener('click', function () {
    showError('create-error', '');
    passkeysHere().then(function (ok) {
      if (!ok) { openNoPasskeys(); return; }
      askPin('create');
    });
  });

  function onPin(pin) {
    if (pinFor === 'add-phone') { addThisPhone(pin); return; }
    W.showOnly('making');
    passkeyForWallet(pin).then(function (credentialId) {
      return W.api('POST', '/wallet/crypto/create', { credentialId: credentialId, pin: pin });
    }).then(function (m) { me = m; render(); }, function (e) {
      if (isCancel(e)) { W.showOnly('create'); return; }
      if (e && e.status === 403 && /PIN/i.test(e.code || '')) { W.showOnly('pin'); enter.fail(e.message); return; }
      W.showOnly('create');
      showError('create-error', (e && e.message) || 'The passkey could not be set up. Please try again.');
    });
  }

  /** A passkey in this browser: a new one, or (when this browser already has one for the account) that one. */
  function passkeyForWallet(pin) {
    return W.api('POST', '/wallet/crypto/page/passkey/options', { pin: pin }).then(function (options) {
      var make = { title: 'Make your passkey', text: 'Your ' + unlock + ' signs for your wallet. Wheelers never sees it.', back: 'create' };
      return askTap(make, function () { return makePasskey(options); }).then(function (response) {
        return W.api('POST', '/wallet/crypto/page/passkey/verify', { response: response }).then(function (r) { return r.credentialId; });
      }, function (e) {
        if (!(e && e.name === 'InvalidStateError') || !me.passkeys.length) throw e;
        // This browser already holds one of the account's passkeys: it says which.
        var random = new Uint8Array(32);
        crypto.getRandomValues(random);
        var use = { title: 'Use your passkey', text: 'This phone already has one for your account.', back: 'create' };
        return askTap(use, function () {
          return signWithPasskey({
            challenge: toB64u(random),
            rpId: me.rpId,
            allowCredentials: me.passkeys.map(function (p) { return { id: p.credentialId }; }),
          });
        }).then(function (a) { return a.id; });
      });
    });
  }

  /* ── this browser can't do passkeys ───────────────────────────────── */

  function openNoPasskeys() {
    var link = location.origin + location.pathname + '#t=' + encodeURIComponent(token || '');
    W.show($('np-open'), isAndroid);
    $('np-title').textContent = isAndroid ? 'Open in Chrome to use your fingerprint' : 'Open in Safari to use Face ID';
    if (isAndroid) {
      $('np-open').href = 'intent://' + location.host + location.pathname + '?t=' + encodeURIComponent(token || '') + '#Intent;scheme=https;package=com.android.chrome;end';
    }
    $('np-copy').onclick = function () { W.copy(link).then(function () { W.toast('Link copied'); }); };
    W.go('no-passkeys');
  }

  /* ── a move: prepare → the passkey signs → sent → followed ─────────── */

  var MOVE_WORDS = {
    'add-phone': { title: 'Add this phone?', text: 'It can sign 24 hours from now. Any phone on your wallet can cancel until then.' },
    'remove-phone': { title: 'Remove this phone?', text: 'It stops signing 24 hours from now. You can cancel until then.' },
    'cancel-change': { title: 'Cancel this change?', text: 'Nothing changes on your wallet.' },
    upgrade: { title: 'Update your wallet?', text: 'Takes effect 48 hours from now. Same address, same coins.' },
    'cancel-upgrade': { title: 'Cancel the update?', text: 'Your wallet stays as it is.' },
  };
  /** Built by the server, one tap, signed here, sent. `back`: where Cancel goes. */
  function runMove(body, back) {
    return W.api('POST', '/wallet/crypto/prepare', body).then(function (p) {
      var words = MOVE_WORDS[body.kind] || { title: 'Confirm' };
      return askTap({ title: words.title, text: words.text, button: 'Confirm with ' + unlock, back: back }, function () { return signAndSend(p); });
    });
  }
  function signAndSend(p) {
    return signWithPasskey(p.options || {
      challenge: p.challenge, rpId: me.rpId,
      allowCredentials: p.allowCredentials.map(function (id) { return { id: id }; }),
    }).then(function (a) {
      return W.api('POST', '/wallet/crypto/submit', {
        moveId: p.moveId, credentialId: a.id, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature,
      });
    }).then(function (r) { return follow(r.move, 0); });
  }
  function follow(move, tries) {
    if ((move.status !== 'SUBMITTED' && move.status !== 'SUBMITTING') || tries >= 20) return Promise.resolve(move);
    return new Promise(function (resolve) { setTimeout(resolve, 2000); }).then(function () {
      return W.api('GET', '/wallet/crypto/moves/' + encodeURIComponent(move.id)).then(function (r) { return follow(r.move, tries + 1); }, function () { return follow(move, tries + 1); });
    });
  }
  function reload() { return W.api('GET', '/wallet/crypto').then(function (m) { me = m; renderHome(); }, function () {}); }

  /* ── receive ───────────────────────────────────────────────────────── */

  var qrFor = null;
  function openReceive() {
    $('address').textContent = wallet().address;
    // The same QR code as the app's Receive screen, drawn by the server from the wallet's own address.
    var img = $('address-qr');
    if (qrFor !== wallet().address) {
      W.show(img, false);
      W.api('GET', '/wallet/crypto/page/qr').then(function (r) {
        if (r && typeof r.qr === 'string' && r.qr.indexOf('data:image/png;base64,') === 0) {
          img.src = r.qr;
          qrFor = wallet().address;
          W.show(img, true);
        }
      }, function () {});
    }
    W.go('receive');
  }
  $('copy-address').addEventListener('click', function () {
    W.copy(wallet().address).then(function (ok) { W.toast(ok ? 'Address copied' : 'Could not copy. Press and hold the address.'); });
  });
  $('share-address').addEventListener('click', function () {
    var a = wallet().address;
    if (navigator.share) navigator.share({ text: a }).catch(function () {});
    else W.copy(a).then(function () { W.toast('Address copied'); });
  });

  /* ── send ──────────────────────────────────────────────────────────── */

  var ADDRESS = /^[GC][A-Z2-7]{55}$/;
  function rateFor(c) {
    var w = wallet();
    var x = w.coins.filter(function (k) { return k.coin === c; })[0];
    return x && x.ngn != null && Number(x.amount) > 0 ? x.ngn / Number(x.amount) : null;
  }
  function sentToday(c) {
    return wallet().history.filter(function (m) {
      return m.kind === 'send' && m.coin === c && m.status !== 'FAILED' && Date.now() - new Date(m.at).getTime() < 86400000;
    }).reduce(function (s, m) { return s + Number(m.amount || 0); }, 0);
  }
  function have() { var x = wallet().coins.filter(function (k) { return k.coin === coin; })[0]; return x ? x.amount : '0'; }

  function paintSend() {
    var tabs = $('coin-tabs').children;
    for (var i = 0; i < tabs.length; i++) {
      var c = tabs[i].getAttribute('data-coin');
      tabs[i].setAttribute('aria-selected', String(c === coin));
      var x = wallet().coins.filter(function (k) { return k.coin === c; })[0];
      tabs[i].textContent = c + ' · ' + coinText(x ? x.amount : 0);
    }
    $('amount-label').textContent = 'Amount · ' + coin;
    var amount = $('amount').value.replace(/,/g, '').trim();
    var r = rateFor(coin);
    $('amount-hint').textContent = r && Number(amount) > 0 ? '≈ ' + W.naira(Math.round(Number(amount) * r)) : coinText(have()) + ' ' + coin + ' in your wallet';
    var limit = Number(wallet().dailyLimit[coin]);
    $('left-today').textContent = coinText(Math.max(0, limit - sentToday(coin))) + ' of ' + coinText(limit) + ' ' + coin;
    $('send-go').disabled = !(ADDRESS.test($('to').value.trim()) && /^\d+(\.\d{1,7})?$/.test(amount) && Number(amount) > 0);
  }
  function openSend() { showError('send-error', ''); paintSend(); W.go('send'); }
  $('coin-tabs').addEventListener('click', function (e) {
    var c = e.target.getAttribute && e.target.getAttribute('data-coin');
    if (c) { coin = c; paintSend(); }
  });
  $('to').addEventListener('input', paintSend);
  $('amount').addEventListener('input', paintSend);
  $('max').addEventListener('click', function () { $('amount').value = have(); paintSend(); });

  $('send-go').addEventListener('click', function () {
    var button = $('send-go');
    busy(button, true);
    showError('send-error', '');
    W.api('POST', '/wallet/crypto/prepare', {
      kind: 'send', coin: coin, amount: $('amount').value.replace(/,/g, '').trim(), to: $('to').value.trim(), requestId: requestId,
    }).then(function (p) {
      prepared = p;
      $('c-amount').textContent = coinText(p.amount) + ' ' + p.coin;
      var r = rateFor(p.coin);
      $('c-ngn').textContent = r ? '≈ ' + W.naira(Math.round(Number(p.amount) * r)) : '';
      $('c-to').textContent = short(p.to, 6);
      $('confirm-go').textContent = 'Confirm with ' + unlock;
      showError('confirm-error', '');
      W.go('confirm');
    }, function (e) { showError('send-error', e.message); }).then(function () { busy(button, false); });
  });

  $('confirm-go').addEventListener('click', function () {
    if (!prepared) return;
    var button = $('confirm-go');
    busy(button, true);
    signAndSend(prepared).then(function (move) {
      requestId = W.uuid();
      prepared = null;
      showDone(move);
      reload();
    }, function (e) {
      if (isCancel(e)) return;
      showError('confirm-error', (e && e.message) || 'Not sent. Your coins have not moved.');
      // This send is finished: a new try is a new send.
      prepared = null;
      requestId = W.uuid();
    }).then(function () { busy(button, false); });
  });

  function showDone(move) {
    var failed = move.status === 'FAILED';
    var onWay = !failed && move.status !== 'SUCCESS';
    var icon = $('done-icon');
    clear(icon);
    icon.className = 'outcome-icon' + (failed ? ' bad' : '');
    icon.appendChild(onWay ? el('span', 'spinner lg') : el('span', 'figure', failed ? '!' : '✓'));
    $('done-title').textContent = failed ? 'Not sent' : onWay ? 'On its way' : 'Sent';
    $('done-text').textContent = failed ? 'Your coins have not moved.' : coinText(move.amount) + ' ' + move.coin + ' to ' + short(move.to);
    var tx = $('done-tx');
    var txOk = /^https:\/\/stellar\.expert\//.test(move.tx || '');
    W.show(tx, txOk);
    if (txOk) tx.href = move.tx; else tx.removeAttribute('href');
    W.go('done');
  }
  $('done-ok').addEventListener('click', function () { W.showOnly('home'); });

  /* ── phones ────────────────────────────────────────────────────────── */

  var removeArmed = null;
  function openPhones() { showError('phones-error', ''); W.show($('phones-note'), false); paintPhones(); W.go('phones'); }

  function paintPhones() {
    var w = wallet();
    $('phones-lede').textContent = 'These phones can move your coins with Face ID or fingerprint.';
    var list = $('phones-list');
    clear(list);
    var active = w.phones.filter(function (p) { return p.status === 'ACTIVE'; }).length;
    w.phones.forEach(function (p) {
      var row = el('div', 'phone-row');
      var mid = el('div', 'grow');
      mid.appendChild(el('p', 'body-bold', p.deviceName || 'Phone'));
      mid.appendChild(el('p', 'small muted', p.status === 'ADDING' ? 'Can sign ' + inHours(p.readyAt) : p.status === 'REMOVING' ? 'Stops signing ' + inHours(p.readyAt) : 'Can sign'));
      row.appendChild(mid);
      if (p.status !== 'ACTIVE' && p.changeId != null) {
        var cancel = el('button', 'small-btn', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', function () { phoneMove(cancel, { kind: 'cancel-change', changeId: p.changeId }, 'Cancelled.'); });
        row.appendChild(cancel);
      } else if (p.status === 'ACTIVE' && active > 1) {
        var remove = el('button', 'small-btn danger', 'Remove');
        remove.type = 'button';
        remove.addEventListener('click', function () {
          if (removeArmed !== p.credentialId) { removeArmed = p.credentialId; remove.textContent = 'Tap again to remove'; return; }
          removeArmed = null;
          phoneMove(remove, { kind: 'remove-phone', credentialId: p.credentialId }, 'Removal started. It stops signing in 24 hours.');
        });
        row.appendChild(remove);
      }
      list.appendChild(row);
    });

    var others = $('phones-others');
    clear(others);
    var onWallet = {};
    w.phones.forEach(function (p) { onWallet[p.credentialId] = true; });
    me.passkeys.filter(function (p) { return !onWallet[p.credentialId]; }).forEach(function (p) {
      var row = el('div', 'phone-row');
      row.appendChild(el('p', 'body grow', (p.deviceName || 'Phone') + ' passkey'));
      var add = el('button', 'small-btn go', 'Add');
      add.type = 'button';
      add.addEventListener('click', function () { phoneMove(add, { kind: 'add-phone', credentialId: p.credentialId }, 'Added. It can sign in 24 hours.'); });
      row.appendChild(add);
      others.appendChild(row);
    });
    var here = el('button', 'btn ghost md', 'Add this phone');
    here.type = 'button';
    here.addEventListener('click', function () {
      passkeysHere().then(function (ok) { if (ok) askPin('add-phone'); else openNoPasskeys(); });
    });
    others.appendChild(here);
  }

  function phoneMove(button, body, note) {
    showError('phones-error', '');
    W.show($('phones-note'), false);
    busy(button, true);
    runMove(body, 'phones').then(function (move) {
      if (move.status === 'FAILED') throw new Error('That did not go through. Nothing changed.');
      W.showOnly('phones');
      $('phones-note').textContent = note;
      W.show($('phones-note'), true);
      return reload().then(paintPhones);
    }).catch(function (e) {
      if (!isCancel(e)) showError('phones-error', e.message);
    }).then(function () { busy(button, false); });
  }

  /** This browser becomes a phone of the wallet: a passkey here (PIN), approved by a phone already on it, signing 24 h later. */
  function addThisPhone(pin) {
    W.showOnly('phones');
    W.api('POST', '/wallet/crypto/page/passkey/options', { pin: pin }).then(function (options) {
      return askTap({ title: 'Make a passkey here', text: 'Then a phone already on your wallet approves it.', back: 'phones' }, function () { return makePasskey(options); });
    }).then(function (response) {
      return W.api('POST', '/wallet/crypto/page/passkey/verify', { response: response });
    }).then(function (r) {
      return W.api('GET', '/wallet/crypto').then(function (m) { me = m; return runMove({ kind: 'add-phone', credentialId: r.credentialId }, 'phones'); });
    }).then(function (move) {
      if (move.status === 'FAILED') throw new Error('That did not go through. Nothing changed.');
      W.showOnly('phones');
      $('phones-note').textContent = 'Added. It can sign in 24 hours.';
      W.show($('phones-note'), true);
      return reload().then(paintPhones);
    }).catch(function (e) {
      if (isCancel(e)) return;
      if (e && e.name === 'InvalidStateError') { showError('phones-error', 'This phone already has a passkey for your account. Add it from the list above.'); return; }
      if (e && e.status === 403 && /PIN/i.test(e.code || '')) { W.go('pin'); enter.fail(e.message); return; }
      showError('phones-error', (e && e.message) || 'That did not go through.');
    });
  }

  /* ── update ────────────────────────────────────────────────────────── */

  function openUpdate() {
    var w = wallet();
    var pending = w.update && w.update.pending;
    $('v-now').textContent = 'v' + w.version;
    $('v-new').textContent = 'v' + (w.version + 1);
    $('u-who').textContent = '✓ Only your ' + unlock + ' can approve it';
    $('u-when').textContent = '✓ ' + (pending ? 'Takes effect ' + inHours(pending.readyAt) + '. You can cancel until then.' : 'Takes effect 48 hours after you approve. You can cancel until then.');
    $('update-go').textContent = (pending ? 'Cancel update with ' : 'Update with ') + unlock;
    $('update-go').className = pending ? 'btn ghost' : 'btn';
    W.show($('update-go'), Boolean(pending || w.update.available));
    showError('update-error', '');
    W.go('update');
  }
  $('update-go').addEventListener('click', function () {
    var pending = wallet().update.pending;
    var button = $('update-go');
    busy(button, true);
    runMove({ kind: pending ? 'cancel-upgrade' : 'upgrade' }, 'update').then(function (move) {
      if (move.status === 'FAILED') throw new Error('That did not go through. Nothing changed.');
      W.showOnly('update');
      return reload().then(openUpdate);
    }).catch(function (e) { if (!isCancel(e)) showError('update-error', e.message); }).then(function () { busy(button, false); });
  });

  /* ── start ─────────────────────────────────────────────────────────── */

  if (!token) { W.fatal('This link is not valid. Go back to WhatsApp for a new one.'); return; }
  load().catch(linkProblem);
})();
