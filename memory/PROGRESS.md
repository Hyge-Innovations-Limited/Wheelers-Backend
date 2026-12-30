# Progress

Dated log of what was built, which parts, and each feature flag's status.
Written only by the Memory agent. Entries older than 30 days move to archive/.

## 2026-12-11 - Waiting free (plan: plans/2026-12-11-waiting-free.md)
Parts: backend, bot, webview (ride page), rider app, driver app. Nothing pushed or deployed.
Switch: WAITING_PRICE (unset or off = free; only "on" restores the fee). Timer stays; money part commented out (deal sheet, accept/counter, charge, unpaid sheet).
Commits: backend 970b821 (switch), 8013c62 + 7a6955f (bot), afecc3e + f3b39f2 + 922f839 (ride page). App Wheelersapp: a6afe0d (driver), a7c2876 + 93eadd0 (rider).
Timi "go, use your picks": text "Waiting time 8:20" and "Waiting is free now."; note and "Free waiting: 5 min." dropped; agreed-but-not-started goes free; an already-held fee is paid to the driver.
Reviewed, ux, adversary DONE. Regression DONE: backend 2122/2143 (7 known), app 696/697 (hydrateBidRecords).
Deploy order: server first, then ota:driver. Timi adds `WAITING_PRICE=off` (with comment) to .env.example.
Not yet checked for waiting-fee wording: terms, website, Why Wheelers doc.

