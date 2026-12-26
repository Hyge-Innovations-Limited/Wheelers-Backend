/**
 * The admin Mail page (Timi, 26 Dec 2026: "build the admin inbox"): support@ and hello@ on our own
 * mail server (Stalwart, read over JMAP), answered through Resend. Against a fake JMAP server and a
 * fake Resend; no database for the owner key, the local Postgres for the staff refusal.
 *
 *   npm -w @wheleers/config run build && npm -w @wheleers/db run build && npm -w @wheleers/api-gateway run build
 *   node scripts/run-with-env.cjs node --test --test-force-exit test/admin-mail.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mail = require('../apps/api-gateway/dist/http/admin-mail.route.js');
const access = require('../apps/api-gateway/dist/admin/access.js');
const send = require('../apps/api-gateway/dist/mail/send.js');

const KEY = 'owner-key';
const TOKEN = 'support-token';

// ---- a small JMAP server: one account, four folders, emails in memory ----
function fakeJmap() {
  const folders = { inbox: 'f-in', sent: 'f-sent', junk: 'f-junk', trash: 'f-trash' };
  const emails = new Map();
  let n = 0;
  const add = (e) => { const id = `e${++n}`; emails.set(id, { id, keywords: {}, ...e }); return id; };
  const calls = [];
  // A JMAP result reference: "/list/*/emailIds" maps over the list and flattens arrays it ends on.
  const pick = (obj, path) => {
    let cur = [obj];
    for (const p of path.split('/').filter(Boolean)) {
      cur = p === '*' ? cur.flatMap((c) => (Array.isArray(c) ? c : [])) : cur.map((c) => c?.[p]);
    }
    return [...new Set(cur.flat().filter((x) => x !== undefined))];
  };
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end(); }
    if (req.url === '/jmap/session') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc1' } })); }
    if (req.url.startsWith('/jmap/download/acc1/blob1/')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end('PNGDATA'); }
    let body = ''; for await (const c of req) body += c;
    const { methodCalls } = JSON.parse(body);
    const done = {};
    const out = [];
    for (const [name, args0, tag] of methodCalls) {
      calls.push([name, args0]);
      const args = { ...args0 };
      for (const k of Object.keys(args)) if (k.startsWith('#')) { const r = args[k]; args[k.slice(1)] = pick(done[r.resultOf], r.path); delete args[k]; }
      let result;
      if (name === 'Mailbox/get') {
        const ids = args.ids ?? Object.values(folders);
        result = { list: ids.map((id) => ({ id, role: Object.keys(folders).find((r) => folders[r] === id), unreadThreads: [...emails.values()].filter((e) => e.mailboxIds[id] && !e.keywords.$seen).length })) };
      } else if (name === 'Email/query' && (args.filter.header || args.filter.from)) {
        // A copy by its Message-ID, or what one person wrote us since a time.
        const list = [...emails.values()].filter((e) => (args.filter.header
          ? (e.messageId ?? []).some((m) => m.includes(args.filter.header[1]))
          : (e.from ?? []).some((f) => f.email === args.filter.from) && Date.parse(e.receivedAt) > Date.parse(args.filter.after)));
        list.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
        result = { ids: list.slice(0, args.limit ?? 50).map((e) => e.id) };
      } else if (name === 'Email/query') {
        const inBox = args.filter.inMailbox ?? args.filter.conditions[0].inMailbox;
        const text = args.filter.conditions?.[1]?.text;
        let list = [...emails.values()].filter((e) => e.mailboxIds[inBox] && (!text || `${e.subject} ${e.text}`.includes(text)));
        list.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
        const seen = new Set(); list = list.filter((e) => (seen.has(e.threadId) ? false : seen.add(e.threadId)));
        result = { ids: list.slice(args.position, args.position + args.limit).map((e) => e.id), total: list.length };
      } else if (name === 'Email/get') {
        result = { list: args.ids.map((id) => emails.get(id)).filter(Boolean).map((e) => ({
          ...e,
          textBody: [{ partId: 'p1', type: 'text/plain' }], htmlBody: e.html ? [{ partId: 'p2', type: 'text/html' }] : [{ partId: 'p1', type: 'text/plain' }],
          bodyValues: { p1: { value: e.text }, ...(e.html ? { p2: { value: e.html } } : {}) },
        })) };
      } else if (name === 'Thread/get') {
        const list = args.ids.map((id) => ({ id, emailIds: [...emails.values()].filter((e) => e.threadId === id).map((e) => e.id) })).filter((t) => t.emailIds.length);
        result = { list, notFound: args.ids.filter((id) => !list.find((t) => t.id === id)) };
      } else if (name === 'Email/set') {
        for (const [id, patch] of Object.entries(args.update ?? {})) {
          const e = emails.get(id);
          for (const [k, v] of Object.entries(patch)) {
            if (k.startsWith('keywords/')) { const kw = k.slice(9); if (v === null) delete e.keywords[kw]; else e.keywords[kw] = v; } else e[k] = v;
          }
        }
        const created = {};
        for (const [tag2, c] of Object.entries(args.create ?? {})) {
          const parent = [...emails.values()].find((e) => c.inReplyTo && e.messageId?.[0] === c.inReplyTo[0]);
          const id = add({ ...c, threadId: parent?.threadId ?? `t-new${n}`, receivedAt: new Date().toISOString(), text: c.bodyValues.t.value });
          created[tag2] = { id };
        }
        result = { updated: Object.fromEntries(Object.keys(args.update ?? {}).map((k) => [k, null])), created };
      } else result = {};
      done[tag] = result;
      out.push([name, result, tag]);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ methodResponses: out }));
  });
  return { server, emails, folders, add, calls };
}

