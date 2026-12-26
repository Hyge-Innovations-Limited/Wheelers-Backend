/**
 * Admin Mail to many people (Timi, 26 Dec 2026): the CSV, who is picked, {name}, the background sender against a fake
 * Resend, and the database side on the local database.
 *
 *   npm run build && node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/admin-mail-bulk.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const bulk = require('../apps/api-gateway/dist/mail/bulk.js');
const { prisma, mailBulkClient } = require('../packages/db/dist/index.js');
const track = require('../apps/api-gateway/dist/http/mail-track.route.js');

// ---- the CSV ----

test('CSV: a header row says which column is which; BOM, quotes, blank lines and mailto: are fine', () => {
  const csv = '\uFEFFName,Email\r\n"Obi, Ada",ADA@Example.com\r\n\r\nTayo,mailto:tayo@example.com\nNo Email,\n,not-an-email\n';
  const out = bulk.parseCsv(csv);
  assert.deepEqual(out.rows.map((r) => [r.email, r.name]), [['ada@example.com', 'Obi, Ada'], ['tayo@example.com', 'Tayo']]);
  assert.deepEqual(out.skipped.map((s) => s.reason), ['No email on this line.', 'Not an email address.']);
  assert.equal(out.skipped[0].line, 5);
});

test('CSV: no header, semicolons or tabs, email in any column, name optional', () => {
  assert.deepEqual(bulk.parseCsv('bola@example.org;Bola Ade\nkemi@example.org').rows.map((r) => [r.email, r.name]), [['bola@example.org', 'Bola Ade'], ['kemi@example.org', null]]);
  assert.deepEqual(bulk.parseCsv('Femi\tfemi@example.org').rows.map((r) => [r.email, r.name]), [['femi@example.org', 'Femi']]);
  assert.deepEqual(bulk.parseCsv('one@example.org\ntwo@example.org').rows.map((r) => r.email), ['one@example.org', 'two@example.org']);
});

// ---- the page's choices ----

test('the selection is checked, never trusted', () => {
  assert.equal(bulk.readSelection({}), 'Pick who it goes to: a group, people, or a CSV.');
  assert.equal(bulk.readSelection({ filter: { role: 'admins' } }), 'Pick drivers, riders or everyone.');
  assert.equal(bulk.readSelection({ filter: { role: 'all', joinedFrom: '26/12/2026' } }), 'The "joined from" date is not a date.');
  assert.equal(bulk.readSelection({ filter: { role: 'all', joinedFrom: '2026-12-20', joinedTo: '2026-12-01' } }), 'The "joined from" date is after the "joined to" date.');
  assert.equal(bulk.readSelection({ csv: 'x'.repeat(1_000_001) }), 'That file is over 1 MB. Split it in two.');
  // Papers only mean something for drivers; an unknown device is dropped.
  assert.deepEqual(bulk.readSelection({ filter: { role: 'rider', papers: 'verified', device: 'fridge' } }), { filter: { role: 'rider' }, picked: [], csv: null });
  assert.deepEqual(bulk.readSelection({ filter: { role: 'driver', papers: 'none', device: 'ios', joinedFrom: '2026-12-01' }, picked: [' A@B.co ', 3] }),
    { filter: { role: 'driver', papers: 'none', device: 'ios', joinedFrom: '2026-12-01' }, picked: ['a@b.co'], csv: null });
});

test('who it goes to: each address once; group, then ticked, then CSV; a user in the CSV gets their own name', async () => {
  const users = [
    { userId: 'u1', email: 'ada@example.com', name: 'Ada Obi', isDriver: true },
    { userId: 'u2', email: 'tayo@example.com', name: 'Tayo', isDriver: false },
    { userId: 'u3', email: 'broken@', name: 'Broken', isDriver: false },
  ];
  const store = {
    peopleFor: async (f) => users.filter((u) => f.role === 'all' || (f.role === 'driver') === u.isDriver),
    peopleByEmail: async (emails) => new Map(users.filter((u) => emails.includes(u.email)).map((u) => [u.email, u])),
  };
  const sel = { filter: { role: 'driver' }, picked: ['tayo@example.com', 'gone@example.com'], csv: 'email,name\nada@example.com,Someone Else\ntayo@example.com,\nnew@example.org,New Person\nbad' };
  const out = await bulk.resolvePeople(sel, store);
  assert.deepEqual(out.people.map((p) => [p.email, p.name, p.userId]), [['ada@example.com', 'Ada Obi', 'u1'], ['tayo@example.com', 'Tayo', 'u2'], ['new@example.org', 'New Person', null]]);
  assert.deepEqual(out.skipped.map((s) => [s.value, s.reason]), [['bad', 'Not an email address.'], ['gone@example.com', 'Not a user any more.'], ['ada@example.com', 'Already in the list.'], ['tayo@example.com', 'Already in the list.']]);
  assert.equal(out.tooMany, false);
  const all = await bulk.resolvePeople({ filter: { role: 'all' }, picked: [], csv: null }, store);
  assert.deepEqual(all.skipped.map((s) => s.reason), ["Broken's email is not a real address."]);
  const many = await bulk.resolvePeople({ filter: null, picked: [], csv: Array.from({ length: 5001 }, (_, i) => `p${i}@example.org`).join('\n') }, { peopleFor: async () => [], peopleByEmail: async () => new Map() });
  assert.equal(many.tooMany, true);
});

test('{name} is the first name, or "there"', () => {
  assert.equal(bulk.personalize('Hi {name}, welcome. { NAME }!', 'Ada  Obi'), 'Hi Ada, welcome. Ada!');
  assert.equal(bulk.personalize('Hi {name},', null), 'Hi there,');
  assert.equal(bulk.personalize('No name here', 'Ada'), 'No name here');
});

test('{step} and other words come from the person; a subject opening with {name} drops it when there is no name', () => {
  assert.equal(bulk.personalize('Finish {step}, {name}. {unknown}', 'ADA obi', { step: 'your car photos' }), 'Finish your car photos, Ada. {unknown}');
  assert.equal(bulk.personalize('{name}, you\u2019re almost ready', null, null, { subject: true }), 'You\u2019re almost ready');
  assert.equal(bulk.personalize('{name}, you\u2019re almost ready', 'tayo', null, { subject: true }), 'Tayo, you\u2019re almost ready');
  assert.equal(bulk.personalize('Hi {name}', null, null, { subject: true }), 'Hi there');
});

test('a tracked email: the button goes through our tap link, a 1-pixel picture counts opens, the text has the link', () => {
  const send = { id: 's1', box: 'support', subject: '{name}, hi', text: 'Hi {name},\n\nDo {step}.\n\n[button]\n\nThanks', ctaLabel: 'Complete my registration', ctaUrl: 'https://wheelersng.com/download', tracked: true };
  const e = bulk.emailFor(send, { id: 'r-1', email: 'a@example.org', name: 'Ada', vars: { step: 'your licence' } }, 'https://app.wheelersng.com/');
  assert.match(e.html, /href="https:\/\/app\.wheelersng\.com\/m\/c\/r-1"/);
  assert.match(e.html, /<img src="https:\/\/app\.wheelersng\.com\/m\/o\/r-1\.gif" width="1" height="1"/);
  assert.ok(e.html.indexOf('Do your licence') < e.html.indexOf('Complete my registration') && e.html.indexOf('Complete my registration') < e.html.indexOf('Thanks'), 'the button sits where [button] was');
  assert.match(e.text, /Complete my registration: https:\/\/app\.wheelersng\.com\/m\/c\/r-1/);
  assert.doesNotMatch(e.text, /\[button\]/);
  assert.equal(e.subject, 'Ada, hi');
  const plain = bulk.emailFor({ ...send, tracked: false }, { id: 'r-1', email: 'a@example.org', name: null, vars: null });
  assert.match(plain.html, /href="https:\/\/wheelersng\.com\/download"/);
  assert.doesNotMatch(plain.html, /<img/);
  const none = bulk.emailFor({ id: 's', box: 'support', subject: 'x', text: 'Hello [button] there' }, { id: 'r', email: 'a@example.org', name: null });
  assert.doesNotMatch(none.html, /<a |<img/);
});

test('open and tap links: counted, a picture back, the tap goes only to the send\'s own https link', async () => {
  const calls = [];
  const store = {
    recordOpen: async (id) => { calls.push(['open', id]); },
    recordClick: async (id) => { calls.push(['click', id]); return id.startsWith('11111111') ? 'https://wheelersng.com/download' : id.startsWith('22222222') ? 'javascript:alert(1)' : null; },
  };
  const run = async (method, path) => {
    const res = { status: 0, headers: {}, body: null, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
    const handled = await track.handleMailTrackRoute({ method }, res, new URL(`https://app.wheelersng.com${path}`), store);
    return { handled, ...res };
  };
  const id = '11111111-2222-3333-4444-555555555555';
  const o = await run('GET', `/m/o/${id}.gif`);
  assert.equal(o.status, 200);
  assert.equal(o.headers['Content-Type'], 'image/gif');
  assert.match(o.headers['Cache-Control'], /no-store/);
  const c = await run('GET', `/m/c/${id}`);
  assert.deepEqual([c.status, c.headers.Location], [302, 'https://wheelersng.com/download']);
  assert.equal((await run('GET', '/m/c/22222222-2222-3333-4444-555555555555')).headers.Location, 'https://wheelersng.com', 'never a non-https link');
  assert.equal((await run('GET', '/m/c/33333333-2222-3333-4444-555555555555')).headers.Location, 'https://wheelersng.com');
  await run('HEAD', `/m/o/${id}.gif`);
  assert.deepEqual(calls.filter((x) => x[1] === id), [['open', id], ['click', id]], 'a HEAD is not an open');
  assert.equal((await run('GET', '/m/o/not-an-id.gif')).handled, false);
  assert.equal((await run('POST', `/m/o/${id}.gif`)).handled, false);
});

// ---- the background sender, on a store in memory ----

function memoryStore(people, sendOver = {}) {
  const send = { id: 'send-1', box: 'support', subject: 'Hi {name}', text: 'Hello {name},\n\nNews.', status: 'SENDING', nextAt: new Date(0), sent: 0, failed: 0, pausedReason: null, ...sendOver };
  const rows = people.map((email, i) => ({ id: `r${i}`, email, name: i % 2 ? `Person ${i}` : null, status: 'WAITING', batchKey: null, claimedAt: null, attempts: 0 }));
  let clock = Date.now();
  const store = {
    send, rows, tick: (ms) => { clock += ms; },
    nextSend: async () => (send.status === 'SENDING' && send.nextAt.getTime() <= clock ? send : null),
    claimBatch: async (_id, size, staleMs) => {
      const stale = rows.find((r) => r.status === 'SENDING' && r.claimedAt < clock - staleMs);
      if (stale) {
        const mine = rows.filter((r) => r.status === 'SENDING' && r.batchKey === stale.batchKey);
        mine.forEach((r) => { r.claimedAt = clock; r.attempts += 1; });
        return { key: stale.batchKey, rows: mine.map((r) => ({ ...r })) };
      }
      const take = rows.filter((r) => r.status === 'WAITING').sort((a, b) => a.email.localeCompare(b.email)).slice(0, size);
      if (!take.length) return null;
      const key = randomUUID();
      take.forEach((r) => { r.status = 'SENDING'; r.batchKey = key; r.claimedAt = clock; r.attempts += 1; });
      return { key, rows: take.map((r) => ({ ...r })) };
    },
    markSent: async (_id, list) => { for (const s of list) { const r = rows.find((x) => x.id === s.id); if (r.status === 'SENDING') { r.status = 'SENT'; r.resendId = s.resendId; send.sent += 1; } } },
    markFailed: async (_id, list) => { for (const f of list) { const r = rows.find((x) => x.id === f.id); if (r.status === 'SENDING') { r.status = 'FAILED'; r.error = f.error; send.failed += 1; } } },
    putBack: async (_id, ids, until, reason) => { rows.filter((r) => ids.includes(r.id) && r.status === 'SENDING').forEach((r) => { r.status = 'WAITING'; r.batchKey = null; }); send.nextAt = until; send.pausedReason = reason; },
    later: async (_id, until) => { send.nextAt = until; },
    finishIfDone: async () => { if (rows.some((r) => r.status === 'WAITING' || r.status === 'SENDING')) return false; send.status = 'DONE'; return true; },
  };
  return { store, now: () => new Date(clock) };
}

function fakeResend(answer) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ path: new URL(url).pathname, key: init.headers['Idempotency-Key'], body });
    const out = answer(new URL(url).pathname, body, calls.length);
    return new Response(JSON.stringify(out.json ?? {}), { status: out.status ?? 200 });
  };
  return { calls, fetchFn };
}

test('sender: 150 people go in two batches, each their own email with their own name, then DONE', async () => {
  const people = Array.from({ length: 150 }, (_, i) => `p${String(i).padStart(3, '0')}@example.org`);
  const { store, now } = memoryStore(people);
  const resend = fakeResend((path, body) => ({ json: { data: body.map((_, i) => ({ id: `re_${i}` })) } }));
  const deps = { store, resendApiKey: 'k', fetchFn: resend.fetchFn, now };
  assert.equal(await bulk.runBulkOnce(deps), 'sent');
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(await bulk.runBulkOnce(deps), 'idle');
  assert.deepEqual(resend.calls.map((c) => [c.path, c.body.length]), [['/emails/batch', 100], ['/emails/batch', 50]]);
  const first = resend.calls[0].body[1];
  assert.deepEqual(first.to, ['"Person 1" <p001@example.org>']);
  assert.equal(first.from, '"Wheelers Support" <support@wheelersng.com>');
  assert.equal(first.reply_to, 'support@wheelersng.com');
  assert.equal(first.subject, 'Hi Person');
  assert.match(first.text, /^Hello Person,/);
  assert.equal(resend.calls[0].body[0].subject, 'Hi there');
  assert.ok(resend.calls.every((c) => c.body.every((e) => e.to.length === 1)), 'one person in To, always');
  assert.equal(store.send.sent, 150);
  assert.equal(store.send.status, 'DONE');
});

test('sender: Resend\'s limit puts the batch back and waits an hour, then carries on', async () => {
  const { store, now } = memoryStore(['a@example.org', 'b@example.org']);
  let limited = true;
  const resend = fakeResend((path, body) => (limited ? { status: 429, json: { name: 'daily_quota_exceeded', message: 'You have reached your daily email sending quota.' } } : { json: { data: body.map(() => ({ id: 're' })) } }));
  const deps = { store, resendApiKey: 'k', fetchFn: resend.fetchFn, now };
  assert.equal(await bulk.runBulkOnce(deps), 'paused');
  assert.match(store.send.pausedReason, /limit/);
  assert.ok(store.rows.every((r) => r.status === 'WAITING'));
  assert.equal(await bulk.runBulkOnce(deps), 'idle', 'it waits');
  store.tick(60 * 60_000 + 1); limited = false;
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(store.send.sent, 2);
});

test('sender: no answer from Resend sends the same batch again under the same key, so nobody gets two', async () => {
  const { store, now } = memoryStore(['a@example.org', 'b@example.org']);
  let down = true;
  const resend = fakeResend((path, body) => (down ? { status: 503, json: { message: 'down' } } : { json: { data: body.map(() => ({ id: 're' })) } }));
  const deps = { store, resendApiKey: 'k', fetchFn: resend.fetchFn, now };
  assert.equal(await bulk.runBulkOnce(deps), 'later');
  assert.ok(store.rows.every((r) => r.status === 'SENDING'));
  store.tick(61_000); down = false;
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(resend.calls[0].key, resend.calls[1].key);
  assert.deepEqual(resend.calls[0].body, resend.calls[1].body);
});

test('sender: a batch Resend refuses goes one by one, so only the bad address fails; 5 tries with no answer is a failure', async () => {
  const { store, now } = memoryStore(['bad@example.org', 'good@example.org']);
  const resend = fakeResend((path, body) => (path === '/emails/batch' ? { status: 422, json: { name: 'validation_error', message: 'Invalid `to` field.' } } : body.to[0].includes('bad@') ? { status: 422, json: { message: 'Invalid `to` field.' } } : { json: { id: 're_good' } }));
  assert.equal(await bulk.runBulkOnce({ store, resendApiKey: 'k', fetchFn: resend.fetchFn, now }), 'done');
  assert.deepEqual(store.rows.map((r) => [r.email, r.status, r.error ?? null]), [['bad@example.org', 'FAILED', 'Invalid `to` field.'], ['good@example.org', 'SENT', null]]);
  assert.equal(new Set(resend.calls.filter((c) => c.path === '/emails').map((c) => c.key)).size, 2, 'a key per person');

  const tired = memoryStore(['x@example.org']);
  const never = fakeResend(() => ({ status: 500, json: {} }));
  const deps = { store: tired.store, resendApiKey: 'k', fetchFn: never.fetchFn, now: tired.now };
  for (let i = 0; i < 5; i += 1) { assert.equal(await bulk.runBulkOnce(deps), 'later'); tired.store.tick(61_000); }
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(tired.store.rows[0].status, 'FAILED');
  assert.equal(never.calls.length, 5);
});

test('sender: no Resend key, nothing happens', async () => {
  const { store, now } = memoryStore(['a@example.org']);
  assert.equal(await bulk.runBulkOnce({ store, resendApiKey: undefined, now }), 'idle');
});

// ---- our own mail server (MAIL_BULK_VIA=own) ----

const { JmapMailbox } = require('../apps/api-gateway/dist/mail/jmap.js');
const { OwnSender } = require('../apps/api-gateway/dist/mail/own-send.js');

/** A mail server in memory, enough of Stalwart's JMAP for sending. `loseNextSend()`: the next send is done, then 503. */
function fakeStalwart() {
  const boxes = [{ id: 'dr', name: 'Drafts', role: 'drafts' }, { id: 'in', name: 'Inbox', role: 'inbox' }, { id: 'se', name: 'Sent Items', role: 'sent' }];
  const emails = new Map();
  const submitted = [];
  let n = 0; let posts = 0; let lose = false; let refuse = null;
  const fetchFn = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/jmap/session') return Response.json({ primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' } });
    posts += 1;
    const body = JSON.parse(init.body);
    assert.ok(body.using.includes('urn:ietf:params:jmap:submission'));
    const out = [];
    const created = {};
    for (const [name, args, tag] of body.methodCalls) {
      if (name === 'Identity/get') out.push([name, { list: [{ id: 'm', email: 'support@wheelersng.com' }, { id: 'x', email: 'info@wheelersng.com' }] }, tag]);
      else if (name === 'Mailbox/get') out.push([name, { list: boxes.map((b) => ({ ...b })) }, tag]);
      else if (name === 'Mailbox/set') { const b = { id: 'bk', name: args.create.b.name, role: null }; boxes.push(b); out.push([name, { created: { b: { id: b.id } } }, tag]); }
      else if (name === 'Email/set' && args.create) {
        const e = args.create.m;
        if (refuse === 'email') { out.push([name, { notCreated: { m: { type: 'invalidProperties', description: 'bad' } } }, tag]); continue; }
        const id = `e${(n += 1)}`; emails.set(id, { id, ...e }); created['#m'] = id;
        out.push([name, { created: { m: { id } } }, tag]);
      } else if (name === 'Email/set' && args.destroy) { args.destroy.forEach((id) => emails.delete(id)); out.push([name, { destroyed: args.destroy }, tag]); }
      else if (name === 'EmailSubmission/set') {
        const s = args.create.s;
        if (refuse === 'submit') { out.push([name, { notCreated: { s: { type: 'invalidRecipients', description: 'No such domain' } } }, tag]); continue; }
        const e = emails.get(created[s.emailId] ?? s.emailId);
        submitted.push({ identityId: s.identityId, email: { ...e } });
        const patch = args.onSuccessUpdateEmail['#s'];
        e.mailboxIds = patch.mailboxIds; if (patch['keywords/$draft'] === null) delete e.keywords.$draft;
        out.push([name, { created: { s: { id: `s${submitted.length}` } } }, tag]);
      } else if (name === 'Email/query') {
        const [, value] = args.filter.header;
        out.push([name, { ids: [...emails.values()].filter((e) => e.messageId.some((m) => m.includes(value))).map((e) => e.id) }, tag]);
      } else if (name === 'Email/get') out.push([name, { list: args.ids.map((id) => emails.get(id)).filter(Boolean).map((e) => ({ id: e.id, keywords: e.keywords, mailboxIds: e.mailboxIds })) }, tag]);
      else throw new Error(`fake Stalwart: no ${name}`);
    }
    if (lose && body.methodCalls.some(([name]) => name === 'EmailSubmission/set')) { lose = false; return new Response('{}', { status: 503 }); }
    return Response.json({ methodResponses: out });
  };
  const sender = new OwnSender(new JmapMailbox({ id: 'support', address: 'support@wheelersng.com', name: 'Wheelers Support', token: 't' }, 'https://mail.example', fetchFn));
  return { sender, emails, submitted, boxes, loseNextSend: () => { lose = true; }, refuse: (what) => { refuse = what; }, posts: () => posts };
}

