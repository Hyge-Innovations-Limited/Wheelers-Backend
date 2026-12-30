# Plan: drivers can take back an offer before the rider picks it

Date: 2026-11-08 · Owner: Timi · Status: plan only, waiting for "go" (after the beta test)

## Today (from the code)
- After sending a bid, the driver app (app/driver/pending-bid.tsx) offers: accept the rider's price, send a new amount, Close. No way to take the bid back; it stays live until it expires or the rider picks someone.
- The server already takes a bid back: `driver:reject` (ride.handler.ts) → RIDE_DRIVER_REJECTED → the gateway drops it from the WhatsApp ride page (`dropBidFromWhatsappRide`) and tells the rider's app (`ride:driver_rejected`). Only the driver's own bid can be taken back.
- After the match, the driver can already "Cancel trip" (to pickup, at pickup); the ride goes back to searching.

## Part 1 · "Cancel my offer" (before the rider picks)
- pending-bid.tsx: one ghost button under the bid, "Cancel my offer". One tap, then a confirm sheet: "Take back your ₦X offer?" · Take it back / Keep it.
- Sends the existing `driver:reject` for that ride (the app's `rejectRide`). The card shows "Offer taken back" and closes; the request does not come back to the driver's list.
- The rider: the offer disappears from their list (app and WhatsApp page) with no message (say less). If it was their only offer, they see the search screen as before.
- Race: the rider taps Accept at the same moment. The booking lock decides: if the rider's accept won, the driver gets the trip (their cancel is refused: "The rider has just picked you" → Open trip); if the cancel won, the rider is told "That driver is no longer available" and picks another, nothing is held.
- Auto-accept: a taken-back offer is never booked.
- No limits or penalties on this: taking an offer back early costs the rider almost nothing.

## Part 2 · Cancelling after the match counts (no penalty yet)
- Stays allowed (emergencies). The first ~1 minute after the match is free (wrong tap).
- Recorded: who, when, how long after the match, on the way or at pickup. Dashboard: each driver's offers taken back, trips cancelled after the match, and the rate.
- Later, with the read-receipts work: a driver who cancels a lot after the match goes later in the "3 drivers looking" order. No fines, no bans until we have real numbers and Timi decides.

## Edge cases
- Old driver apps: no button; nothing changes for them.
- A driver offline when they tap: the tap waits for the connection; nothing is sent twice.
- Group rides (per-seat bids): out of this pass.
- The rider raising their price after the driver took the offer back: the driver is not re-asked for this search (they said no), unless the price moves the request to them again as a new search.

## Steps (when Timi says go)
1. driver-app: the button + confirm sheet on pending-bid; handle "already picked" (OTA-safe, JS only).
2. backend: check the race (accept vs take back) through the real entry points; a refused take-back says why; record take-backs and post-match cancels.
3. rider app + WhatsApp page: the offer leaves the list quietly; "no longer available" if they tapped it as it went.
4. dashboard: take-backs and cancels per driver.
Independent audit before any "done" or push/OTA command.

## Questions for Timi
1. The ~1 minute free window after the match: OK?
2. Should the rider see anything when an offer is taken back, or just have it disappear? (Plan: disappear.)
