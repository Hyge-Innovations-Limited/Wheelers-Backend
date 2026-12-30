# Plan: tester feedback, 9 Nov (6 items)

Status: plan only, waiting for Timi's answers + "go". Causes below were found by reading the code (read-only).

## 1. Drivers can skip
- Cause: `components/driver-request-feed.tsx:430-438`. Skip appears on the request card (it calls `rejectRide`) and on the red declined card (it calls `dismissBid`).
- Fix (driver-app, OTA): remove Skip from both cards. The card stays until the search ends (5 min), the rider books someone else, or the driver bids.
- Old apps still show Skip until they take the OTA. The server is unchanged.

## 2 + 6. Re-bid after a decline not seen; "had to refresh to see new offers"
- Cause, webview:
  - The offer key is the bid row id (`offerKey`, `whatsapp-ride.service.ts:53`).
  - `driverBidClient.record` is an upsert on (ride, driver), so every bid a driver makes on a ride keeps the same id.
  - The Decline button puts that key into `dismissed` (`ride.js:3006`). Its comment assumes "a new price, a new key", which is wrong.
  - Result: any new bid from that driver, at the same price or a new one, stays hidden until the page reloads. A reload empties `dismissed`, which matches "had to refresh".
  - Polling (3 s / 10 s) and the socket are fine.
- Fix (webview): `dismissed` remembers the key and the offer's time. An offer from the same driver with a later time shows again, as a new card.
- Test: decline, then the driver bids the same ₦5,000. The card shows without a reload. Also test a different price.
- Check the same case in the rider app (offers screen) and in the WhatsApp chat (is the re-bid announced?). Fix each the same way if it is hit.
- If "refresh" also happens with no decline, the builder first reproduces it with a test and logs it (no guess fix).

## 3. Tapping a push should open what it is about
- Cause, `lib/notifications.tsx:237`:
  - Driver: the "New ride request" push (`type: 'ride:request'`) has no tap handler, so the app stays on whatever page was open.
  - Rider: an offer push goes to Home (`/rider`), not the offers screen.
  - Cold start: a tap that launches a closed app is never read (no `getLastNotificationResponseAsync`), so it opens where it was.
- Fix (driver-app + rider-app, OTA), one table from type to screen:
  - driver `ride:request` → Active tab, that request's card on top
  - rider `ride:offer` → the offers screen of that ride
  - all existing types as today
  - read a cold-start tap once, after sign-in

## 4. Rider types their own price
- Today: webview (`#price-figure`, `#offer-figure`) and app (`components/rider/price-card.tsx`) have −/+ ₦100 buttons only.
- Fix: tap the amount to type it (number keyboard). −/+ stay.
  - The price is rounded to ₦50.
  - Below the minimum it becomes the minimum, with one short line ("Lowest is ₦X").
  - Above the most allowed it becomes the most allowed.
  - The server already checks the range.
- Applies to both places in each app: "Your offer" (book) and "New offer" (raise while searching).

## 5. Driver can't see the rider's note
- Cause 1, by design (7 Nov): the note goes to the matched driver only (`tripDetailsForOffer` strips it), so no driver sees it while deciding.
- Cause 2: the Active-tab request card shows no trip details at all. Only the full-screen request shows the chips.
- Fix:
  - (a) driver-app: people, luggage and pet chips on the Active-tab card.
  - (b) If Timi says yes: the note on the request too (as inDrive does). The backend sends it in `RIDE_OFFER_SENT`; the backend ships before the OTA.

## Order
1. Backend, only if 5b is yes: the note in the offer.
2. Webview: items 2 and 4.
3. Driver-app: items 1, 3, 5.
4. Rider-app: items 3, 4, plus item 2 if the app has it.

Each step gets a review. Then UX (screens change), adversary and regression, and an audit before any commands. Deploy order: server (backend + webview), then one `ota:driver`.

## Questions for Timi
1. Skip: remove it from both the new-request card and the red "Declined" card?
2. Note: show it to every driver who gets the request (like inDrive), or keep it for the matched driver only?
3. Typed price: round to ₦50?
