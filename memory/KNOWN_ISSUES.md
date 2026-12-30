# Known issues

Open bugs and security holes, and fixed ones with the date and fix.
Written only by the Memory agent, from Issue Hunter, Adversary and Regression handoffs.

## Open
- 2026-10-29 App test hydrateBidRecords (ride-gone/withdrawn) fails; pre-existing (Wheelersapp).
- 2026-10-29 Backend tests share Redis db 15 with gateway-scale; ride-page.test.js after hook cancels open rides DB-wide. Run paying suites with --test-concurrency=1.
- 2026-10-29 test/repro/driver-push.repro.test.js left uncommitted: its 3 app-side checks fail until Timi's Firebase/channel work.
- 2026-10-29 Prod push data (from Timi): zero Android driver push devices; 10 approved drivers have none; 4 iOS drivers with 7 devices. 65 receipts DeveloperError/BadDeviceToken from stale tokens of one user; server disables only on DeviceNotRegistered.
- 2026-10-29 PROD_BASELINE.md still a template (oldest app versions, speed limits unfilled).
- 2026-10-30 LOW: Flow legacy acceptBidOnce lacks the owner and bid-row checks added to confirmOnce.
- 2026-10-30 LOW: a driver:accept whose bid record fails still publishes.
- 2026-10-30 Test suites share Redis db 15 and the DB; run serially (extends the 2026-10-29 note).
- 2026-10-30 Open question: R2 backup data of 16-23 Oct not yet recovered; waits on Timi's --keep all / --list.
- 2026-12-11 LOW geo: tampered app can pick inconclusive results; presence written by the driver; presence has no accuracy.
- 2026-12-11 LOW: driver's second "I've arrived" no longer re-alerts app riders (matches WhatsApp); group Start can briefly say "Starting..." during skip or cancel.
- 2026-12-11 LOW admin lock: sleep plus clock set-back; frame boxes; modal <dialog> past inert; file pick across the lock; L3b Android box while away with an app dialog open.
- 2026-12-11 LOW admin push: late DELETE lost on a full page reload; sign-out not ended on the server.
- 2026-12-11 Test note: group-ride.live fails without Google network. On this laptop put `env WHATSAPP_WELCOME_FORM=off` after run-with-env (.env overrides process.env). macOS has no `timeout`.
- FIXED 2026-12-11 in 0116b01 + 8729f5f. 2026-12-11 HIGH (adversary, not fixed, not approved, waiting on Timi): feedback:submit (ride.handler.ts ~1306-1317, compliance.client.ts:79-120) trusts payload rideId, revieweeId and reviewerRole; Feedback has no FK to Ride. Anyone can push any driver's or rider's rating toward 1 with random rideIds; a driver can rate themselves. Proposed fix: load the ride, require COMPLETED, derive role and reviewee from auth vs ride.riderId/driverId, second guard in recordFeedbackAndAggregate.
- FIXED 2026-12-11 in a9484ca. 2026-12-11 MEDIUM (not fixed, not approved): ride:start and ride:end (ride.handler.ts ~1051, ~1099) take riderId from the payload. The assigned driver can send "trip started", the receipt and a 3 h setActiveRide lock to any rider, and queue a Testnet Stellar FARE from that rider. Proposed fix: use the ride row's riderId, fare and paymentMethod; second guard in ride-service.
- FIXED 2026-12-11 in 57627ef + ea94fa2. 2026-12-11 MEDIUM (not fixed, not approved): ride:cancel with no ride row (~987-989) uses the payload driverId, so any rider can push a fake "Rider cancelled" alert with free text to any driver. Proposed fix: never take driverId from the payload unless the caller owns a group match request the driver bid on; cap reason at ~200 chars.
- 2026-12-11 MEDIUM (not fixed, needs a planner step): admin sign-out-everywhere does not close open sockets (sessionsEndedAt is checked only at socket connect). POST /drivers/me/location also skips sessionsEndedAt.
- 2026-12-11 LOW (not fixed): a targeted counter-offer can reach any online driver (~655).
- 2026-12-11 LOW (not fixed): driver:reject with an unknown rideId sends noise to the payload riderId (~1288).
- 2026-12-11 LOW (not fixed): startedAt, completedAt, fareNgn and endedBy are taken from the payload on ride start/end.
- 2026-12-11 Open question for Timi: could not check which database host the tests use (blocked, goes through env). Confirm the laptop .env DATABASE_URL is a local or throwaway DB, because tests create and delete rows.
- 2026-12-11 Note: a hung Wheelers-Admin __tests__/guards.test.mjs process (2.5 h) was killed.

- 2026-12-11 OPEN (not fixed, hardening stopped): quadratic email regex /^[^\s@]+@[^\s@]+\.[^\s@]+$/ with no sign-in (auth.route.ts:74, password-reset.route.ts:47, profile.route.ts:71, wallet-page.route.ts:209): ~10 s at 80 KB.
- 2026-12-11 OPEN: support-chat.route.ts:67 `\s+\n` regex: 32 s at 100 KB, signed in.
- 2026-12-11 OPEN: global 50 MB body limit: no-sign-in flow and login routes cost ~2.4 s JSON.parse; base64 image routes decode before the size check. Global limit plan explained to Timi, not approved.
- 2026-12-11 OPEN: admin whole-string scans and the bot's normalizeOnboardingName.
- 2026-12-11 OPEN LOW: geocoding.ts:543 and ride-intent-parser.ts:190 quadratic (bot or LLM only).
- 2026-12-11 Still open from earlier: stranded-driver cancel race, search_timed_out revive, self-bid, admin sign-out sockets, targeted counter-offer, driver:reject noise, payload startedAt/completedAt/fareNgn/endedBy.
- 2026-12-11 Open question for Timi: the closing quote in the driver cancel alert.

- 2026-12-11 LOW waiting (adversary): switching WAITING_PRICE back on charges from the old agreedAt with no cap; clear ARRIVED agreements and add a minutes cap first.
- 2026-12-11 LOW waiting: an unknown WAITING_PRICE value is silently off; add a check-env warning.
- 2026-12-11 LOW waiting: frozen timer on rides stopped before the deploy (rare).
- 2026-12-11 LOW (pre-existing): a group-ride:driver-assigned spread can carry a stale `waiting` to a new driver.
- 2026-12-11 Regression asks for memory/PROD_BASELINE.md to be filled in (still a template).

## Fixed
- 2026-12-11 resolveDriverId payload driverId hole (old bug, driver.handler.ts:30-34): fixed in e008783, resolveDriverId uses only auth.driverId. A DRIVER/BOTH account with no Driver row could send driver:gps or driver:offline as another driver. Tests 4bfa40f (test/driver-payload-id.test.js, 4). Not pushed.
- 2026-12-11 feedback:submit trust of payload (0116b01 ride row, 8729f5f no self-rating, 606f517 test); ride:start/end rider from row (a9484ca); no-row cancel names no driver (57627ef); old-app payload regression (9f89d83); cancel re-alert, bidders, reason cap, dedupe (ea94fa2); body caps and cut-before-clean (0f903b2, 50a8874, 6b293a3, 54f405b, da60a8a). Not pushed.
