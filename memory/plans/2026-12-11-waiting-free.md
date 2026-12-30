# Plan: waiting stays, riders stop paying for it

Date: 2026-12-11 · Asked by: Timi (confirmed) · Status: waiting for "go"
Replaces the money part of plans/2026-11-12-waiting-time.md and the 16 Nov waiting price. Nothing is deleted.

## 1. Goal
The driver still waits and both sides still see the clock, but after the 5 free minutes nobody is asked for a price, nothing is charged or held, and nothing blocks the trip.

## 2. Parts touched
backend, bot, webview, driver app, rider app. No database change.

## Answers to Timi's questions

**Is one server switch enough, even for old apps?** Yes. Money for waiting only ever moves in one place:
`settleWaitingAtStart` (rides/waiting.ts), called from `ride:start`. Solo rides and group seats both start
through it. A charge also needs an agreed price, and every agreement goes through one function, `actOnWaiting`
(rides/waiting-deal.ts). The app routes, the ride page, the chat buttons and the WhatsApp form all call it.
New switch `WAITING_PRICE`, default **off**. When off:
- `actOnWaiting` refuses every offer and accept: 409, code `WAITING_FREE`. No new agreement can exist.
- `settleWaitingAtStart` returns at once: no hold, no `WAITING_UNPAID`, no meter stop. Every Start goes through.
- The waiting block that phones read (`waitingView`) keeps its shape, so old apps keep their timer. But it says
  "nothing agreed": `ngnPerMinute 0`, `deal.rateNgn null`, `deal.agreedAt null`, `deal.offer null`, `deal.offersLeft 0`.
- The "your driver has waited 5 min, keep them waiting or cancel" chat message and push stop.
So an old app can still open the deal sheet until the OTA. Every send from it is refused, and it never charges.

**Why `deal` is not removed from the server reply:** old rider apps and old ride pages hide the whole timer
card when `deal` is missing and `ngnPerMinute` is 0 (`WaitingCard` line 49, ride.js line 4482). Removing it
would kill the timer, which Timi wants kept.

**Group trips (waiting per seat):** each seat keeps its own Arrived time and clock. Seat starts use the same
`ride:start` path, so the switch covers them. `skipSeat` ("Continue without them") stops using the
"agreed, wait 10 more minutes" rule when off. The app's `canContinueWithout` already follows the server's
`rateNgn`, which is now always null.

**Rides caught mid-wait at deploy:**
- Driver waiting (ARRIVED) with a price already agreed: it becomes free. Start charges nothing. The driver does
  not get the agreed money. Timi to confirm (Q3).
- Trip already started with the fee held from the rider's wallet (WAITING_FEE reservation ACTIVE): wallet-service
  `payDriver` (trip ends) and `giveBack` (trip cancelled) stay as they are. They only settle money taken before
  the switch and never take new money. If we commented them out, that money would stay locked in the rider's
  wallet for ever. Timi to confirm paying it to the driver instead of refunding it (Q4).
- Before deploy, Timi runs a read-only count on the server: rides in ARRIVED with `waitingRateNgn` set, and
  WalletReservation rows with kind WAITING_FEE and status ACTIVE. If both are 0, none of the above applies.

**Backend "comment out" = behind the switch.** The deal and fee code stays exactly as it is and cannot be reached
while off. Switching back is an env change, not a code change. Old apps get a clear refusal, not a 404. On the
webview and the apps the UI blocks are literally commented out, marked `// WAITING_PRICE off (Timi, 11 Dec 2026)`.
Timi to confirm this split (Q1).

## 3. Steps (dependency order)

Phase 1 = steps 1–3, one server deploy. It works on its own: charging stops for everyone.
Phase 2 = steps 4–5, one OTA. It removes the dead deal screens from the apps.

**Step 1: backend switch** (builder: `backend`)
Files:
- packages/config/src/waiting.ts and packages/config/src/index.ts: `waitingPriceOn()`. It reads `WAITING_PRICE`
  on each call (so tests can flip it). Only "on" means on.
- apps/api-gateway/src/rides/waiting.ts: early `return null` in `settleWaitingAtStart` when off. Mask in
  `waitingDeal`/`waitingView` when off, as listed above. `minutes/feeNgn/paid` still show what was recorded
  (history).
