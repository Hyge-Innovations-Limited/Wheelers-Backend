# Driver location check at "I've arrived" and "Start trip" (geo-pinning), from Timi's CEO, 11 Dec 2026

Ask: when a driver taps "I've arrived", or "Start trip", check the driver's real location (the phone's GPS,
Google's on Android) against the pickup. If they are not there, the driver app tells them they have not
arrived, and the check is recorded for the admin to see. Driver side only: the rider is not asked anything.
Plan only; no code until Timi says go.

Replanned 11 Dec on Timi's answers:
- The pin is the driver's own location; no rider confirmation.
- Start trip is checked too.
- No Telegram or email flags; the admin sees it in the dashboard.

## Today (read from the code)
- `ride:arrived` (apps/api-gateway/src/websocket/handlers/ride.handler.ts ~1099) checks ownership and the
  face check. It checks **no location**: the app sends only `{ rideId }`
  (Wheelersapp lib/driver-session.tsx:949). The rider is told "your driver is outside" at once.
- `arrivedAt` starts the waiting-fee clock (rides/waiting-deal.ts) and the cash no-show timer
  (rides/cash-no-show.ts). So an early "arrived" can earn waiting fees or a no-show the rider never owed.
- Where the driver's location comes from:
  - expo-location: High while driving, Highest for a one-off fix
  - on Android that is Google's Fused Location, the blue dot's source
  - on iPhone it is Apple's: no app can use Google's there, Google Maps included
- The trip stream already sends position + `accuracyM` (driver.handler.ts).

## How it works (driver side)
1. **The driver taps "I've arrived"** (or "Start trip").
   - The app takes a fresh fix at the highest accuracy (up to 8 s; else its last fix if under 15 s old).
   - It sends `{ rideId, lat, lng, accuracyM, fixAt, mocked }`.
   - `mocked` is Android's fake-GPS flag.
