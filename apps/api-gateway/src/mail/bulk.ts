import type { MailPeopleFilter, MailPerson, mailBulkClient } from '@wheleers/db';
import type { MailBoxId } from './jmap';
import { isEmail, textToHtml } from './send';
import type { OwnMail, OwnSender } from './own-send';

/**
 * Email to many people (Timi, 26 Dec 2026: "select from users ... or upload csv ... to send the mails"): who it goes
 * to, each person's own copy ({name} is their first name), and the worker that hands them to Resend 100 at a time,
 * or (MAIL_BULK_VIA=own) to our own mail server 10 at a time.
 * Nobody sees anyone else's address: every email has one person in To.
 */

export const BULK_MAX = 5_000;
export const CSV_MAX_BYTES = 1_000_000;
const BATCH = 100;
/** Our own mail server, one person per request: 10 every 3 seconds (about 200 a minute), gentle on a new address. */
const OWN_BATCH = 10;
/** A plain yes or no (isEmail narrows its argument, which reads wrong in the no branch). */
const valid = (v: string): boolean => isEmail(v);
/** A batch handed over this long ago and never marked was cut off (a restart): it goes again under the same key. */
const STALE_MS = 60_000;
const MAX_ATTEMPTS = 5;

export const BOX_FROM: Record<MailBoxId, { name: string; address: string }> = {
  support: { name: 'Wheelers Support', address: 'support@wheelersng.com' },
  hello: { name: 'Wheelers', address: 'hello@wheelersng.com' },
};

// ---- the CSV ----

export interface CsvRow { line: number; email: string; name: string | null }
export interface Skipped { line: number | null; value: string; reason: string }

function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { out.push(cell); cell = ''; } else cell += c;
  }
  out.push(cell);
  return out.map((v) => v.trim());
}

const EMAIL_HEAD = /^(e-?mail|email address|e-mail address|mail|address)$/i;
const NAME_HEAD = /^(name|full name|first name|names)$/i;

/**
 * A list of people: one per line, an email and maybe a name, in any order, split by commas, semicolons or tabs
 * (Excel and Google Sheets both save this). A header row, if there is one, says which column is which.
 */
export function parseCsv(text: string): { rows: CsvRow[]; skipped: Skipped[] } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const first = lines.find((l) => l.trim()) ?? '';
  const counts = ['\t', ';', ','].map((c) => [c, first.split(c).length - 1] as const).sort((a, b) => b[1] - a[1]);
  const sep = counts[0][1] > 0 ? counts[0][0] : ',';
  let emailCol: number | null = null;
  let nameCol: number | null = null;
  const rows: CsvRow[] = [];
  const skipped: Skipped[] = [];
  let headerSeen = false;
  lines.forEach((raw, i) => {
    if (!raw.trim()) return;
    const cells = splitLine(raw, sep);
    if (!headerSeen) {
      headerSeen = true;
      const e = cells.findIndex((c) => EMAIL_HEAD.test(c));
      if (e >= 0) {
        emailCol = e;
        const n = cells.findIndex((c) => NAME_HEAD.test(c));
        nameCol = n >= 0 ? n : null;
        return;
      }
    }
    const at = emailCol ?? cells.findIndex((c) => c.includes('@'));
    const email = (at >= 0 ? cells[at] ?? '' : '').replace(/^mailto:/i, '').replace(/^<|>$/g, '').trim().toLowerCase();
    if (!email) { skipped.push({ line: i + 1, value: raw.slice(0, 80), reason: 'No email on this line.' }); return; }
    if (!valid(email)) { skipped.push({ line: i + 1, value: email.slice(0, 80), reason: 'Not an email address.' }); return; }
    const nameAt = nameCol ?? cells.findIndex((c, k) => k !== at && c && !c.includes('@'));
    const name = nameAt != null && nameAt >= 0 ? (cells[nameAt] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null : null;
    rows.push({ line: i + 1, email, name });
  });
  return { rows, skipped };
}

// ---- who it goes to ----