- apps/api-gateway/src/rides/waiting-deal.ts: `actOnWaiting` throws `WaitingDealError(<Q2c wording>, 409, 'WAITING_FREE')`
  first thing when off.
- apps/api-gateway/src/kafka/consumer.ts: `sayFreeWaitingOver` returns before its DB query when off.
- apps/api-gateway/src/rides/group-trip.ts: `skipSeat` skips the AGREED check when off.
- .env.example: `WAITING_PRICE=off` with one comment line. The file already has uncommitted edits: commit only this hunk.
- Tests: test/waiting-time.test.js, test/waiting-deal.test.js, test/group-trip-ride.test.js (set WAITING_PRICE=on
  inside these files, so they prove switching back works); new test/waiting-free.test.js (off).
Not touched: wallet-service, waiting.client.ts, receipts and the "trip started" line in consumer.ts (they only show
what was recorded), websocket/server.ts, ride.route.ts, ride-page.route.ts, cash-no-show.ts (keeps using the free minutes).
Done when, with the switch off:
- POST /rides/:id/waiting and POST /ride-page/waiting answer 409 WAITING_FREE;
- `ride:start` with an agreed rate, `canConfirmWaiting: true` and an empty wallet gives STARTED, with no
  WalletReservation, no WAITING_FEE transaction and `waitingFeeNgn` null (solo and a group seat);
- GET ride and the driver snapshot still carry `waiting` with `arrivedAt`, `now`, `freeSeconds` and `deal`;
- no free-wait-over chat message or push;
- skipSeat on an "agreed" seat after the free minutes goes through;
- an ACTIVE WAITING_FEE hold made before the switch is still paid to the driver on completion.
With the switch on, the old waiting tests pass unchanged. Full suite: only the known old failures.

**Step 2: bot** (builder: `whatsapp-bot`). Needs step 1.
Files:
- apps/api-gateway/src/whatsapp/waiting-deal-chat.ts: in `handleWaitingDealTap`, when off, "Keep driver waiting",
  a price or "Accept" (old buttons still in chats) get one line (<Q2c wording>) and no price list.
  "Cancel ride" still runs the usual cancel.
- apps/api-gateway/src/whatsapp-flows/waiting-flow.ts: `waitingPriceScreen` returns the existing `closedScreen`
  when off, so an old form opens on one Close choice.
- Tests: test/waiting-flow.test.js (on for the old ones, new off cases); the chat-tap cases in
  test/booking-conversation.test.js (run with `WHATSAPP_WELCOME_FORM=off` on this laptop).
No Flow push. The waiting Flow stays published on Meta; `WHATSAPP_WAITING_FLOW_ID` is unchanged.
Done when an old Keep/price/Accept tap gives one refusal line, the form shows Close only, and Cancel still cancels.

**Step 3: ride page** (builder: `webview`). Needs step 1. Ships in the same server deploy.
Files: apps/api-gateway/widget/ride/ride.js (around 4473–4660), apps/api-gateway/widget/ride/ride.html (419–426, 621–631),
test/ride-page-waiting-webview.test.js.
- The card shows whenever the ride has `waiting.arrivedAt`. It no longer depends on `deal` or `ngnPerMinute`.
- Free countdown and bar: unchanged. The note under it: see Q2a.
- After the free minutes: time only (Q2b). No figure in naira, no dot for money.
- Commented out: the deal branch, `maybeWaitSheet`, `openWaitSheet`, `fillWaitSheet`, `sendWaiting`, their
  listeners, the `#d-wait-act` button and the `#sheet-wait` sheet. Check that `SHEETS`/`openSheetId` work without `sheet-wait`.
- Kept: the after-start line `#d-wait-done`. It shows only when a fee was recorded before the switch.
Done when the timer counts down, then counts up with no price, button or sheet. A ride with an old
recorded fee still shows its line. The test file passes.