2. **The server checks** the distance from that fix to the pickup, and against the driver's last trip
   position (the two together are the "two factors").
   - **Within 200 m** (`ARRIVE_RADIUS_M`, plus the fix's accuracy, up to 100 m more): arrived, or started,
     as today.
   - **Too far:** refused. The rider is not told anything.
     - The driver app shows: "You're 1.2 km from the pickup. Tap again when you're there."
     - The map shows the pickup with a ring for "there".
   - **Fake GPS on**, or the fix is over 1 km from the trip stream: refused, and marked as such.
3. **Every check is recorded** (`GeoCheck`: ride, driver, kind arrive/start, distance, accuracy, mocked,
   result). The admin sees it in the dashboard:
   - Ride detail: the driver's dot, the pickup and the distance for each tap
   - Driver page: refusals and fake-GPS count
   - No alerts sent anywhere.

## Safety / no regressions
- Switch `GEO_CHECK=off|shadow|on`, like FACE_CHECK.
  - **shadow first (1–2 weeks):** check and record every tap, block nothing.
  - Then Timi gets the real Lagos numbers:
    - how far honest arrivals are
    - how many would have been refused
    - how often a pickup pin is wrong
  - Then the radius is set from the data. Then `on`.
- **Old driver apps** (no location sent): never blocked. Recorded as "no location", so we see how many
  are left before `on`.
- **No permission or no fix in 8 s:** recorded. Blocked only in `on`, and only if shadow shows it is safe.
- **Group trips:** the same check per seat pickup.
- Rider messages, pushes, the waiting deal and the no-show: unchanged when the check passes.

## Steps (builder → reviewer → ux → adversary + regression → memory, each)
1. **Backend** (backend builder):
   - the GeoCheck table (one migration)
   - the check inside `ride:arrived` and the start-trip handler, behind GEO_CHECK
   - the admin read routes
   - tests from the real entry point: inside, too far, fake GPS, stream mismatch, old app, no fix, group
     seat, start trip, switch off/shadow/on
2. **Driver app** (driver-app builder):
   - a fresh fix at "I've arrived" and "Start trip", sending the fields
   - the refusal line and the ring
   - OTA (`ota:driver`) after the server is live
3. **Website admin** (website builder): ride detail (dot, pickup, distance per tap), driver page counts.
4. **Shadow 1–2 weeks** → numbers to Timi → radius → `on`.

## Open (Timi)
1. Start shadow at 200 m?
2. In shadow, a pickup pin that is simply wrong (the rider dropped it a street away) will show in the
   numbers. Decide what the driver does then, once we see how often it happens.

---

# Part B: the rider's current location named by Google first, TomTom if Google is slow (Timi, 11 Dec 2026)

Ask: the words shown for the rider's current location (and a spot pinned on the map) come out wrong.
Use Google; if Google times out, fall back to TomTom. Same plan, built with Part A.

## Today (read from the code)
- **The position itself is the phone's GPS** and is exact. Only the **name** of the spot is wrong.
- **The app** (Wheelersapp lib/location.tsx `resolveAddress` + `ourNameForSpot`):
  - shows the phone's own lookup first
  - then the server's name replaces it (GET /places/reverse)
- **The server** (apps/api-gateway/src/places/lookup.ts `nameForSpot`) asks, in order:
  1. our places + the road (from our router)
  2. **TomTom**
  3. Google last, and only with GOOGLE_PLACES_FALLBACK=on (capped at 500 a day)
- The same `nameForSpot` also names a **location shared on WhatsApp** and the **booking page** pin
  (LLM/geocoding.ts `reverseGeocode`). One change fixes all three.

## Change (server only; no app update, no OTA)
- `nameForSpot` asks **Google first** (Geocoding reverse, the server's key):
  - waits up to **2.5 s** (`GOOGLE_REVERSE_WAIT_MS`)
  - Google's answer is turned into the street, else the named place, then the area (e.g. "Razak Balogun
    Street, Surulere"); plus codes like "GFVQ+VQ4" are never shown
- If Google times out, fails, is over its daily cap, or has no street: today's order (ours + road, then
  TomTom), unchanged.
- **Cost guard:**
  - every answer is kept in Redis for 30 days per ~20 m square, so a rider standing still or many riders
    at the same spot cost one call
  - its own daily cap (`GOOGLE_REVERSE_DAILY_MAX`, e.g. 3,000) and a per-rider cap
  - past the cap, TomTom as today
- **Switch:** `SPOT_NAMES=google|own`, default `own` (today) until deployed.
  - First, one test call on the server proves Google answers for our key.
  - Then `google`.
  - `own` is the way back.
- The app already waits up to 8 s for the server and shows the phone's name meanwhile. Google's 2.5 s plus
  the fallback fits inside that.

## Step (with Part A)
- **Backend:** `nameForSpot` order + cache + cap + switch.
  - Tests: Google answers; Google times out → TomTom; over cap → TomTom; a plus code skipped; the cache
    hit; switch off = today.
  - Then reviewer → adversary (key and cost) → regression (WhatsApp pin, booking page, the app's
    reverse).
- **Numbers to Timi before `google`:** 20 real Lagos spots, Google's name vs TomTom's side by side.

## Open (Timi)
3. Daily cap for Google names: 3,000 a day OK? (Google charges about $5 per 1,000; the cache cuts most of
   it.)
4. Also use Google for WhatsApp shared locations and the booking page (same function), or the rider app
   only?

---

# Decisions (Timi, 11 Dec 2026, later): these override anything above
- **No shadow** for either part: both go straight on when deployed. The switches stay only as the way back
  (`GEO_CHECK=off`, `SPOT_NAMES=own`).
- **No rider-pin path:** nothing special when a rider's pickup pin is wrong.
- **Google names first everywhere:** the rider app, WhatsApp shared locations, the booking page.
  - **500 Google calls a day**, then TomTom at once until midnight Lagos.
- **Start trip checked too** (Part A).
- **No Telegram or email:** the admin dashboard only.
- Still open: 200 m radius for "I've arrived".

## Edge cases and answers: Part B (names)
| Case | What happens |
|---|---|
| Google answers within 2.5 s | Google's street + area shown, e.g. "Razak Balogun Street, Surulere". Kept 30 days for that ~20 m square. |
| Google slower than 2.5 s | That rider gets TomTom's name now. Not kept, so the next look at that spot tries Google again. |
| Google refuses (key/billing error) | TomTom at once, and Google is rested 10 min, so no one waits 2.5 s on every look while Google is broken. |
| The 500th call of the day is used | TomTom for everyone until 00:00 Lagos. Counted in Redis, so all gateway processes share one count. |
| One rider moving the map over and over | Max 30 Google names a day per rider, then TomTom for them, so one person cannot eat the 500. |
| Same spot again (rider standing, map jitter) | Name from the 30-day keep, no Google call. Most looks cost nothing. |
| Google gives a plus code ("GFVQ+VQ4") or "Unnamed Road" | Never shown: TomTom's street with Google's area. |
| Redis down (no counter) | TomTom only, so Google is never spent without a count. |
| Google and TomTom both fail | Our own road + area as today; else the coordinates. |
| Which position is booked | Always the exact GPS/pin point. Only the words change. |
| Old app versions | Server-only change: every app version, WhatsApp and the booking page get it with no OTA. |
| Rides already booked | Their saved names are untouched. |

## Edge cases and answers: Part A (driver location)
| Case | What happens |
|---|---|
| Driver taps "I've arrived" over 200 m from the pickup | Refused. The rider is not told. The driver sees "You're 1.2 km from the pickup. Tap again when you're there", with a ring on the pickup. |
| Within 200 m but weak GPS (accuracy 80 m) | Allowed: the radius grows by the fix's accuracy, up to +100 m. |
| Fake GPS app on (Android flags it) | Refused, and recorded as fake GPS on the driver's page. |
| iPhone (no fake flag) | The phone's fix is checked against the trip stream the server already has. Over 1 km apart: refused. |
| No fix in 8 s | The last trip-stream position if under 60 s old. Else allowed and recorded "no fix". The app cannot be online without location, so this is rare. |
| Old driver app (sends no location) | Allowed, recorded "old app". After the OTA we can see when none are left. |
| "Start trip" | Same check, **500 m**: a rider often walks to the car. |
| Group trip | Each seat against its own pickup. |
| Many taps | Each recorded. Refused taps change nothing for the rider, the waiting clock or the no-show. |
| Pass | Everything after it is as today: the rider told, the waiting clock, the no-show timer. |
| `GEO_CHECK=off` | As today: no check. |

## Order
Backend (both parts, one deploy) → driver app OTA (Part A sends the location) → admin dashboard (the checks
on ride and driver pages). Server first: the new app fields are ignored by the old server, and the old app is
allowed by the new one.

---

# Decision (Timi, 11 Dec 2026, latest): warn, never stop. Overrides Part A's refusals above
- **Nobody is stopped.** "I've arrived" and "Start trip" always go through, as today.
- **Close to the exact pin:** **50 m** (plus the fix's own accuracy, at most +30 m, because GPS in Lagos
  drifts).
- Past it, the driver app shows a warning first:
  - "You're 300 m from the pickup."
  - **Go to pickup** (back to the map, nothing sent)
  - **I'm here** (sends it)
- On **I'm here**, everything goes on as today: the rider is told, the waiting clock and the no-show timer
  start. The tap is recorded as **far**, with the distance.
- Fake GPS, or the fix far from the trip stream: the same warning, recorded as **fake GPS** or **mismatch**.
- Admin dashboard:
  - ride page: the driver's dot vs the pickup, distance, far/fake/mismatch
  - driver page: how often they tapped far
  - no alerts sent
- **Start trip:** same warning, same 50 m.
- Old app (no location): no warning (it cannot show one). Recorded "old app".

---

# GO (Timi, 11 Dec 2026): final, overrides the radius above
- **Radius 100 m** (+ the fix's accuracy, at most +30 m), for "I've arrived" and "Start trip". Warn, never stop.
- Switches default ON at deploy: `GEO_CHECK=on` (off = no warning, no record);
  `SPOT_NAMES=google` (own = today's order).
- Google names: their own **500 a day** (`GOOGLE_NAMES_DAILY_MAX`, separate from search's 500), 30 per
  rider a day, then TomTom.

## Contract (server ⇄ driver app)
- `ride:arrived` and `ride:start` payloads gain optional fields:
  `{ lat, lng, accuracyM, fixAt (ISO), mocked (bool), far (bool: the driver saw the warning and tapped I'm here) }`.
  - Old apps send none: allowed, recorded "old app".
  - The server never refuses on these.
- The app decides the warning itself: distance from its fresh fix to the ride's pickup
  > 100 + min(accuracyM, 30) m, or `mocked`.
- The server recomputes the distance from the fields (never trusts `far`) and records a GeoCheck:
  - result: near | far | fake | mismatch | nofix | oldapp
  - mismatch = over 1 km from the driver's last trip position, if that is under 60 s old
- Admin reads:
  - `GET /admin/rides/:id/geo-checks` → `{ checks: [{ kind, result, distanceM, accuracyM, mocked, lat, lng, at }] }`
  - `GET /admin/drivers/:id/geo-checks` → `{ total, far, fake, mismatch, last30Days: {…} }`
  - both behind the admin session door and the Rides/Drivers switches

## Status 11 Dec end
All four parts passed builder, reviewer, ux, adversary, regression. Nothing pushed, deployed or OTA'd.
- Backend (rider-app, 10 commits unpushed, 3650d87..6a9a5f8): GeoCheck at arrive/start, record only, switch GEO_CHECK (on by default; GEO_CHECK=off records nothing). Results near, far, fake, mismatch, nofix, oldapp, stale, coarse; 25 per kind cap. Mismatch uses Redis presence posAt or the DriverLocationPoint stream, within 5 min. SPOT_NAMES=google is opt-in (default own); GoogleSkipped fallthrough closed; rider notices sent once (RIDE_ARRIVED app push, group "You're next"). Migration 20261211120000_geo_check (additive).
- App (Wheelersapp, rider-app, 11 commits unpushed, up to 8c444e8): arrival warning card, 15 s send limit, sendOnce pending-only, "Ride changed. Check your screen." on stale, "Yes, start" never locks Start trip, focus and Back fixes. 634/635 tests (hydrateBidRecords old). Device checklist pending.
- Regression: 1866 backend tests, only known old failures plus group-ride.live (Google network); booking-conversation 135/135 with `env WHATSAPP_WELCOME_FORM=off` placed AFTER run-with-env.
- Decisions (Timi): warning only, never block; no driver-far alert; geo admin routes not behind the user-details switch; spot names OFF at deploy.
- Left on purpose (LOW): tampered app can pick inconclusive results; presence written by the driver; presence has no accuracy; driver's second "I've arrived" no longer re-alerts app riders (matches WhatsApp); group Start can briefly say "Starting..." during skip or cancel.
- Open: resolveDriverId takes driverId from the payload when auth.driverId is missing (driver.handler.ts:30-34), old bug, not fixed; raise with Timi.
- Deploy: migration before code; OTA/app per usual order; SPOT_NAMES unset.
