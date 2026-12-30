# Plan: trip details box (people, luggage, pet, note) seen by drivers before they bid

Date: 2026-11-07 · Owner: Timi · Status: built and committed 7 Nov (backend 50cb60d, app ce4ae8e), not deployed. Driver chips on request, bid, to-pickup (navigation.tsx) and arrived screens, not the in-trip screen. Bot step 5 not done. Defaults taken: no price change, max 4, note kept (links and numbers stripped).
Comes before the "thick rider app" plan (2026-11-06).

## What the rider sees
On "Set your price" (rider app `app/ride-selection.tsx` and the WhatsApp page `widget/ride/ride.html` view `price`, identical), a small box between the km/min chips and the price card:

| Row | Control | Default |
|---|---|---|
| People | − 1 + (1 to 4) | 1 |
| Luggage | No / Yes | No |
| Pet | No / Yes | No |
| Note for driver | one line, optional, 60 characters | empty |

- Defaults need no tap: a rider who ignores the box books exactly as today.
- Same box on "Schedule ride" (it is the same screen).
- Not on group rides (each seat is one person) or interstate in this pass.
- No price change in this pass: the driver sees the details and can bid higher.

## What the driver sees
On the request card (`app/driver/incoming-request.tsx`), under the route, before the bid buttons:
- A chip row: `3 people` always; `Luggage`, `Pet` only when Yes, in orange so they stand out.
- The rider's note in one line below, in quotes.
- Nothing extra when everything is default (1 person, no luggage, no pet, no note): one `1 person` chip.
- The same chips on the bid-waiting screen (`pending-bid.tsx`) and the trip screen (`active-trip.tsx`), so the driver still has them at pickup.

## Steps (one builder each, backend first)
1. backend: `Ride` gets `passengers Int @default(1)`, `hasLuggage Boolean @default(false)`, `hasPet Boolean @default(false)`, `riderNote String?` (additive migration, no shadow DB on a real DB). Book and schedule endpoints accept them, optional, validated (1-4, note trimmed to 60, phone numbers and links stripped from the note). The driver offer payload, bid state and the trip payload carry them. Old apps send nothing and get the defaults; old driver apps ignore the new fields.
2. webview: the box on the `price` view, sent with Find drivers / Schedule.
3. rider-app: the box on `ride-selection.tsx`, sent with the booking and the scheduled ride.
4. driver-app: chips + note on incoming request, pending bid, active trip.
5. whatsapp-bot (later, optional): when a typed booking says "3 of us", "with my dog" or "with luggage", fill the same fields.
Then reviewer after each, ux, adversary (the note is free text riders send to drivers), regression.

## Ship order
Backend first (the fields are optional, so nothing breaks), then the webview, then one OTA (`ota:driver`, global) for the rider box and the driver chips.

## Open questions for Timi
- Should a pet or luggage add to the suggested price, or is it only for the driver to see and bid on? (Plan: see only.)
- Is 4 people the most for a normal car? (Plan: yes.)
- Keep the note, or only the three rows? A note lets riders write anything to drivers before the trip.