test('own mail server: each person their own email from support@, filed in "Bulk sent", the button and picture kept', async () => {
  const { store, now } = memoryStore(['a@example.org', 'b@example.org', 'c@example.org'], { ctaLabel: 'Open', ctaUrl: 'https://wheelersng.com/download', tracked: true, text: 'Hello {name},\n\n[button]\n\nBye' });
  const fake = fakeStalwart();
  const deps = { store, resendApiKey: undefined, via: 'own', own: (box) => (box === 'support' ? fake.sender : null), now, baseUrl: 'https://app.example' };
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(fake.submitted.length, 3);
  assert.ok(fake.submitted.every((s) => s.identityId === 'm'), 'sent as support@');
  const b = fake.submitted.find((s) => s.email.to[0].email === 'b@example.org').email;
  assert.deepEqual(b.to, [{ name: 'Person 1', email: 'b@example.org' }]);
  assert.deepEqual(b.from, [{ name: 'Wheelers Support', email: 'support@wheelersng.com' }]);
  assert.equal(b.subject, 'Hi Person');
  assert.equal(b.messageId[0], 'bulk-r1@wheelersng.com');
  assert.equal(b['header:X-Wheelers-Bulk:asText'], 'send-1');
  assert.match(b.bodyValues.h.value, /https:\/\/app\.example\/m\/c\/r1/);
  assert.match(b.bodyValues.h.value, /\/m\/o\/r1\.gif/);
  assert.match(b.bodyValues.t.value, /Open: https:\/\/app\.example\/m\/c\/r1/);
  assert.ok([...fake.emails.values()].every((e) => e.mailboxIds.bk && !e.keywords.$draft), 'every copy moved to Bulk sent');
  assert.deepEqual(fake.boxes.filter((x) => x.name === 'Bulk sent').length, 1);
  assert.equal(store.send.sent, 3);
});

