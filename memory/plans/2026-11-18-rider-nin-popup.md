# Rider NIN popup (plan, 18 Nov 2026, no code yet)

Asked by Timi: riders who never added their NIN get a popup in the app, and we send it to them on WhatsApp. They can
close it by tapping outside it; there is no Skip button (they are not told they can skip).

Exists (16 Nov): NIN at sign-up (WhatsApp Welcome form, app Create account), checked live with Prembly vNIN basic,
only the last 4 digits kept (User.ninLast4, ninStatus, ninCheckedAt), at most 3 checks a day per rider, never required.

## Who sees it
- No NIN on file (ninStatus null), and riders whose NIN did not check out (NOT_FOUND, NO_MATCH: "Check your NIN").
- Not: VERIFIED, SUSPENDED, UNCHECKED (Prembly was down: the server retries by itself), drivers (they do KYC).

## App (rider)
- A bottom sheet on the rider home screen, only when idle: never during a search, a booking, a trip, or over another
  sheet. "Add your NIN" · one line why (safety) · the 11-digit box · Verify.
- No Skip / Cancel button. Tapping outside or the Android back button closes it (Timi's call).
- Verify uses the existing POST /auth/nin: verified closes it with a tick; a wrong one says so under the box.
- Old app versions: nothing changes.

## Ride page (webview)
- The same sheet when the page opens on the price step (never mid-search, never on the trip).

## WhatsApp
- One message with an "Add your NIN" button that opens a one-screen WhatsApp form (the NIN box).
- Sent inside the free 24-hour window only (after their next completed trip's receipt), never while they are on the
  ride page; once, and again at most weekly until it is done.

## Server
- The rider's profile (GET /me) carries ninNeeded.
- POST /nin/prompt { shown | closed }: remembers when it was last shown, so it does not nag.

## Decisions for Timi
1. After a close, show it again: every app open, once a day, or every 3 days (recommended), and stop after 5 closes?
2. WhatsApp: after their next trip (free, recommended), or a paid template to every rider without a NIN now?
3. Ask again riders whose NIN did not check out (recommended)?
4. Also on the ride page (recommended)?
