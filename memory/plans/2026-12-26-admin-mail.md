# Admin Mail (plan, 26 Dec 2026, no code yet)

Timi: a mail side in admin. Staff pick a sender (support@ and others), write, send to people, see who opened,
see incoming mail and reply from admin. First use: drivers who started sign-up and did not finish
(message library pasted 26 Dec: Friendly / Professional for email, WhatsApp, calls).

## Facts checked 26 Dec (updated after the DNS and InterServer work)
- Sending: Resend team "wheelersng", domain wheelersng.com verified (send.wheelersng.com + resend._domainkey).
  Code sends from hello@ and noreply@; support@ exists in Zoho. Server key is send-only.
- Root mail: MX goes to Zoho (mx 10, mx2 20, mx3 50; typos FIXED), SPF include:zohomail.com, DMARC p=none, rua support@. All live.
- Receiving on Resend: in.wheelersng.com VERIFIED 26 Dec 12:55 (MX in → receive-euw1.forge.rmta.net 10, DKIM
  resend._domainkey.in). Test to test@in.wheelersng.com ARRIVED in Resend Receiving. Root MX untouched.
- Zoho forwarding support@ → support@in.wheelersng.com: NOT done yet (may need a paid Zoho plan).
- Own server option: Quill VPS 162.35.37.143 (InterServer). Outbound 25 OPENED 26 Dec (Gmail, Yahoo, Outlook, Zoho all
  greet). Hostname + reverse DNS still vps3784680.trouble-free.net (InterServer asked for mail.wheelersng.com).
  A record mail → 162.35.37.143 live. UFW lets only SSH in. Nothing mail-related installed.
- Audience (live, hidden/deleted out): 5 no driver profile, 89 stopped before phone, 14 phone but no car, 1 papers no car,
  7 sent back, 0 waiting, 71 approved. Email is the channel (~22 of 116 have a phone). 6 bad addresses.
- No admin mail tool, no support phone in code, no link that opens the driver app at its sign-up step.

## Steps (backend before frontend)
Part A: sending + tracking (works on Resend today, does not wait on receiving)
1. Backend data (migration admin_mail): MailCampaign, MailMessage (Resend id, status, delivered/opened/clicked/bounced at),
   MailOptOut, plus MailThread + MailInbound for Part B.
2. Senders: GET /admin/mail/senders = support@, hello@, noreply@, only if wheelersng.com is verified. Any other from refused.
3. Audiences: "Driver sign-up not finished", split by next step. Always skipped: approved, hidden, deleted, opted out,
   bad addresses, 3 mails already, one in the last 3 days. Preview = count + the people.
4. Send: merge [name], [remaining step], [registration link], [support phone]; Resend batch (100 a call), idempotency key
   per message; unsubscribe link + List-Unsubscribe header; "Send a test to me" first; only on an admin's click.
5. Tracking: POST /webhooks/resend (signature checked, RESEND_WEBHOOK_SECRET): delivered / opened / clicked / bounced /
   complained (= opted out). "Finished sign-up after the mail" from our own data.
6. Link: app.wheelersng.com/driver opens the driver app at sign-up, the store when not installed (like /join).