test('own mail server: an answer lost after it was sent is looked up, so nobody gets two; a refusal fails only that person', async () => {
  const { store, now } = memoryStore(['a@example.org', 'b@example.org']);
  const fake = fakeStalwart();
  const deps = { store, resendApiKey: undefined, via: 'own', own: () => fake.sender, now };
  // The server sends a@, but its answer is lost.
  fake.loseNextSend();
  assert.equal(await bulk.runBulkOnce(deps), 'later');
  assert.equal(fake.submitted.length, 1, 'the server took a@');
  assert.ok(store.rows.every((r) => r.status === 'SENDING'));
  store.tick(61_000);
  assert.equal(await bulk.runBulkOnce(deps), 'done');
  assert.equal(fake.submitted.length, 2, 'a@ was not sent again');
  assert.deepEqual(fake.submitted.map((s) => s.email.to[0].email).sort(), ['a@example.org', 'b@example.org']);

  const two = memoryStore(['bad@nowhere.invalid']);
  const f2 = fakeStalwart(); f2.refuse('submit');
  assert.equal(await bulk.runBulkOnce({ store: two.store, via: 'own', own: () => f2.sender, now: two.now }), 'done');
  assert.equal(two.store.rows[0].status, 'FAILED');
  assert.match(two.store.rows[0].error, /would not send it: No such domain/);
  assert.equal(f2.emails.size, 0, 'the refused draft is removed');
});

