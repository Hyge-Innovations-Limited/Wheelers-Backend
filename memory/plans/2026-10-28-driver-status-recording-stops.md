# Plan 2026-10-28: driver pushes, "paying now" status, add-stop fixed price, driver photo, webview one scroll, trip recording

## 1. Goal
Drivers get a push for every bid/trip status (incl. a new blue "Rider accepted · paying now"), a stop added mid-trip has a fixed price both sides see at once, riders see the driver's face, the ride page scrolls as one page with smaller card text, and trips are voice-recorded for support only.

## 2. Parts touched
backend (gateway, ride-service, wallet-service check, notification-worker, db), bot (one line), webview, driver app, rider app.
Ships in 5 phases; each phase works alone. Phase 1 is a live bug, so it goes first.
Start Phase 1 only after Release A is deployed (memory: release-a-in-progress, freeze while auditing).

## 3. What exists today (read before building)
- Pushes: gateway `pushDriverIfAway` (kafka/consumer.ts ~752) skips when `registry.isUserConnected` is true, and treats a Redis error as connected (`.catch(() => true)`). notification-worker/src/expo-push.ts sends with no `channelId`, reads receipts.
- App: lib/notifications.tsx never calls `setNotificationChannelAsync`; token errors are swallowed; Android "Not now" is stored forever. Drivers are asked in app/driver/dashboard.tsx and (tabs)/home.tsx.
- New request (`RIDE_OFFER_SENT`) is pushed only when `repriced`; `RIDE_RIDER_PAYING` is socket-only, only from WhatsApp WALLET_SHORT (rides/whatsapp-ride.service.ts ~372), and has no "ended".
- Driver card: lib/bid-card-state.ts `paying` = yellow "Rider is paying…", cleared only by decline/accept. Used by app/driver/pending-bid.tsx + components/driver-request-feed.tsx. No blue in theme.
- Route change: rides/trip-route-quote.ts prices the whole rest of the trip from the car (`suggestedFareNgn`). ride-service `syncRouteStops` writes `fareEstimateNgn` only; **completion charges `agreedFareNgn` first** (trip-lifecycle.handler.ts `resolveFareNgn`), so a route change may never reach the final charge. To verify in step 7.
- `ride:route:updated` goes to the driver only if the gateway's in-memory `rideParticipants` has the ride (lost on restart). It has no fare.
- Photo: whatsapp/ride-card.ts `driverPhotoUrl()` already signs the KYC selfie for WhatsApp. `User.photoUrl` exists, nothing in the app sets it, and `updateProfile` accepts any string.
- Recording: `Ride.recordingId` column exists, unused. expo-av is in the binary (lib/sounds.ts presence-checks it). The iOS mic text says "for Live calls". UIBackgroundModes already has audio. Android has no microphone foreground service.
- Flags here are env vars in gatewayEnv (`*_ENABLED`). Switching one needs a pm2 restart, not a deploy.

## 4. Steps (one builder each, in order)

### Phase 1: driver pushes + paying status + consistent states (items 1, 2, 5, 8)
**S0 issue-hunter: why driver pushes do not arrive.** No code changes. Check these causes in order, prove the real one with a failing test, and name the builder:
(a) the socket stays "connected" while the app is in the background (the location foreground service keeps JS alive), so `pushDriverIfAway` skips and nothing shows;
(b) a Redis error counts as connected;
(c) no Android channel, so the push lands on a low-importance default channel with no heads-up;
(d) the token is never saved (swallowed error, "Not now" remembered, `projectId`);
(e) Expo receipt errors (InvalidCredentials/FCM V1) in the worker logs;
(f) events with no push at all (new request, paying).
Hand Timi read-only commands for prod: worker log grep for `push sent|push skipped|NOT delivered`, and a read-only SQL count of enabled devices per driver, written after reading the schema.
Done when: the root cause(s) are proven by a failing test or Timi's log output, and it says whether a store build is needed (for example google-services/FCM).

