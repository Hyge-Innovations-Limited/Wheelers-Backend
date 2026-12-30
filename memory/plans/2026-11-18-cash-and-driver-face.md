# Pay with cash + driver face check at booking (plan, 18 Nov 2026, no code yet)

Asked by Timi (from Ikeoluwa): riders can pay with cash; after the price is agreed, the driver scans their face and a
face that does not match cancels the ride.

## Pay with cash
Exists already: the server takes paymentMethod CASH (app-accept.ts: no wallet hold), the driver payout shows
"Collect in cash", fees know cash. Missing: a rider can never choose it (app, ride page and chat all send wallet).

Flow: after negotiating, on the accept step the rider picks **Wallet** or **Cash** (wallet stays the default).
- App: the accept sheet in matching.tsx; page: the offer sheet; WhatsApp: the accept buttons / offers form.
- Server: accept carries the method; CASH skips the hold and the "add money" path; driver is told "Cash" on the
  booked card and on the trip screen; payout already says "Collect in cash".
- Money: the rider pays the driver the whole fare in cash; Wheelers' booking fee + commission is taken from the
  driver's wallet at completion (the "cash booking fee owed" line in the Studio mock-up).
- Not for group rides (wallet only, decided 16 Nov).

Decided (Timi, 18 Nov): cash is open to every rider. The driver's wallet goes negative by Wheelers' fees on cash
trips, and a driver who owes has to deposit to clear it.
- At completion of a cash trip: Wheelers' share (booking fee + commission + VAT + levy, as on the payout sheet) is
  taken from the driver's wallet, even below zero; the payout sheet says "₦X owed to Wheelers".
- Owing past the limit: the driver gets no new requests and sees "Deposit ₦X to keep driving" (the existing driver
  deposit, a virtual account); the deposit clears what is owed first, the rest is theirs.
- Withdrawals: only what is above zero (a driver who owes cannot withdraw).

Decided (Timi, 18 Nov, second pass):
- Limit: owing up to ₦1,000 is allowed. Once a driver owes more than ₦1,000 they get no new requests until they
  deposit. A trip in progress always finishes (one cash trip can take them past ₦1,000; they deposit after it).
- Wallet trips pay off what is owed first (the driver's earnings land in the same wallet).
- Drivers do NOT see "Cash" before they bid. They see it only once booked ("Collect ₦X in cash"), so they know to
  collect.
- Same model as Uber's cash service fees and fleet tools like Onde (negative balance = fees owed from cash trips,
  blocked from new jobs). Could not confirm inDrive's exact rule; its help only says the balance covers service fees.

Risk to watch: a driver who does not want cash learns it only after booking and may cancel. Track cancels on cash
rides; if high, show "Cash" before the bid later.

## Cash: build plan (Timi said plan and code, 18 Nov)
Found while reading the code:
- The database refuses any wallet below zero (Wallet_balance_not_negative, Oct 5) except Wheelers' own. Every debit
  already checks the balance first (takeFromBalance), so withdrawals and holds refuse on a negative wallet by themselves.
- A group TRIP row is paymentMethod CASH (so wallet-service skips it). The cash fee must never touch it: only a ride with
  no group role is charged.
- Deposits and wallet-trip payouts add to the balance, so they clear what is owed first with no new code.

Steps (server before the apps; the apps show Cash only when the server says cashRides: true, so an OTA first is safe):
1. config: CASH_OWED_LIMIT_NGN = 1000; CASH_RIDES_ENABLED env (on unless 'false').
2. db: Wallet.mayOwe (false); the check becomes balance >= 0 OR Wheelers OR mayOwe; TransactionType CASH_RIDE_FEE.
   walletClient.takeCashRideFees(rideId): the ride must be COMPLETED, CASH, no group role; driver from the ride row;
   Wheelers' share by the ride's pricing version; driver DEBIT CASH_RIDE_FEE (unique per ride = once), Wheelers CREDIT
   PLATFORM_FEE kind cash_ride_fee, the ride's fee columns, driver earnings stat. Sets mayOwe.
3. wallet-service: RIDE_COMPLETED on a CASH ride -> takeCashRideFees.
4. Requests: findNearby / findFinishingNearby leave out drivers owing more than ₦1,000; driver:accept refuses them
   ("You owe Wheelers ₦X. Deposit ₦Y to keep driving.").
5. GET /wallet/overview: owedNgn, owedLimitNgn, depositToDriveNgn (when past the limit), cashRides.
6. Accept: confirmRideWithOffer and the app accept take CASH (no wallet check, no hold); refused when cash is off or a
   group seat. Page: a Cash option on the pay sheet and "Pay cash instead" on the add step; trip says "Pay ₦X in cash".
   Chat: "Or reply *cash*" on the add-money message; typed cash books with cash; the confirmation says cash.
7. Driver app: booked card / trip "Cash"; payout "Collect in cash ₦fare" + "Owed to Wheelers ₦fees"; wallet "You owe
   Wheelers ₦X"; home banner when past the limit ("Deposit ₦Y to keep driving" -> wallet).
8. Rider app: pay sheet "Pay cash instead" (pay and add steps) when cashRides; accept sends cash; trip shows Cash.
9. Tests for each server step, app tests for the pure helpers; tsc both repos; full suites.

