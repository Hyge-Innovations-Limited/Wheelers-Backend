import type { IncomingMessage, ServerResponse } from 'http';
import { clientIp, recordAdminActivity } from '../admin/activity';
import { JmapMailbox, MailServerError, mailBoxes, type MailBox, type MailBoxId, type MailFolder } from '../mail/jmap';
import { isEmail, sendMail, type Address } from '../mail/send';
import { isRecord } from '../utils/object';
import { verifyAdminAuth } from './admin-auth.route';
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
 */
export interface AdminMailDeps {
  adminApiKey: string;
  jwtSecret: string;
  jmapUrl: string;
  tokens: { MAIL_SUPPORT_TOKEN?: string; MAIL_HELLO_TOKEN?: string };
  resendApiKey: string | undefined;
  fetchFn?: typeof fetch;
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
const reSubject = (s: string) => (/^\s*re\s*:/i.test(s) ? s.trim() : `Re: ${s.trim()}`);

export async function handleAdminMailRoute(req: IncomingMessage, res: ServerResponse, deps: AdminMailDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/admin/mail' && !path.startsWith('/admin/mail/')) return false;
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }
  if (!auth.access?.mail) { sendJson(res, 404, { error: 'Not found' }); return true; }

  const boxes = mailBoxes(deps.tokens);
  const note = (detail: Record<string, unknown>) => recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/mail', detail, ip: clientIp(req) });
  const body = async (): Promise<Record<string, unknown>> => { try { const b = await readJsonBody(req, 256 * 1024); return isRecord(b) ? b : {}; } catch { return {}; } };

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
        const junkId = await m.folderId('junk').catch(() => null);
        const trashId = await m.folderId('trash').catch(() => null);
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
            mine: Boolean(e.mailboxIds?.[sentId]),
            sentBy: e['header:X-Wheelers-Sent-By:asText']?.trim() || null,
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
        const theirs = list.filter((e) => !e.mailboxIds?.[sentId]);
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
        const lastTheirs = [...list].reverse().find((e) => !e.mailboxIds?.[sentId]);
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
