import type { IncomingMessage, ServerResponse } from 'http';
import { mailBulkClient } from '@wheleers/db';
import { clientIp, recordAdminActivity } from '../admin/activity';
import { JmapMailbox, MailServerError, mailBoxes, type MailBox, type MailBoxId, type MailFolder } from '../mail/jmap';
import { BULK_MAX, emailFor, readSelection, resolvePeople, type Selection } from '../mail/bulk';
import { fileSentCopy, isEmail, sendMail, type Address } from '../mail/send';
import { isRecord } from '../utils/object';
import { adminMay, verifyAdminAuth } from './admin-auth.route';
import { readJsonBody, sendJson } from './utils';

/**
 * The admin Mail page (Timi, 26 Dec 2026: "build the admin inbox"): support@ and hello@ as they land on
 * our own mail server, read and answered from the dashboard. Owners, and whoever an owner ticks (Team,
 * the "mail" switch; the door in index.ts refuses anyone else).
 *   GET  /admin/mail                                      the mailboxes, unread in each, can we send
 *   GET  /admin/mail/:box/threads?folder&q&from           conversations, newest first, 30 at a time
 *   GET  /admin/mail/:box/threads/:threadId               every message in one conversation
 *   POST /admin/mail/:box/threads/:threadId/read  { read }
 *   POST /admin/mail/:box/threads/:threadId/move  { to: inbox | junk | trash }
 *   POST /admin/mail/:box/threads/:threadId/reply { text }
 *   POST /admin/mail/:box/send                    { to, subject, text }
 *   GET  /admin/mail/:box/files/:blobId?name      an attachment, as a download
 * Many people at once (Timi, 26 Dec 2026), each with their own copy, sent in the background (mail/bulk.ts):
 *   GET  /admin/mail/people?q                     users with an email, to tick one by one
 *   POST /admin/mail/:box/bulk/people  { filter?, picked?, csv? }            how many, the first 20, what was skipped
 *   POST /admin/mail/:box/bulk         { filter?, picked?, csv?, subject, text }   start it
 *   GET  /admin/mail/:box/bulk                    the sends, with how far each is
 *   GET  /admin/mail/:box/bulk/:id/failed         who it could not reach, and why
 *   POST /admin/mail/:box/bulk/:id/stop           nobody not sent yet gets it
 *   GET  /admin/mail/:box/bulk/:id/people?show=all|opened|clicked|not_opened|failed&q   who got it, who opened it, who tapped
 *   GET  /admin/mail/:box/bulk/:id/people/:rid    one person: what they did, the copy they got, their conversation
 */
export interface AdminMailDeps {
  adminApiKey: string;
  jwtSecret: string;
  jmapUrl: string;
  tokens: { MAIL_SUPPORT_TOKEN?: string; MAIL_HELLO_TOKEN?: string };
  resendApiKey: string | undefined;
  fetchFn?: typeof fetch;
  /** The database side of bulk sends and the account lookups (tests pass their own). */
  bulk?: Pick<typeof mailBulkClient, 'peopleFor' | 'peopleByEmail' | 'searchPeople' | 'createSend' | 'listSends' | 'failedOf' | 'stop' | 'peopleOf' | 'countsOf' | 'personOf'>;
}

const PAGE = 30;
const TEXT_MAX = 20_000;
const SUBJECT_MAX = 300;
const ID = '([A-Za-z0-9_-]{1,80})';
const FOLDERS: MailFolder[] = ['inbox', 'sent', 'junk', 'trash'];

const mailboxCache = new Map<string, JmapMailbox>();
function mailboxFor(box: MailBox, deps: AdminMailDeps): JmapMailbox {
  const key = `${deps.jmapUrl}|${box.id}|${box.token}`;
  let m = mailboxCache.get(key);
  if (!m) { m = new JmapMailbox(box, deps.jmapUrl, deps.fetchFn); mailboxCache.set(key, m); }
  return m;
}

