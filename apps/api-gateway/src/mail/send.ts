import { randomUUID } from 'crypto';
import type { JmapMailbox } from './jmap';
import { MailServerError } from './jmap';

/**
 * Sending from the admin Mail page: out through Resend (wheelersng.com is verified there, and a new
 * mail server's address has no reputation yet), then a copy filed in the mailbox's Sent on our mail
 * server, so the conversation reads whole there and in any mail app.
 */

export interface Address { name: string | null; email: string }
export interface OutgoingMail {
  to: Address[];
  subject: string;
  text: string;
  inReplyTo?: string[];
  references?: string[];
  /** The admin who sent it, kept on the Sent copy (never sent to the person). */
  sentBy: string;
}

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
export const isEmail = (v: unknown): v is string => typeof v === 'string' && v.length <= 254 && EMAIL.test(v);

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** The typed text as simple HTML: paragraphs and line breaks, nothing else. */
export function textToHtml(text: string): string {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111">${text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')}</div>`;
}

const fmt = (a: Address) => (a.name ? `"${a.name.replace(/["\\\r\n]/g, '')}" <${a.email}>` : a.email);

/** Sends it as `from`, and files the copy. Resend refusing is an error; the copy failing is only logged. */
export async function sendMail(
  mailbox: JmapMailbox,
  mail: OutgoingMail,
  deps: { resendApiKey: string | undefined; fetchFn?: typeof fetch },
): Promise<{ resendId: string | null; messageId: string }> {
  if (!deps.resendApiKey) throw new MailServerError('Sending is not set up on this server (no Resend key).', 503);
  const fetchFn = deps.fetchFn ?? fetch;
  const from: Address = { name: mailbox.box.name, email: mailbox.box.address };
  const messageId = `${randomUUID()}@wheelersng.com`;
  const headers: Record<string, string> = { 'Message-ID': `<${messageId}>` };
  if (mail.inReplyTo?.length) headers['In-Reply-To'] = mail.inReplyTo.map((id) => `<${id}>`).join(' ');
  if (mail.references?.length) headers.References = mail.references.map((id) => `<${id}>`).join(' ');

  let res: Response;
  try {
    res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${deps.resendApiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': messageId },
      body: JSON.stringify({
        from: fmt(from),
        to: mail.to.map(fmt),
        reply_to: from.email,
        subject: mail.subject,
        text: mail.text,
        html: textToHtml(mail.text),
        headers,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new MailServerError('Resend did not answer. Nothing was sent; try again.');
  }
  const json = (await res.json().catch(() => null)) as { id?: string; message?: string } | null;
  if (!res.ok) {
    console.error('[admin-mail] resend refused', { status: res.status, message: json?.message });
    throw new MailServerError(`Resend refused it: ${json?.message ?? res.status}. Nothing was sent.`);
  }

  await fileSentCopy(mailbox, { to: mail.to, subject: mail.subject, text: mail.text, messageId, inReplyTo: mail.inReplyTo, references: mail.references, sentBy: mail.sentBy });
  return { resendId: json?.id ?? null, messageId };
}

/** A copy in the mailbox's Sent, so the conversation reads whole there and in any mail app. Failing is only logged. */
export async function fileSentCopy(
  mailbox: JmapMailbox,
  mail: { to: Address[]; subject: string; text: string; messageId: string; inReplyTo?: string[]; references?: string[]; sentBy: string },
): Promise<void> {
  const messageId = mail.messageId;
  try {
    const sent = await mailbox.folderId('sent');
    const [[, filed]] = await mailbox.call([['Email/set', {
      create: {
        copy: {
          mailboxIds: { [sent]: true },
          keywords: { $seen: true },
          from: [{ name: mailbox.box.name, email: mailbox.box.address }],
          to: mail.to,
          subject: mail.subject,
          messageId: [messageId],
          ...(mail.inReplyTo?.length ? { inReplyTo: mail.inReplyTo } : {}),
          ...(mail.references?.length ? { references: mail.references } : {}),
          sentAt: new Date().toISOString(),
          'header:X-Wheelers-Sent-By:asText': mail.sentBy,
          bodyStructure: { type: 'multipart/alternative', subParts: [{ partId: 't', type: 'text/plain' }, { partId: 'h', type: 'text/html' }] },
          bodyValues: { t: { value: mail.text }, h: { value: textToHtml(mail.text) } },
        },
      },
    }, 's']]);
    if (filed.notCreated) console.warn('[admin-mail] sent, but the Sent copy was refused', { box: mailbox.box.id, why: JSON.stringify(filed.notCreated).slice(0, 300) });
  } catch (error) {
    console.warn('[admin-mail] sent, but the Sent copy was not filed', { box: mailbox.box.id, error: error instanceof Error ? error.message : String(error) });
  }
}