## 2026-12-11 - End of hardening segment (no plan file)
Parts: backend, rider app. Nothing pushed, deployed or OTA'd. No new flags. Timi: stop further hardening.
Backend rider-app, 25 ahead of origin, tip da60a8a (after e008783/4bfa40f below):
- 0116b01 feedback from the ride row; 8729f5f no self-rating; 606f517 WhatsApp rating regression test.
- a9484ca ride start/end rider from the row; 57627ef no-row cancel names no driver; 9f89d83 old-app payload regression test.
- ea94fa2 ride:cancel no re-alert, open bidders only, 200-char reason, 30 s dedupe on CANCELLED rows.
- 5698ff5 stripControlChars + ride-service cancel retry without the reason.
- 0f903b2 ride-page cancel 16 KB cap, ownWords cut-before-clean, cleanFreeText drops lone surrogates.
- 50a8874 readPlace cut-first; driver papers raw name >320 / licence >80 refused; paper number cut 240 to 60.
- 6b293a3 events props and NIN fullName cut-first.
- 54f405b events 128 KB cap (worst real batch ~55 KB); NIN routes 16 KB; cleanNin refuses >40; seq must be a number.
- da60a8a amountIn refuses strings >20 and arrays (no clamp, no price cap); digitsOf for account number (20) and phone code (12); 16 KB caps on find/search-again/offer/wallet-page; 4 KB driver-phone; feed raw >1120 TOO_LONG.
Every commit reviewed and attacked. Final regression DONE at da60a8a: 2112/2133, only the 7 known failures.
App (Wheelersapp) rider-app, 24 ahead, tip 7f6d840: arrival warning rounds; dfae8be..7f6d840 driver cancel alert (reducer keeps status for another ride's cancel, alert gate, driverCancelNotice, cleanReason, Hermes test). Last full run 689/690.
Unfinished commit "I" reverted; saved at /private/tmp/claude-501/s/469136870991/scratchpad/commit-I-unfinished.patch (scratch, may vanish).
In progress: waiting-free (timer stays, riders do not pay), plan plans/2026-12-11-waiting-free.md, NOT approved.

## 2026-12-11 - Driver socket identity fix (no plan file)
Parts: backend. Branch rider-app, NOT pushed. No flag (security fix).
- e008783: resolveDriverId uses only auth.driverId, never a payload driverId. Separate commit so Timi can leave it out.
- 4bfa40f: test/driver-payload-id.test.js, 4 tests.
Reviewer APPROVED. Adversary: sound, no lockout, no leak. Regression DONE: full suite 1988/2005, only known old failures (admin-session, payment-service, wallet-service).
Adversary found older holes, not fixed, not approved: see KNOWN_ISSUES (feedback:submit HIGH, ride:start/end, ride:cancel MEDIUM, others).

## 2026-12-11 - Arrival geo-check and admin phone app (plans: plans/2026-12-11-arrival-geo-check.md, plans/2026-12-11-admin-mobile-app.md)
Parts: backend, rider app, admin app (Wheelers-Admin), admin site (Wheelers-Frontend). Nothing pushed, deployed or OTA'd.
Commits (local): backend rider-app 3650d87..6a9a5f8 (10); Wheelersapp rider-app up to 8c444e8 (11); Wheelers-Admin main up to bdc6d38 (no remote); Wheelers-Frontend main up to 0bbd4a5 (14).
Flags: GEO_CHECK (on by default, only records; GEO_CHECK=off records nothing); SPOT_NAMES=google opt-in, default own, OFF at deploy.
- Backend: GeoCheck at arrive/start; Google skip fallthrough closed; rider notices once; admin push fixes. Migrations 20261211120000_geo_check, 20261211150000_admin_push (additive, before code).
- App: arrival warning card (warning only, never blocks). Device checklist pending.
- Admin app: WebView shell plus Face ID lock; needs NEW store build; bundle-check lock.ts `.ts` import with a dev client before any OTA.
- Admin site: phone layout, push bridge, Notifications card (app only).
Tests: backend 1866 (only known old failures plus group-ride.live); booking-conversation 135/135; app 634/635; admin app 120/120.
Next: Timi pushes; deploy per plans; device checklist.

## 2026-10-30 - Phases 2 and 3, security fixes, backups (plan: plans/2026-10-28-driver-status-recording-stops.md)
Parts: backend, rider app, driver app, webview not touched in this entry
Commits (local, NOT pushed): backend on rider-app: 6d8d716, adc3336, 39f29c9, 328a24b, 5893e61. App (Wheelersapp) rider-app: 094b275 on top of e0cbfe4.
Flags, both OFF: STOP_FIXED_PRICE_ENABLED (Phase 2), DRIVER_PHOTO_ENABLED (Phase 3)
- 6d8d716: backup --keep (copies nightly backups to keep/, never cleaned) and --fetch (to BACKUP_DIR/fetched/); --list shows keep/.
- adc3336 security: only a ride's own rider or assigned driver can change route or confirm a stop; route change never lowers the held money below the agreed fare.
- 39f29c9: referral Quick Action shows "View code - CODE" once a code exists, never Create; failed read says "Try again"; concurrent saves return the existing code. No Flow change.
- 328a24b security: ride:request rideId hijack closed; ride:counter_offer refused; driver:accept identity from DB; confirmOnce needs DB owner plus a PENDING bid row; accept_offer fails closed.
- 5893e61: Phase 2 stops mid-trip at fixed price; Phase 3 driver face, rating, rides on offers and after booking (25 faces/day/rider cap).
- App 094b275: Phase 2 rider/driver screens, Phase 3 avatar and "4.8 star - 120 rides" line.
- Unflagged safety fixes (orchestrator-approved): max 5 stops, 200-char addresses, 10 quotes/min, participantsFor fallback.
Deploy order: migrations 20261029120000, 20261029130000, 20261030100000, 20261030110000 BEFORE the code -> server (flags off) -> ota:driver -> DRIVER_PHOTO_ENABLED (after a driver-terms line) -> STOP_FIXED_PRICE_ENABLED (after the OTA spreads).
Next: Phase 4 (webview one scroll, smaller text), Phase 5 (recording, store build). Data recovery from R2 backups of 16-23 Oct waits on Timi's --keep all / --list.

## 2026-10-29 - Driver status, Phase 1 (plan: plans/2026-10-28-driver-status-recording-stops.md)
Parts: backend, webview, rider app, driver app (bot not touched)
Commits (local, NOT pushed): backend f074bf9 on rider-app; app e0cbfe4 in Wheelersapp.
Flags, both OFF: DRIVER_STATUS_PUSHES_ENABLED, DRIVER_PAYING_STATUS_ENABLED
- S1 backend: presence error counts as away (no flag); atomic push dedupe; app:state background presence, paying/declined pushes, channelId per device. Migration 20261029100000 (NotificationDevice.androidChannelId) must run BEFORE the code (worker reads every column).
- S2 backend: "paying now": ws ride:pay_sheet, POST /ride-page/paying, Redis ride:{id}:paying (Lua open/close), 20-min spell cap, resume within cap, 2 spells per ride/driver, 20/min shared rate limit, closePayingUnlessBooking, payingRemainingMs, RIDE_RIDER_PAYING_ENDED with reasons.
- S3 rider app, S4 webview: silent signal. S5 driver app: blue card "Rider accepted - paying now" / "Starts once they pay.".
- App does not yet send app:state or androidChannel (Timi's push work).
Next: Phase 2 (fixed-price stop mid-trip; check completion charges agreedFareNgn after a route change).

<!-- Newest first. Example:
## 2026-11-02 — Scheduled rides (plan: plans/2026-11-01-scheduled-rides.md)
Parts: backend, bot, rider app
Flag: scheduled_rides — on for staff only
-->
