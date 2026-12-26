import type { Address } from './send';
import type { JmapMailbox } from './jmap';
import { MailServerError } from './jmap';

/**
 * Mail to many people sent by our own mail server (Timi, 26 Dec 2026: "use my mail service ... resend looks like
 * it'll limit us"). Stalwart on Quill signs it with wheelersng.com's DKIM keys and delivers it itself, so there is
 * no daily cap; what limits us is how much Gmail and others trust a new address, so the job goes gently.
 *
 * Each person's copy is made as a draft and handed over in the same request; once the server takes it, the copy
 * moves to the mailbox's "Bulk sent" folder (not shown on the admin page). Its Message-ID comes from the person's
 * row, so after a cut-off the job can look first: a copy already in "Bulk sent" was sent, a draft left behind
 * was not (it is removed and made again). Nobody gets two.
 */

export interface OwnMail {
  messageId: string;
  from: Address;
  to: Address;
  replyTo: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
}

export type OwnResult = { ok: true } | { ok: false; refused: string };

const DONE_FOLDER = 'Bulk sent';
type Ids = { identity: string; drafts: string; done: string };
type Reply = Record<string, unknown>;

const describe = (why: unknown): string => {
  const w = why as { type?: string; description?: string } | undefined;
  return String(w?.description || w?.type || 'refused').slice(0, 300);
};

export class OwnSender {
  private ids: Ids | null = null;

  constructor(readonly mailbox: JmapMailbox) {}

  private async setup(): Promise<Ids> {
    if (this.ids) return this.ids;
    const address = this.mailbox.box.address.toLowerCase();
    const [[, idents], [, boxes]] = await this.mailbox.call([
      ['Identity/get', {}, 'i'],
      ['Mailbox/get', { properties: ['name', 'role'] }, 'm'],
    ]);
    const identity = ((idents as Reply).list as Array<{ id: string; email: string }> | undefined ?? [])
      .find((i) => i.email.toLowerCase() === address)?.id;
    if (!identity) throw new MailServerError(`${address} may not send from our mail server (no identity).`);
    const list = ((boxes as Reply).list as Array<{ id: string; name: string; role: string | null }> | undefined) ?? [];
    const drafts = list.find((m) => m.role === 'drafts')?.id;
    if (!drafts) throw new MailServerError(`${address} has no Drafts folder.`);
    let done = list.find((m) => m.name === DONE_FOLDER && !m.role)?.id;
    if (!done) {
      const [[, made]] = await this.mailbox.call([['Mailbox/set', { create: { b: { name: DONE_FOLDER } } }, 'b']]);
      done = ((made as Reply).created as Record<string, { id: string }> | undefined)?.b?.id;
      if (!done) throw new MailServerError(`Could not make the "${DONE_FOLDER}" folder for ${address}.`);
    }
    this.ids = { identity, drafts, done };
    return this.ids;
  }

  /** After a cut-off: was this copy already handed over? A draft left behind is removed, so it is made again. */
  async alreadySent(messageId: string): Promise<boolean> {
    try {
      const ids = await this.setup();
      const [[, q]] = await this.mailbox.call([['Email/query', { filter: { header: ['Message-ID', messageId] } }, 'q']]);
      const found = ((q as Reply).ids as string[] | undefined) ?? [];
      if (!found.length) return false;
      const [[, got]] = await this.mailbox.call([['Email/get', { ids: found, properties: ['keywords', 'mailboxIds'] }, 'g']]);
      const emails = ((got as Reply).list as Array<{ id: string; keywords?: Record<string, boolean>; mailboxIds?: Record<string, boolean> }> | undefined) ?? [];
      if (emails.some((e) => e.mailboxIds?.[ids.done] || !e.keywords?.$draft)) return true;
      await this.mailbox.call([['Email/set', { destroy: emails.map((e) => e.id) }, 'd']]);
      return false;
    } catch (error) {
      this.ids = null;
      throw error;
    }
  }

  /** Hands one copy to our mail server. A refusal is that person's; no answer throws (the job tries again later). */
  async send(mail: OwnMail): Promise<OwnResult> {
    let ids: Ids;
    try {
      ids = await this.setup();
    } catch (error) {
      this.ids = null;
      throw error;
    }
    const headers = Object.fromEntries(Object.entries(mail.headers).map(([k, v]) => [`header:${k}:asText`, v]));
    const [[, made], [, submitted]] = await this.mailbox.call([
      ['Email/set', {
        create: {
          m: {
            mailboxIds: { [ids.drafts]: true },
            keywords: { $draft: true, $seen: true },
            messageId: [mail.messageId],
            from: [mail.from],
            to: [mail.to],
            replyTo: [{ name: null, email: mail.replyTo }],
            subject: mail.subject,
            sentAt: new Date().toISOString(),
            ...headers,
            bodyStructure: { type: 'multipart/alternative', subParts: [{ partId: 't', type: 'text/plain' }, { partId: 'h', type: 'text/html' }] },
            bodyValues: { t: { value: mail.text }, h: { value: mail.html } },
          },
        },
      }, 'e'],
      ['EmailSubmission/set', {
        create: { s: { identityId: ids.identity, emailId: '#m' } },
        onSuccessUpdateEmail: { '#s': { mailboxIds: { [ids.done]: true }, 'keywords/$draft': null } },
      }, 's'],
    ]);
    const notMade = (made as Reply).notCreated as Record<string, unknown> | undefined;
    if (notMade?.m) return { ok: false, refused: `Our mail server would not make it: ${describe(notMade.m)}.` };
    const notSent = (submitted as Reply).notCreated as Record<string, unknown> | undefined;
    if (notSent?.s) {
      const draft = ((made as Reply).created as Record<string, { id: string }> | undefined)?.m?.id;
      if (draft) await this.mailbox.call([['Email/set', { destroy: [draft] }, 'd']]).catch(() => undefined);
      return { ok: false, refused: `Our mail server would not send it: ${describe(notSent.s)}.` };
    }
    return { ok: true };
  }
}
