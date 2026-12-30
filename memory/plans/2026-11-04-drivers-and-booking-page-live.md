# Drivers see and hear everything; offers live at once; less text (2026-11-04)

From Timi, all on 4 Nov:
- An iPhone driver: the phone rang, the Active badge said 1, the page was blank.
- Drivers get no push when the rider pays; "once you get one it dies".
- The booking page needs a refresh for offers. Offers must show live, as fast as possible.
- "Decline all" with only one offer should say "Decline".
- Remove the Ride requests section in Settings, and text the driver booking flow does not need.

Replaces 2026-11-04-active-shows-every-request.md. Supersedes the steps of
2026-11-04-driver-push-everything.md and 2026-11-04-ride-page-live-socket.md (their "Cause" notes stand).

## A. Driver app (Wheelersapp), one OTA
1. Remove Settings > RIDE REQUESTS (Minimum fare, Pickup distance) and lib/driver-filters.ts.
   The feed stops filtering, so every phone shows every request (fixes the blank Active page).
2. Driver ride pushes (new price, declined, not chosen, rider accepted/paying, booked, rider
   cancelled, search ended): no banner or sound while the app is open on screen. In the
   background or locked, the phone shows them. Chat, call and new-request rules stay.
3. Less text (wording below). Only text changes; no buttons or steps removed.

| Where | Now | After |
|---|---|---|
| Active, offline | Go online and new ride requests land here — along with every bid you have on the table. | Go online to get requests |
| Active, online | You are online. Requests and your live bids will appear here the moment they exist. | Waiting for requests |
| Missed card | Expired — not answered | Expired |
| Missed card | Tap to view — you can still try a bid | (gone) |
| Bid card | the rider's price | (gone) |
| Bid card | open · waiting on rider | Waiting |
| Bid card, paying | Waiting for the rider to confirm and pay. Keep the app open — you can take other requests too. | Rider is paying |
| Bid card | You can keep taking other requests | (gone) |
| Request screen, bid box | Your price per km, up to ₦X a km. The rider picks. / Your price per km. The rider picks. / Any amount. The rider picks. | Up to ₦X/km (only when there is a cap); else nothing |
| Request screen | OR BID HIGHER | OR BID |
| Request + Your bid | Close — keep my bid | Close |
| Your bid, booked | Setting up your trip. This usually takes a few seconds. | Setting up… |
| Your bid, waiting | Starts once they pay. | (gone) |
| Your bid, declined | The rider declined your ₦X, then named a new price. Take it or send a new bid below. / …The trip is still open — send a new bid below. | (gone; the line above already says Declined / Rider's new price) |
| Your bid, waiting | Nothing to agree on — the rider just has to confirm and pay… / Waiting for the rider. You can leave this page; we will alert you when they decide. | Waiting for the rider |
| Your bid, alert | The rider has accepted, but the trip has not been set up on our side yet. Give it a moment and try again. | Almost ready. Try again in a moment. |
| Cancel trip alert (pickup, arrived) | The rider will be told and the ride goes back to them to re-match. Only do this if you cannot do/reach… | The rider will be told. |
| End trip early alert | You are about X km from <place>. Ending now completes the trip and charges the rider the full fare. | X km from <place>. The rider pays the full fare. |

4. Tests; typecheck; app suite.

## B. Rider app (Wheelersapp, same OTA)
5. matching.tsx: the button says "Decline" with one offer, "Decline all" with 2 or more;
   its confirm says the same.

## C. Backend (api-gateway)
6. Driver ride pushes always go out (no "is he here?" check); "Rider accepted · Paying now"
   no longer needs DRIVER_STATUS_PUSHES_ENABLED. One banner per piece of news (dedupe kept).
6b. New driver pushes for the events that reach the driver's socket but have no push today
   (Timi: "notifications for everything"):

| Event (consumer.ts) | Push |
|---|---|
| ride:rider_paid (rider's wallet now covers the fare) | Rider paid · ₦X |
| ride:offer_accepted | Offer accepted · ₦X |
| ride:rider_paying_ended (rider stopped paying; today "not a banner" on purpose) | Rider didn't pay · Request still open |
| ride:route:updated (rider changed the trip mid-ride) | Trip changed · To <place> · ₦X |
| ride:completed (to the driver) | Trip done · ₦X |
| wallet:updated (money in: earnings, payout back, top-up) | ₦X in your wallet |

   Not pushed: ride:started (the driver taps it himself), GPS updates, chat:closed.
   Same rule as step 2: no banner while the app is open on screen.
7. Offers live, fastest path: the booking page joins the socket with its own link (listen
   only). On every change to a WhatsApp rider's search or trip (offer in or out, booked,
   cancelled, driver moving), the server pushes the page's full state over the socket,
   the same answer as GET /ride-page/state. The page draws it straight away; no second request.
   Target: an offer on the page under half a second after the driver sends it.
8. Cache the rider's XLM balance 30s, so building that state never waits on Stellar.
9. Tests: an offer reaches the page by socket; the link cannot act or see another ride;
   each driver push goes out with the app in the background.

## D. Booking page (widget/ride)
10. Open the socket and draw each state as it comes. Polling stays as a backup:
    every 15s while connected, 3s when not.
11. "Decline all" says "Decline" with one offer; 2 or more, "Decline all".

## Order and shipping (Timi)
- Review, adversary and regression before the commit.
- OTA (A + B) first, then deploy the backend (C + D ship together; the gateway serves the page).
- Pages already open keep polling as today until reloaded.

## Not doing
- New push events, or server-side filters.