type JEmail = {
  id: string; threadId: string; subject?: string | null; preview?: string; receivedAt?: string; sentAt?: string | null;
  from?: Address[] | null; to?: Address[] | null; cc?: Address[] | null; replyTo?: Address[] | null;
  keywords?: Record<string, boolean>; mailboxIds?: Record<string, boolean>; hasAttachment?: boolean;
  messageId?: string[] | null; inReplyTo?: string[] | null; references?: string[] | null;
  textBody?: Array<{ partId: string; type?: string }>; htmlBody?: Array<{ partId: string; type?: string }>;
  bodyValues?: Record<string, { value: string; isTruncated?: boolean }>;
  attachments?: Array<{ blobId: string; name?: string | null; type?: string; size?: number; disposition?: string | null; cid?: string | null }>;
  'header:X-Wheelers-Sent-By:asText'?: string | null;
};
const addr = (list: Address[] | null | undefined) => (list ?? []).map((a) => ({ name: a.name ?? null, email: a.email }));
/** Ours: filed in Sent, or from one of our mailboxes (a copy of a send to many sits in its own folder). */
const oursOf = (boxes: MailBox[], sentId: string) => {
  const own = new Set(boxes.map((b) => b.address.toLowerCase()));
  return (e: JEmail) => Boolean(e.mailboxIds?.[sentId]) || addr(e.from).some((a) => own.has(a.email.toLowerCase()));
};
/** A person's copy of a send to many: its Message-ID comes from their row (mail/bulk.ts ownMailFor). */
const isBulkCopy = (e: JEmail) => (e.messageId ?? []).some((id) => /^bulk-[0-9a-f-]{36}@wheelersng\.com$/i.test(id));
const reSubject = (s: string) => (/^\s*re\s*:/i.test(s) ? s.trim() : `Re: ${s.trim()}`);

