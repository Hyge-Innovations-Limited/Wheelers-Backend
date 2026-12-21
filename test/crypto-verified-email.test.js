// The "You're verified" crypto email (Timi, 21 Dec 2026): our logo, a warm message, no limits in it.
//   node --test test/crypto-verified-email.test.js   (after npm run build -w apps/api-gateway)
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCryptoVerifiedEmail, WHEELERS_WORDMARK_URL } = require('../apps/api-gateway/dist/email/templates.js');

test('shows the Wheelers wordmark as a PNG over https', () => {
  const { html } = buildCryptoVerifiedEmail('Timi Olowu');
  assert.match(WHEELERS_WORDMARK_URL, /^https:\/\/wheelersng\.com\/.+\.png$/);
  assert.ok(html.includes(`<img src="${WHEELERS_WORDMARK_URL}"`));
  assert.match(html, /alt="Wheelers"/);
});

test('greets by first name, escaped', () => {
  assert.match(buildCryptoVerifiedEmail('Timi Olowu').html, /You're verified, Timi</);
  const bad = buildCryptoVerifiedEmail('<script>x</script> Y').html;
  assert.ok(!bad.includes('<script>'));
  assert.match(bad, /You're verified, &lt;script&gt;x&lt;\/script&gt;</);
});

test('no name: no dangling comma', () => {
  for (const n of [undefined, null, '', '   ']) {
    const { html } = buildCryptoVerifiedEmail(n);
    assert.match(html, /You're verified<\/h1>/);
  }
});

test('never mentions a limit or an amount', () => {
  const { html, subject } = buildCryptoVerifiedEmail('Ada');
  const text = `${subject} ${html}`;
  assert.ok(!/limit/i.test(text));
  assert.ok(!/75,000|75000|&#8358;|₦/.test(text));
});

test('next steps, one button to the app, and a secret-words warning', () => {
  const { html, subject, from } = buildCryptoVerifiedEmail('Ada');
  assert.equal(subject, "You're verified for crypto on Wheelers");
  assert.equal(from, 'Wheelers <hello@wheelersng.com>');
  assert.match(html, /Create your wallet/);
  assert.match(html, /Add money/);
  assert.match(html, /href="https:\/\/wheelersng\.com\/download"[^>]*>Open Wheelers</);
  assert.match(html, /Wheelers will never ask for them/);
});
