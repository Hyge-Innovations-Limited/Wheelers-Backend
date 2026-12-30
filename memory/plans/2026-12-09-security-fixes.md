# Security fixes from the 8–9 Dec 2026 audit

Status: PLAN ONLY. Nothing built. Waiting for Timi's "go" (and A or B on step 1).
Source: four audits (server, inputs, auth, money); top findings checked in code.

Order: backend first, then app and webview (they depend on the server rule). One builder per step, test per step, full run at the end.

## 1. No cancel once the trip has started (HIGH, money)
- Today: `ride:cancel` (apps/api-gateway/src/websocket/handlers/ride.handler.ts:928) and `/ride-page/cancel-ride` (ride-page.route.ts, TRIP_STATUSES includes IN_PROGRESS) accept a cancel during IN_PROGRESS. `rideClient.cancel` (packages/db/src/clients/rider.client.ts:566) overwrites any status. Wallet releases the hold on any cancel. A rider rides free; a cash driver skips fees.
- Option A (recommended): refuse once IN_PROGRESS for rider and driver ("The trip has started. Use Support if something is wrong."). `cancel` becomes an `updateMany` that skips COMPLETED/CANCELLED.
- Option B: allow, but the rider pays for distance so far, and a cash driver still owes the fees.
- App (Wheelersapp app/rider/active-trip.tsx:442) and webview (widget/ride/ride.js, trip footer): hide "Cancel ride" after Start; Support and Emergency stay.
- Changes test/ride-page-release-a.test.js:720 (the deliberate "cancel during the trip is allowed").
- Old apps: still show the button; the server refuses with a clear message.

## 2. Sign-up cannot take over an existing account (CRITICAL)
- auth.route.ts:151-192: the claim branch attaches a password to a passwordless (Google/Apple/WhatsApp) account found by email.
- Fix: refuse sign-up when the email already has an account; say "Sign in with Google or Apple". Social sign-in only joins an account whose email was verified.

## 3. Email or phone change needs a code (HIGH)
- PUT /auth/profile changes email/phone with no code; the PIN reset goes to that email.
- Fix: a code sent to the new email/phone; the change applies only after it is entered.

## 4. Codes cannot be guessed (HIGH)
- Password reset (password-reset.route.ts): no try counter. Phone OTP (phone-login.route.ts:216-244): read-then-write counter races. Wallet PIN (wallet-pin.ts:71-105): checked before counting.
- Fix: one atomic `UPDATE ... SET attempts = attempts + 1 WHERE attempts < 5 RETURNING` before each check; 5 tries, then a new code.

## 5. Code sends are limited (HIGH, cost)
- No per-IP or global limit; /auth/phone/send-otp has none.
- Fix: per number, per IP and a global hourly cap in Redis on every code send.

## 6. Ratings only from your own finished ride (HIGH)
- ride.handler.ts:1283 feedback:submit: no ride or party check.
- Fix: the ride must be COMPLETED, the sender its rider (or driver), once per ride.

## 7. WhatsApp webhook refuses when the secret is missing (HIGH)
- whatsapp/send.ts:19 `if (!appSecret) return true;`.
- Fix: refuse when unset in production. Check first on the server: `grep -c '^META_APP_SECRET=.' ~/Wheelers-Backend/.env` must print 1, or the bot stops.

## 8. Gateway and MCP only on 127.0.0.1 (HIGH)
- apps/api-gateway/src/index.ts:3074, apps/mcp-server/src/index.ts:183 listen on all addresses; utils/client-ip.ts trusts X-Forwarded-For.
- Fix: bind 127.0.0.1 (Caddy is on the same box). AWS security group closes the ports as well.

## 9. Medium
- Sign-out and delete revoke the token. Admin login lockout. Admin key compared with timingSafeEqual.

## Deploy
- Backend before OTA (old apps get a clear refusal, not a crash). Check META_APP_SECRET before step 7 goes live.
- Real-phone check: book, start, try to cancel (refused), end, pay.
