# Group ride, redesigned (16 Nov 2026)

Screens: https://claude.ai/artifact/2dxdDYQnYP3xWcr2JrwjSu (9 screens). Plan only, nothing built.

## What Timi decided
- Nobody switches group ride on. While a rider books a normal ride, if others are heading along the same road
  (pickups near each other OR one pickup on the other's route), we offer them a group ride. Their call: Ride together / No thanks.
- The word is "group ride", never "shared".
- The driver gets a normal request (first pickup, total price). The stops show only after accepting.
- Selfie: taken on the first group ride, then reused.
- Driver counters: allowed. Cap +25% of the total; each rider auto-accepts up to +10% on their seat; no answer on the popup = Decline.
- At most 3 people in the car (People chip counts), no pets.
- No women-only option: anyone going the same way can be grouped (17 Nov). The old genderPreference is not used.
- Wallet only (17 Nov): a group ride needs each seat paid from the rider's wallet; cash riders are not offered one.
- Waiting time (17 Nov): only the rider being waited for is asked and pays (the waiting price, rides/waiting-deal.ts),
  never the riders already in the car. Every pickup gets 5 free minutes, as a solo ride (Timi, 17 Nov). After the free minutes, if that rider has not agreed a price, the driver can tap "Continue without them":
  their seat is cancelled free and the others keep their price.

## Flow
1. Rider sets a price and the normal search starts (offers screen, "N drivers saw your price").
2. The matcher looks at open searches (REQUESTED/MATCHING) every few seconds.
3. A match: each rider gets "N riders are going your way" (screen 1, WhatsApp 9), with the road, faces,
   seat price (solo price −25%, a seat floor), extra minutes, and a 20 s timer.
4. First group ride ever: selfie (screen 2), then back to the offer.
5. Handshake (screen 3): those who say yes in 20 s form the group. One no: the rest stay grouped at the same price.
   Nobody (or only one): their own searches go on at their own price, nothing lost.
6. The group's single request goes to drivers like any request. The riders' own driver offers are withdrawn.
7. Driver offers: listed price, or a counter. Counter split by each rider's solo-fare share; within everyone's
   +10% it is taken automatically; over it, only that rider is asked (screen 6). The system picks the lowest offer all accepted.
8. Booked: one transaction books all seats and the driver. Each rider sees the stops, theirs in orange, and their own trip code (screen 5).
9. Someone leaves before pickup: the others keep the group and their price (screen 7). Last one left: a normal ride at their price.
10. Driver after accepting: the stop list, GROUP RIDE · 3 RIDERS, one code per rider (screen 8).

## Matching rule ("on your road")
- Cut each open search's route into points ~200 m apart, filed under ~700 m map cells in Redis.
- Candidates: searches sharing cells near the pickup or along the route, heading within ~40°.
- Feasible if, for every rider, time in the car ≤ solo time + max(8 min, 25% of solo). Best stop order checked exhaustively (≤ 90 orders for 3).
- Pick groups by minutes saved, then by who has waited longest. A rider is in one offer at a time (Redis hold, 45 s).

## Build (backend first)
1. backend: matcher on open searches (rewrite apps/group-ride matching from pool requests to live searches), offer/handshake
   state in Redis + Ride rows, group booking transaction, counter split and auto-accept, per-rider trip codes, reusable selfie
   (keep the last verified GroupRideFaceVerification per user), seat floor, wallet-only offers, per-pickup waiting
   (each seat its own meter and price) and Continue without them.
2. webview: offer sheet, selfie, getting-together, group set, stops on the trip screen, counter popup, someone left.
3. rider app: same screens.
4. driver app: stops after accepting, one code per rider at each pickup, Continue without them.
5. bot: the offer message with Ride together / No thanks / See the riders; counter popup as buttons.

## Still to decide
- Seat floor (25% off ₦2,600 = ₦1,950 is under today's floor).
- "Continue without them": my proposal, Timi to confirm.

## Architecture (key idea: each seat is its own Ride row)
- Search index (Redis): each open search files its route, sampled every ~200 m, under ~700 m map cells; removed when the search ends.
- Matcher (apps/group-ride, leader only, every ~5 s): candidates from shared cells, same heading, wallet, ≤ 3 people, no pets;
  cheap time estimate for every stop order, the route API only to confirm the best few; greedy groups by minutes saved.
- Offer (Redis): offer id, members, seat prices, 20 s deadline; each ride held by one offer at a time (SET NX, 45 s).
- Group (Postgres): new GroupRide row (status, driver, total, stop order); Ride gets groupRideId, seatPriceNgn, stop index.
  Each seat keeps its own trip code, wallet hold, waiting meter, receipt and cancel, so most of today's code works per seat.
- Driver: one request for the group (first pickup, total). Counter split by solo-fare share, auto-accept ≤ +10%, else ask that rider.
- Booking: one transaction with the existing driver lock: all seats DRIVER_ASSIGNED to the same driver.
- Trip: the driver's stops are the seats' pickups and drop-offs in order; Arrived/code/drop per seat.

## Progress
- Stage 1 done (7232f3b, 17 Nov): the matcher in apps/group-ride/src/live (match.ts pure, live-matcher.ts events + rounds),
  rules and seat price in packages/config/src/group-ride-live.ts, GROUP_RIDE_LIVE=off|dryrun|on. Tests: test/group-ride-live.test.js.
  Seat floor: 75% of the lowest fare (₦1,950), nearest ₦50 (Timi: "let the minimum be small").
- Stage 2 done (17 Nov): server 179638e, 2073673 (wallet covers the seat, GROUP_RIDE_LIVE_PHONES), 7dcdfa8 (selfie: 60 s
  after a yes, User.groupSelfieKey/At, POST /group-rides/selfie, /ride-page/group/selfie), a52fc0e (WhatsApp form grp:<userId>,
  flow:push:group, buttons fallback, selfie as a chat photo via a marker), cbfac51 (ride page sheet); app 3fafb47 (sheet,
  live-selfie screen). Decisions (Timi 'go', 17 Nov): offer only riders whose wallet covers the seat; a short wallet at
  booking drops that rider; faces shown only once formed; driver request waits for selfies; first offer at/under the
  total books, counters auto within +10%/seat; no driver in 2 min -> back to own searches; holds all-or-none;
  dry run ~1 week, then test phones, then everyone.
- Stage 3 done (715dc36, 17 Nov): the booking. TRIP ride owned by the system user (privyDid system:group-trips), seats
  = the riders' own rides (Ride.groupTripId/groupRole/groupStops). First price at/under the total, or a counter within
  +10% per seat, books all seats in one transaction (driver row locked, a hold per seat); no driver in 2 min -> every
  rider back to their own search. Migration 20261117120000_group_trip.
- Stage 4 done (17 Nov): the trip. Server 7b9e3c5 (snapshot `group`, seat arrive/start/end by the seat's rideId, the
  trip mirrors the first Arrived and code, group:skip = Continue without them, ride:group_update / ride:group_done,
  trip ends once), e89b7bf (driver Cancel on the trip before anyone is in = leave: each seat gets a plain driver
  cancel and searches again; the TRIP itself is never arrived/started/ended; no route changes on group rides), then
  3dce219 (GPS to each seat's rider, riderGroupView on the page and /rides/active).
  App d1ef235 (driver: app/driver/group-trip.tsx, one screen; navigation/arrived/active-trip redirect a group ride
  there), 1eb3afe (rider: the stops card on the trip). Page: #d-group card.
- Gaps fixed (17 Nov, Timi: "bad UX, fix them"): f26278d (admin counts leave TRIP rows out; migration
  20261117150000 views only), 6aa5b9d (counter over +10% asks only those riders, Yes/No 20 s, silence No, never over
  +25%; a short wallet or a rider who cancels before a driver drops only them, the rest re-form at the same seats; riders
  re-read stops when the trip moves; drivers told an unbooked trip ended), app e76df3b (counter sheet, group changes).
- Still open: the driver cannot leave once someone is in the car (drops them where they are); not tried on a phone.
- Next (was): stage 2 the offer (gateway: hold, 20 s Ride together / No thanks on the ride page, app, WhatsApp form; selfie once),
  stage 3 booking (one driver for all seats, wallet hold per seat, counters), stage 4 the trip (stops, codes, waiting, Continue without them).
- Audit round 1 (17 Nov, 6 auditors) found ~9 blockers/proven races + 25 smaller. All fixed: backend 1e962dc, app 2dbe8dd
  (atomic Lua claims + trip row lock; deadlines in Redis gt:due run by runDue every 3 s; ride-service never supersedes
  group trips nor rebuilds SEAT searches; seat cancel written at once; area-only places; askId on answers; group trips
  only to apps that send driver:online groupTrips; WhatsApp "Group ride booked" + "Ada is in. You're next.").
  Timi decisions 17 Nov: a driver under the total lowers every seat's price (never under the seat floor); fix the three
  old holes now (ride:end needs a started trip, GPS only from the ride's driver, cancel names only the ride's driver);
  "Go on without them" also after 10 agreed waiting minutes (my call, free for the rider).
- Not built (decided earlier): showing riders each other's faces once formed. The selfie copy now says only
  "Wheelers checks it's you" until it is.
- Re-check of the fixes: UX parity re-audit DONE (2 MED + LOWs fixed); the rest of the re-check done by me (Timi: no agents): 8beeab3, app a82403a. Full suites: backend only the 5 known (+1 crypto flake that passes alone), app only hydrateBidRecords.
