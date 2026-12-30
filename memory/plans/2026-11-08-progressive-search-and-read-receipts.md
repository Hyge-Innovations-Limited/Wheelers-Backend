# Plan: nearest drivers first (progressive search) + read receipts on the dashboard

Date: 2026-11-08 · Owner: Timi · Status: plan only, waiting for "go"

## Today (from the code)
- `matchDriver` (apps/ride-service/src/handlers/match-driver.handler.ts) takes every online driver within `MATCH_RADIUS_KM` (5 km), up to 200, and `broadcastRideOffer` sends the request to all of them at the same instant.
- Nothing widens the search if nobody answers; the search just runs to its 30-minute timeout.
- We know a request was sent (Redis `noteOfferSent`) and whether a driver bid/accepted (DriverBid). We do NOT know whether a driver's phone got it, whether they looked at it, or how long they looked.

## Order: read receipts FIRST, nearest-first SECOND
Measure before changing dispatch. A week of "seen / ignored" data tells us the ring sizes and wait times that fit our real driver numbers. Turning rings on blind could make the first offer slower when few drivers are online.

---

## Part 1 · Read receipts (what each driver did with each request)

### What is recorded, per request × driver (new table `RideOfferView`, expand-only)
| Field | Meaning |
|---|---|
| sentAt, via | sent by socket, push, or both |
| deliveredAt | the driver app received it (socket ack, or the push opened the app) |
| seenAt | the request card was actually ON SCREEN, app in front (not just received) |
| seenMs | how long the card stayed on screen |
| action, actedAt | bid / accept / dismissed (swiped away) / expired (no action) / taken by another driver |
| context at send | distance to pickup, pickup ETA, trip km, price, price per km (driver's share), destination zone, time slot, cash/wallet, people/luggage/pet, after-current-trip, ring number, app version |

- Driver app sends 2 small socket messages: `ride:offer:seen` (card shown) and `ride:offer:closed` (card left: dismissed or expired, with seconds on screen). Bid/accept already exist.
- Older driver apps send nothing: the dashboard shows "unknown", never "ignored".
- Writes are batched (one insert per offer, one update per event) and never slow the offer itself.

### Dashboard (admin, read-only)
1. **Request timeline** (per ride): ring by ring, every driver offered → delivered → seen (for how long) → bid ₦X / skipped / expired. Shows in one look why a ride got no driver.
2. **Driver funnel** (per driver, last 7 days): offered → seen → acted. Seen-but-skipped rate, median time to act.
3. **Why drivers skip** (behaviour): skip rate split by price per km, pickup distance, trip length, destination zone (e.g. outer areas with no return trip), time of day, cash, pet/luggage, rider rating. This is the psychology part: drivers decide in about 2–5 seconds on pickup distance and price per km; the chart shows our real thresholds.
4. **Alerts**: "price per km under X skipped by 80%+ of drivers who saw it" → feeds pricing; "driver Y saw 30 and acted on none" → a call, not a punishment.

### Optional, ask Timi
- A one-tap reason when a driver swipes a request away: Too far · Price too low · Bad destination · Busy. Three seconds of the driver's time, but it turns guesses into answers. Off by default.

---

## Part 2 · Nearest drivers first (progressive search) — superseded by "The algorithm, in detail" below

### How it works
- **Ring 1**: the nearest free drivers (within ~2 km, at most ~5). They get it alone for ~20 s.
- **Ring 2**: then drivers within ~4 km join. ~20 s.
- **Ring 3**: then everyone within 5 km (today's list).
- **Ring 4** (new): nobody bid after ~2 min → widen to ~8 km.
- A ring with nobody in it is skipped at once (no waiting on empty rings), so with few drivers it behaves like today.
- Drivers already shown it keep it: a ring adds drivers, never removes.
- Free drivers before drivers finishing a trip (as today), inside each ring.
- The rider raising the price jumps to the next ring at once (and re-sends to those already shown, as today).
- Auto-accept: unchanged, but the nearest drivers now get the first chance at it.
- Numbers (radius, size, seconds) are settings, tuned from Part 1's data, not guessed.

### Why it helps (and the psychology)
- Shorter pickups: the nearest driver gets first chance, so the rider waits less and the driver drives less empty.
- A short "only you can see this right now" window makes a driver act instead of waiting to see if a better one comes (scarcity/urgency); everyone seeing everything at once makes each driver less likely to act (diffusion of responsibility).
- Far drivers learn to move to busy areas.
- Using Part 1: drivers who see and skip almost everything go into later rings, so the request reaches likely takers first. Never hidden from them, only later.

### Not in this pass
- Group rides (keep today's broadcast). Interstate. Changing the bid timeout.

---

## The algorithm, in detail (8 Nov, revised: no timers, no data needed)

Timi: waves on a clock are slow (2 min is far too long) and we have no data yet. So the search moves on what drivers DO, live, not on time, and ranks by road ETA only.

**"Always 3 drivers looking."**
1. Rank every candidate by road time to the pickup (Google ETA for the nearest ~10; in Lagos km lies across bridges and the lagoon). Free drivers before drivers finishing a trip.
2. The nearest 3 get the request. These are the 3 "slots".
3. A slot frees the moment its driver is out: they tap Decline (the app already tells the server, `driver:reject`), swipe it away, or their phone does not show it within a few seconds (asleep, offline, push only). The next nearest driver gets it at once. No waves, no clock.
4. A driver looking at the card keeps the slot while they decide. If they do nothing the card's own short decision window ends it, and the slot passes on (they can still bid; they keep the card).
5. So in a busy area with quick skips the request reaches 10 drivers in seconds; in a quiet area it reaches the 3 nearest and waits on people who are actually deciding.
6. A bid does not stop it: the rider wants a choice. Slots keep refilling until 3 offers are in.
7. Fewer than 4 candidates: all at once (today). Old driver apps (no "seen" signal): they get it at once, outside the slots, as today.
8. Price, live: once 5 drivers have SEEN it and declined or swiped it, the rider gets one line right then: "Drivers are skipping ₦X. Raise your price to get a driver." (No ₦ suggestion until there is data.) Raising the price sends it again to everyone who saw it, nearest first.
9. Learning comes later, on top: after a few weeks of receipts, a driver's own habits (price per km, distance, destinations) reorder the slots. Day one needs none of it.
10. No automatic fallback switch: the dashboard is watched; it can be turned off with `PROGRESSIVE_SEARCH=off`.

**What it needs first:** the driver app saying "seen" and "swiped away" (Decline already exists). That ships first (OTA), then the slots.

### Why drivers act (the psychology it uses)
- Drivers decide in 2–5 s on pickup distance and price per km. The card already shows both; the dashboard shows each driver's real limits.
- Being one of the only 3 who can see it makes a driver decide now. Seeing what everyone sees makes each one wait ("someone else will take it").
- 30 requests a day that a driver will never take teach them to ignore all requests. Sending far drivers less keeps them reading what they do get.
- A skip is information, not laziness: skip data by price, distance and destination is a map of what our prices get wrong.

## Edge cases to handle
- ride-service restart mid-search: the ring is worked out from how long the search has run (stored with the search), not from a lost timer.
- A driver coming online or moving into range during the search joins at the ring that fits their distance.
- Two searches at once for one driver: unchanged (request switcher in the app).
- A driver offline/push only: "delivered" only when the push opens the app; never counted as "ignored".
- Old driver apps: rings still work (server side); read receipts show "unknown".
- Privacy: drivers' terms say we record how requests are handled; the data is for dispatch and pricing, not penalties.

## Steps (when Timi says go)
1. driver-app: send "seen" (card on screen) and "swiped away" from the request card (OTA-safe). Decline already reaches the server.
2. backend: `RideOfferView` (expand-only) filled from sent / seen / swiped / declined / bid / accepted.
3. backend: "always 3 looking" slots behind `PROGRESSIVE_SEARCH=on` (off by default), road-ETA order, the live price line.
4. dashboard: request timeline, driver funnel, why drivers skip.
5. Later, with data: driver habits reorder the slots; a ₦ price suggestion.
Audit (independent auditors) before any "done" or push commands, each step.

## Questions for Timi
1. Ring numbers to start with (2 km / 5 drivers / 20 s, then 4 km, then 5 km, then 8 km after 2 min)?
2. The one-tap skip reason for drivers: yes or no?
3. Should drivers be told requests now go nearest-first (a one-line notice in the app)?
