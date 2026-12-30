# History on the Active page, and a driver who owes (6 Dec 2026)

Timi, 6 Dec 2026, in his words: "Instead of past Bids call it History then add History at the back of everything in that page, make that history big, it's small, it's in active section." And: a driver who is owing "shouldn't be able to accept or negotiate ride prices, it'll bring a popup: pay money before I can continue ... they'll see request, I won't see the drivers as the user ... he's a debtor, I won't see him but he'll see me till he pays, if he passes the cap." Plan only, no code.

Status: BUILT 6 Dec 2026, committed locally, NOT deployed, not seen on a phone. Backend 57431e0, 4bcd4db, 700b793; app 453613f, 823cfe1 (both on `rider-app`).

My own audit, 6 Dec (Timi: "check for regressions and do audit"): every backend test file run (178 of 181 pass; admin-session, payment-service and wallet-service fail for old reasons outside this change), the app suite 556 of 557 (old hydrateBidRecords). Two things found and fixed: an operator's Nudge to an owing driver was not marked (700b793); Top up from the incoming request or pending bid screen pushed a second copy of the tabs (823cfe1, needs a look on a phone).

## What Timi answered (6 Dec) and what was built

His answers:
1. History: keep the History screen with its rides, bids and transactions; add "history" to the three names; make History on Active visible.
2. A bid sent before crossing the cap: pull it.
3. Push and ring: the same push as any driver.
4. Popup: "Top up your wallet to continue". No amount ("I don't think we should tell them the amount").
He also said: do something scalable.

Built, where it differs from the plan below:
- Popup: one sheet, title "Top up your wallet to continue", buttons Top up (opens the wallet tab) and Not now. No amount, no second line. The server's refusal carries only the code `DRIVER_OWES` and the same words, no figures.
- History screen tabs: Ride history, Bid history, Transaction history.
- Active: "Past bids" gone from the header; a big History row (heading size, arrow, 64 high) is the last thing on the page and stays in view while the list scrolls above it.
- Matching: the owing mark comes from the same read that finds the drivers (no extra query). The nearest who can take the ride fill the places; then every owing driver in the radius is added and never takes a place (first built with a cap of 25; Timi the same day: "you don't need to cap", removed in 4bcd4db). A driver coming online is read once and replaces their old entry, so a driver who topped up is sent the open searches as a normal driver.
- `RIDE_OFFER_SENT` carries `watchOnly`. The gateway leaves a watcher out of the notified count, the finishing count and the declines; keeps them in the told set so cards close.
- Bids pulled: the live wallet message with `driverPaused` withdraws the driver's open bids (`withdrawDriverFromMarket`, reason `driver_owes`), claimed in Redis so only one gateway process does it; the wallet overview does the same as a safety net.
- Back-to-back offers ("finishing nearby") still skip an owing driver.

Tested: backend cash-rides (19) and the 20 related files, booking-conversation 133; app top-up-gate (5), suite 556 of 557 (the old hydrateBidRecords failure). Seen in a browser preview: Active with a long list, the History screen's tabs, the sheet.

Not tested on a phone: the sheet over the request screen on iOS and Android, the History row on a small phone.

To ship: OTA first (`ota:driver --clear-cache`), then server (pull, build, pm2:restart: gateway and ride service together). No migration, no Flow push, no setting. Either order is safe.

Risk: more request messages per search (one per owing driver nearby, no cap); an old driver app past the cap now gets requests and sees the sentence instead of the sheet.

The plan as first written follows.

## 1. History (driver app only)

Today: the Active page's header has a small orange "Past bids ›" beside the title. It opens the History screen on its Bids tab (`app/driver/(tabs)/active.tsx:59`).

Change:
- The words become "History".
- It leaves the header. It becomes the last thing on the page, under the Live / Ended lists.
- It is big: a full-width row in heading size with the arrow, not a caption.
- It opens the same History screen as today.

One file, OTA only. No server change.