test('own mail server: a draft left behind (never handed over) is made again; a mailbox with no key waits', async () => {
  const fake = fakeStalwart();
  await fake.sender.send({ messageId: 'bulk-r0@wheelersng.com', from: { name: 'W', email: 'support@wheelersng.com' }, to: { name: null, email: 'a@example.org' }, replyTo: 'support@wheelersng.com', subject: 's', text: 't', html: 'h', headers: {} });
  const [only] = fake.emails.values();
  only.keywords.$draft = true; only.mailboxIds = { dr: true }; // as if the hand-over never happened
  assert.equal(await fake.sender.alreadySent('bulk-r0@wheelersng.com'), false);
  assert.equal(fake.emails.size, 0, 'the stray draft is removed');
  assert.equal(await fake.sender.alreadySent('bulk-r9@wheelersng.com'), false);

  const { store, now } = memoryStore(['a@example.org'], { box: 'hello' });
  assert.equal(await bulk.runBulkOnce({ store, via: 'own', own: () => null, now }), 'paused');
  assert.equal(store.rows[0].status, 'WAITING');
  assert.match(store.send.pausedReason, /no key/);
  assert.equal(await bulk.runBulkOnce({ store, resendApiKey: 'k', via: 'own', now }), 'idle', 'own with no senders at all: nothing happens');
});

