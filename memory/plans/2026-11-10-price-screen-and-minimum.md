# Plan: price screen fits one phone screen, the price button follows typing, short trips and the minimum

Date: 2026-11-10 · Owner: Timi · Status: go given ("plan then code yourself")
Text stays the current (smaller) size. Ride page (webview) and the app's Set your price, the same.

## 1. Fits one screen (no scrolling) — measured: today ~730 px tall, a phone in WhatsApp shows ~650 px
| Part | Today | New |
|---|---|---|
| Route card + km/min chips | 2 labelled rows + a chip row (~290 px) | one card, 2 lines "Unilag, Akoka → Onike, Yaba", "6.1 km · 18 min" on the right; no labels, no chip row (~110 px) |
| Trip details box | 4 full rows: People −/+, Luggage No/Yes, Pet No/Yes, Note (~330 px) | one row of 4 small chips (~48 px): "👤 1" (tap: 1→2→3→4→1), "Luggage" and "Pet" (tap: on/off, orange when on), "✎ Note" (tap: the note field opens under the row) |
| Price card | figure, "Raining · +₦300", minimum line, padding | figure; the minimum on the card's top line beside "Suggested"; the rain/surge line removed (Timi: unnecessary); less padding |
| Find drivers | after everything | pinned at the bottom, always in view |
Same order and meaning as today: nothing removed except the rain line.

## 2. The button follows the typed price (bug)
- App: the footer is disabled while typing → it stays tappable and reads "Find drivers at ₦X" / "Update price to ₦X" live; a tap commits what was typed (₦50 rounding, the minimum rule) and goes.
- Ride page: the button still shows the old amount while the box is open → it updates as you type; a tap commits and goes (already commits first).

## 3. Short trips and the minimum (pricing, code)
- The lowest any ride costs: ₦2,600 (was ₦3,300). Trips above it are priced by distance, time, hour, rain and surge as today; the recommended price is otherwise unchanged.
- The rider's lowest offer: 10% under what the rule gave before, never under ₦2,600.
- "Minimum fare is ₦3,300" wording everywhere (server, bot, page, app) follows the new number.
- Old pinned pricing tests keep checking the rules underneath (env overrides, as for the 6% cut); new tests for the ₦2,600 floor and the 10%.

## Order and checks
Pricing (backend) → ride page (screenshots at 390×650 before/after, no scroll) → app (the same layout) → tests, full suite, commit. Server before the OTA.