## 2. A driver who owes past the cap

Today (cash rides, 18 Nov): past ₦1,000 owed the driver is sent no requests at all (`driverClient.findNearby` and `findFinishingNearby` leave them out) and a bid is refused with a sentence. So they see nothing and do not know what they are missing.

Wanted: they see requests; the moment they try to accept or name a price, a popup tells them to pay first; the rider never sees them.

### Server (backend)
1. Requests reach an owing driver again, as a watcher:
   - Asked for separately, after the drivers who can take the ride, so a watcher never takes one of the limited places (`MAX_MATCH_ATTEMPTS`) from a driver who can.
   - A bounded number per request.
   - The request event carries a mark (watch only).
2. The rider's side does not know a watcher exists:
   - Not counted in "N drivers have your request" (`noteOfferSent`), not in the "finishing nearby" count.
   - A watcher's Decline is not counted as a decline (the rider's "raise your price" advice reads declines).
   - Still in the set of drivers told about the ride (`noteOfferedDriverUser`), so the card leaves their phone when the ride is taken, cancelled or times out.
3. The refusal stays where it is (`driver:accept`, the one door for accept, own price and counter; `assertNotOwingPastLimit`). It gains a code and the two figures (owed, deposit) so the app can open the popup. An old app shows the sentence it shows today.
4. Unchanged: the ₦1,000 cap, a running trip always finishes, a deposit clears what is owed first, `CASH_RIDES_ENABLED`.

### Driver app
1. The popup, one sheet, used everywhere:
   - "Pay ₦X to continue" / "You owe Wheelers ₦Y from cash trips." / Pay now (opens the deposit) / Not now.
   - Shown on a tap of Accept, of sending a price, of a counter, and of Bid again, when the wallet says the driver is past the cap. The app already has this live (`driverPaused`, `depositToDriveNgn` on the wallet overview and `wallet:live`), so the popup is instant.
   - The server's refusal with the new code opens the same sheet (the phone's figure was old).
2. Request cards look as they do for any driver. No extra text on the card.
3. After the deposit lands the wallet message clears the mark and the next tap goes through. No restart.
4. The home card "Deposit ₦X to keep driving" stays.

### Rider app, WhatsApp, ride page
Nothing changes on screen. The owing driver is simply never among the offers or in the count.

### Edges
- Bids already out when the driver crosses the cap (they cross at the end of a cash trip; a "next ride" bid can be waiting): see question 2.
- Group ride requests and late bids (Bid again): the same door refuses; the popup shows.
- Deposit pending (bank transfer not landed yet): still blocked until it lands; the sheet's Pay now leads to the same deposit screen, which shows the pending one.
- Wallet read fails on the server: nothing is refused (as today).
- Old driver app past the cap: now gets requests; a tap shows today's sentence instead of the popup.

### Tests
- Backend: a watcher gets the request; is not counted; takes no place; cannot bid, accept or counter (code and figures in the refusal); their decline is not counted; their card is withdrawn when the ride is taken; after a deposit they are a normal driver again. Regression: cash rides, search status, late bids, group ride, booking files.
- App: the popup opens on each action when past the cap and not when under it; the refusal code opens it; History row.

### Order to ship
OTA first, then server. Either order is safe: before the server change an owing driver gets no requests, as today.

### Risk
- More messages per request (bounded by the watcher limit).
- The count: a watcher slipping into "N drivers have your request" would mislead the rider. Tested directly.
- A watcher's card must be withdrawn like any other. Tested directly.

## Questions for Timi
1. History row: always in view at the bottom of the page, or after the last card (seen on scrolling down)? My pick: always in view.
2. A bid the driver sent before crossing the cap: pull it from the rider at once, or let it stand? My pick: pull it, so the rider is never waiting on someone who cannot answer.
3. Does the owing driver get the push and ring for a new request, or see it only in the app? My pick: the same push as any driver.
4. Popup words: "Pay ₦X to continue" with Pay now / Not now. OK?