// ---- the database side, on the local database ----

test('database: filters pick the right people, hidden accounts never; claims never overlap; DONE at the end', async () => {
  const tag = randomUUID().slice(0, 8);
  const mk = (n, extra = {}) => prisma.user.create({ data: { privyDid: `bulk-${tag}-${n}`, phone: `+2349${String(Date.now()).slice(-8)}${n}`, name: `Bulk ${n} ${tag}`, ...extra } });
  const rider = await mk(1, { email: `rider-${tag}@example.org` });
  const typed = await mk(2, { contactEmail: `Typed-${tag}@Example.org ` });
  const hidden = await mk(3, { email: `hidden-${tag}@example.org`, hiddenFromAdmin: true });
  const driverUser = await mk(4, { email: `driver-${tag}@example.org`, role: 'DRIVER' });
  const driver = await prisma.driver.create({ data: { userId: driverUser.id, kycStatus: 'APPROVED' } });
  const ids = [rider.id, typed.id, hidden.id, driverUser.id];
  let sendId = null;
  let trackedId = null;
  try {
    const mine = (list) => list.filter((p) => p.email.includes(tag)).map((p) => p.email).sort();
    const everyone = await mailBulkClient.peopleFor({ role: 'all', joinedFrom: '2000-01-01' }, 10_000);
    assert.deepEqual(mine(everyone), [`driver-${tag}@example.org`, `rider-${tag}@example.org`, `typed-${tag}@example.org`].sort());
    assert.deepEqual(mine(await mailBulkClient.peopleFor({ role: 'driver' }, 10_000)), [`driver-${tag}@example.org`]);
    assert.deepEqual(mine(await mailBulkClient.peopleFor({ role: 'driver', papers: 'verified' }, 10_000)), [`driver-${tag}@example.org`]);
    assert.deepEqual(mine(await mailBulkClient.peopleFor({ role: 'driver', papers: 'none' }, 10_000)), []);
    assert.deepEqual(mine(await mailBulkClient.peopleFor({ role: 'rider' }, 10_000)), [`rider-${tag}@example.org`, `typed-${tag}@example.org`].sort());
    assert.deepEqual(mine(await mailBulkClient.peopleFor({ role: 'all', joinedTo: '2000-01-01' }, 10_000)), []);
    const found = await mailBulkClient.peopleByEmail([`TYPED-${tag}@example.org`, `hidden-${tag}@example.org`]);
    assert.deepEqual([...found.keys()], [`typed-${tag}@example.org`]);
    assert.equal(found.get(`typed-${tag}@example.org`).userId, typed.id);
    assert.deepEqual(mine(await mailBulkClient.searchPeople(tag)), [`driver-${tag}@example.org`, `rider-${tag}@example.org`, `typed-${tag}@example.org`].sort());

    const people = Array.from({ length: 250 }, (_, i) => ({ email: `p${i}-${tag}@example.org`, name: null, userId: null }));
    const send = await mailBulkClient.createSend({ box: 'support', subject: 's', text: 't', byName: 'Test', byId: null, people: [...people, people[0]] });
    sendId = send.id;
    assert.equal(await prisma.mailBulkRecipient.count({ where: { sendId } }), 250, 'a repeated address is kept once');
    const [a, b] = await Promise.all([mailBulkClient.claimBatch(sendId, 100, 60_000), mailBulkClient.claimBatch(sendId, 100, 60_000)]);
    assert.equal(a.rows.length + b.rows.length, 200);
    assert.equal(new Set([...a.rows, ...b.rows].map((r) => r.id)).size, 200, 'two processes never take the same person');
    await mailBulkClient.markSent(sendId, a.rows.map((r) => ({ id: r.id, resendId: 're' })));
    await mailBulkClient.markFailed(sendId, b.rows.map((r) => ({ id: r.id, error: 'bad' })));
    assert.equal(await mailBulkClient.finishIfDone(sendId), false);
    const c = await mailBulkClient.claimBatch(sendId, 100, 60_000);
    assert.equal(c.rows.length, 50);
    // Cut off: claimed long ago, never marked. The same batch comes back under the same key.
    await prisma.mailBulkRecipient.updateMany({ where: { sendId, batchKey: c.key }, data: { claimedAt: new Date(Date.now() - 120_000) } });
    const again = await mailBulkClient.claimBatch(sendId, 100, 60_000);
    assert.equal(again.key, c.key);
    assert.equal(again.rows.length, 50);
    assert.equal(again.rows[0].attempts, 2);
    await mailBulkClient.markSent(sendId, again.rows.map((r) => ({ id: r.id, resendId: 're' })));
    assert.equal(await mailBulkClient.claimBatch(sendId, 100, 60_000), null);
    assert.equal(await mailBulkClient.finishIfDone(sendId), true);
    const [row] = await mailBulkClient.listSends('support', 1);
    assert.deepEqual([row.status, row.sent, row.failed, row.total], ['DONE', 150, 100, 250]);
    assert.equal((await mailBulkClient.failedOf('support', sendId)).length, 100);
    assert.equal((await mailBulkClient.failedOf('hello', sendId)).length, 0, 'another box sees none of it');
    assert.equal(await mailBulkClient.stop('support', sendId), false, 'a finished send cannot be stopped');

    // Tracking: a tracked send counts opens and taps per person; only people it reached count.
    const t = await mailBulkClient.createSend({ box: 'support', subject: 's', text: 't', byName: 'Test', byId: null, tracked: true, kind: `test-${tag}`, ctaLabel: 'Go', ctaUrl: 'https://wheelersng.com/download',
      people: [{ email: `t1-${tag}@example.org`, name: 'T1', userId: null, vars: { step: 'x' } }, { email: `t2-${tag}@example.org`, name: null, userId: null }, { email: `t3-${tag}@example.org`, name: null, userId: null }] });
    trackedId = t.id;
    const tb = await mailBulkClient.claimBatch(t.id, 100, 60_000);
    assert.deepEqual(tb.rows.find((r) => r.email.startsWith('t1-')).vars, { step: 'x' });
    await mailBulkClient.markSent(t.id, tb.rows.filter((r) => !r.email.startsWith('t3-')).map((r) => ({ id: r.id, resendId: 're' })));
    const byEmail = Object.fromEntries(tb.rows.map((r) => [r.email.slice(0, 2), r.id]));
    await mailBulkClient.recordOpen(byEmail.t1); await mailBulkClient.recordOpen(byEmail.t1);
    assert.equal(await mailBulkClient.recordClick(byEmail.t2), 'https://wheelersng.com/download');
    await mailBulkClient.recordOpen(byEmail.t3);
    assert.equal(await mailBulkClient.recordClick(byEmail.t3), null, 'not sent yet: nothing counted');
    const [listed] = await mailBulkClient.listSends('support', 1);
    assert.deepEqual([listed.id, listed.opened, listed.clicked], [t.id, 2, 1], 'a tap is an open too');
    const opened = await mailBulkClient.peopleOf('support', t.id, 'opened');
    assert.deepEqual(opened.map((p) => [p.email.slice(0, 2), p.openCount, p.clickCount]).sort(), [['t1', 2, 0], ['t2', 0, 1]]);
    assert.deepEqual((await mailBulkClient.peopleOf('support', t.id, 'clicked')).map((p) => p.email.slice(0, 2)), ['t2']);
    assert.deepEqual((await mailBulkClient.peopleOf('support', t.id, 'not_opened')).map((p) => p.email.slice(0, 2)), [], 't3 was never sent');
    assert.equal((await mailBulkClient.peopleOf('support', t.id, 'all')).length, 3);
    assert.equal((await mailBulkClient.peopleOf('hello', t.id, 'all')).length, 0);
    const already = await mailBulkClient.alreadySent(`test-${tag}`, new Date(Date.now() - 86_400_000));
    assert.deepEqual([...already].sort(), [`t1-${tag}@example.org`, `t2-${tag}@example.org`, `t3-${tag}@example.org`]);
    assert.equal((await mailBulkClient.alreadySent(`test-${tag}`, new Date(Date.now() + 1000))).size, 0);
    // The Many tab: search by name or address, the failed filter, the count behind every tab, one person.
    assert.deepEqual((await mailBulkClient.peopleOf('support', t.id, 'all', 'T1')).map((p) => p.email.slice(0, 2)), ['t1'], 'by name, any case');
    assert.deepEqual((await mailBulkClient.peopleOf('support', t.id, 'all', `t2-${tag}`)).map((p) => p.email.slice(0, 2)), ['t2'], 'by address');
    await mailBulkClient.markFailed(t.id, [{ id: byEmail.t3, error: 'Bounced' }]);
    assert.deepEqual((await mailBulkClient.peopleOf('support', t.id, 'failed')).map((p) => [p.email.slice(0, 2), p.error]), [['t3', 'Bounced']]);
    assert.deepEqual(await mailBulkClient.countsOf('support', t.id), { all: 3, opened: 2, clicked: 1, notOpened: 0, failed: 1 });
    assert.deepEqual(await mailBulkClient.countsOf('hello', t.id), { all: 0, opened: 0, clicked: 0, notOpened: 0, failed: 0 });
    const one = await mailBulkClient.personOf('support', t.id, byEmail.t1);
    assert.deepEqual([one.name, one.openCount, one.vars, one.send.ctaUrl, one.send.tracked], ['T1', 2, { step: 'x' }, 'https://wheelersng.com/download', true]);
    assert.equal(await mailBulkClient.personOf('hello', t.id, byEmail.t1), null, 'another mailbox cannot read it');
  } finally {
    if (sendId) await prisma.mailBulkSend.delete({ where: { id: sendId } }).catch(() => undefined);
    if (trackedId) await prisma.mailBulkSend.delete({ where: { id: trackedId } }).catch(() => undefined);
    await prisma.driver.delete({ where: { id: driver.id } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch(() => undefined);
  }
});

test.after(async () => { await prisma.$disconnect(); });
