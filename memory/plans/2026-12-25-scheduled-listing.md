# Scheduled rides stay listed (Timi, 25 Dec 2026)

"In the normal feed, do it." Bolt-style, scaled by the database, negotiation like a normal ride.

## Rule
A ride for later booked in the app (book-ahead on, channel APP, not a group) is LISTED from the moment it is
scheduled until go-live (15 min before pickup): its Ride row stays MATCHING in the database. Nothing is held in
memory: posting, a driver's offer or a rider's new price wakes a normal 5-min live window (cards pushed to nearby
drivers); when it goes quiet the ride drops back to listed instead of being cancelled. At go-live a last normal
search runs; nobody chosen by its end (10 min before pickup) ends it as today. WhatsApp/ride page rides for later:
unchanged this batch.

## Server
- B1 config: `listedUntil(ride)` (go-live) / `isListed(ride, now)`.
- B2 ride-service: a listed ride's search timer ends without a timeout event (memory freed, row open).
- B3 ride-service: go-live sweep every 30 s wakes due listed rides into a normal 5-min search.
- B4 stale sweep leaves listed rides alone.
- B5 a ride for now never supersedes (cancels) a ride for later.
- B6 GET /drivers/me/scheduled-requests?lat&lng: listed rides near the driver, as feed cards (clock = go-live).
- B7 ScheduledRide.riderOfferNgn (migration); create takes the rider's price (>= min); dispatch offers it.
- B8 GET /scheduled-rides/:id/offers: the listed ride's open offers and price.

## App (OTA after server)
- A1 schedule screen: "Your offer" box, price sent.
- A2 scheduled ride screen: offers with Accept, Change price.
- A3 driver feed: listed rides merged in as normal cards with the Scheduled badge; clocks show hours.
- A4 offer pushes for a listed ride open its screen; driver's own bids on it kept past 30 min.

## Status
- [ ] server  - [ ] app  - [ ] tests  - [ ] Timi
