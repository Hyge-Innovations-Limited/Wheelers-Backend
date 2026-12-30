# Admin authenticator + password reset (plan, 11 Dec 2026)

Timi: admins add Wheelers to Google Authenticator (or any authenticator app); the code is
asked at sign-in, and the locked pages ask for the code instead of the password; admins can
reset their password.

## How it works (technical)

- **TOTP (RFC 6238), what every authenticator app speaks.** At setup the server makes a random
  secret (20 bytes). The QR code is the text
  `otpauth://totp/Wheelers:<username>?secret=<base32>&issuer=Wheelers&digits=6&period=30`.
  The app keeps the secret. Every 30 seconds both sides compute
  HMAC-SHA1(secret, floor(unix time / 30)) and take 6 digits from it. Same secret + same clock
  = same code, with no network between them (the phone works offline).
- **Clock drift:** the server accepts the code for now, 30 s before and 30 s after.
- **No reuse:** the last 30-second step used is saved per admin; a code at or before it is refused
  (a code seen over a shoulder cannot be replayed).
- **Secret at rest:** AES-256-GCM with a new server key `ADMIN_TOTP_KEY` (32 random bytes, in
  .env only). A copy of the database alone cannot make codes.
- **Backup codes:** 10 one-time codes (8 characters) shown once at setup, stored hashed (like
  passwords); each works once in place of a code.
- **Tries:** 5 wrong codes, then 15 minutes' wait (Redis, the area lock's rule); each wrong try on
  Team → Activity.
- **No new library:** TOTP is ~30 lines on Node's crypto; the QR is drawn by `qrcode`, already in
  the gateway.

## Steps

1. **Backend: database** (one migration, columns added, nothing removed)
   AdminUser: `totpSecret` (encrypted, null = not set up), `totpEnabledAt`, `totpLastStep`,
   `backupCodes` (hashed list), `mustChangePassword` (bool, default false), `passwordChangedAt`.
   Old rows: all null/false = today's behaviour.

2. **Backend: setup** (signed in)
   - `POST /admin/me/authenticator/start` → the QR (SVG) + the secret as text (for typing in by hand);
     the secret is kept pending, not on yet.
   - `POST /admin/me/authenticator/confirm { code }` → on with the right code; returns the 10
     backup codes once.
   - `POST /admin/me/authenticator/off { code }` → off (only if not required for this admin).

3. **Backend: sign-in in two steps**
   - `POST /admin/login { username, password }`: no authenticator → as today (the token).
     Authenticator on → no token; a short ticket (signed, 5 minutes, one use) and `needsCode: true`.
   - `POST /admin/login/code { ticket, code }` → the token, as today's login answer.
   - A device not seen before is still flagged, as now.

4. **Backend: locked pages ask for the code**
   The area lock (admin/area-lock.ts: Chats, Trip recordings, Fees, Stellar, Usage, the Fees
   download) unlocks with the authenticator code when the admin has one on; the password when
   they do not (until it is required). Same 5 minutes, same 5 tries / 15 minutes.

5. **Backend: password**
   - `POST /admin/me/password { current, next }`: change your own (12+ characters).
   - Forgot: `POST /admin/password/forgot { username, code, next }`: the authenticator code (or a
     backup code) is the proof, since admins have no email or phone with us.
   - Owner: `POST /admin/team/:id/reset-password` → a one-time password, 1 hour, shown once to the
     owner; the admin must set a new one at sign-in (`mustChangePassword`).
   - Owner: `POST /admin/team/:id/authenticator/clear` (lost phone): the admin sets it up again
     at next sign-in.
   - Any password change or reset signs that admin out everywhere: tokens issued before
     `passwordChangedAt` are refused.
   All logged and flagged on Team → Activity.

6. **Backend: required** (decision 1, 2)
   `ADMIN_AUTHENTICATOR_REQUIRED=off|owners|all` (off by default, so a deploy changes nothing)
   and a date it starts. After that, an admin without it can sign in only to set it up.

7. **Website (Wheelers-Frontend)**
   - Login: the code box after the password; "Use a backup code"; "Forgot password".
   - New Account page: Authenticator (QR, type the code, save the backup codes), Change password.
   - The locked-area box (components/admin/locked-area.tsx): "Code from your authenticator app"
     when on, the password otherwise.
   - Team: "Authenticator on/off" per admin; Reset password; Clear authenticator.
   - Must-change-password screen after an owner reset.

8. **Tests and audits**
   TOTP against RFC 6238's own test vectors; drift; reuse refused; backup code once; tries and wait;
   two-step login; ticket expires and is single use; locked areas with code and with password;
   reset signs out old tokens; required switch off = today's login exactly (regression);
   old app/website against the new server. Then reviewer, adversary, regression, ux.

9. **Deploy order**
   Set `ADMIN_TOTP_KEY` in the server .env → backend (migrate, build, restart) → website (Vercel).
   Everyone sets up the app → then turn `ADMIN_AUTHENTICATOR_REQUIRED` on.

## Decided (Timi, 11 Dec 2026: "do it")

1. Every admin, owners too: password, then the authenticator code, at every sign-in.
2. From the next sign-in once `ADMIN_AUTHENTICATOR_REQUIRED=all` is set (off by default, so the
   deploy itself changes nothing); an admin without it signs in only to set it up.
3. Lost phone or forgotten password with no app: Timi resets on the server, no Team buttons:
   `npm run admin:reset -- USERNAME authenticator|password|both` (a one-time password, changed at
   sign-in; either one signs that admin out everywhere).
4. Locked pages (Chats, Trip recordings, Fees, Stellar, Usage): the code once set up, the password
   no longer.
Kept from the plan: forgot password with the authenticator code; change password on Account;
backup codes; Team shows Authenticator on/off (no buttons). No "turn off" button.
