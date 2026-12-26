/**
 * Our own mail server, read over JMAP (Timi, 26 Dec 2026: "build the admin inbox").
 *
 * wheelersng.com's mail lands on Stalwart on the Quill VPS (memory/plans/2026-12-26-admin-mail.md).
 * Each mailbox the admin Mail page shows has its own Stalwart API key (MAIL_<BOX>_TOKEN), which that
 * server only takes from this server's address. The mail stays on the mail server; nothing of it is
 * kept here. Replies leave through Resend (mail/send.ts) and a copy is filed in the mailbox's Sent.
 */

export type MailBoxId = 'support' | 'hello';
export type MailFolder = 'inbox' | 'sent' | 'junk' | 'trash';

export interface MailBox { id: MailBoxId; address: string; name: string; token: string }

/** The mailboxes, in the order the page lists them; one without its key is left out. */
export function mailBoxes(env: { MAIL_SUPPORT_TOKEN?: string; MAIL_HELLO_TOKEN?: string }): MailBox[] {
  const all: Array<Omit<MailBox, 'token'> & { token?: string }> = [
    { id: 'support', address: 'support@wheelersng.com', name: 'Wheelers Support', token: env.MAIL_SUPPORT_TOKEN },
    { id: 'hello', address: 'hello@wheelersng.com', name: 'Wheelers', token: env.MAIL_HELLO_TOKEN },
  ];
  return all.filter((b): b is MailBox => Boolean(b.token));
}

export class MailServerError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'];
const SESSION_TTL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15_000;

type Fetch = typeof fetch;
interface Session { accountId: string; folders: Partial<Record<MailFolder, string>>; at: number }

/** One mailbox on the mail server: its account and its folders, then any JMAP calls. */
export class JmapMailbox {
  private session: Session | null = null;

  constructor(readonly box: MailBox, private readonly baseUrl: string, private readonly fetchFn: Fetch = fetch) {}

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.box.token}`, 'Content-Type': 'application/json' };
  }

  private async http(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.baseUrl.replace(/\/+$/, '')}${path}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, { ...init, headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new MailServerError('The mail server did not answer. Try again in a minute.');
    }
    if (res.status === 401 || res.status === 403) throw new MailServerError(`The mail server refused the key for ${this.box.address}.`);
    if (!res.ok) throw new MailServerError(`The mail server answered ${res.status}. Try again in a minute.`);
    return res;
  }

  async accountId(): Promise<string> { return (await this.ensure()).accountId; }

  async folderId(folder: MailFolder): Promise<string> {
    const id = (await this.ensure()).folders[folder];
    if (!id) throw new MailServerError(`${this.box.address} has no ${folder} folder.`);
    return id;
  }

  private async ensure(): Promise<Session> {
    if (this.session && Date.now() - this.session.at < SESSION_TTL_MS) return this.session;
    const res = await this.http('/jmap/session', { method: 'GET' });
    const s = (await res.json()) as { primaryAccounts?: Record<string, string> };
    const accountId = s.primaryAccounts?.['urn:ietf:params:jmap:mail'];
    if (!accountId) throw new MailServerError(`The mail server has no mailbox for ${this.box.address}.`);
    const [[, boxes]] = await this.raw([['Mailbox/get', { accountId, properties: ['role'] }, 'm']]);
    const folders: Session['folders'] = {};
    for (const m of ((boxes as { list?: Array<{ id: string; role: string | null }> }).list ?? [])) {
      if (m.role === 'inbox' || m.role === 'sent' || m.role === 'junk' || m.role === 'trash') folders[m.role] = m.id;
    }
    this.session = { accountId, folders, at: Date.now() };
    return this.session;
  }

  private async raw(calls: unknown[]): Promise<Array<[string, Record<string, unknown>, string]>> {
    const res = await this.http('/jmap/', { method: 'POST', body: JSON.stringify({ using: USING, methodCalls: calls }) });
    const json = (await res.json()) as { methodResponses?: Array<[string, Record<string, unknown>, string]> };
    const out = json.methodResponses ?? [];
    const failed = out.find(([name]) => name === 'error');
    if (failed) {
      // A stale session (folders renamed, account moved): read it again next time.
      this.session = null;
      throw new MailServerError(`The mail server said: ${String(failed[1].description ?? failed[1].type ?? 'error')}.`);
    }
    return out;
  }

  /** JMAP method calls against this mailbox's account; `accountId` is filled in. */
  async call(calls: Array<[string, Record<string, unknown>, string]>): Promise<Array<[string, Record<string, unknown>, string]>> {
    const accountId = await this.accountId();
    return this.raw(calls.map(([name, args, tag]) => [name, { accountId, ...args }, tag]));
  }

  /** An attachment's bytes, as the mail server keeps them. */
  async download(blobId: string): Promise<Response> {
    const accountId = await this.accountId();
    return this.http(`/jmap/download/${encodeURIComponent(accountId)}/${encodeURIComponent(blobId)}/file?accept=application/octet-stream`, { method: 'GET' });
  }
}