let jmap, gateway, base, resendCalls, resendStatus;

// The database side of bulk sends and account lookups, in memory.
const USERS = [
  { userId: 'user-ada', email: 'ada@example.com', name: 'Ada Rider', isDriver: false },
  { userId: 'user-kemi', email: 'kemi@example.com', name: 'Kemi Driver', isDriver: true },
];
const fakeBulk = {
  sends: [], failed: [],
  peopleFor: async (f) => USERS.filter((u) => f.role === 'all' || (f.role === 'driver') === u.isDriver),
  peopleByEmail: async (emails) => new Map(USERS.filter((u) => emails.map((e) => e.toLowerCase()).includes(u.email)).map((u) => [u.email, u])),
  searchPeople: async (q) => USERS.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q.toLowerCase())),
  createSend: async (input) => { const send = { id: '11111111-2222-3333-4444-555555555555', ...input, total: input.people.length, status: 'SENDING' }; fakeBulk.sends.push(send); return send; },
  listSends: async (box) => fakeBulk.sends.filter((x) => x.box === box).map(({ people, ...rest }) => rest),
  failedOf: async (box, id) => (fakeBulk.sends.some((x) => x.box === box && x.id === id) ? fakeBulk.failed : []),
  peopleCalls: [],
  peopleOf: async (box, id, show, q) => { fakeBulk.peopleCalls.push([box, id, show, q]); return [{ id: 'r-kemi', email: 'kemi@example.com', name: 'Kemi Driver', userId: 'user-kemi', status: 'SENT', error: null, openedAt: null, clickedAt: null, openCount: 0, clickCount: 0 }]; },
  countsOf: async () => ({ all: 3, opened: 1, clicked: 0, notOpened: 1, failed: 1 }),
  personOf: async (box, sendId, rid) => fakeBulk.persons.find((p) => box === 'support' && p.send.id === sendId && p.id === rid) ?? null,
  persons: [],
  stop: async (box, id) => { const x = fakeBulk.sends.find((y) => y.box === box && y.id === id && y.status === 'SENDING'); if (!x) return false; x.status = 'STOPPED'; return true; },
};
const fakeFetch = async (url, init) => {
  if (String(url).startsWith('https://api.resend.com/')) {
    resendCalls.push(JSON.parse(init.body));
    return new Response(JSON.stringify(resendStatus === 200 ? { id: `re_${resendCalls.length}` } : { message: 'domain not verified' }), { status: resendStatus });
  }
  return fetch(url, init);
};

