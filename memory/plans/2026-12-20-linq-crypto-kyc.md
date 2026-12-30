# Linq: naira ⇄ crypto, crypto ride pay, and our own crypto KYC (plan, 20 Dec 2026)

Timi, 20 Dec: "integrate them so users can deposit naira, get crypto and do wallets … riders pay crypto and it gets converted to naira … Linq said we do KYC ourselves … face verification and BVN once they wanna use crypto wallet … use their rate from Linq … plan architecture and design."

Status: GO (Timi, 20 Dec). Flows designed first: canvas "Crypto KYC and Linq flows" https://claude.ai/artifact/WgQwPh3XCNVMMRUm48ph9h (18 screens, 21 Dec). Designs OK'd 21 Dec. Step 1 (backend KYC) BUILT 21 Dec: commit 1b17337, not pushed, 18 tests (see 'Step 1 as built' below).
Built 21 Dec, none pushed:
- Backend: 1b17337 (KYC), 4e461b5 (queue says why), 4a09695 (updatedAt), 2646659 (WhatsApp crypto page: verify in the app first, GET /wallet/own verifyFirst), 2225b30 (a BVN on another account uses up a try and the limit is checked first, so no BVN probing; reasonCode NO_MATCH/IN_USE).
- Admin site (Wheelers-Frontend): d8051e7 Crypto checks page + `crypto-kyc` tick.
- App: afc6892 + a80f7d0 verify flow (step 4, in-app browser for the Prembly page), c1ea29f rider only sees our own words for errors (kycErrorText, notPassedText).
- Tests: backend crypto-kyc 18/18, related 97/97; app 757/758 (old hydrateBidRecords).
- OTA is enough: expo-web-browser is in every store build since the first commit.
- e0369ce: PREMBLY_ORG_ID optional (not shown in the dashboard; API reference needs the secret key only).
- Prembly workflow "Wheelers crypto KYC" built and live in Production 21 Dec (id 53e3cb5c-5d44-45c5-80b5-59aeb49e9f74): BVN only, selfie video + face match 75%, AML (sanctions, PEP, adverse media), Manual Approval Review on every check (Admin role) while testers only; address step removed; webhook left for Timi (secret token).
- Still blocked: steps 2, 2b, 3 (Linq docs).

## 0. Before anything
- **The Linq API key and webhook secret were pasted in chat on 20 Dec.** Rotate both in the Linq dashboard. The new ones go only into the server `.env` as `LINQ_API_KEY` and `LINQ_WEBHOOK_SECRET`. They never go in chat, git or memory.
- **Linq's docs are behind a login** (switch.uselinq.xyz/dashboard/docs). Every Linq endpoint name below is a placeholder until Timi pastes the docs, or saves them as a PDF in Downloads. The design does not depend on the names.
- **Legal (see 2026-12-19-crypto-compliance.md).** The safe model was: the partner does KYC and conversion in its own flow, and Wheelers only ever touches naira. "We do KYC ourselves" moves us closer to being the customer-facing crypto service, which is what the CBN rules licence. So:
  - Build it, but behind `CRYPTO_KYC=testers` and `LINQ=off|testers|on`.
  - No real money for non-team users until a lawyer reads the Linq agreement.
  - Ask Linq for its CBN registration, its SEC status, and in writing whose customer the rider is.

## 1. What riders get
1. **Verify once** before the crypto wallet opens: legal name, date of birth, BVN, a live selfie matched to the BVN photo, and home address.
2. **Buy crypto with naira.** Pick a coin and chain, enter naira, see Linq's rate, pay, and the coins land in the rider's own wallet address.
3. **Cash out crypto to naira.** Send from their own wallet. Linq pays naira into their Wheelers naira wallet.
4. **Pay a ride with crypto.** The fare in USDC at Linq's rate. Linq turns it into naira, the naira lands in the rider's wallet, and the ride is paid from the wallet as today. The driver only ever sees naira.
5. **Chains:** only those Linq supports, crossed with ours (Stellar, Solana, Base). The list comes from Linq, not code.
6. **Rates everywhere** (balance in naira, quotes, ride prices) come from Linq. Quidax stays only as a fallback for showing the balance, never for a deal.

