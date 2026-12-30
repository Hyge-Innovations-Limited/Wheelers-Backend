# Decisions

APPEND ONLY. Never edit an old entry. A reversal is a new entry that says "replaces decision #N".
Written by the Memory agent and the Planner.

## #1 - 2026-10-29
Decision: Timi handles ALL notification/push work himself: Firebase google-services.json, FCM V1 key, Android channel creation, token registration, app:state sender, androidChannel allow-list (adversary L4).
Why: stated by Timi at end of Phase 1; the app does not yet send app:state or androidChannel.
Plan: plans/2026-10-28-driver-status-recording-stops.md

## #2 - 2026-10-29
Decision: Webview tests may live in test/. notification-worker is owned by the backend builder.
Why: stated at end of Phase 1.
Plan: plans/2026-10-28-driver-status-recording-stops.md

## #3 - 2026-10-30
Decision: A route change never changes the bargain (Ride.bargainRate is fixed at match). Old apps keep the old fare and may shorten but not add stops. Drivers never tap Accept on a stop.
Why: stated by Timi; protects agreed fare and old app versions.
Plan: plans/2026-10-28-driver-status-recording-stops.md

## #4 - 2026-10-30
Decision: Driver photo, rating and rides completed show on offers and after booking, with a 25-faces/day/rider cap. No fabricated traction data.
Why: stated by Timi (Phase 3).
Plan: plans/2026-10-28-driver-status-recording-stops.md

## #5 - 2026-10-30
Decision: Unflagged safety fixes approved by the Orchestrator: max 5 stops, 200-character addresses, 10 quotes a minute, participantsFor fallback. Notifications/push remain Timi's own work (see #1).
Why: pure hardening; no behaviour users rely on.
Plan: plans/2026-10-28-driver-status-recording-stops.md

## #6 - 2026-12-11
Decision: Arrival geo-check is warning only and never blocks; no driver-far alert; geo admin routes are not behind the user-details switch; spot names stay OFF (own) at deploy.
Why: stated by Timi.
Plan: plans/2026-12-11-arrival-geo-check.md

## #7 - 2026-12-11
Decision: Admin phone app gets Face ID lock; no Notifications card on the web (app only); "do all A-E" of the admin app plan.
Why: stated by Timi.
Plan: plans/2026-12-11-admin-mobile-app.md

## #8 - 2026-12-11
Decision: The driver-socket identity fix (e008783) is its own commit so Timi can leave it out. The older holes the adversary found (feedback:submit, ride:start/end, ride:cancel, sign-out sockets) stay unfixed until Timi approves.
Why: reported by the Orchestrator; nothing is approved yet.
Plan: none

## #9 - 2026-12-11
Decision: Stop further hardening ("what we have is good now"). Commit I was reverted and saved as a scratch patch. The global body-limit plan is explained to Timi, not approved. The holes in #8 were fixed in commits A to E (0116b01, 8729f5f, a9484ca, 57627ef, ea94fa2 and others) after Timi said "Go ahead, do all A-E, spot names off". F, G and H were done under his standing goal ("do the needy, no regressions"). On 11 Dec he said to stop further hardening.
Why: stated by Timi.
Plan: none

## #10 - 2026-12-11
Decision: Waiting time stays and the timer is kept, but riders do not pay for it. Comment out the money part (deal sheet, accept/counter, charge, unpaid sheet) in server, bot, webview and app. Replaces the waiting-price part of the 16 Nov waiting-price work.
Why: Timi confirmed what he wants on 11 Dec. The plan is not yet approved and nothing is built.
Update 2026-12-11: Timi said "go, use your picks"; built behind a server switch WAITING_PRICE (off by default) with the UI commented out; agreed-but-not-started goes free; an already-held fee is paid to the driver. Not pushed.
Plan: plans/2026-12-11-waiting-free.md

<!-- Example:
## #1 — 2026-11-01
Decision: Driver locations go to Redis GEO, not the main database.
Why: location pings are frequent; the main database would slow down at peak.
Plan: plans/2026-11-01-live-tracking.md
-->