async function call(method, path, body, key = KEY) {
  const res = await fetch(base + path, { method, headers: { ...(key ? { 'x-admin-key': key } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : await res.text() };
}

test.before(async () => {
  console.warn = () => {}; console.error = () => {};
  jmap = fakeJmap();
  await new Promise((r) => jmap.server.listen(0, '127.0.0.1', r));
  const { inbox, junk } = jmap.folders;
  jmap.add({ threadId: 't1', subject: 'My driver never came', from: [{ name: 'Ada Rider', email: 'ada@example.com' }], to: [{ name: null, email: 'support@wheelersng.com' }], replyTo: null, preview: 'Hi, I booked...', receivedAt: '2026-12-26T09:00:00Z', mailboxIds: { [inbox]: true }, messageId: ['ada-1@example.com'], references: null, text: 'Hi, I booked a ride and the driver never came.', html: '<p>Hi, I booked a ride</p><script>alert(1)</script>', attachments: [{ blobId: 'blob1', name: 'screen.png', type: 'image/png', size: 7 }] });
  jmap.add({ threadId: 't2', subject: 'Win a prize', from: [{ name: null, email: 'spam@bad.example' }], to: [], preview: 'Click', receivedAt: '2026-12-26T08:00:00Z', mailboxIds: { [junk]: true }, messageId: ['s1@bad.example'], text: 'Click here', attachments: [] });
  jmap.add({ threadId: 't3', subject: 'Partnership', from: [{ name: 'Bola', email: 'bola@example.org' }], to: [], replyTo: [{ name: 'Bola Office', email: 'office@example.org' }], preview: 'Hello', receivedAt: '2026-12-25T08:00:00Z', mailboxIds: { [inbox]: true }, messageId: ['b1@example.org'], keywords: { $seen: true }, text: 'Hello team', attachments: [] });
  gateway = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    const deps = { adminApiKey: KEY, jwtSecret: 'mail-test-secret-long-enough', jmapUrl: `http://127.0.0.1:${jmap.server.address().port}`, tokens: { MAIL_SUPPORT_TOKEN: TOKEN }, resendApiKey: 'resend-key', fetchFn: fakeFetch, bulk: fakeBulk };
    if (!(await mail.handleAdminMailRoute(rq, rs, deps, url))) { rs.writeHead(404); rs.end(); }
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${gateway.address().port}`;
});
test.beforeEach(() => { resendCalls = []; resendStatus = 200; });
test.after(() => { jmap.server.close(); gateway.close(); });

test('the Mail switch: every admin has it unless an owner unticks it on Team', () => {
  assert.equal(access.switchFor('GET', '/admin/mail'), 'mail');
  assert.equal(access.switchFor('POST', '/admin/mail/support/threads/t1/reply'), 'mail');
  assert.equal(access.effectiveAccess('OWNER', null).mail, true);
  assert.equal(access.effectiveAccess('STAFF', null).mail, true);
  assert.equal(access.effectiveAccess('SUPPORT', null).mail, true);
  assert.equal(access.effectiveAccess('STAFF', { mail: false }).mail, false);
});

test('no login is refused; only connected mailboxes are listed, with unread', async () => {
  assert.equal((await call('GET', '/admin/mail', null, null)).status, 401);
  const r = await call('GET', '/admin/mail');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.boxes.map((b) => b.id), ['support']);
  assert.equal(r.body.boxes[0].unread, 1);
  assert.equal(r.body.canSend, true);
  assert.equal((await call('GET', '/admin/mail/hello/threads')).status, 404);
  assert.equal((await call('GET', '/admin/mail/other/threads')).status, 404);
});

test('inbox lists conversations newest first; junk is its own folder; search narrows', async () => {
  const inbox = await call('GET', '/admin/mail/support/threads');
  assert.deepEqual(inbox.body.threads.map((t) => t.subject), ['My driver never came', 'Partnership']);
  assert.equal(inbox.body.threads[0].unread, true);
  assert.equal(inbox.body.threads[1].unread, false);
  assert.equal(inbox.body.threads[0].hasAttachment, false);
  const junk = await call('GET', '/admin/mail/support/threads?folder=junk');
  assert.deepEqual(junk.body.threads.map((t) => t.subject), ['Win a prize']);
  const q = await call('GET', '/admin/mail/support/threads?q=driver');
  assert.deepEqual(q.body.threads.map((t) => t.subject), ['My driver never came']);
});

test('a conversation opens with text, html and attachments; marking read works', async () => {
  const t = await call('GET', '/admin/mail/support/threads/t1');
  assert.equal(t.status, 200);
  const [msg] = t.body.messages;
  assert.equal(msg.from[0].email, 'ada@example.com');
  assert.match(msg.text, /driver never came/);
  assert.match(msg.html, /<p>Hi/);
  assert.deepEqual(msg.attachments, [{ blobId: 'blob1', name: 'screen.png', type: 'image/png', size: 7 }]);
  assert.equal(msg.mine, false);
  // A sender who is one of our users shows as such, with their page (this admin has User details).
  assert.deepEqual(msg.account, { name: 'Ada Rider', role: 'rider', userId: 'user-ada' });
  assert.equal((await call('GET', '/admin/mail/support/threads/t3')).body.messages[0].account, null);
  assert.equal((await call('GET', '/admin/mail/support/threads/nope')).status, 404);
  assert.equal((await call('POST', '/admin/mail/support/threads/t1/read', { read: true })).status, 200);
  assert.equal([...jmap.emails.values()].find((e) => e.threadId === 't1').keywords.$seen, true);
  assert.equal((await call('GET', '/admin/mail')).body.boxes[0].unread, 0);
});

test('an attachment comes as a download, never shown on our address', async () => {
  const f = await call('GET', '/admin/mail/support/files/blob1?name=../../screen<x>.png');
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-type'), 'application/octet-stream');
  assert.equal(f.headers.get('x-content-type-options'), 'nosniff');
  assert.match(f.headers.get('content-disposition'), /^attachment; filename="[\w.\- ()]+"$/);
  assert.doesNotMatch(f.headers.get('content-disposition'), /\.\.\/|</);
  assert.equal(f.body, 'PNGDATA');
});

test('a reply goes through Resend from support@, threaded, to the Reply-To, and a copy lands in Sent', async () => {
  const r = await call('POST', '/admin/mail/support/threads/t3/reply', { text: 'Thanks Bola,\n\nWe will call you.' });
  assert.equal(r.status, 200);
  assert.equal(resendCalls.length, 1);
  const s = resendCalls[0];
  assert.equal(s.from, '"Wheelers Support" <support@wheelersng.com>');
  assert.deepEqual(s.to, ['"Bola Office" <office@example.org>']);
  assert.equal(s.reply_to, 'support@wheelersng.com');
  assert.equal(s.subject, 'Re: Partnership');
  assert.equal(s.headers['In-Reply-To'], '<b1@example.org>');
  assert.equal(s.headers.References, '<b1@example.org>');
  assert.match(s.headers['Message-ID'], /^<[0-9a-f-]+@wheelersng\.com>$/);
  assert.match(s.html, /<p[^>]*>Thanks Bola,<\/p><p[^>]*>We will call you\.<\/p>/);
  const copy = [...jmap.emails.values()].find((e) => e.mailboxIds[jmap.folders.sent] && e.threadId === 't3');
  assert.ok(copy, 'the Sent copy is filed in the same conversation');
  assert.equal(copy['header:X-Wheelers-Sent-By:asText'], 'api-key');
  assert.equal(copy.keywords.$seen, true);
  const after = await call('GET', '/admin/mail/support/threads/t3');
  assert.equal(after.body.messages.length, 2);
  assert.equal(after.body.messages.at(-1).mine, true);
});

test('a reply is refused when empty or too long, and when Resend refuses nothing is filed', async () => {
  assert.equal((await call('POST', '/admin/mail/support/threads/t1/reply', { text: '   ' })).status, 400);
  assert.equal((await call('POST', '/admin/mail/support/threads/t1/reply', { text: 'x'.repeat(20_001) })).status, 400);
  const before = jmap.emails.size;
  resendStatus = 422;
  const r = await call('POST', '/admin/mail/support/threads/t1/reply', { text: 'Sorry about that' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /Nothing was sent/);
  assert.equal(jmap.emails.size, before);
});

test('a new mail checks its addresses, subject and text', async () => {
  const bad = await call('POST', '/admin/mail/support/send', { to: 'not-an-email', subject: 'Hi', text: 'Hello' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not an email address/);
  assert.equal((await call('POST', '/admin/mail/support/send', { to: 'a@example.com', subject: '', text: 'Hello' })).status, 400);
  assert.equal((await call('POST', '/admin/mail/support/send', { to: 'a@example.com', subject: 'Hi', text: '' })).status, 400);
  assert.equal((await call('POST', '/admin/mail/support/send', { to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(','), subject: 'Hi', text: 'x' })).status, 400);
  const ok = await call('POST', '/admin/mail/support/send', { to: 'A@Example.com, b@example.com', subject: 'Your sign-up\nBcc: x@evil.example', text: 'Finish it here' });
  assert.equal(ok.status, 200);
  assert.deepEqual(resendCalls[0].to, ['a@example.com', 'b@example.com']);
  assert.equal(resendCalls[0].subject, 'Your sign-up Bcc: x@evil.example');
});

test('move: junk teaches the filter, back to the inbox un-teaches it, our Sent copies stay put', async () => {
  assert.equal((await call('POST', '/admin/mail/support/threads/t3/move', { to: 'elsewhere' })).status, 400);
  const r = await call('POST', '/admin/mail/support/threads/t3/move', { to: 'junk' });
  assert.equal(r.body.moved, 1);
  const theirs = [...jmap.emails.values()].find((e) => e.threadId === 't3' && !e.mailboxIds[jmap.folders.sent]);
  assert.deepEqual(theirs.mailboxIds, { [jmap.folders.junk]: true });
  assert.equal(theirs.keywords.$junk, true);
  const ours = [...jmap.emails.values()].find((e) => e.threadId === 't3' && e.mailboxIds[jmap.folders.sent]);
  assert.ok(ours, 'the Sent copy is still in Sent');
  await call('POST', '/admin/mail/support/threads/t3/move', { to: 'inbox' });
  assert.equal(theirs.keywords.$junk, undefined);
  assert.equal(theirs.keywords.$notjunk, true);
});

test('the mail server down or refusing the key reads as a plain message', async () => {
  const down = http.createServer(async (rq, rs) => {
    const url = new URL(rq.url, 'http://x');
    await mail.handleAdminMailRoute(rq, rs, { adminApiKey: KEY, jwtSecret: 'x'.repeat(30), jmapUrl: 'http://127.0.0.1:1', tokens: { MAIL_SUPPORT_TOKEN: 'other' }, resendApiKey: 'k', fetchFn: fakeFetch }, url);
  });
  await new Promise((r) => down.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${down.address().port}/admin/mail/support/threads`, { headers: { 'x-admin-key': KEY } });
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /did not answer/);
  const list = await (await fetch(`http://127.0.0.1:${down.address().port}/admin/mail`, { headers: { 'x-admin-key': KEY } })).json();
  assert.match(list.boxes[0].error, /did not answer/);
  down.close();
});

test('many people: search to tick, see who it reaches, start it; the list is worked out again on the server', async () => {
  assert.deepEqual((await call('GET', '/admin/mail/people?q=kemi')).body.people, [{ email: 'kemi@example.com', name: 'Kemi Driver', isDriver: true }]);
  assert.deepEqual((await call('GET', '/admin/mail/people?q=k')).body.people, [], 'two letters at least');
  const peek = await call('POST', '/admin/mail/support/bulk/people', { filter: { role: 'driver' }, picked: ['ada@example.com'], csv: 'email\nnew@example.org\nnope' });
  assert.equal(peek.status, 200);
  assert.equal(peek.body.count, 3);
  assert.deepEqual(peek.body.sample.map((p) => [p.email, p.role]), [['kemi@example.com', 'driver'], ['ada@example.com', 'rider'], ['new@example.org', null]]);
  assert.deepEqual(peek.body.skipped.map((x) => x.reason), ['Not an email address.']);
  assert.equal((await call('POST', '/admin/mail/support/bulk/people', {})).body.error, 'Pick who it goes to: a group, people, or a CSV.');

  const body = { filter: { role: 'all' }, subject: 'Hi {name}', text: 'Hello {name},\n\nNews.', expected: 2 };
  assert.equal((await call('POST', '/admin/mail/support/bulk', { ...body, subject: ' ' })).body.error, 'Add a subject.');
  assert.equal((await call('POST', '/admin/mail/support/bulk', { ...body, text: '' })).body.error, 'Write the message first.');
  assert.equal((await call('POST', '/admin/mail/support/bulk', { ...body, filter: null, csv: 'nobody' })).body.error, 'Nobody to send to: no one picked has an email.');
  const changed = await call('POST', '/admin/mail/support/bulk', { ...body, expected: 40 });
  assert.equal(changed.status, 409, 'the page showed a very different count');
  assert.equal(fakeBulk.sends.length, 0);

  const go = await call('POST', '/admin/mail/support/bulk', body);
  assert.equal(go.status, 200);
  assert.equal(go.body.total, 2);
  assert.equal(resendCalls.length, 0, 'nothing is sent in the request; the worker sends');
  const [send] = fakeBulk.sends;
  assert.deepEqual(send.people.map((p) => p.email), ['ada@example.com', 'kemi@example.com']);
  assert.equal(send.byName, 'api-key');
  const copy = [...jmap.emails.values()].find((e) => e.subject === 'Hi {name}');
  assert.ok(copy && copy.mailboxIds[jmap.folders.sent], 'one copy in Sent');
  assert.equal(copy.to[0].name, '2 people');

  assert.equal((await call('GET', '/admin/mail/support/bulk')).body.sends.length, 1);
  fakeBulk.failed = [{ email: 'x@example.org', name: null, error: 'Invalid' }];
  assert.deepEqual((await call('GET', `/admin/mail/support/bulk/${send.id}/failed`)).body.failed, fakeBulk.failed);
  assert.equal((await call('POST', `/admin/mail/support/bulk/${send.id}/stop`)).status, 200);
  assert.equal((await call('POST', `/admin/mail/support/bulk/${send.id}/stop`)).status, 409);
  assert.equal((await call('POST', '/admin/mail/support/bulk/not-an-id/stop')).status, 404);
});

test('the typed text becomes safe HTML', () => {
  assert.equal(send.textToHtml('a <b>\nc').includes('&lt;b&gt;<br>c'), true);
  assert.equal(send.isEmail('a@b.co'), true);
  assert.equal(send.isEmail('a@b'), false);
  assert.equal(send.isEmail('a b@c.com'), false);
});

test('one person of a send: the copy they got (nothing counted), their conversation, and a reply that goes to them', async () => {
  const SEND = 'aaaaaaaa-0000-4000-8000-000000000001';
  const KEMI = 'bbbbbbbb-0000-4000-8000-000000000002';
  const ADA = 'bbbbbbbb-0000-4000-8000-000000000003';
  const NONE = 'bbbbbbbb-0000-4000-8000-000000000004';
  const send = { id: SEND, box: 'support', subject: '{name}, you are almost ready', text: 'Hi {name},\n\nFinish {step}.\n\n[button]\n\nWheelers', ctaLabel: 'Complete my registration', ctaUrl: 'https://wheelersng.com/download', tracked: true, createdAt: new Date('2026-12-26T14:31:00Z') };
  const row = (id, email, name, extra = {}) => ({ id, email, name, userId: `user-${name.split(' ')[0].toLowerCase()}`, status: 'SENT', error: null, sentAt: new Date(), openedAt: null, openCount: 0, clickedAt: null, clickCount: 0, vars: { step: 'your licence' }, send, ...extra });
  fakeBulk.persons = [row(KEMI, 'kemi@example.com', 'Kemi Driver', { openedAt: new Date('2026-12-26T14:40:00Z'), openCount: 2 }), row(ADA, 'ada@example.com', 'Ada Rider'), row(NONE, 'none@example.org', 'No One')];
  // Their copies as our own mail server filed them (in "Bulk sent", not Sent), and Kemi's answer threaded on hers.
  const copy = (rid, email, name, thread) => jmap.add({ threadId: thread, subject: `${name.split(' ')[0]}, you are almost ready`, from: [{ name: 'Wheelers Support', email: 'support@wheelersng.com' }], to: [{ name, email }], receivedAt: '2026-12-26T14:31:10Z', mailboxIds: { 'f-bulk': true }, keywords: { $seen: true }, messageId: [`bulk-${rid}@wheelersng.com`], text: 'Hi', attachments: [] });
  copy(KEMI, 'kemi@example.com', 'Kemi Driver', 't-kemi');
  copy(ADA, 'ada@example.com', 'Ada Rider', 't-ada');
  jmap.add({ threadId: 't-kemi', subject: 'Re: Kemi, you are almost ready', from: [{ name: 'Kemi Driver', email: 'kemi@example.com' }], to: [{ name: null, email: 'support@wheelersng.com' }], receivedAt: '2026-12-26T15:00:00Z', mailboxIds: { [jmap.folders.inbox]: true }, messageId: ['kemi-r1@example.com'], inReplyTo: [`bulk-${KEMI}@wheelersng.com`], text: 'Where do I upload the licence?', attachments: [] });

  const kemi = await call('GET', `/admin/mail/support/bulk/${SEND}/people/${KEMI}`);
  assert.equal(kemi.status, 200);
  assert.equal(kemi.body.threadId, 't-kemi');
  assert.equal(kemi.body.person.openCount, 2);
  assert.equal(kemi.body.copy.subject, 'Kemi, you are almost ready');
  assert.match(kemi.body.copy.text, /Finish your licence\./);
  assert.match(kemi.body.copy.html, /href="https:\/\/wheelersng\.com\/download"/, 'the button goes straight to its link here');
  assert.doesNotMatch(kemi.body.copy.html, /\/m\/(o|c)\//, 'no open picture, no tap link: looking at it counts nothing');

  const conv = await call('GET', '/admin/mail/support/threads/t-kemi');
  const [ours, theirs] = conv.body.messages;
  assert.deepEqual([ours.mine, ours.bulk, ours.account], [true, true, null], 'our copy is ours even outside Sent');
  assert.deepEqual([theirs.mine, theirs.bulk, theirs.account?.role], [false, false, 'driver']);

  const back = await call('POST', '/admin/mail/support/threads/t-kemi/reply', { text: 'Open the app, then Documents.' });
  assert.equal(back.status, 200);
  assert.deepEqual(resendCalls.at(-1).to, ['"Kemi Driver" <kemi@example.com>']);
  assert.equal(resendCalls.at(-1).headers['In-Reply-To'], '<kemi-r1@example.com>');

  // Ada has not written back: the reply goes to her, on her copy.
  const ada = await call('GET', `/admin/mail/support/bulk/${SEND}/people/${ADA}`);
  assert.equal(ada.body.threadId, 't-ada');
  const toAda = await call('POST', '/admin/mail/support/threads/t-ada/reply', { text: 'Need a hand?' });
  assert.equal(toAda.status, 200);
  assert.deepEqual(resendCalls.at(-1).to, ['"Ada Rider" <ada@example.com>']);
  assert.equal(resendCalls.at(-1).subject, 'Re: Ada, you are almost ready');
  assert.equal(resendCalls.at(-1).headers['In-Reply-To'], `<bulk-${ADA}@wheelersng.com>`);

  // No copy on our server and nothing from them: no conversation yet. Someone not on the send: not found.
  assert.equal((await call('GET', `/admin/mail/support/bulk/${SEND}/people/${NONE}`)).body.threadId, null);
  assert.equal((await call('GET', `/admin/mail/support/bulk/${SEND}/people/bbbbbbbb-0000-4000-8000-000000000009`)).status, 404);
  assert.equal((await call('GET', `/admin/mail/hello/bulk/${SEND}/people/${KEMI}`)).status, 404);
});

test('a send\'s people: filter (failed too), search, and the count behind every tab', async () => {
  const SEND = 'aaaaaaaa-0000-4000-8000-000000000001';
  fakeBulk.peopleCalls = [];
  const r = await call('GET', `/admin/mail/support/bulk/${SEND}/people?show=failed&q=kemi`);
  assert.equal(r.status, 200);
  assert.deepEqual(fakeBulk.peopleCalls[0], ['support', SEND, 'failed', 'kemi']);
  assert.deepEqual(r.body.counts, { all: 3, opened: 1, clicked: 0, notOpened: 1, failed: 1 });
  assert.equal(r.body.people[0].id, 'r-kemi');
  await call('GET', `/admin/mail/support/bulk/${SEND}/people?show=whatever`);
  assert.equal(fakeBulk.peopleCalls[1][2], 'all');
});