Drivers: still no crypto (Timi, 19 Dec).

## 2. The key design choice: Wheelers never touches the crypto or the conversion
The trick is that every rider already has a real Nigerian bank account number, their Paystack virtual account (Titan).
- **Crypto → naira:** we ask Linq for a pay-out order whose bank account is the rider's own virtual account. Linq gives a deposit address. The app sends the coins there from the rider's own keys. Linq pays naira to the account, and our existing Paystack deposit webhook credits the wallet. No new money code on our side.
- **Naira → crypto:** Linq's buy order delivers to the rider's own wallet address (one they proved they own). The rider pays Linq directly, by transfer to the account Linq gives, or by Linq's link. Wheelers never moves the naira for a crypto buy.
- **Pay a ride with crypto** = a pay-out order for exactly the fare (plus Linq's fee), then the normal wallet payment. The ride books only after the naira lands. If Linq is slower than the offer window, the offer may go first. We need Linq's real pay-out time before choosing this (D3).

Why: no float, no custody, no second ledger. The naira side is the wallet we already trust.

## 3. KYC design (ours)
### Tiers
| Tier | What we collect | Opens | Limit (D2, proposal) |
|---|---|---|---|
| 0 | nothing new | naira as today | none |
| 1 | legal name, date of birth, BVN (checked), live selfie matched to the BVN photo, home address, sanctions/PEP check | crypto wallet, buy, cash out, ride pay | **₦75,000 a day** (Timi, 20 Dec), all crypto moves together |
| 2 (later) | NIN (we already check it), proof of address, source of funds | higher limits | ₦5,000,000 a month |

### Who checks: Prembly, its hosted SDK (Timi, 20 Dec: "use Prembly")
Read from docs.prembly.com on 20 Dec 2026.

**The flow in the app:**
1. The rider taps Verify.
2. Our server makes a one-time `kycRef` and opens Prembly's **`PremblyWorkflow`** (package `prembly-react-native-kyc` v2), with:
   - `prefill`: the BVN the rider typed on our screen.
   - Their first name, last name and email. All three are required by Prembly. The email is the account's own (every app account has one; the email step can't be skipped), sent by the server and never asked for again (Timi, 21 Dec). First and last name come from the name on the Details screen.
   - `metadata: { kycRef }`. Never the user ID in plain view, and never the BVN: Prembly removes a used prefilled BVN from metadata anyway.
3. Inside Prembly's screen:
   - **Active liveness:** a prompted head movement, which is better than our own capture.
   - **BVN with face:** Prembly matches the selfie to the BVN photo in the banking registry.
4. Prembly sends the **"SDK session completed"** webhook to `POST /kyc/prembly/webhook`.
   - We check `X-Prembly-Signature` and ignore duplicates.
   - **Then we always fetch the session ourselves** (`GET /api/v1/checker-widget/sdk/sessions/{session_id}/` with the secret key and `x-organisation-id`).
   - We act only on that answer, never on the phone's callback (Prembly says the same).
5. **Same server step, sanctions:**
   - `POST /api/v1/verification/aml-screening/aml-with-id/` screens the name *as the registry holds it*, not as typed.
   - Clear: VERIFIED. Potential or exact match: REVIEW.
6. Notify (push, in-app, email, WhatsApp) and open "Create your wallet".

**What Prembly keeps, and what we keep:**
- Prembly keeps the selfie and the registry data on its dashboard. Admin opens it there by session ID.
- We keep:
  - kycRef and the session ID.
  - verification_status and the confidence score.
  - BVN last 4 + hash.
  - Name and date of birth as the registry returned them.
  - Address.
  - The AML result and list name.
  - Who reviewed it, and when.
