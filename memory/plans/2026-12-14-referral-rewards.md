# Referral rewards: plan and design (14 Dec 2026)

Status: PLAN ONLY. No code until Timi says go.
Mock-ups: https://claude.ai/artifact/TUwQ3GLJFDbyFfrn4TP393 (14 Dec).
Decided by Timi 14 Dec: D1 remove the old cashback code, D3 fee credit on every trip with two driver balances, D4 expiry push plus in-app display, D5 two short terms pages (riders, drivers) linked from one line in the app and on WhatsApp.
Source of the rules: Google Doc "Wheelers Referral Programme: Terms and Conditions" v1.5
(https://docs.google.com/document/d/1pjlkJzoqGbXBFZwP0pN8eDxTh_FqVrAvEzxAHOjZP_k/edit).

## 1. The rules being built

| Who invites | Who they invite | Reward | Spend on | Withdraw | Expires | Monthly cap |
|---|---|---|---|---|---|---|
| Rider | Rider | ₦500 ride credit | Wallet-paid rides only | No | 40 days after being added; leftover removed | None |
| Driver | Driver | ₦500 cash | Anything (wallet balance) | Yes | No | 25 per month, both driver kinds together |
| Driver | Rider | ₦500 fee credit | What the driver owes Wheelers (fees), used before cash | No | No | (same 25) |

- **When it's paid:** once per invited person, when that person's first ride ends and is paid. For an invited driver, it's their first trip as a driver after approval.
- **Who counts as invited:** only a new person, whose phone number has never been on Wheelers. The code comes from the link (automatic) or is typed at sign-up.
- **A driver driving their own invitee's first ride:** counts, as long as the rider pays.
- **Someone who is both rider and approved driver:** rewarded as a driver.
- **Riders inviting drivers:** no reward.
- **Clawback:** if the first ride is refunded, charged back or found fake, the reward is taken back. Unused credit is removed. Cash is debited from the wallet, which may go below zero.
- **Privacy:** the person who invited you sees only your first name, your join date, and Rode / Not yet.

Already true in the system:
- Every fare is at least ₦2,600 (`MIN_FARE_NGN`). So the "₦2,600" question is already answered and no extra minimum-fare rule is needed.

## 2. What exists today (reuse, don't rebuild)

| Piece | Where | Keep / change |
|---|---|---|
| Codes, links, apply (app, WhatsApp, link auto) | `referral.client.ts`, `referral.route.ts`, `join-page.ts` | Keep |
| `Referral` row per invited person (referrer, referred, status, firstRideId) | schema | Keep; add what kind of reward it earned |
| `ReferralCashback` (amount, remaining, status, freezesAt) + `ReferralCashbackUsage` (RESERVED → SETTLED / RELEASED per ride) | schema + client | Reuse as the **credit bucket** for ride credit and fee credit |
| Freeze / unlock (`FROZEN`, `ReferralCashbackUnlock`) | client + job | **Remove the code (D1).** Expiry replaces it (credit becomes `EXPIRED`, no unlock). Tables and old rows stay (additive-only DB) |
| 5-minute job `settleQualifiedRideRewards` (rider rides only) | `referrals/jobs.ts` | Keep as the safety net; the main trigger moves to ride completion |
| Old amounts ₦1,000 / ₦500 no-ride, `settleExpiredNoRideRewards`, `NO_RIDE_EXPIRED` | client consts + job | **Remove the code (D1).** Replace with the table above |
| `REFERRAL_REWARDS=on` switch (off today) | client | Keep as the launch switch |
| Cashback applied at **request** time off the suggested fare | `ride.handler.ts` | **Move** to payment time, on the agreed fare, wallet only |
| Driver wallet may go below zero for cash fees (`mayOwe`, ₦1,000 limit) | `wallet.client.takeCashRideFees` | Reuse; fee credit plugs in here |

## 3. Architecture

### 3.1 Data (additive migration only)

- **New table `ReferralReward`**: one row per completed referral, and the single source of truth for "was this person paid for, and how".
  - Fields: `referralId` (unique), `referrerId`, `kind` (RIDE_CREDIT | DRIVER_CASH | FEE_CREDIT | OVER_LIMIT | NONE), `amountNgn`, `monthKey` (e.g. 2026-12, Lagos time), `qualifyingRideId`, `status` (PAID | REVERSED), `createdAt`, `reversedAt`.
  - Index: `(referrerId, monthKey, kind)` for the 25-a-month count.
  - The unique `referralId` makes paying twice impossible.
- **`ReferralCashbackType`:** add `RIDE_CREDIT` and `FEE_CREDIT`. The old types stay for old rows.
- **`ReferralCashback`:** add a nullable `rewardId`. For fee credit, `freezesAt` is null (it never expires).
- **`TransactionType`** (wallet ledger), added:
  - `REFERRAL_CASH`: platform debit, driver credit.
  - `REFERRAL_FEE_CREDIT`: platform debit, driver credit, equal to the fees the credit paid.
  - `REFERRAL_RIDE_CREDIT`: platform debit, covering the rider's credit so the driver gets the full fare.
- **`Referral`:** add `kind` (RIDER | DRIVER), decided when it completes, and `qualifyingRole` (as rider / as driver).
- **New table `RetiredPhone`**: a hash of a phone number when an account is deleted. A code applied by a phone on this list is refused, which enforces "phone never used on Wheelers".

Fees keep their normal ledger lines (WhatsApp fee, levy, commission). Referral money is always a separate line paid by the platform wallet. So the accounts show fee revenue and referral spend separately, and nothing in the fee code changes.

### 3.2 Flow 1: a referral completes (event-driven, plus the job as a safety net)

```
RIDE_COMPLETED (wallet-service settles money first)
   └─ gateway consumer → referralRewards.onRideCompleted(rideId)
        1. find the Referral where referred = the rider of the ride, OR referred = the driver's user
           (first completed ride as rider, or first completed trip as driver), status PENDING
        2. skip if: the ride was not paid (cash counts once it ends), it is a group ride,
           or REFERRAL_REWARDS is off
        3. decide the kind:
             referrer has an approved driver profile?
               invited completed as DRIVER → DRIVER_CASH
               invited completed as RIDER  → FEE_CREDIT
             else (referrer is a rider)
               invited completed as RIDER  → RIDE_CREDIT
               invited completed as DRIVER → NONE (riders aren't paid for drivers)
        4. driver kinds: lock the referrer (pg_advisory_xact_lock on the referrer id),
           count PAID driver rewards with this monthKey; 25 already → kind OVER_LIMIT, amount 0
        5. one transaction: Referral → QUALIFIED_RIDE + firstRideId; ReferralReward row;
             RIDE_CREDIT  → ReferralCashback(type RIDE_CREDIT, ₦500, freezesAt = now + 40 days)
             FEE_CREDIT   → ReferralCashback(type FEE_CREDIT, ₦500, no expiry), then 3.4 step "clear debt"
             DRIVER_CASH  → wallet credit ₦500 (REFERRAL_CASH) from the platform wallet
        6. after commit: tell the referrer (push / WhatsApp line, see 4.4)
```

- **Idempotent:** the unique `ReferralReward.referralId` plus the PENDING check.
- **Redelivered events:** do nothing.
- **Missed events** (gateway down): the 5-minute job runs the same function over PENDING referrals that have a completed ride.

### 3.3 Flow 2: a rider spends ride credit (wallet rides only)

- Credit is applied when the **wallet hold is created**, on the agreed fare, at every place a hold is made:
  - the app: `rides/app-accept.ts`
  - the ride page and the chat: `rides/whatsapp-ride.service.ts`
  - WhatsApp Flows: `whatsapp-flows/flow-endpoint.ts`
- **One shared function** `reserveRideCreditForHold(rideId, riderId, agreedFare)`:
  - takes only RIDE_CREDIT rows that are AVAILABLE and not past `freezesAt`, oldest first (existing ordering)
  - creates the `ReferralCashbackUsage` RESERVED rows
  - holds `fare − credit` from the wallet
- **Ride completes:** `completeRideHoldWithDriverPayout` gets `creditNgn`.
  - The driver is paid on the **full fare**.
  - The rider's hold covers `fare − credit`.
  - The platform wallet adds `creditNgn` (REFERRAL_RIDE_CREDIT).
  - The usages go to SETTLED.
- **Ride cancelled** (before start): `releaseRideCashback`, which already exists at every cancel point. The credit goes back with its **original** expiry date.
- **Cash rides:** credit is never reserved. The pay sheet says "Ride credit is for wallet rides".
- **Remove** the old request-time cashback in `ride.handler.ts`: it applies the credit to a suggested fare before bidding, which is wrong now that the rider names the price.

### 3.4 Flow 3: a driver's fee credit pays fees

The rule: whenever a driver's fees for a trip are taken, the fee credit pays them first.

| Moment | What happens |
|---|---|
| Wallet ride paid out (`completeRideHoldWithDriverPayout`) | Fees are taken as today. Then `use = min(feeCredit, feesThisTrip)` and the driver wallet gets a REFERRAL_FEE_CREDIT credit for `use`. The driver nets more, and the fee lines are unchanged. |
| Cash ride fees (`takeCashRideFees`) | The fee debit happens as today (it may go below zero). The same `use` credit follows in the same transaction, so the debt shrinks or never appears. |
| Fee credit granted while the wallet is below zero (T&C example H) | Immediately credit `min(₦500, debt)`. The rest stays as fee credit. |

- Usages are recorded as `ReferralCashbackUsage` (rideId, or a "debt" reference) for the audit trail.
- **Order and locking:** fee credit rows are locked `FOR UPDATE` inside the same money transaction, so two trips ending together can't spend the same credit.

### 3.5 Flow 4: expiry (riders only)

- The job changes `freezeExpiredCashbacks` into `expireRideCredits`: RIDE_CREDIT rows past `freezesAt` with something left become `EXPIRED`, and the leftover is zeroed and recorded.
- No unlock: new referrals no longer touch old credit (remove `usedToUnlockCashbackId` use in apply).
- **Notice (D4):** 3 days before an end date, one push (app) or chat line (WhatsApp): "₦500 ride credit ends on 14 Jan. Use it on your next wallet ride." Sent once per credit row (`remindedAt` column) so the job never repeats it.
- **In the app:** each ₦500 shows its end date on Invite friends, the wallet's Ride credit card, and My referral code on WhatsApp; Home shows "₦500 ride credit ends in 3 days" in the last 3 days; history gets a "Ride credit ended" line.
- **Old scheme (D1):** the old code is removed. REFERRAL_REWARDS has been off, so few old rows should exist; at launch a one-off script closes any old AVAILABLE or FROZEN rows (status EXPIRED, rows kept). Count them first and show Timi before running.

### 3.6 Flow 5: clawback (admin)

- **Admin Referrals page:** a "Take back reward" button on a reward row.
- It reverses in one transaction:
  - **RIDE_CREDIT / FEE_CREDIT:** remove what's unused. What was already spent stays spent.
  - **DRIVER_CASH:** wallet debit REFERRAL_CASH, allowed below zero (`mayOwe`), audited.
  - Status changes to REVERSED. The 25-a-month count ignores REVERSED rows.
- **Automatic trigger:** a refund or dispute that fully refunds the qualifying ride calls the same reversal.

### 3.7 Guards (the adversary list)

| Attack | Guard |
|---|---|
| Invite yourself with a second number | One person per phone; can't use your own code (exists); RetiredPhone stops delete-and-rejoin |
| Fake rider plus a short ride to farm driver fee credit | Allowed by Timi (own invitee is fine if paid); every ride is ≥ ₦2,600 and the fees on it cost more than the ₦500 earned |
| Driver farms 25 × ₦500 cash with fake drivers | A driver must be approved (papers, face photo) and finish a paid trip; the cap is 25; admin clawback; a report of "same device / same bank account" referrals on the admin page |
| Race: two completions push past 25 | Advisory lock per referrer plus the count inside the transaction |
| Race: double-spend of credit | Row locks plus RESERVED usages (exists) |
| Code added after the first ride | Apply refuses if the person already has a completed ride as rider or driver |
| Old accounts re-using the link | Link auto-apply only within 24 h of the account being created (exists, 3b2bac0) |
| Credit on a cash ride | Reserved only at wallet-hold creation |
| Replay of RIDE_COMPLETED | Unique reward per referral |

## 4. Design (screens and messages)

Visual mock-ups come next, as for Invite friends. Here is what each screen needs.

### 4.1 Rider app: Invite friends (already redesigned in 7e443a9)
- Under the code card: a **Ride credit** line, for example "₦1,000 ride credit · ₦500 ends 20 Jan". Tap it to see each ₦500 with its end date.
- Friend list unchanged (Rode / Not yet). A Rode row shows "+₦500".
- One line at the top: "Invite a friend and get ₦500 ride credit after their first ride. Terms ›" (link to the riders terms page).
- **Rider wallet:** two cards, Wallet balance (add, withdraw) and Ride credit (amount, each ₦500's end date, "For wallet rides. Can't be withdrawn."). History lines: Ride credit +₦500, Ride credit ended.

### 4.2 Rider: paying (app, ride page, WhatsApp)
- **Wallet pay sheet:** "Ride credit −₦500" line above the total, and "You pay ₦2,100".
- **Cash option:** small text "Ride credit is for wallet rides".
- **WhatsApp chat:** the add-money / confirm message shows "₦500 ride credit used".
- **Receipt:** a "Ride credit" line.
- The ride page and the app must look the same (webview-first rule).

### 4.3 Driver app: Refer drivers and riders (Me tab)
- One line at the top: "Invite a driver for ₦500 cash, or a rider for ₦500 fee credit, after their first ride. Terms ›" (link to the drivers terms page).
- Code, link and QR (exists).
- Three numbers: **Cash earned** (withdrawable), **Fee credit** (left), and **This month 7 / 25**.
- List of invited people: first name, Joined date, Rode / Not yet, and what it earned (₦500 cash / ₦500 fee credit / "Over the limit").
- At 25: "You've reached 25 this month. New ones count from 1 January."

### 4.4 Driver app: money screens
- **Wallet, two balances (D3):** Spendable (trips + referral cash, withdraw) and Fee credit (pays Wheelers fees first, every trip, can't be withdrawn). The wallet API returns `spendableNgn` and `feeCreditNgn` separately; `balanceNgn` stays as today for old apps. Withdraw checks only spendable. History tabs: All / Spendable / Fee credit.
- **Ride complete (payout):** a new line "Fee credit +₦330" when it paid the fees.
- **Wallet history:** "Referral cash +₦500", "Fee credit used".
- **Owing banner:** owed amounts already take fee credit into account.

### 4.5 Notifications (one short line each)
- Rider: "Your friend took their first ride. ₦500 ride credit added, use it by 20 Jan."
- Driver: "₦500 added to your wallet for inviting a driver." / "₦500 fee credit added for inviting a rider."
- Rider, 3 days before expiry: "₦500 ride credit ends on 20 Jan."
- WhatsApp riders get the same lines in the chat. App users get a push.

### 4.6 WhatsApp
- **Quick Actions → My referral code:** code, the one line, the ride credit with the nearest end date, and the riders terms link. The forward message stays as today.
- Same code and same balance in the app and on WhatsApp. Each shares its own link: the app shares app.wheelersng.com/join/CODE, the chat shares the wa.me link.

### 4.6b Terms pages (D5)
- Two short pages on the website (Wheelers-Frontend, beside /terms): `wheelersng.com/referrals/riders` and `wheelersng.com/referrals/drivers`. Seven numbered lines each (wording in the mock-up), and a link to the full Referral Programme Terms.
- The app and WhatsApp show only the one line and "Terms ›".
- Note: the website repo has no builder in CLAUDE.md. I build it myself, audited like the rest.

### 4.7 Admin
- **Referrals page:** the rules table (new amounts), rewards by kind and month, drivers at the cap, the Take back button, the suspicious-referral report, and a spend total (ride credit + fee credit + cash).

## 5. Steps (backend first; one builder per step; each audited)

| # | Builder | Step | Depends on |
|---|---|---|---|
| 1 | backend | Migration (ReferralReward, enum values, rewardId, remindedAt, RetiredPhone, TransactionTypes); constants; `REFERRAL_RULES` updated; old-scheme code removed (D1) | — |
| 2 | backend | `onRideCompleted` reward engine (kinds, cap, idempotent) plus the job as safety net; expiry job replaces freeze/unlock | 1 |
| 3 | backend | Ride credit at wallet-hold time in the three hold paths; payout with platform top-up; remove request-time cashback | 1 |
| 4 | backend | Fee credit in payout and cash fees, plus clearing debt on grant | 1 |
| 5 | backend | APIs: rider summary (credit, end dates), driver summary (cash, fee credit, month count), list with "earned"; admin reversal and report | 2–4 |
| 6 | backend | Notifications (push and WhatsApp lines) | 2 |
| 7 | webview | Ride page pay sheet: credit line, cash note, receipt line | 3, 5 |
| 8 | whatsapp-bot | Chat confirm, receipt line, Quick Actions credit line | 3, 5 |
| 9 | rider-app | Invite friends credit line; pay sheet credit line; cash note | 5 |
| 10 | driver-app | Refer page (cash / fee credit / x of 25 / list); payout "Fee credit" line; wallet history labels | 5 |
| 11 | backend | Admin Referrals page updates | 5 |
| 12 | (website) | The two terms pages in Wheelers-Frontend | — |
| 13 | backend | One-off script: count and close old-scheme cashback rows (D1), run only after Timi sees the count | 1 |
| — | reviewer after every step; ux after 7–10; adversary + regression before merge | | |

**Launch order:** server first with `REFERRAL_REWARDS` still off, then the OTA, then turn it on. Old apps keep working: their fields are unchanged and only new fields are added.

## 6. Tests (named, real entry points)
- `referral-rewards-engine`:
  - all five kinds
  - redelivery pays once
  - the 26th is OVER_LIMIT
  - two simultaneous completions at 24 give exactly 25 paid
  - a Lagos month boundary (ends 00:10 on 1 Jan counts for January)
- `referral-ride-credit`:
  - wallet hold with credit, driver paid the full fare, platform line
  - cancel returns the credit with its original expiry
  - cash ride doesn't touch credit
  - oldest credit used first
  - expiry at 40 days
- `referral-fee-credit`:
  - covers wallet ride fees
  - covers cash fees
  - clears debt on grant
  - can't be withdrawn
  - two trips at once can't double-spend
- `referral-clawback`: each kind; cash can go below zero.
- `referral-guards`:
  - code after the first ride refused
  - retired phone refused
  - own code refused
  - rider inviting a driver earns nothing
- Regression: the existing referral, wallet, cash-rides, booking and payout suites.

## 7. Decisions for Timi (D1, D3, D4, D5 answered 14 Dec; D2 still my proposal)

- **D1. Old cashback** (from the old ₦1,000 / ₦500 scheme, some FROZEN).
  - **Timi: remove the old cashback code.** Old rows are closed by the step-13 script after he sees the count.
- **D2. Referrals already PENDING at launch.**
  - Proposal (not answered): they follow the new rules if the first ride ends after launch.
- **D3. Fee credit on wallet rides.**
  - **Timi: every trip.** The driver sees two balances, Spendable and Fee credit.
- **D4. Notifications on expiry** (3 days before).
  - **Timi: yes, a notification, and shown in the app.**
- **D5. Where riders read the terms:** **Timi: separate short terms pages for riders and drivers**, one line in the app and on WhatsApp, the link for details (4.6b).