export async function handleAdminMailRoute(req: IncomingMessage, res: ServerResponse, deps: AdminMailDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/admin/mail' && !path.startsWith('/admin/mail/')) return false;
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }
  if (!auth.access?.mail) { sendJson(res, 404, { error: 'Not found' }); return true; }

  const boxes = mailBoxes(deps.tokens);
  const note = (detail: Record<string, unknown>) => recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/mail', detail, ip: clientIp(req) });
  const body = async (limit = 256 * 1024): Promise<Record<string, unknown>> => { try { const b = await readJsonBody(req, limit); return isRecord(b) ? b : {}; } catch { return {}; } };
  const store = deps.bulk ?? mailBulkClient;

  try {
    if (path === '/admin/mail' && req.method === 'GET') {
      const list = await Promise.all(boxes.map(async (b) => {
        try {
          const m = mailboxFor(b, deps);
          const inbox = await m.folderId('inbox');
          const [[, got]] = await m.call([['Mailbox/get', { ids: [inbox], properties: ['unreadThreads', 'totalThreads'] }, 'u']]);
          const row = ((got.list as Array<{ unreadThreads?: number }> | undefined) ?? [])[0];
          return { id: b.id, address: b.address, name: b.name, unread: row?.unreadThreads ?? 0, error: null };
        } catch (e) {
          return { id: b.id, address: b.address, name: b.name, unread: 0, error: e instanceof Error ? e.message : 'The mail server did not answer.' };
        }
      }));
      sendJson(res, 200, { boxes: list, canSend: Boolean(deps.resendApiKey), connected: boxes.length > 0 });
      return true;
    }

    if (path === '/admin/mail/people' && req.method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
      const people = q.length < 2 ? [] : await store.searchPeople(q, 20);
      sendJson(res, 200, { people: people.map((p) => ({ email: p.email, name: p.name, isDriver: p.isDriver })) });
      return true;
    }

    const head = path.match(new RegExp(`^/admin/mail/(support|hello)(/.*)?$`));
    if (!head) { sendJson(res, 404, { error: 'Not found' }); return true; }
    const box = boxes.find((b) => b.id === (head[1] as MailBoxId));
    if (!box) { sendJson(res, 404, { error: 'That mailbox is not connected on this server.' }); return true; }
    const m = mailboxFor(box, deps);
    const rest = head[2] ?? '';

    // Conversations in a folder, newest first.
    if (rest === '/threads' && req.method === 'GET') {
      const folder = (FOLDERS as string[]).includes(url.searchParams.get('folder') ?? '') ? (url.searchParams.get('folder') as MailFolder) : 'inbox';
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
      const position = Math.max(0, Math.min(10_000, Number.parseInt(url.searchParams.get('from') ?? '0', 10) || 0));
      const folderId = await m.folderId(folder);
      const filter = q ? { operator: 'AND', conditions: [{ inMailbox: folderId }, { text: q }] } : { inMailbox: folderId };
      const out = await m.call([
        ['Email/query', { filter, sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, position, limit: PAGE, calculateTotal: true }, 'q'],
        ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['threadId', 'subject', 'from', 'to', 'preview', 'receivedAt', 'hasAttachment'] }, 'e'],
        ['Thread/get', { '#ids': { resultOf: 'e', name: 'Email/get', path: '/list/*/threadId' } }, 't'],
        ['Email/get', { '#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' }, properties: ['threadId', 'keywords', 'mailboxIds'] }, 'k'],
      ]);
      const total = Number(out[0][1].total ?? 0);
      const emails = (out[1][1].list as JEmail[] | undefined) ?? [];
      const threads = new Map(((out[2][1].list as Array<{ id: string; emailIds: string[] }> | undefined) ?? []).map((t) => [t.id, t.emailIds.length]));
      const sentId = await m.folderId('sent');
      const unread = new Set<string>();
      for (const e of ((out[3][1].list as JEmail[] | undefined) ?? [])) {
        if (!e.keywords?.$seen && !e.mailboxIds?.[sentId]) unread.add(e.threadId);
      }
      sendJson(res, 200, {
        folder, total, from: position, pageSize: PAGE,
        threads: emails.map((e) => ({
          threadId: e.threadId, subject: e.subject ?? '', from: addr(e.from), to: addr(e.to), preview: e.preview ?? '',
          receivedAt: e.receivedAt ?? null, hasAttachment: Boolean(e.hasAttachment), count: threads.get(e.threadId) ?? 1, unread: unread.has(e.threadId),
        })),
      });
      return true;
    }

    const t = rest.match(new RegExp(`^/threads/${ID}(/read|/move|/reply)?$`));
    if (t) {
      const threadId = t[1];
      const action = t[2] ?? '';
      const thread = async () => {
        const out = await m.call([
          ['Thread/get', { ids: [threadId] }, 't'],
          ['Email/get', {
            '#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' },
            properties: ['id', 'threadId', 'subject', 'from', 'to', 'cc', 'replyTo', 'receivedAt', 'sentAt', 'keywords', 'mailboxIds', 'messageId', 'inReplyTo', 'references', 'textBody', 'htmlBody', 'bodyValues', 'attachments', 'header:X-Wheelers-Sent-By:asText'],
            fetchTextBodyValues: true, fetchHTMLBodyValues: true, maxBodyValueBytes: 400_000,
          }, 'e'],
        ]);
        if (((out[0][1].notFound as string[] | undefined) ?? []).includes(threadId)) return null;
        return ((out[1][1].list as JEmail[] | undefined) ?? []).sort((a, b) => Date.parse(a.receivedAt ?? '') - Date.parse(b.receivedAt ?? ''));
      };

      if (!action && req.method === 'GET') {
        const list = await thread();
        if (!list || list.length === 0) { sendJson(res, 404, { error: 'This conversation is gone (moved or deleted).' }); return true; }
        const sentId = await m.folderId('sent');
        const mine = oursOf(boxes, sentId);
        const junkId = await m.folderId('junk').catch(() => null);
        const trashId = await m.folderId('trash').catch(() => null);
        // Who wrote it, if they are one of our users (Timi: "let mails be interconnected"): Driver or Rider, and their page.
        const showIds = adminMay(auth, 'user-details');
        const senders = [...new Set(list.filter((e) => !mine(e)).flatMap((e) => addr(e.from).map((a) => a.email.toLowerCase())))];
        const accounts = senders.length ? await store.peopleByEmail(senders).catch(() => new Map()) : new Map();
        const accountOf = (e: JEmail) => {
          if (mine(e)) return null;
          const p = addr(e.from).map((a) => accounts.get(a.email.toLowerCase())).find(Boolean);
          return p ? { name: p.name, role: p.isDriver ? 'driver' : 'rider', userId: showIds ? p.userId : null } : null;
        };
        const values = (e: JEmail, parts: Array<{ partId: string; type?: string }> | undefined, html: boolean) => {
          const own = (parts ?? []).filter((p) => (html ? p.type === 'text/html' : p.type !== 'text/html'));
          const joined = own.map((p) => e.bodyValues?.[p.partId]?.value ?? '').join('\n');
          return joined || null;
        };
        sendJson(res, 200, {
          threadId,
          subject: list[list.length - 1].subject ?? list[0].subject ?? '',
          messages: list.map((e) => ({
            id: e.id,
            from: addr(e.from), to: addr(e.to), cc: addr(e.cc),
            date: e.receivedAt ?? e.sentAt ?? null,
            mine: mine(e),
            bulk: isBulkCopy(e),
            sentBy: e['header:X-Wheelers-Sent-By:asText']?.trim() || null,
            account: accountOf(e),
            seen: Boolean(e.keywords?.$seen),
            junk: Boolean(junkId && e.mailboxIds?.[junkId]),
            trash: Boolean(trashId && e.mailboxIds?.[trashId]),
            text: values(e, e.textBody, false),
            html: values(e, e.htmlBody, true),
            attachments: (e.attachments ?? []).filter((a) => a.disposition !== 'inline' || !a.cid).map((a) => ({ blobId: a.blobId, name: a.name || 'file', type: a.type ?? 'application/octet-stream', size: a.size ?? 0 })),
          })),
        });
        return true;
      }

      if (action === '/read' && req.method === 'POST') {
        const b = await body();
        const read = b.read !== false;
        const [[, got]] = await m.call([['Thread/get', { ids: [threadId] }, 't']]);
        const ids = (((got.list as Array<{ emailIds: string[] }> | undefined) ?? [])[0]?.emailIds) ?? [];
        if (ids.length) await m.call([['Email/set', { update: Object.fromEntries(ids.map((id) => [id, { 'keywords/$seen': read ? true : null }])) }, 's']]);
        sendJson(res, 200, { ok: true, read });
        return true;
      }

      if (action === '/move' && req.method === 'POST') {
        const b = await body();
        const to = b.to;
        if (to !== 'inbox' && to !== 'junk' && to !== 'trash') { sendJson(res, 400, { error: 'Move it to the inbox, junk or trash.' }); return true; }
        const target = await m.folderId(to);
        const sentId = await m.folderId('sent');
        const list = await thread();
        if (!list) { sendJson(res, 404, { error: 'This conversation is gone (moved or deleted).' }); return true; }
        // Our own sent copies stay in Sent; everything else in the conversation goes.
        const theirs = list.filter((e) => !oursOf(boxes, sentId)(e));
        if (theirs.length) {
          await m.call([['Email/set', {
            update: Object.fromEntries(theirs.map((e) => [e.id, {
              mailboxIds: { [target]: true },
              // Teaches the spam filter which way it was wrong.
              ...(to === 'junk' ? { 'keywords/$junk': true, 'keywords/$notjunk': null } : to === 'inbox' ? { 'keywords/$junk': null, 'keywords/$notjunk': true } : {}),
            }])),
          }, 's']]);
        }
        note({ action: 'mail-move', box: box.id, threadId, to, messages: theirs.length });
        sendJson(res, 200, { ok: true, moved: theirs.length });
        return true;
      }

      if (action === '/reply' && req.method === 'POST') {
        const b = await body();
        const text = typeof b.text === 'string' ? b.text.replace(/\r\n/g, '\n').trim() : '';
        if (!text) { sendJson(res, 400, { error: 'Write the reply first.' }); return true; }
        if (text.length > TEXT_MAX) { sendJson(res, 400, { error: `A reply can be ${TEXT_MAX.toLocaleString('en')} characters at most.` }); return true; }
        const list = await thread();
        if (!list || list.length === 0) { sendJson(res, 404, { error: 'This conversation is gone (moved or deleted).' }); return true; }
        const sentId = await m.folderId('sent');
        const last = list[list.length - 1];
        const lastTheirs = [...list].reverse().find((e) => !oursOf(boxes, sentId)(e));
        // To whoever wrote last: their Reply-To, else From. A conversation that is only ours goes to our last mail's people.
        const to = lastTheirs ? addr(lastTheirs.replyTo?.length ? lastTheirs.replyTo : lastTheirs.from) : addr(last.to);
        const ours = new Set(boxes.map((x) => x.address.toLowerCase()));
        const people = to.filter((a) => isEmail(a.email) && !ours.has(a.email.toLowerCase()));
        if (people.length === 0) { sendJson(res, 400, { error: 'There is no one to reply to in this conversation.' }); return true; }
        const parentId = last.messageId?.[0];
        const references = [...(last.references ?? []), ...(parentId ? [parentId] : [])].slice(-20);
        const sent = await sendMail(m, {
          to: people, subject: reSubject(last.subject ?? list[0].subject ?? ''), text,
          inReplyTo: parentId ? [parentId] : undefined, references: references.length ? references : undefined,
          sentBy: auth.adminName,
        }, { resendApiKey: deps.resendApiKey, fetchFn: deps.fetchFn });
        note({ action: 'mail-reply', box: box.id, threadId, to: people.map((p) => p.email), resendId: sent.resendId });
        sendJson(res, 200, { ok: true, to: people });
        return true;
      }
    }

    if (rest === '/send' && req.method === 'POST') {
      const b = await body();
      const toRaw = typeof b.to === 'string' ? b.to : '';
      const list = toRaw.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
      const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim() : '';
      const text = typeof b.text === 'string' ? b.text.replace(/\r\n/g, '\n').trim() : '';
      if (list.length === 0) { sendJson(res, 400, { error: 'Who is it to? Type an email address.' }); return true; }
      if (list.length > 10) { sendJson(res, 400, { error: 'Up to 10 people at a time.' }); return true; }
      const bad: string | undefined = list.find((e) => !isEmail(e as unknown));
      if (bad) { sendJson(res, 400, { error: `${bad.slice(0, 80)} is not an email address.` }); return true; }
      if (!subject) { sendJson(res, 400, { error: 'Add a subject.' }); return true; }
      if (subject.length > SUBJECT_MAX) { sendJson(res, 400, { error: `A subject can be ${SUBJECT_MAX} characters at most.` }); return true; }
      if (!text) { sendJson(res, 400, { error: 'Write the message first.' }); return true; }
      if (text.length > TEXT_MAX) { sendJson(res, 400, { error: `A message can be ${TEXT_MAX.toLocaleString('en')} characters at most.` }); return true; }
      const to = [...new Set(list.map((e) => e.toLowerCase()))].map((email) => ({ name: null, email }));
      const sent = await sendMail(m, { to, subject, text, sentBy: auth.adminName }, { resendApiKey: deps.resendApiKey, fetchFn: deps.fetchFn });
      note({ action: 'mail-send', box: box.id, to: to.map((p) => p.email), resendId: sent.resendId });
      sendJson(res, 200, { ok: true, to });
      return true;
    }

    if (rest === '/bulk/people' && req.method === 'POST') {
      const sel = readSelection(await body(1_500_000));
      if (typeof sel === 'string') { sendJson(res, 400, { error: sel }); return true; }
      const got = await resolvePeople(sel, store);
      sendJson(res, 200, {
        count: got.people.length, tooMany: got.tooMany, max: BULK_MAX,
        sample: got.people.slice(0, 20).map((p) => ({ email: p.email, name: p.name, role: p.isDriver == null ? null : p.isDriver ? 'driver' : 'rider' })),
        skippedCount: got.skipped.length, skipped: got.skipped.slice(0, 50),
      });
      return true;
    }

    if (rest === '/bulk' && req.method === 'POST') {
      if (!deps.resendApiKey) { sendJson(res, 503, { error: 'Sending is not set up on this server (no Resend key).' }); return true; }
      const b = await body(1_500_000);
      const sel = readSelection(b);
      if (typeof sel === 'string') { sendJson(res, 400, { error: sel }); return true; }
      const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim() : '';
      const text = typeof b.text === 'string' ? b.text.replace(/\r\n/g, '\n').trim() : '';
      if (!subject) { sendJson(res, 400, { error: 'Add a subject.' }); return true; }
      if (subject.length > SUBJECT_MAX) { sendJson(res, 400, { error: `A subject can be ${SUBJECT_MAX} characters at most.` }); return true; }
      if (!text) { sendJson(res, 400, { error: 'Write the message first.' }); return true; }
      if (text.length > TEXT_MAX) { sendJson(res, 400, { error: `A message can be ${TEXT_MAX.toLocaleString('en')} characters at most.` }); return true; }
      // The list is worked out again here, never taken from the page.
      const got = await resolvePeople(sel as Selection, store);
      if (got.people.length === 0) { sendJson(res, 400, { error: 'Nobody to send to: no one picked has an email.' }); return true; }
      if (got.tooMany) { sendJson(res, 400, { error: `That is over ${BULK_MAX.toLocaleString('en')} people. Pick a smaller group.` }); return true; }
      // The page says how many it showed; a different count (someone signed up meanwhile) is fine, a big jump is asked again.
      const expected = typeof b.expected === 'number' ? b.expected : null;
      if (expected != null && Math.abs(got.people.length - expected) > Math.max(5, expected * 0.1)) {
        sendJson(res, 409, { error: `The list changed: it is ${got.people.length} people now, not ${expected}. Check it and send again.`, count: got.people.length });
        return true;
      }
      const send = await store.createSend({ box: box.id, subject, text, byName: auth.adminName, byId: auth.adminId, people: got.people.map((p) => ({ email: p.email, name: p.name, userId: p.userId })) });
      const n = got.people.length;
      await fileSentCopy(m, { to: [{ name: `${n} ${n === 1 ? 'person' : 'people'}`, email: box.address }], subject, text, messageId: `bulk-${send.id}@wheelersng.com`, sentBy: auth.adminName });
      note({ action: 'mail-bulk', box: box.id, sendId: send.id, people: n, subject: subject.slice(0, 120) });
      sendJson(res, 200, { ok: true, id: send.id, total: n });
      return true;
    }

    if (rest === '/bulk' && req.method === 'GET') {
      sendJson(res, 200, { sends: await store.listSends(box.id, 20) });
      return true;
    }

    const one = rest.match(/^\/bulk\/([0-9a-f-]{36})\/people\/([0-9a-f-]{36})$/);
    if (one && req.method === 'GET') {
      const p = await store.personOf(box.id, one[1], one[2]);
      if (!p) { sendJson(res, 404, { error: 'That person is not on this send.' }); return true; }
      // The copy as they got it, without the open picture and with the button's own link (looking here counts nothing).
      const copy = emailFor({ ...p.send, tracked: false }, { id: p.id, email: p.email, name: p.name, vars: p.vars });
      // Their conversation: the thread holding their copy (sent by our own mail server), else the last thing they wrote us since.
      let threadId: string | null = null;
      try {
        const [[, byCopy]] = await m.call([['Email/query', { filter: { header: ['Message-ID', `bulk-${p.id}@wheelersng.com`] }, limit: 1 }, 'q']]);
        let ids = (byCopy.ids as string[] | undefined) ?? [];
        if (!ids.length) {
          const [[, byThem]] = await m.call([['Email/query', { filter: { from: p.email, after: p.send.createdAt.toISOString() }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 1 }, 'q']]);
          ids = (byThem.ids as string[] | undefined) ?? [];
        }
        if (ids.length) {
          const [[, got]] = await m.call([['Email/get', { ids: ids.slice(0, 1), properties: ['threadId'] }, 'g']]);
          threadId = ((got.list as Array<{ threadId: string }> | undefined) ?? [])[0]?.threadId ?? null;
        }
      } catch (e) {
        if (!(e instanceof MailServerError)) throw e;
      }
      const showIds = adminMay(auth, 'user-details');
      sendJson(res, 200, {
        person: { id: p.id, email: p.email, name: p.name, userId: showIds ? p.userId : null, status: p.status, error: p.error, sentAt: p.sentAt, openedAt: p.openedAt, openCount: p.openCount, clickedAt: p.clickedAt, clickCount: p.clickCount },
        sendId: p.send.id, tracked: p.send.tracked,
        copy: { subject: copy.subject, text: copy.text, html: copy.html },
        threadId,
      });
      return true;
    }

    const bs = rest.match(/^\/bulk\/([0-9a-f-]{36})\/(failed|stop|people)$/);
    if (bs && bs[2] === 'people' && req.method === 'GET') {
      const raw = url.searchParams.get('show');
      const show = raw === 'opened' || raw === 'clicked' || raw === 'not_opened' || raw === 'failed' ? raw : 'all';
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
      const showIds = adminMay(auth, 'user-details');
      const [people, counts] = await Promise.all([store.peopleOf(box.id, bs[1], show, q), store.countsOf(box.id, bs[1])]);
      sendJson(res, 200, { show, q, counts, people: people.map((p) => ({ ...p, userId: showIds ? p.userId : null })) });
      return true;
    }
    if (bs && bs[2] === 'failed' && req.method === 'GET') {
      sendJson(res, 200, { failed: await store.failedOf(box.id, bs[1]) });
      return true;
    }
    if (bs && bs[2] === 'stop' && req.method === 'POST') {
      const stopped = await store.stop(box.id, bs[1]);
      if (!stopped) { sendJson(res, 409, { error: 'That send is not going any more.' }); return true; }
      note({ action: 'mail-bulk-stop', box: box.id, sendId: bs[1] });
      sendJson(res, 200, { ok: true });
      return true;
    }

    const f = rest.match(new RegExp(`^/files/${ID}$`));
    if (f && req.method === 'GET') {
      const upstream = await m.download(f[1]);
      const name = (url.searchParams.get('name') ?? 'file').replace(/[^\w.\- ()]+/g, '_').slice(0, 120) || 'file';
      // Always a download, never shown on this site's address: a file from a stranger is not trusted.
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        ...(upstream.headers.get('content-length') ? { 'Content-Length': upstream.headers.get('content-length')! } : {}),
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      note({ action: 'mail-file', box: box.id, blobId: f[1] });
      return true;
    }

    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (error instanceof MailServerError) { sendJson(res, error.status, { error: error.message }); return true; }
    console.error('[admin-mail] failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'That did not work. Try again.' });
    return true;
  }
}