- **No selfie or BVN photo ever touches our servers.**
- Still needed: Prembly's data agreement must cover keeping records for 5 years and letting us export them.

**Scores:**
- Prembly gives a score, not a pass/fail, and the scales differ between checks (the `bvn_w_face` example even shows "Face Match" at 0.04).
- So before launch we run sandbox and team captures, and set `CRYPTO_KYC_FACE_PASS` and `CRYPTO_KYC_FACE_REVIEW` from that real data.
- Borderline scores go to REVIEW, not to rejection (Prembly's own advice).

**The app build: this is a store build, not an OTA.**
- The SDK has native code. Expo Go is out (we already use dev and EAS builds).
- Our app already meets the requirements: React Native 0.81.5, New Architecture on, react-native-webview 13.15.0.
- To add:
  - The microphone permission (iOS `NSMicrophoneUsageDescription`, Android `RECORD_AUDIO`). Liveness uses it.
  - A Google Play note: the SDK lists root and remote-access apps for fraud checks, so Play asks us to explain why. The answer: fraud prevention.
- **Presence-check the native module before loading it** (the 17 Oct OTA crash rule). An older build without it must show "Update the app to verify", never crash.

**Two Prembly extras we use:**
- **Face Gallery:**
  - On VERIFIED, the face is enrolled in our private Prembly gallery (stored at Prembly, not with us).
  - **Step-up check:** a cash-out on a new device, or over ₦50,000, asks for one quick selfie, checked with `verify` against that face. It's one cheap call and stops a stolen phone emptying the wallet.
- **Monthly re-screen:** the whole verified list goes through bulk AML once a month, so someone added to a sanctions list after joining is caught.

**Prembly keys on the server:** `PREMBLY_API_KEY` (exists), plus `PREMBLY_ORG_ID`, `PREMBLY_WIDGET_ID`, `PREMBLY_WIDGET_KEY` (public, goes in the app build), and `PREMBLY_WEBHOOK_SECRET`.

### Checks if the SDK is ever down (fallback: our own screen, Prembly API)
- **BVN:** `bvn` check returns the name, date of birth and photo. The typed name and date of birth must match. Names are compared word by word in any order, allowing one typo and a missing middle name.
- **Face:** a live selfie in the app (blink or turn the head) is compared with the BVN photo by Prembly's BVN-with-face check.
  - Pass: score ≥ the pass line.
  - Grey zone: goes to an admin for review.
  - Fail: try again, at most 3 times a day.
- **Sanctions/PEP:** Prembly's AML screen on the name and date of birth. A hit means admin review, never an auto-pass.
- **One BVN, one account:** a keyed hash of the BVN, unique, the same as ninHash today.
- **Exact Prembly paths get confirmed from their docs**, as we did for vNIN.

### What we keep (and what we never keep)
- Kept:
  - Last 4 digits of the BVN and its hash.
  - Name and date of birth as BVN returned them.
  - Address.
  - Selfie: only on the fallback path. Hosted path: the provider keeps it and admin opens it through the provider's reference.
  - The face score, the AML result, who reviewed it and when.
- Never kept: the full BVN or the BVN photo.
- Records are kept 5 years after the account closes (AML law), with a consent screen first (NDPA).

### Data model (one additive migration)
- `CryptoKyc`: one per user.
  - Status: NONE, PENDING, REVIEW, VERIFIED or REJECTED.
  - Tier, legalName, dob, bvnLast4, bvnHash (unique), address, state, selfieKey, faceScore, amlStatus, consentAt, verifiedAt, reviewedBy, rejectReason.
- `CryptoKycAttempt`: every try with its step, result, reason, IP and device. Used for the 3-a-day limit and for audits.
- `LinqOrder`:
  - userId, kind (BUY, CASH_OUT, RIDE), chain, coin, coinAmount, ngnAmount, rate, fee, Linq's reference, deposit address or pay-in account, status, rideId, expiresAt.
- `LinqEvent`: every webhook by its Linq event ID, so a replay is ignored.
- The old unused `User.bvn` column stays untouched (never written).

### Approved in under 5 minutes, then told (Timi, 20 Dec)
- **Clear pass** (BVN matches, face passes, no AML hit): VERIFIED at once, by machine, in seconds. No human waits on it.
- **Clear fail** (face fails, or the BVN name doesn't match): "That didn't match. Try again" with the reason. At most 3 tries a day.
- **AML hit or near-miss:** REVIEW.
  - The rider sees "We're checking. Usually under 5 minutes."
  - Timi (and anyone with the `crypto-kyc` tick) gets an email and an admin-app push straight away.
  - A review never auto-approves on a timer. If nobody answers, it waits. A real sanctions hit must never pass because the clock ran out.
- **Once VERIFIED, the rider is told everywhere at once** (the same pattern as the driver "You're approved"): a push, an in-app notification, an email if they have one, and WhatsApp.
  - The message: "You're verified. Your crypto wallet is ready."
  - WhatsApp outside the 24-hour window needs a Meta-approved template, `crypto_verified`, sent for approval before launch.
  - Tapping it opens "Create your wallet".
- **The admin page shows the clock:** how long each review has waited. A review over 5 minutes turns red and sends a second email.

### KYC and the 12 words (Timi asked, 20 Dec)
- No clash. KYC says who the person is. The 12 words say who holds the money. We do the first and still never see the second.
- Order: Verify → wallet made on the phone → words shown once → type 3 back. Sending, cash out and ride pay stay off until the words are backed up (already built). Buy and receive work at once.
- One address, one account: already enforced (`ADDRESS_TAKEN`, unique chain+network+address). So a KYC'd person's wallet can't be imported onto someone else's account.
- Import from Phantom/Freighter/MetaMask: allowed only after KYC, and the address still has to pass the signed proof.
- Say plainly once: "Verifying doesn't let us recover your money. Only your 12 words can." Verified does not mean we can restore a lost phone.
- Linq orders: cash out only from the rider's proven address, if Linq reports the sender. Buy delivers only to a proven address.
- Legal: KYC doesn't change the licence question for wallet services (compliance plan s. 9.1(b)).

### Step 1 as built (21 Dec, commit 1b17337, docs re-read that day)
- Prembly session is started by OUR server: `POST /api/v1/compliance-workflow/sdk/sessions/initiate/` with only the documented fields (workflow_id, first_name, last_name, email, prefill.bvn, redirect_url). A BVN prefilled server-side is locked (rider sees it masked). Needs the widget linked to a workflow.
- Result is never taken from the webhook body: always `GET /api/v1/checker-widget/sdk/sessions/{id}/` with the secret key + org id. Only VERIFIED/PASSED/APPROVED pass.
- Webhook signature is HMAC-SHA256 with the PUBLIC key (test_pk_/live_pk_), so anyone can forge it; hence the lookup and a long random token in the URL: `/kyc/prembly/<PREMBLY_WEBHOOK_TOKEN>`.
- AML/PEP: a node in Timi's Prembly workflow (manual review on a hit), not a separate call from us.
- Face Gallery step-up: deferred to the Linq cash-out step (needs an image we do not keep). TM screen-transaction: deferred to step 2b.
- App (step 4): DECIDED 21 Dec (Timi): open session_url in the in-app browser (expo-web-browser), OTA, no native SDK, no store build.
- Env: CRYPTO_KYC=off|testers|on, CRYPTO_KYC_TESTERS (defaults to CRYPTO_OWN_KEYS_TESTERS), PREMBLY_API_KEY, PREMBLY_ORG_ID, PREMBLY_KYC_WORKFLOW_ID, PREMBLY_PUBLIC_KEYS, PREMBLY_WEBHOOK_TOKEN (32+ chars), CRYPTO_KYC_REVIEW_EMAILS, CRYPTO_KYC_REVIEW_BELOW (0-100), PREMBLY_BASE_URL. These replace the CRYPTO_KYC_FACE_* / KYC_PROVIDER names in section 6.
- Routes: GET /crypto-kyc, POST /crypto-kyc/start, POST /crypto-kyc/refresh, GET /crypto-kyc/done, admin GET /admin/crypto-kyc, POST /admin/crypto-kyc/<id>/approve|reject (switch `crypto-kyc`, push kind `crypto-kyc`). Wallet routes answer 403 VERIFY_FIRST for a rider with no wallet and no check.

## 4. Linq integration (backend, `apps/api-gateway/src/linq/`)
- **Client:**
  - Sends `X-API-Key` from `LINQ_API_KEY`, with a 10 s timeout and one retry on reads, never on creates.
  - Every create carries our own idempotency key.
- **Rates:**
  - Linq's rate is cached in Redis for 60 s for display.
  - A deal always takes a fresh quote, held for Linq's lock time, and the order uses that quote and nothing else.
  - fx.ts already says "when the partner is in, its quote replaces this".
- **Webhook** at `POST /linq/webhook`:
  - Checks `X-Linq-Signature` over the raw body with `LINQ_WEBHOOK_SECRET`, using a timing-safe compare (Linq's docs must confirm the exact scheme).
  - Refuses old timestamps.
  - Stores the event once.
  - Moves the order forward only (created → funded → paid → done, or failed / refunded).
- **Never trust the webhook for naira.** The wallet is credited only by the Paystack deposit, as today. Linq's "paid" event just links that deposit to the order.
- **A job** looks up orders stuck past their time, and hands anything odd to a person.
- **Limits:**
  - Checked on our side before every order (tier, day, month).
  - Checked again on the amount Linq reports.

## 4b. Fraud engine: flag, email Timi, Timi freezes or unfreezes (Timi, 20 Dec)
### Prembly Transaction Monitoring does the general rules; we add the Wheelers ones
- Every crypto money move (Linq buy, cash-out, crypto ride pay) is sent to Prembly's `POST /api/v1/fraud/transaction-monitoring/screen-transaction`.
  - We adopt their **Crypto & Blockchain Security** and **Fintech Fraud Prevention** rule groups. Those cover speed spikes, new device with a high amount, and fast withdrawals.
  - The rules start in Draft, then go Active once tuned. Prembly's action is `send_alert` to **our webhook**, not their email, so every alert uses our one email and admin page.
  - `auto_block` is used only for sanctions-type rules, matching D7.
- Prembly can't know about rides. So our own small `risk` module adds the Wheelers-only rules (marked **[ours]** below) and merges both into one RiskFlag.

### How it works
- A `risk` module runs a list of rules on every crypto event:
  - KYC done.
  - Linq order created, funded or paid.
  - Crypto ride paid.
  - Wallet address added.
  - Login from a new device.
  - Phone number changed.
- Each rule that fires adds points and a plain reason with the real numbers: "3 cash-outs in 40 minutes, ₦74,000 total".
- The score decides what happens:

| Level | When | What happens |
|---|---|---|
| Low | 1–39 points | Logged. In a daily digest email at 8 a.m. |
| Medium | 40–69 | Email now. Nothing is stopped. Timi decides. |
| High | 70+, or any sanctions hit | Email now, and **that one order is held** (not paid out) until Timi says go or freeze. The account is left alone until Timi decides. (D7) |

- The rules start with the numbers below. After a month of real data we tune them from what was flagged and what was real (no hand-tuning by feel).

### Rules (first version)
- **Speed** (Prembly TM):
  - More than 3 crypto orders in an hour.
  - A buy followed by a cash-out within 30 minutes (round-tripping).
  - The daily limit hit 3 days in a row.
- **Splitting** (Prembly TM, plus [ours] for "just under ₦75,000"):
  - Several orders just under the limit or a round number (₦74,000, ₦49,900).
  - Many small cash-outs instead of one.
- **New and fast** (Prembly TM: new device + amount; [ours]: within 24 hours of KYC, after a phone change or PIN reset):
  - The full daily limit used within 24 hours of KYC.
  - A cash-out within 1 hour of a new device, a phone number change or a PIN reset.
- **Identity** ([ours]: one phone on 2+ accounts; Prembly SDK device data: rooted phone, remote-access app):
  - One phone or device on 2+ KYC'd accounts.
  - KYC passed only after 2 failed face tries.
  - An IP outside Nigeria, or a known VPN, at KYC or cash-out.
- **Rider → driver laundering** [ours] (riders may offer any amount, so this matters):
  - A crypto ride fare more than 3× the app's own price for that route.
  - The same rider and driver on 3+ crypto rides in a week.
  - A crypto ride under 500 m or under 3 minutes.
  - Crypto paid, then the ride cancelled.
- **Coins:**
  - Coins arriving from an address on a sanctions list (the OFAC list, through a free sanctions API such as Chainalysis's), or from a mixer. Linq may screen too. Ask them.

### The email (Resend, from the templates we already use)
```
Subject: [Wheelers risk] HIGH — Ada O. — ₦74,000 cash-out held

Ada Okafor · +234 80x xxx 1234 · crypto verified 18 Dec
Score 85 (HIGH). Cash-out held.

Why:
• Buy then cash-out within 30 minutes (₦75,000 in, ₦74,000 out)
• New phone 40 minutes before the cash-out
• Same phone also used by another verified account (Bola A.)

Order: CASH_OUT · USDC on Solana · ₦74,000 at ₦1,512/$ · Linq ref LQ-…
Today: ₦74,000 of ₦75,000 used.

Open in admin → https://wheelersng.com/admin/dashboard/risk/<flagId>
```
- **The email has no Freeze or Unfreeze buttons, on purpose.**
  - Mail scanners click every link in an email, and emails get forwarded. A one-click action link could freeze someone by accident, or let anyone holding the email act.
  - The link opens admin, which needs a login + the authenticator, and the decision is made there.
- Phone numbers are masked in the email, the same as in admin.
- The email goes to `RISK_ALERT_EMAILS` (set on the server).

### Freeze and unfreeze (admin, owners and anyone with the `risk` tick)
- **On the risk flag:** Release the held order, Freeze crypto, or Dismiss. Each needs a short reason.
- **Freeze crypto** (new, separate from today's "Freeze withdrawals"):
  - Stops new Linq orders, crypto ride pay and KYC retries.
  - It cannot touch the rider's coins: they hold the keys. It only stops us and Linq from serving them.
  - The rider sees: "Crypto is paused on your account. Chat with support."
- **Freeze withdrawals** (exists) can be ticked as well, for the naira side.
- **Unfreeze:** same place, with a reason. The rider gets "Crypto is back on".
- Every decision goes in the admin activity log (who, when, why).
- **Suspicious transaction reports to the NFIU:** the law wants a report within 24 hours of a real suspicion. The lawyer says whether Wheelers or Linq files. The flag and the decision log are the evidence.

### Data
- `RiskFlag`: userId, the event, score, level, the rules hit with their numbers, held orderId, status (OPEN, RELEASED, FROZEN, DISMISSED), decidedBy, reason, decidedAt.
- `User.cryptoFrozenAt` + `cryptoFrozenReason`, the same as withdrawalsFrozen today.

## 5. Screens
**App (riders only):**
- Crypto tab, locked: a "Verify to use crypto" card.
- Verify flow (3 steps, short words; Timi, 21 Dec):
  1. Details: full legal name (prefilled from the profile, the rider can edit it), date of birth, home address, state. **No email field**: we already have it from sign-up.
  2. BVN, with the consent tick.
  3. Selfie (live, front camera). Then Verified, or "Verifying your details" (under 5 minutes) for review.
- An edited name is saved only on the KYC record, never written over `User.name`. The name check against BVN uses the edited one.
- Rejected: says why in plain words and what to do.
- **Buy:**
  - Coin and chain → naira amount → Linq's rate, fee and what arrives → Confirm → pay screen (Linq's account or link) → "On its way".
- **Cash out:**
  - Coin and chain → amount → what naira lands → Face ID → the app sends to Linq's address → "₦X on its way to your wallet".
- **Pay sheet on a ride:** "Crypto (USDC)" shows the fare in USDC at Linq's rate. It is shown only when the rider is VERIFIED and has enough.

**WhatsApp page:**
- Balance and receive only (as decided on 19 Dec).
- When not verified: "Verify in the Wheelers app to use crypto".
- Keys and selfies stay in the app.

**Admin (Wheelers-Frontend):**
- A **Crypto KYC** queue with a new Team tick, `crypto-kyc`:
  - Name match, face score, selfie (opened per view), AML hit.
  - Approve or Reject with a reason.
  - Linq orders per person.
- The Users list gets "Crypto verified" in the person's row.
- A **Risk** page: open flags first, with level, score, reasons and how long they've waited; Release, Freeze or Dismiss. A Team tick, `risk`.

## 6. Switches (`.env`)
`LINQ=off|testers|on`, `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET`, `LINQ_BASE_URL`, `CRYPTO_KYC=off|testers|on`, `CRYPTO_KYC_FACE_PASS`, `CRYPTO_KYC_FACE_REVIEW`, `KYC_PROVIDER` + its key and webhook secret, `RISK=off|log|on`, `RISK_ALERT_EMAILS`. "off" means nothing changes for anyone.

## 7. Steps (backend first; each step: build → review → fix; then ux, adversary, regression)
0. Timi in the Prembly dashboard:
   - Create the SDK widget: BVN, then active liveness, then face comparison. Copy its widget ID and key.
   - Set the webhook URL and copy the webhook secret and organisation ID.
   - Adopt the two TM rule groups, left in Draft.
   - Ask Prembly for sandbox access and the data agreement.
1. Backend:
   - The migration and the `CryptoKyc` client.
   - Prembly session start, the signed webhook, the session lookup, aml-with-id, Face Gallery enrol and verify, and TM screen-transaction.
   - The `/crypto-kyc` routes and the limits.
   - Tests on the local DB with a stand-in Prembly.
2. Backend: Linq client, rates, orders, webhook, job. fx.ts uses Linq. Tests with a stand-in Linq.
2b. Backend: risk module (rules, RiskFlag, held orders, emails, Freeze crypto). `RISK=log` first: flags are written and emailed but nothing is held, so we see the noise before it bites.
3. Backend: ride pay by crypto (order for the fare → wait for the deposit → pay from the wallet).
4. App (store build, not OTA): the Prembly SDK behind a native-module check, the microphone permission, the verify flow, locked Crypto tab, Buy, Cash out, pay sheet option.
5. WhatsApp page: locked state and Linq rate.
6. Admin: KYC queue with the 5-minute clock, Risk page (Release, Freeze, Dismiss), Team ticks `crypto-kyc` and `risk`, orders.
7. Audits: adversary (webhook forgery, replay, limits, one BVN on two accounts, selfie access, rate games), then regression with everything off.
8. Testers only, real small amounts by the team, then the lawyer, then on.

## 8. Decisions for Timi
- **D1 DECIDED (Timi, 20 Dec): KYC before the wallet is created.** See "KYC and the 12 words" below.
- **D2 DECIDED:** ₦75,000 a day (Timi, 20 Dec). No monthly cap unless Timi wants one.
- **D3 DECIDED:** a crypto ride waits for Linq's naira (Timi, "Yeah", 20 Dec). Still needs Linq's real pay-out time.
- **D4 DECIDED:** 1% on Linq's rate (Timi, 20 Dec). Shown inside the rate, with the fee line saying "Includes 1% Wheelers fee".
- **D6 DECIDED:** Prembly's hosted SDK (Timi, 20 Dec). Store build needed.
- **D7 DECIDED:** hold just that order; the account is left alone until Timi decides (Timi, 20 Dec).
- **D5 DECIDED:** Timi and Ike review (KYC and risk). Both get the emails and the `crypto-kyc` + `risk` ticks.

## 9. Questions for Linq (need answers before step 2)
1. The docs. Does it do naira → crypto (buy), or only crypto → naira?
2. Which coins and chains? Stellar, Solana and Base USDC? Native coins?
3. Pay-out time, and can it pay any Nigerian account, including Paystack/Titan virtual accounts?
4. What customer details must we send per order (name, BVN, ...)? What do they do if a rider sends the wrong amount, wrong coin or late?
5. How is the webhook signed (algorithm, timestamp header, retries)?
6. How long is a quote held, and what are their fees and limits?
7. Their CBN registration under the 2026 rules, their SEC status, and a written agreement saying whose customer the rider is.
8. Sandbox keys.

## 10. Linq docs as read 21 Dec 2026 (Timi's Chrome, signed in; no keys copied)
- Base URL https://confidential-brianna-uselinq-52e2b233.koyeb.app ; auth header X-API-Key (business key). Errors {message}; 400/401/403/429/500/503.
- Public, no key: GET /onramprate → bare number, NGN per USD for BUY (Paycrest USDC + markup; 1546.15 on 21 Dec). GET /b2b/rate → {rate, currency:"NGN", coin:"USD", appliesTo:[...]} for SELL (1496.15 on 21 Dec).
- B2B customers (once per rider): POST /b2b/customers {customerRef, firstName, lastName, email (real, required), phone} → {customerRef, verified, created}; idempotent. POST /b2b/customers/kyc {customerRef, nin} → {verified:true, status:"verified"} (Smile ID, one call). Linq KYC is NIN, not BVN.
- B2B onramp (NGN → crypto), STELLAR ONLY: POST /b2b/onramp {customerRef, amountStableCoin, currency:"NGN", walletAddress (G...), rate, coin:{stellar:true} (USDC) | {xlm:true}} → {orderId, customerRef, accountNumber, bankName, accountName, amountNgn, amountStableCoin, fee (50), expiresAt, status:"awaiting payment"}. USDC: rate = /onramprate as is. XLM: rate = onramprate × XLM USD price (we must fetch it). amountNgn = amount × rate + fee.
- GET /b2b/onramp/status?customerRef=&orderId= → {orderId, status, amount, amountNgn, bankName, accountNumber, accountName}. Statuses: initiated, awaiting payment, fiat received, processing: in crypto queue, processing: sending crypto, crypto confirmed, completed (only success), failed, expired, processing: in fiat refund queue, processing: fiat refund in progress, fiat refunded.
- Webhooks: X-Linq-Signature = "sha256=" + hex HMAC-SHA256(raw body, webhook secret); 2xx within 10 s; dedupe by orderId. Onramp events order.completed / order.failed {event, orderId, customerRef, amountStableCoin, amountNGN, currency, chain ("stellar"|"xlm"), txHash (may be empty), status, timestamp}.
- Offramp (crypto → NGN): POST /b2b/offramp {amountNGN|amountStableCoin, coin, chain (sui default; stellar, solana, base, bsc, aptos, tron, avalanche), bankAccount, bankCode, bankName, accountName, currency, manualDeposit, refundAddress, customerRef, idempotencyKey} → deposit walletAddress; GET /b2b/status?id=; POST /b2b/verifybank; GET /b2b/stellar/trustline?address=. 10-minute deposit window.
- No testnet: mainnet only, real money.
- The USDC must land on a Stellar account that exists and holds a USDC trustline (our "USDC switched on").