**Step 4: driver app** (builder: `driver-app`). Needs step 1 deployed.
Files: app/driver/arrived.tsx, app/driver/group-trip.tsx, lib/driver-session.tsx,
__tests__/regression-arrival-contract.test.mjs.
- Commented out: the `<DriverWaitingDeal>` render (solo and per seat), the `<WaitingUnpaidSheet>` render, the
  `unpaid` state, the `result.kind === 'waiting'` branch and the `startAnyway` function on both screens. In
  driver-session.tsx: the `WAITING_UNPAID` error handler, and `canConfirmWaiting: true` / `startAnyway` in both
  `ride:start` sends. Without `canConfirmWaiting` the server never stops this app's Start, even if the switch is
  turned on later.
- Kept: the timer ("Free wait: 4:12 left", then "Waiting 8:20"), its colours, and "Rider didn't show — cancel trip".
- Left as files, not rendered: components/driver-waiting-deal.tsx, components/WaitingUnpaidSheet.tsx.
Done when the arrived and group screens show only the timer, Start goes straight to the code and then the trip,
and the arrival-contract test is updated to expect no `canConfirmWaiting`. Lint, types, tests and release build all pass.

**Step 5: rider app** (builder: `rider-app`). Needs step 1 deployed. Not at the same time as step 4.
Files: components/rider/waiting-card.tsx, app/rider/active-trip.tsx, __tests__/ (a card test).
- `WaitingCard`: shows whenever `waiting` is present. The `ngnPerMinute`/`deal` gate on line 49 is commented out.
  The free countdown is kept. Note: Q2a. After the free minutes: time only (Q2b). The deal branch and the money
  meter branch are commented out.
- `WaitingDealSheet`: the whole component is commented out, with its import.
- active-trip.tsx: commented out are the sheet's state, the auto-open effect (`waitingAskKey`), the local
  `answerWaiting`, the `<WaitingDealSheet>` and the `onAnswer` prop.
- Kept: `WaitingLine` after the start (old recorded fees only).
- Not touched (unreachable, shared with the driver side or harmless): lib/waiting.ts, lib/waiting-deal-api.ts,
  lib/ride-session.tsx, lib/push-routing.ts (old waiting pushes still open the trip), lib/trip-code.ts.
Done when the card counts down, then counts up with no price, button or sheet, and no sheet opens by itself.
Lint, types, tests and release build all pass.

After the builders: `reviewer` after each step, `ux` (card, ride page, chat refusal line), then `adversary` and
`regression`, then `memory` (also updates the auto-memory waiting-price-and-nin.md).

## 4. API contract
No new endpoint. No field removed or renamed.
- POST /rides/:rideId/waiting and POST /ride-page/waiting: same request `{ action, ngn }`. When off:
  `409 { error: "<Q2c>", code: "WAITING_FREE" }` (ride page: its usual PageError shape). A bad body is still 400.
- The `waiting` block (GET ride, ride page state, driver snapshot, `ride:waiting`): same fields. When off:
  `ngnPerMinute: 0`, `freeSeconds` = the base 5 min, `deal: { rates, baseFreeSeconds, rateNgn: null, agreedAt: null, offer: null, offersLeft: 0 }`.
- `ride:start`: same payload. `canConfirmWaiting`/`startAnyway` are still accepted and have no effect when off.
  `WAITING_UNPAID` is never sent.
Apps already on phones: the timer keeps working. After 5 min the old rider app and old page show "Waiting price"
with "Keep driver waiting". Any send gets the refusal line. The old driver app shows "Free waiting is over.
Waiting for the rider's price." until the OTA. Nothing is charged and Start is never blocked.

## 5. Data changes
None. The columns `waitingRateNgn`, `waitingAgreedAt`, `waitingOffer*`, `waitingFeeNgn`, `waitingPaid`, `waitingStoppedAt`
and the WAITING_FEE enum values stay, ready for switching back.