export interface Selection { filter: MailPeopleFilter | null; picked: string[]; csv: string | null }
export interface Recipient { email: string; name: string | null; userId: string | null; isDriver: boolean | null }

type PeopleStore = Pick<typeof mailBulkClient, 'peopleFor' | 'peopleByEmail'>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The page's choices, checked: anything not one of the known values is left out, never trusted. */
export function readSelection(body: Record<string, unknown>): Selection | string {
  const f = body.filter;
  let filter: MailPeopleFilter | null = null;
  if (f && typeof f === 'object') {
    const r = f as Record<string, unknown>;
    const role = r.role === 'driver' || r.role === 'rider' || r.role === 'all' ? r.role : null;
    if (!role) return 'Pick drivers, riders or everyone.';
    filter = { role };
    if (role === 'driver' && (r.papers === 'none' || r.papers === 'waiting' || r.papers === 'verified' || r.papers === 'sent_back')) filter.papers = r.papers;
    if (r.device === 'android' || r.device === 'ios' || r.device === 'computer') filter.device = r.device;
    if (typeof r.joinedFrom === 'string' && r.joinedFrom) { if (!DATE.test(r.joinedFrom)) return 'The "joined from" date is not a date.'; filter.joinedFrom = r.joinedFrom; }
    if (typeof r.joinedTo === 'string' && r.joinedTo) { if (!DATE.test(r.joinedTo)) return 'The "joined to" date is not a date.'; filter.joinedTo = r.joinedTo; }
    if (filter.joinedFrom && filter.joinedTo && filter.joinedFrom > filter.joinedTo) return 'The "joined from" date is after the "joined to" date.';
  }
  const picked = Array.isArray(body.picked) ? body.picked.filter((e): e is string => typeof e === 'string').map((e) => e.trim().toLowerCase()).slice(0, BULK_MAX) : [];
  const csv = typeof body.csv === 'string' && body.csv.trim() ? body.csv : null;
  if (csv && Buffer.byteLength(csv, 'utf8') > CSV_MAX_BYTES) return 'That file is over 1 MB. Split it in two.';
  if (!filter && picked.length === 0 && !csv) return 'Pick who it goes to: a group, people, or a CSV.';
  return { filter, picked, csv };
}

/**
 * Everyone this selection names, each address once: the group first, then the people ticked, then the CSV. A CSV
 * address that is a user's gets their name from their account when the file has none.
 */
export async function resolvePeople(sel: Selection, store: PeopleStore): Promise<{ people: Recipient[]; skipped: Skipped[]; tooMany: boolean }> {
  const people = new Map<string, Recipient>();
  const skipped: Skipped[] = [];
  const add = (r: Recipient) => { if (!people.has(r.email)) people.set(r.email, r); };
  const fromUser = (p: MailPerson): Recipient => ({ email: p.email, name: p.name, userId: p.userId, isDriver: p.isDriver });

  if (sel.filter) {
    for (const p of await store.peopleFor(sel.filter, BULK_MAX + 1)) {
      if (valid(p.email)) add(fromUser(p)); else skipped.push({ line: null, value: p.email.slice(0, 80), reason: `${p.name ?? 'A user'}'s email is not a real address.` });
    }
  }
  const csv = sel.csv ? parseCsv(sel.csv) : { rows: [], skipped: [] };
  skipped.push(...csv.skipped);
  const known = await store.peopleByEmail([...sel.picked, ...csv.rows.map((r) => r.email)]);
  for (const e of sel.picked) {
    const p = known.get(e);
    if (p) add(fromUser(p)); else skipped.push({ line: null, value: e.slice(0, 80), reason: 'Not a user any more.' });
  }
  for (const r of csv.rows) {
    if (people.has(r.email)) { skipped.push({ line: r.line, value: r.email, reason: 'Already in the list.' }); continue; }
    const p = known.get(r.email);
    add({ email: r.email, name: r.name ?? p?.name ?? null, userId: p?.userId ?? null, isDriver: p ? p.isDriver : null });
  }
  return { people: [...people.values()], skipped, tooMany: people.size > BULK_MAX };
}