Part B: inbox + reply (R2 CHOSEN 26 Dec, Timi: "just use quill server, f*** zoho"; separate VPS declined)
7. Quill server: Stalwart v1 (stalwartlabs/stalwart:v1, docs read 26 Dec) in Docker, memory cap ~512 MB.
   Quill now runs OrgPay API + MeterNet (Quill app itself taken down 23 Dec); Caddy owns 80/443.
   Stalwart wants 443 (WebUI + ACME TLS-ALPN), so: container 443 published on 127.0.0.1:8443 only, Caddy block
   mail.wheelersng.com → reverse_proxy https 127.0.0.1:8443 (Stalwart reverse-proxy settings set before restart),
   Caddy gets the certificate, Stalwart reads Caddy's cert files read-only for SMTP/IMAP TLS (reload after renewal).
   NEEDS a Caddy reload: the Caddyfile notes a reload may drop MeterNet's open browser WebSockets (Timi's yes first).
   Setup via the Bootstrap API on the server (no browser), admin password kept in a root-only file on Quill.
   Public: 25 (+ 993/465 only if staff use mail apps); 8080 setup port on 127.0.0.1 only.
   Outgoing from Stalwart relays through Resend SMTP (keeps Resend's reputation).
   DONE 26 Dec: Caddy block mail.wheelersng.com (cert OK, other sites fine); Stalwart v1.3.2 running (107 MB),
   port 25 public with Let's Encrypt STARTTLS, web via Caddy; support@ + hello@ created; open relay refused,
   unknown user refused, spam filter marks junk; test alias support@mail.wheelersng.com (no-MX fallback to A).
   Server notes: /root/README-stalwart.txt on Quill.
   DONE 26 Dec (Timi "do those for me"): PTR set in InterServer; Zoho addresses found via RCPT (support hello noreply info
   admin hr sales marketing dev abuse postmaster) and made aliases of support@ (admin@ = Stalwart admin); unbound resolver
   (Spamhaus works); nightly backup /usr/local/sbin/stalwart-backup 02:10 UTC, R2 when r2.env exists; ROOT MX MOVED to
   mail.wheelersng.com 12:42 UTC, Zoho MX removed, SPF v=spf1 mx include:zohomail.com ~all; Gmail → support@ = Inbox.
   OPEN: Resend relay key (Timi), r2.env (Timi), IMAP 993 or admin inbox so people can read mail, Zoho old mail copy.
   DONE 26 Dec: hostname mail.wheelersng.com (backups /etc/hosts.bak-before-mail-20261226, cloud.cfg same; preserve_hostname true).
8. Mailboxes: support@, hello@ (+ aliases); noreply@ discards with a short auto-reply pointing to support@.
9. Backend reads mail from Stalwart over JMAP (HTTPS via Caddy, own key in server .env): threads, read, unread, search;
   new-mail push from Stalwart nudges admin. Mail stays on Quill, backend keeps no copy of bodies.
10. Reply from admin: Resend API from the mailbox it came to, In-Reply-To + References so it threads in their Gmail;
    a copy saved to that mailbox's Sent on Stalwart.
11. Backups nightly to R2 (wheelers-backups, mail/ prefix, 14 kept, like the DB). Alert if 25 stops answering or disk > 80%.
12. Cutover (DNS, Timi's yes at each): hostname + PTR mail.wheelersng.com → prove on a side name first
    (MX test.wheelersng.com → mail.wheelersng.com; Gmail/Outlook/Yahoo → us, spam lands in Junk, admin reads it)
    → copy old Zoho mail if Zoho allows IMAP → lower root MX TTL a day ahead → root MX to mail.wheelersng.com 10
    → keep Zoho alive 2 weeks for stragglers → SPF/DMARC tidy after. Resend in.wheelersng.com stays as a spare.
13. Admin Mail page (Frontend, own tick on Team, owners by default): Inbox, Compose, Campaigns
    (audience + counts, preview as one real person, Send test, Send "Send to 98 people from support@?",
    sent → delivered → opened → clicked → finished with the people behind each number).
14. Reviewer, ux, adversary (sends to real people, takes mail from strangers, a public mail server), regression.

Risks: one shared box, no backup MX (senders retry ~4-5 days if it is down); a spam flood can slow the other apps
on Quill (memory cap); we own spam filtering and abuse (no open relay: only logged-in sends, tested).

## Timi sets up
- Zoho forwarding (R1) or say R2/R3.
- Resend: open + click tracking on wheelersng.com; webhook https://<gateway>/webhooks/resend (email.* events); secret in server .env.
- If R2: hostname + reverse DNS mail.wheelersng.com on Quill first.

## Open decisions
- Staff use phone/desktop mail apps too (opens IMAP 993 + 465), or admin only?
- Which mailboxes show in admin (support@ only, or hello@ too) and who sees them.
- Friendly or Professional, which subject.
- By hand only (planned) or also automatic (day 1, 3, 7 after stopping)?
- Support phone number for [phone].
- Who may send: owners only?

Note: opens are a hint, not proof (Apple Mail opens everything, some apps block images); clicks and finishing sign-up are the real signal.

## 26 Dec: admin inbox built
- Backend 5668af9, frontend 27a7bdd, not pushed. Tests 11/11 mail; admin tests 38/39 (old admin-session fail); crypto-kyc + linq 43/43. Live JMAP check through tunnel passed; page walked on a stand-in server (desktop + 390px).
- Deploy: MAIL_SUPPORT_TOKEN + MAIL_HELLO_TOKEN on the AWS server .env (from Quill /root/stalwart-secrets), pull, build, pm2:restart; then Vercel. Tick Mail on Team for staff who need it.