## 6. Scale check
- API servers keep no user state in memory: yes. The switch is an env var, the same on every process.
- Bot state in a shared store: yes, unchanged (Redis).
- Slow work on a queue: yes. Nothing new. Waiting payouts stay in wallet-service on Kafka.
- Two drivers accept the same ride: yes, unchanged.
- Double tap can't double charge: yes. No new charge path. The old holds keep their claim-once rows.
- Duplicate webhooks ignored: yes, unchanged.
- Driver locations in a geo store: yes, unchanged.
- Location updates capped: yes, unchanged.
- Nearby drivers indexed: yes, unchanged.
- Live tracking over websockets: yes. `ride:waiting` is simply no longer sent.
- Every new query uses an index: yes. No new query. One fewer: the free-wait sweep skips its query every 20 s.
- No N+1, lists paginated: yes, no new list.
- Migrations without long locks: yes, no migration.
- Heavy reports on a replica: not sure. Studio counts are untouched, and the replica question is older than this plan.
- Outside calls with timeouts: yes. Fewer WhatsApp sends.
- Under provider rate limits: yes. Fewer messages and pushes.
- Cost per ride: yes. It goes down (no ask message, no counter or agreed messages).
- Rate limits on routes: yes. The existing 20 a minute on both waiting routes stays.
- Feature flag without a deploy: yes. `WAITING_PRICE` in .env plus pm2 restart, no code deploy (for backend and chat).
- Old app versions keep working: yes, see section 4.
- Rollback written and tested on staging: not sure. We have no staging; it is tested locally by flipping the switch in tests.
- Logs/metrics/alerts: not sure. No new metric. A spike in 409 WAITING_FREE would show old apps still trying (logged only).
- Load test at target peak: not sure. ARCHITECTURE.md has no targets. This change removes load, so nothing is added.

## 7. Rollout
Flag `WAITING_PRICE` (off|on), default **off**. Timi's call is for everyone at once (this switches a charge off),
so there is no small group first.
Deploy: Timi runs the read-only count first, then server (pull, build, pm2:restart; ride page included), then `ota:driver` (ships both sides).
Server first because it alone stops the charging, and old apps are safe against it. The OTA only tidies screens.
No migration. No `flow:push`.

## 8. Rollback
- Charging back for old apps and the chat: set `WAITING_PRICE=on` in the server .env, then `pm2:restart`.
  The OTA'd apps and the new ride page would still hide the deal (it is commented out there).
- Fully back: revert the step 3–5 commits (uncomment), redeploy the server, `ota:driver`, `WAITING_PRICE=on`.
- Bad server deploy: revert the step 1–3 commits and redeploy. There is no data to undo.

## 9. Risks and open questions
Risks
- The timer disappears if new card code still depends on `deal` or `ngnPerMinute`. Builders must test a block
  with `ngnPerMinute 0` and with no `deal`.
- Until the OTA, old rider apps open the deal sheet once at 5 min, and old driver apps say "waiting for the
  rider's price". Sends are refused. Accepted by Timi.
- A ride page open in a browser during the deploy shows the old sheet until it reloads. It gets refused too.
- Drivers with an agreed price at deploy lose that pay (Q3).
- Backend tests read the switch at call time. On this laptop .env overrides process.env (run-with-env), so tests
  must set it inside the file after load. The builder must check that the in-process gateway sees it.
- Scale "not sure" lines: no staging for the rollback test, no metric for the switch, no load targets.
Open questions for Timi
- Q1: backend behind the `WAITING_PRICE` switch (code kept, unreachable), with the UI literally commented out
  in the page and apps. OK?
- Q2 wording (proposed smallest change; nothing changes without your say):
  a) Under "Free waiting 4:12" the note says "Then agree a price, or cancel" (page and app). Proposal: no note.
  b) After 5 min, the card said "Waiting price · Free waiting is over · [Keep driver waiting]". Proposal: label
     "Waiting time", figure "8:20" (time since the driver arrived, like the driver's "Waiting 8:20"), no note.
  c) Refusal for old apps, old chat buttons and the old form. Proposal: "Waiting is free now."
  d) WhatsApp arrival message line "Free waiting: 5 min." Proposal: keep as is (or drop it, your call).
- Q3: agreed but not started at deploy: free, driver not paid the agreed price. OK?
- Q4: a fee already held at the start: pay the driver at the end (recommended, no new code) or give it back?
- Q5: do the terms, the website or the "Why Wheelers" doc mention a waiting fee? Not checked here.
- ARCHITECTURE.md has no load targets (peak riders, drivers online, rides per hour). Not needed for this change.