## Cash: built (18 Nov, not deployed, not phone-tested)
Backend: config cash.ts (limit ₦1,000, CASH_RIDES_ENABLED); migration 20261118120000_cash_rides (Wallet.mayOwe, the
check allows a negative only with mayOwe, TransactionType CASH_RIDE_FEE); walletClient.takeCashRideFees; wallet-service
takes it on RIDE_COMPLETED CASH; findNearby / findFinishingNearby leave out drivers owing > ₦1,000; driver:accept
refuses them (rides/cash-owed.ts); /wallet/overview cashRides, owedNgn, owedLimitNgn, driverPaused, depositToDriveNgn;
accept with CASH in the app, the page (pay sheet Cash option, Pay cash instead on the add step) and the chat (reply
*cash*); a wallet hold left on the ride is let go when cash is picked; waiting on a cash ride: the driver is still
asked at the start as before (decided earlier), the rider is told to pay it in cash with the fare and the driver's
payout counts it as cash; receipts and cards say cash; admin reconcile checks cash fees on their own.
Apps: pay sheet Pay cash instead (only when cashRides); trip, driver found and rating say cash; driver cards Cash,
payout Collect in cash (fare + waiting) and Owed to Wheelers; wallet You owe Wheelers; home banner Deposit ₦X to keep
driving.
Tests: test/cash-rides.test.js (14), page tests in ride-page-paying-signal.test.js (3), trip-route-fare cash test now
expects the driver to owe the fees; app __tests__/cash.test.mjs, driver-session paysCash.
Open: drivers do not see Cash before bidding (decided); cash cancels to watch. No promo/no-show fee for cash (none exist).

Deploy (with the group ride, same order: OTA first, then the server; cash itself is safe either way):
1. App: `npm run ota:driver` (in Wheelersapp)
2. Server: `git pull`, `npm run db:generate`, `npm run db:migrate:deploy`, `npm run build`, `npm run pm2:restart`
Kill switch: `CASH_RIDES_ENABLED=false` in .env, then `npm run pm2:restart` (new cash bookings stop; booked ones settle).

## Driver face check at booking
Exists: driver KYC liveness at onboarding (blinks / head turns, kyc.route.ts), a stored KYC selfie, Prembly face match
against the licence photo (driver-checks.ts), the front-camera selfie screen pattern (live-selfie).

Flow: the ride is booked -> the driver's app opens a camera screen ("Scan your face to start") -> a live photo
(camera only, never the gallery, a quick blink/turn) -> compared with the driver's KYC selfie on the server.
- Match: the trip goes on; the rider sees "Driver face checked".
- No match: the ride is cancelled for the rider (money back, their search goes on with other drivers), the driver is
  flagged for the ops team; 3 fails in a day pauses the driver.
- No scan within 2 minutes: the same as no match.
- Provider down: decide fail open (ride goes on, logged) or fail closed.
- Old driver apps without the screen: only sent requests once they have it (like the group trip flag), or a forced
  update.

Decisions for Timi:
1. Every ride, or once per shift (cost and driver friction)?
2. Which matcher: AWS Rekognition CompareFaces (we are on AWS, about $1 per 1,000 checks) or Prembly face match (paid
   per lookup, slower)?
3. No match: cancel and search again for the rider (recommended), or cancel the ride outright?
4. Provider down: let the ride go on, or block it?


## Face check, replanned (Timi, 18 Nov: a free face library we run ourselves, not AWS or Prembly)
Library: @vladmandic/face-api (MIT; maintained face-api.js) in Node with @tensorflow/tfjs-node, on our own server.
Models (MIT, ~10 MB, shipped with the code): face detector (SSD MobileNet), 68 landmarks, face recognition (a 128-number
"descriptor" per face). Two photos are the same person when their descriptors are close (distance under ~0.5; the
exact line set by testing our own drivers' photos). About 0.2-0.5 s per check on CPU; no per-check cost.
Not InsightFace / ArcFace: their trained models are for non-commercial use only.

1. Once per driver: the KYC selfie (already in R2) -> its descriptor, kept (new table DriverFaceTemplate: driver, 128
   numbers, which photo). A selfie with no clear face, or two faces: ops is told; that driver is asked for a new selfie.
2. The check: the driver app's camera only (never the gallery), 3 frames a second apart, with one random instruction
   ("turn your head left" / "blink"). The server checks: one face in each frame, the same person in all three, the
   instruction happened (landmarks move: head turned, eyes closed in one frame), and the face matches the template.
   That stops a held-up photo; a replayed video of the driver is not fully stopped (no free library does that well).
3. Answer in about 2 s: match -> goes on; no match -> as decided below; an unclear photo -> try again (3 tries).
4. The frames: kept 30 days in R2 for disputes, then deleted (or not kept at all: decide).

Server: CPU only; one check at a time per gateway process (a small queue), so a burst of drivers never slows rides.

Still to decide:
1. When: once per shift, when the driver goes online (recommended), or before every ride?
2. No match: cancel and find the rider another driver (recommended), or cancel the ride? 3 fails in a day pauses the driver?
3. Check broken (models failed to load, server busy): let the driver go on and log it (recommended), or block?
4. Keep the frames 30 days (recommended, for disputes), or delete at once?
