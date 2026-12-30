# Plan: waiting time (riders pay for keeping the driver waiting)

Date: 2026-11-12 · Owner: Timi (CEO's call) · Status: screens first, then code on "go"

## Rules (Timi's words)
- The driver taps Arrived: **5 minutes free**. After that **₦70 per minute**.
- Counted on the server, from the ride's `arrivedAt`, in full minutes past the 5 free ones.
- When the driver enters the code to start the trip, the waiting fee is final:
  - **Rider pays by wallet and the spare balance covers it** (balance minus the fare hold): taken automatically and paid to the driver. The driver sees nothing extra (it shows in earnings and on the receipt).
  - **Not enough spare (or a cash rider): take nothing.** They settle in person. Before the trip starts, the driver gets the warning:
    "This rider owes ₦280 waiting time (4 min). It could not be collected. Start the trip?" **Yes, start** / **No**.
- **No stops the waiting time.** The meter freezes there, so a driver can't keep it running to ask for more (fraud). The trip doesn't start. The next Start goes straight through with no second warning.
- Never a debt and never a negative wallet. Unpaid waiting is only recorded, never collected later.
- All of the fee goes to the driver (no commission or VAT taken).
- The driver app shows only time: "Free wait 4:12 left", then "Waiting 8:20". No money on the driver's arrived screen.

## Messages (short; same words on every surface)
Rider:
- Driver arrives (WhatsApp line, ride page, app): "Free waiting: 5 min, then ₦70/min."
- Ride page and app, while free: card "Free waiting · 4:12 left" with a draining bar.
- Free waiting over (WhatsApp, once): "Free waiting is over. ₦70 per minute from now."
- Ride page and app, while paying: card "Waiting time · 3 min · ₦210", ticking each minute.
- Trip starts, paid (WhatsApp, app, ride page): "Waiting time: 4 min · ₦280, paid from your wallet."
- Trip starts, not paid: "Waiting time: 4 min · ₦280. Your wallet couldn't cover it, so pay your driver."

Driver:
- Arrived screen: timer only.
- Start, not paid: sheet "Waiting time not paid" (the warning above), Yes, start / No.
- After No: "Waiting stopped · 9:00".

Receipts (both sides): "Waiting time · 4 min · ₦280" or "Waiting time · 4 min · ₦280 not paid".

## Pieces
1. **Backend**
   - The ride gets `waitingStoppedAt`, `waitingMinutes`, `waitingFeeNgn` and `waitingPaid` (migration: new nullable columns only).
   - The start-trip call (code checked first) works out the fee and asks wallet-service to move it from rider to driver in one ledger entry (`WAITING_FEE`, idempotent per ride).
   - If not covered, the reply is `waiting_unpaid {minutes, amountNgn}`, the meter freezes, and the trip is not started.
   - Start again with `startAnyway` and the trip starts, with the fee recorded as not paid.
   - Settings: `WAITING_FREE_MINUTES=5`, `WAITING_NGN_PER_MINUTE=70`.
   - **Old driver apps** (no `canConfirmWaiting` flag): never blocked. Their trip starts as today and the fee is recorded as not paid, without a warning.
2. **Driver app** (`app/driver/arrived.tsx`):
   - The timer starts from the server's `arrivedAt` (today it starts when the screen opens) and becomes 5 minutes free (today 3).
   - The warning sheet after the code.
   - "Waiting stopped" after No.
3. **Ride page + rider app** (the trip view while ARRIVED): the waiting card (free countdown, then the ticking fee), plus the after-start line.
4. **Bot:** the line in the arrival message, the "free waiting is over" message, and the after-start message.
5. **Receipts and admin:** the waiting line on receipts. Studio counts waiting paid and unpaid.

## Edge cases
- A rider with no wallet balance, or paying cash, always gets the "not paid" path.
- The trip is cancelled while waiting: no waiting fee. Cancel rules are unchanged.
- The start call is retried: the fee is taken once (keyed by ride).
- A wallet top-up during waiting counts at start time.
- Clock: the server's time only. The phones only show it.

## Order
Screens (mockups) → backend → driver app → ride page → rider app → bot → tests (old driver app never blocked, the fee taken once, No freezes the meter, cash rider) → deploy (server first, then OTA).