/**
 * {name} as the person's first name ("there" when we don't know it), so "Hi {name}," reads right either way; a
 * subject that opens with "{name}, " just drops it. Any other {word} is the person's own (`vars`, from a script);
 * one they have none for is left as written.
 */
export function personalize(template: string, name: string | null, vars?: Record<string, unknown> | null, opts: { subject?: boolean } = {}): string {
  const raw = name?.trim().split(/\s+/)[0]?.replace(/[\r\n{}]/g, '') ?? '';
  const first = raw ? raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase() : '';
  let out = template;
  if (!first && opts.subject && /^\s*\{\s*name\s*\}\s*,\s*/i.test(out)) {
    out = out.replace(/^\s*\{\s*name\s*\}\s*,\s*/i, '');
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  out = out.replace(/\{\s*name\s*\}/gi, first || 'there');
  return out.replace(/\{\s*([a-z][a-z0-9_]*)\s*\}/gi, (whole, key: string) => {
    const v = vars?.[key];
    return typeof v === 'string' && v ? v.replace(/[\r\n]+/g, ' ') : whole;
  });
}

// ---- the worker ----

type SendStore = Pick<typeof mailBulkClient, 'nextSend' | 'claimBatch' | 'markSent' | 'markFailed' | 'putBack' | 'later' | 'finishIfDone'>;
export interface BulkDeps {
  store: SendStore; resendApiKey: string | undefined; fetchFn?: typeof fetch; now?: () => Date;
  /** Who sends: Resend (the default) or our own mail server, through the mailbox's sender. */
  via?: 'resend' | 'own';
  own?: (box: MailBoxId) => Pick<OwnSender, 'send' | 'alreadySent'> | null;
  /** Our public address, for the open and tap links of a tracked send. */
  baseUrl?: string;
}

const fmt = (name: string | null, email: string) => (name ? `"${name.replace(/["\\\r\n]/g, '').slice(0, 80)}" <${email}>` : email);

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const DEFAULT_BASE = 'https://app.wheelersng.com';
type SendRow = { id: string; box: string; subject: string; text: string; ctaLabel?: string | null; ctaUrl?: string | null; tracked?: boolean };

/**
 * One person's copy. A button, when the send has one, goes under the message; a tracked send's button goes through
 * our tap link (counted, then on to the send's own link) and the email carries a 1-pixel picture for opens.
 */
export function emailFor(send: SendRow, row: { id: string; email: string; name: string | null; vars?: unknown }, baseUrl = DEFAULT_BASE) {
  const from = BOX_FROM[send.box as MailBoxId] ?? BOX_FROM.support;
  const vars = row.vars && typeof row.vars === 'object' && !Array.isArray(row.vars) ? (row.vars as Record<string, unknown>) : null;
  const text = personalize(send.text, row.name, vars);
  const base = baseUrl.replace(/\/+$/, '');
  const link = send.ctaUrl ? (send.tracked ? `${base}/m/c/${row.id}` : send.ctaUrl) : null;
  const button = link && send.ctaLabel
    ? `<div style="margin:20px 0"><a href="${esc(link)}" style="display:inline-block;background:#FF6B2C;color:#fff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;padding:12px 22px;border-radius:10px">${esc(send.ctaLabel)}</a></div>`
    : '';
  const pixel = send.tracked ? `<img src="${esc(`${base}/m/o/${row.id}.gif`)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">` : '';
  // The button goes where the text has [button] (on a line of its own), else at the end.
  const parts = text.split(/\n?\[button\]\n?/);
  const html = parts.length > 1 ? `${textToHtml(parts[0])}${button}${textToHtml(parts.slice(1).join('\n'))}${pixel}` : `${textToHtml(text)}${button}${pixel}`;
  const plain = link && send.ctaLabel ? text.replace(/\[button\]/, `${send.ctaLabel}: ${link}`) + (parts.length > 1 ? '' : `\n\n${send.ctaLabel}: ${link}`) : text.replace(/\n?\[button\]\n?/g, '\n');
  return {
    from: fmt(from.name, from.address),
    to: [fmt(row.name, row.email)],
    reply_to: from.address,
    subject: personalize(send.subject, row.name, vars, { subject: true }).replace(/[\r\n]+/g, ' '),
    text: plain,
    html,
    headers: { 'X-Wheelers-Bulk': send.id },
  };
}

/** The same copy, in the shape our own mail server takes. Its Message-ID comes from the person's row. */
export function ownMailFor(send: SendRow, row: { id: string; email: string; name: string | null; vars?: unknown }, baseUrl = DEFAULT_BASE): OwnMail {
  const e = emailFor(send, row, baseUrl);
  const from = BOX_FROM[send.box as MailBoxId] ?? BOX_FROM.support;
  return {
    messageId: `bulk-${row.id}@wheelersng.com`,
    from: { name: from.name, email: from.address },
    to: { name: row.name ? row.name.replace(/[\r\n"\\]/g, '').slice(0, 80) || null : null, email: row.email },
    replyTo: from.address,
    subject: e.subject,
    text: e.text,
    html: e.html,
    headers: e.headers,
  };
}

type ResendAnswer = { ok: boolean; status: number; json: { data?: Array<{ id?: string }>; id?: string; name?: string; message?: string } | null };

async function post(deps: BulkDeps, path: string, key: string, body: unknown): Promise<ResendAnswer | null> {
  try {
    const res = await (deps.fetchFn ?? fetch)(`https://api.resend.com${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deps.resendApiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { ok: res.ok, status: res.status, json: (await res.json().catch(() => null)) as ResendAnswer['json'] };
  } catch {
    return null;
  }
}

const quota = (a: ResendAnswer) => a.status === 429 && /quota/i.test(`${a.json?.name ?? ''} ${a.json?.message ?? ''}`);

/** One batch of the oldest send whose turn it is. Returns what it did, for the log and the tests. */
export async function runBulkOnce(deps: BulkDeps): Promise<'idle' | 'sent' | 'paused' | 'later' | 'done'> {
  const own = deps.via === 'own';
  if (own ? !deps.own : !deps.resendApiKey) return 'idle';
  const now = deps.now ?? (() => new Date());
  const send = await deps.store.nextSend();
  if (!send) return 'idle';
  const sender = own ? deps.own!(send.box as MailBoxId) : null;
  if (own && !sender) {
    // This mailbox has no key on this server: nothing is claimed, it waits (the page says why).
    const waiting = await deps.store.claimBatch(send.id, OWN_BATCH, STALE_MS);
    if (waiting) await deps.store.putBack(send.id, waiting.rows.map((r) => r.id), new Date(now().getTime() + 10 * 60_000), 'This mailbox has no key for our mail server on this server.');
    return 'paused';
  }
  const batch = await deps.store.claimBatch(send.id, own ? OWN_BATCH : BATCH, STALE_MS);
  if (!batch) return (await deps.store.finishIfDone(send.id)) ? 'done' : 'idle';

  // Tried too often with no answer: those people are marked failed, the rest go on.
  const tired = batch.rows.filter((r) => r.attempts > MAX_ATTEMPTS);
  if (tired.length) await deps.store.markFailed(send.id, tired.map((r) => ({ id: r.id, error: `${own ? 'Our mail server' : 'Resend'} did not answer after 5 tries.` })));
  const rows = batch.rows.filter((r) => r.attempts <= MAX_ATTEMPTS);
  if (!rows.length) return (await deps.store.finishIfDone(send.id)) ? 'done' : 'sent';
  if (sender) return sendOwn(deps, sender, send, rows, now);

  const answer = await post(deps, '/emails/batch', batch.key, rows.map((r) => emailFor(send, r, deps.baseUrl)));
  // 409 "invalid": this key was used for a different set of people (a batch that went one by one and was cut off): one by one again.
  const busyKey = answer?.status === 409 && !/invalid/i.test(`${answer.json?.name ?? ''} ${answer.json?.message ?? ''}`);
  if (!answer || answer.status >= 500 || busyKey) {
    // No answer, or Resend still busy with this key: the same batch goes again under the same key, so nobody gets two.
    await deps.store.later(send.id, new Date(now().getTime() + STALE_MS));
    return 'later';
  }
  if (answer.status === 429) {
    const isQuota = quota(answer);
    await deps.store.putBack(send.id, rows.map((r) => r.id), new Date(now().getTime() + (isQuota ? 60 : 1) * 60_000),
      isQuota ? 'Resend\'s sending limit is reached. It carries on by itself within the hour.' : null);
    return 'paused';
  }
  if (answer.ok) {
    const ids = answer.json?.data ?? [];
    await deps.store.markSent(send.id, rows.map((r, i) => ({ id: r.id, resendId: ids[i]?.id ?? null })));
    return (await deps.store.finishIfDone(send.id)) ? 'done' : 'sent';
  }

  // Resend refused the batch (one bad address refuses them all): each person on their own, under a key of their own,
  // so only the bad ones fail and a person sent before a restart is not sent again.
  const sent: Array<{ id: string; resendId: string | null }> = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const r of rows) {
    const one = await post(deps, '/emails', `mail-bulk-person:${r.id}`, emailFor(send, r, deps.baseUrl));
    if (one?.ok) sent.push({ id: r.id, resendId: one.json?.id ?? null });
    else if (one && one.status >= 400 && one.status < 500 && one.status !== 429 && one.status !== 409) failed.push({ id: r.id, error: one.json?.message ?? `Resend refused it (${one.status}).` });
    else {
      // No answer or a limit on this one: it and the rest wait for the next turn (same key, so a repeat is not sent twice).
      await deps.store.markSent(send.id, sent);
      await deps.store.markFailed(send.id, failed);
      await deps.store.later(send.id, new Date(now().getTime() + STALE_MS));
      return 'later';
    }
  }
  await deps.store.markSent(send.id, sent);
  await deps.store.markFailed(send.id, failed);
  return (await deps.store.finishIfDone(send.id)) ? 'done' : 'sent';
}

/**
 * Through our own mail server: one person at a time. A copy tried before (a cut-off) is looked up first, so it is
 * never sent twice; no answer puts the rest back for the next turn under the same batch.
 */
async function sendOwn(
  deps: BulkDeps,
  sender: Pick<OwnSender, 'send' | 'alreadySent'>,
  send: SendRow,
  rows: Array<{ id: string; email: string; name: string | null; attempts: number; vars: unknown }>,
  now: () => Date,
): Promise<'sent' | 'later' | 'done'> {
  const sent: Array<{ id: string; resendId: string | null }> = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const r of rows) {
    const mail = ownMailFor(send, r, deps.baseUrl);
    try {
      if (r.attempts > 1 && (await sender.alreadySent(mail.messageId))) { sent.push({ id: r.id, resendId: null }); continue; }
      const result = await sender.send(mail);
      if (result.ok) sent.push({ id: r.id, resendId: null });
      else failed.push({ id: r.id, error: result.refused });
    } catch (error) {
      console.warn('[admin-mail] our mail server did not answer', { error: error instanceof Error ? error.message : String(error) });
      await deps.store.markSent(send.id, sent);
      await deps.store.markFailed(send.id, failed);
      await deps.store.later(send.id, new Date(now().getTime() + STALE_MS));
      return 'later';
    }
  }
  await deps.store.markSent(send.id, sent);
  await deps.store.markFailed(send.id, failed);
  return (await deps.store.finishIfDone(send.id)) ? 'done' : 'sent';
}

/** Every 3 seconds, on one gateway process: a batch at a time, well under Resend's 2 requests a second. */
export function startMailBulkJob(deps: BulkDeps, shouldRun: () => Promise<boolean>): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void shouldRun()
      .then(async (lead) => {
        if (!lead) return;
        const did = await runBulkOnce(deps);
        if (did === 'done' || did === 'paused') console.info('[admin-mail] bulk send', { did });
      })
      .catch((error) => console.warn('[admin-mail] bulk send failed', { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { running = false; });
  }, 3_000);
  timer.unref();
  return () => clearInterval(timer);
}