**S1 backend: fix the push root cause + driver push coverage.** Files: api-gateway/src/kafka/consumer.ts, websocket/registry.ts (presence), notification-worker/src/*, packages/kafka-schemas (additive), packages/db (NotificationDevice column, expand only).
- Away = no socket, OR the app reported background (new inbound ws `app:state {state:'background'|'active'}`; Redis `presence:{userId}:bg`, TTL 2 min, refreshed by the app). Old apps never send it, so behaviour stays as now.
- A Redis error now counts as away (push), not connected.
- Push table, driver side (one generation-deduped push each): new request (when away), new price, countered, declined, **paying**, booked, not chosen, search ended, rider cancelled, **stop added + new fare**, chat/call (exist).
- `channelId:'rides'` only for devices that registered with `androidChannel:'rides'` (new nullable `NotificationDevice.androidChannelId`). Old apps get no channelId, so nothing is dropped.
- Flag `DRIVER_STATUS_PUSHES_ENABLED` covers the new push types and the background presence. The root-cause fix itself is a bug fix, so it has no flag (owner to confirm).
Done when: real-entry tests replay Kafka events through `handleRideEvent` and assert PUSH_SEND for an away or backgrounded driver and none for an active one; the worker sets channelId only when the device declared it; a Redis error means a push is sent.

**S2 backend: "paying now" contract.** Files: websocket/handlers/ride.handler.ts, http/ride-page.route.ts, rides/whatsapp-ride.service.ts, kafka/consumer.ts, the driver bids route, kafka-schemas.
- In: ws `ride:pay_sheet {rideId, driverId, open:boolean}` (app); POST `/ride-page/paying {offerKey, open}` (webview). WALLET_SHORT (WhatsApp/webview add money) counts as open.
- State: Redis `ride:{rideId}:paying = {driverUserId, since}`, TTL 10 min, one driver per ride. Opening for driver B ends it for A.
- Out: existing `ride:rider_paying` + `payingUntil`. New `ride:rider_paying_ended {rideId, reason}` on close, decline, another driver chosen, cancel, search end or TTL. Booked still ends it through `ride:offer_accepted`. GET driver bids adds `payingSince`/`payingUntil` (additive) so a reconnect restores the card.
- Push "Rider accepted · paying now" if the driver is away.
- Check that the rider owns the ride and the offer is live; rate-limit 10/min per rider; idempotent (same open twice = one event).
- Flag `DRIVER_PAYING_STATUS_ENABLED`. Off means today's behaviour exactly.
Done when: tests through the ws handler and the HTTP route cover open→ended, A→B switch, TTL expiry, a stranger's rideId refused, and flag off sends nothing new.

**S3 rider-app.** Files: components/rider/pay-sheet.tsx, lib/ride-pay.ts, lib/ride-session.tsx. Send `ride:pay_sheet` open when the sheet (or the add-money path) shows and close on Back/dismiss. An older server ignores it ("Unknown event type": stay silent). OTA.
Done when: the ride-pay tests show one open per sheet and one close on every exit path (Back, Keep looking, booked).

**S4 webview.** Files: widget/ride/ride.js. Call `/ride-page/paying` around the pay sheet (ride.js ~2600) and the top-up path; fire and forget, with no UI change.
Done when: a test or harness shows open/close posted once per sheet.

**S5 driver-app: blue state + push handling.** Files: lib/bid-card-state.ts, lib/driver-session-reducer.ts, lib/driver-session.tsx, app/driver/pending-bid.tsx, components/driver-request-feed.tsx, lib/notifications.tsx, theme.ts (add a `blue` token).
- `paying` becomes blue "Rider accepted · paying now". Yellow stays for any remaining waiting use, green booked, red declined.
- `ride:rider_paying_ended` returns the card to waiting. Rehydrate from `payingSince`, and expire locally at `payingUntil`.
- Create Android channel `rides` (high importance, sound) before asking for permission, and register the token with `androidChannel`.
- Send `app:state` on AppState change.
- Tapping a push opens the right screen for the new types.
- Apply the S0 fix on the app side.
- Presence-check every native call.
Done when: a transition matrix test covers waiting/countered→paying→{accepted, waiting(ended), declined, lost, expired, cancelled}; the feed and the bid screen show the same stage for every state; and native-modules-old-build.test passes. OTA, unless S0 says a store build is needed.

### Phase 2: add a stop at a fixed price (item 4)
**S6 backend.** Files: rides/trip-route-quote.ts, websocket/handlers/ride.handler.ts, http/ride-page.route.ts, kafka/consumer.ts, ride-service trip-lifecycle.handler.ts, packages/db rider.client.ts (+ an expand-only column if needed).
- Formula: `newFare = round(agreedFare × kmDriven ÷ plannedKm) + suggestedFare(car now → new stop(s) → destination)`.
- kmDriven = GpsLog sum for the ride (indexed rideId+timestamp).
- plannedKm = the planned km of the route the current agreed fare was set for. Builder first proves whether `Ride.distanceKm` holds the planned value during the trip; if not, add a nullable `Ride.plannedDistanceKm` (expand only).
- After a change: agreedFare := newFare, plannedKm := kmDriven + restKm.
- Make sure completion charges and pays out the new fare (set `agreedFareNgn`, or prove why that is not needed).
- `ride:route:updated` to the driver adds `fareNgn` + `change:'stop_added'`, finds the driver from the DB rather than memory, and pushes if the driver is away.
- Flag `STOP_FIXED_PRICE_ENABLED`. Off means the current quote.
Done when: unit tests cover the formula, its edge cases (Q1–Q3), plannedKm 0/missing (falls back to the current quote) and no GPS (kmDriven 0); a real-entry test does quote → update with acceptedFareNgn → RIDE_ROUTE_UPDATED → wallet hold → completion, and asserts the rider was charged and the driver paid the new fare.

**S7 driver-app.** Files: lib/driver-session-reducer.ts, the trip screens (app/driver/active-trip.tsx, navigation.tsx), lib/sounds.ts. Show the new stop and the new fare at once, play the request sound once, and handle the push tap. OTA.
Done when: a reducer test shows `ride:route:updated` with fareNgn updates the stop list and the fare, and older payloads without a fare still work.

(The rider app and the webview already ask "new fare / ₦X more held" before money moves. No change is planned; the ux agent checks wording. If they need changes, rider-app/webview steps get added.)

### Phase 3: driver photo (item 7)
**S8 backend.** New file api-gateway/src/drivers/driver-photo.ts, plus the payload builders in consumer.ts, the rides active route and ride-page.route.ts.
- Order: `User.photoUrl` only if it is our own R2 key (see Q5), else the KYC selfie, else null.
- Signed GET, 1 h; the signed URL is cached in Redis `driver:{id}:photo` for 50 min so clients get a stable URL.
- Additive `driverPhotoUrl` and `driverPhotoKey` (stable cache key = driverId + key version) on the rider's offers, counter offer, matched, `/rides/active` and ride-page state.
- Flag `DRIVER_PHOTO_ENABLED`.
Done when: tests cover selfie, none, storage off (null) and the cache hit, never return a raw key or public URL, and one search with 5 offers costs at most 5 signs.

**S9 rider-app.** components/rider/kit.tsx RAvatar (+ offer-card, trip screen, call-screen): expo-image with `cacheKey=driverPhotoKey`, initials while loading or on error. OTA.
**S10 webview.** ride.js/ride.css avatar `<img>` with `referrerpolicy=no-referrer`, `onerror` falls back to initials.
Done when (both): tests or snapshots cover photo, no photo and a broken URL.

### Phase 4: webview one scroll, smaller card text (item 6)
**S11 webview.** Files: widget/ride/ride.css, ride.html, ride.js (and widget/shared/wheelers.css only if needed).
- Remove inner vertical scroll areas (`.home-body` overflow-y and `body.on-home` overflow hidden, and any others), so the document is the only vertical scroller. Horizontal chip rows and the map stay.
- An open bottom sheet scrolls and the page behind it is locked (Q8).
- Card and box text matches the rider app's sizes (taken from components/rider/kit.tsx, not hand-picked).
- No flag (visual only; owner to OK this exception to rule 6).
Done when: on every screen (home, set price, offers, pay, trip, schedule) only one vertical area moves, checked at 360px and 414px, and the ux parity check against the app passes.

### Phase 5: trip voice recording (item 3), STORE BUILD
**S12 backend.** Files: packages/db (new table `TripRecording`: id, rideId, driverId, segmentIndex, objectKey, bytes, durationSec, uploadedAt, createdAt, deletedAt; indexes on (rideId) and (createdAt); expand only), new storage/trip-recording-storage.ts, a new driver route, http/admin-trip.route.ts, the ws handler, and a retention job.
- `POST /drivers/me/trip-recordings/upload-url {rideId, segmentIndex, bytes}` returns a signed PUT URL (15 min). Only the ride's driver; ride IN_PROGRESS or ended under 30 days ago; at most 20 MB per segment and 40 segments per ride.
- `POST .../complete {rideId, segmentIndex}` HEADs the object, then writes the row. Idempotent per (rideId, segmentIndex).
- ws `ride:recording:started {rideId}` (driver) sets `Ride.recordingId`, sends the rider `ride:recording`, adds `recording:true` to `/rides/active` and ride-page state, and publishes an event for the WhatsApp line.
- `GET /admin/rides/:id/recordings`: SUPPORT/OWNER roles only. Returns 5-min signed GETs and writes an admin activity log entry per listen.
- Nightly sweep deletes objects and rows older than 30 days, plus an R2 lifecycle rule on the bucket (Timi sets it).
- Separate bucket `TRIP_RECORDING_R2_BUCKET`.
- Flags `TRIP_RECORDING_ENABLED` + `TRIP_RECORDING_DRIVER_IDS` (allowlist). The driver profile gets `recordTrips:boolean`.
Done when: route tests cover the wrong driver (403), an old ride, oversize, a repeated complete, a non-support admin (403), the sweep deleting only items over 30 days, and flag off returning `recordTrips:false`.

**S13 whatsapp-bot.** One short line, "This ride is being recorded.", sent once per ride when the event arrives (deduped). Files: whatsapp/ notifier + test.

**S14 webview + S15 rider-app.** A small "This ride is being recorded" line on the trip screen when `recording` is true. Old servers send nothing, so nothing is shown. Each with a render test.

**S16 driver-app (store build).** Files: new lib/trip-recorder.ts, lib/recording-uploads.ts, app/driver/(tabs)/settings.tsx (a "Record trips" switch, default on, stored locally), the permission sequence in app/driver/dashboard.tsx (mic asked after location and notifications, with a disclosure, as one sequence), app.json (mic text mentions trip recording; Android RECORD_AUDIO + FOREGROUND_SERVICE_MICROPHONE + a microphone FGS type), and the trip screen line.
- Start when the trip starts, only if the server says `recordTrips` AND the switch is on AND mic access is granted AND the native module is present. Then send `ride:recording:started`. Stop on end/cancel.
- 5-min AAC mono 32 kbps segments (about 14 MB/h).
- A persistent upload queue with backoff (1 min → 1 h), any network (Q7). The local file is deleted after `complete`, and anything local over 30 days old is deleted.
- Recorder library: spike first. expo-av is in the binary but deprecated, and it cannot record in the background on Android 14+ without a microphone FGS; expo-audio is the likely choice. Either way a store build is needed. The JS must presence-check the module so OTA JS on old binaries does nothing (memory: ota-native-module-crash).
Done when: native-modules-old-build.test covers the recorder absent (no crash, no announcement); queue tests cover retry, restart resume and 30-day cleanup; on a real Android 14 device and iPhone, a 20-min trip with the app in the background (Google Maps in front) uploads every segment.

## 5. API contract (all additive; old apps keep working)
- New ws in: `app:state`, `ride:pay_sheet`, `ride:recording:started`. An old server answers "Unknown event type", which clients ignore.
- New ws out: `ride:rider_paying_ended`, `ride:recording`. Old apps ignore unknown events. Old driver apps keep the yellow card until decline or booking, as today.
- New fields: `payingUntil`, `payingSince`; `fareNgn`/`change` on `ride:route:updated`; `driverPhotoUrl`/`driverPhotoKey`; `recording`; `recordTrips`; device `androidChannel`.
- New HTTP: `/ride-page/paying`, `/drivers/me/trip-recordings/{upload-url,complete}`, `/admin/rides/:id/recordings`.
- Changed behaviour: the route quote price (flagged).

## 6. Data changes (expand only, nothing dropped)
`NotificationDevice.androidChannelId String?`; `TripRecording` table; maybe `Ride.plannedDistanceKm Float?` (S6 decides). Migrations are additive nullable columns or a new table, so no long locks. Never run against a real DB as the shadow (memory).

## 7. Scale check
- Stateless servers: yes. Paying, presence and photo cache live in Redis. `rideParticipants` memory is fixed in S6 (the DB fallback).
- Bot state shared: yes (unchanged).
- Slow work on a queue: yes. Pushes go through Kafka to the worker; uploads go straight from the phone to R2, never through the gateway.
- Two at once: paying is one key per ride (last open wins, the earlier driver is told it ended). Route update keeps the acceptedFareNgn check. Recording complete is idempotent per segment.
- Idempotency: pushes deduped by generation; the S2 open is deduped.
- Duplicate webhooks: unchanged.
- Geo, location, matching: unchanged. kmDriven is read from GpsLog only per quote.
- Index on new queries: yes (GpsLog rideId+timestamp; TripRecording rideId and createdAt). EXPLAIN in S6/S12: not sure, so it is in Risks.
- N+1 and pagination: the admin recordings list is per ride, at most 40 rows.
- Migrations: yes, expand only.
- Replica: no heavy reports.
- Outside services: Expo push already has receipts but no retry/backoff on a send failure (not sure, so in Risks). R2 presign is local; uploads retry in the app. Google route plan per quote: same count as today.
- Rate limits: S2 per rider; upload-url per driver (S12). Bot unchanged.
- Cost per ride: about 1 push per status; recording around 7 MB per 30-min trip on R2 (no egress fee) plus the driver's mobile data (Q7).
- Flag off without deploy: env + pm2 restart (no code deploy).
- Old apps: yes (section 5). Rollback tested on staging: to do per phase.
- Watching: worker logs exist. Add counters and logs for paying events, pushes skipped/sent by reason, upload failures and sweep deletions. No alerting yet: not sure, so in Risks.
- Load test: target load is NOT in ARCHITECTURE.md, so BLOCKED (Q10).

## 8. Rollout and rollback
- Each flag ships off. Turn it on for Timi's own driver/rider accounts first (allowlist env where possible), then all.
- Order: backend deploy (flags off) → OTA (driver global command per memory) → flag on.
- Phase 5 waits for store approval of the new binary, and the flag stays off until most drivers have it.
- Rollback: set the flag to false + pm2 restart. Code: revert the phase's commits; the additive columns/table stay (contract later).
- R2: delete the recordings bucket only if asked.
- App: re-publish the previous OTA (with --clear-cache per memory).

## 9. Risks
- The push root cause may be outside code (FCM V1 key in Expo, google-services.json), which means a credentials fix or store build, not a code change.
- Background presence: an app killed without sending "background" falls back to socket presence, which is today's behaviour.
- Fare edge cases (Q1–Q3) could undercharge, or overcharge on traffic detours.
- Completion may have been charging the OLD agreed fare after route changes (live bug candidate; S6 proves it).
- Showing the KYC selfie to riders is a new purpose for verification data (NDPA purpose limitation) and needs a privacy notice line.
- Recording: legal basis and consent, wording, rider objection, the driver's data cost, iOS/Android killing background recording, and battery drain. It needs a store build and App Review (mic purpose text).
- No metrics or alerts and no load test exist (scale "not sure" lines).

## 10. BLOCKED questions for Timi
Q1 Driven km can exceed planned km (detours, traffic). Cap the ratio at 1? (Proposal: yes.)
Q2 Adding a stop can come out below the current fare (our suggested price < the bid). Floor at the current fare? (Proposal: yes for adding, no floor for removing.)
Q3 Does the formula apply to every in-trip route change (remove a stop, new destination) or only to adding stops? And before the trip starts (kmDriven = 0 means the bid fare is replaced by our suggested price)?
Q4 After a stop is added, should the driver be able to refuse it? (Plan: no; the driver just sees it.)
Q5 There is no driver profile-photo upload today, and `User.photoUrl` is free text from the client. Ignore it unless it is our own R2 key? (Proposal: yes.)
Q6 Recording: the exact rider and driver notice wording, a privacy-policy line, and whether a rider can object or opt out. Legal sign-off on lawful basis (NDPA 2023). Who counts as "support" (SUPPORT role + OWNER?), and which admin page plays the audio (the admin UI is not in this repo).
Q7 Upload recordings over mobile data, or Wi-Fi only (with a 30-day limit)?
Q8 Webview: an open bottom sheet scrolling on its own with the page locked behind it is the one exception. OK?
Q9 Drivers on old app versions get no recording, and their trips are not recorded. OK, or should drivers be made to update?
Q10 ARCHITECTURE.md has no target load: peak riders online, drivers online, rides per hour, WhatsApp messages per minute.
Q11 Owner OK for no flag on the S1 bug fix and on S11 (visual only)?

## 11. Timi's answers (28 Oct 2026)
- Q1 + Q2: exact formula only. No cap on the driven-km ratio, no floor at the current fare.
- Q4: the driver cannot refuse a stop. The new stop and fare just show in the driver app.
- Q6 (part): riders cannot opt out. They are told "This ride is being recorded".
- Q7: upload over mobile data, small compressed files, right after the trip.
- Stop price (his words): "if we have used 5km of a 10km start from remaining 5km + prev place you were going before". Driver status colour: blue. Photo: profile photo, else KYC selfie, else initials. Microphone asked at the start with the other permissions, plus a Settings switch to turn recording off.
- Q3: the formula applies to every route change during the trip (add or remove a stop, new destination). Before pickup, today's quote/accept flow stays.
- Q9: old driver apps keep working and are not recorded. Riders on those trips are not told "being recorded".
- Recording switch: a driver can turn it off in Settings. Off means not recorded, and the rider is not told.
- Q11: no flag for the S1 push bug fix or for S11 (webview one scroll/text). Every other step has a flag, off by default.
- Defaults taken (Timi can override): Q5 ignore User.photoUrl unless it is our own R2 key; Q8 an open bottom sheet scrolls on its own with the page locked; Q6 support = SUPPORT + OWNER roles, playback via an admin API (signed link), notice "This ride is being recorded"; Q10 no load target yet, so the scale check uses today's numbers.

## 12. Added 29 Oct 2026 (Timi): mid-trip stop when the wallet is short
- If a rider accepts a higher route price mid-trip (wallet rides) and the wallet can't cover the new hold, the rider sees the add-money screen (as on the pay sheet: account number, "Add ₦X"). This applies in the app and the webview.
- The stop or route change goes to the driver ONLY after the money lands. Backing out leaves the trip as it was. The route is never applied unfunded.
- Steps: S6b backend (route update refuses with a WALLET_SHORT-style answer and the amount needed; keeps the pending change; applies it when the deposit covers it, or the rider retries); S6c rider-app; S6d webview. Then reviewer, ux, adversary and regression. Cash rides are unchanged.
- 29 Oct (Timi): a route change is priced like a new ride at that point, by our maths. BEFORE pickup: newFare = our calculated price for the new route (pickup → stops → destination), as if booked fresh. DURING the trip: round(agreedFare × kmDriven ÷ plannedKm) + our calculated price (car now → stops → destination). Exact formula: no floor, no cap. S6a (settle at the accepted fare) ships TOGETHER with this formula and the wallet-short add-money flow, behind STOP_FIXED_PRICE_ENABLED. The reviewer showed that settling at the raw quote alone would under-charge (the quote only covers the rest of the trip).
- 29 Oct (Timi), after the adversary pass: a route change NEVER changes the bargain. The rest of the trip is priced at the ride's own negotiated rate: our price for the route × (agreed fare ÷ our suggested fare at booking). A driver's counter survives any route change. Old apps (no price sent) with the flag on: the route changes, and the fare and hold stay as agreed.
- The adversary found a LIVE hole: ride:route:update with no price has no ownership check and lowers the hold. It is being fixed as a separate hotfix from the production HEAD (worktree), shipped before Phase 2.
- 30 Oct (orchestrator, after the adversary re-attack): the bargain rate is stored once at match (Ride.bargainRate). With the flag on, old apps may shorten a route or remove a stop for free; adding distance needs the updated app ("Update the app to add stops."). Drivers can't change the route (the driver app never did). Unflagged safety fixes accepted: max 5 stops, addresses of at most 200 characters, a route-update rate limit, the participantsFor driver fallback, and the 409 for a non-running trip. Stale re-price tolerance: max(₦50, 2%) proceeds at the accepted price.
