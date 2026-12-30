# Plan 2026-12-03: Stellar Deliverables 2 and 3 (fare split, paymaster, driver rating). Testnet. No code yet.

Decided by Timi (3 Dec): the escrow keeps its address (it cannot be upgraded); the split is another contract; every new
contract is upgradable (admin only, event, version: ~/.claude/skills/upgradable-contracts).

Checked: contracts/trip-escrow/src/lib.rs (lock takes any address as driver; release needs that address's yes, which a
contract gives by being the caller; Trip keeps no record of what a cancel or resolve paid). stellar/escrow/chain.ts (the
operator is the source of every transaction and pays every fee; hash known before send). service.ts (accounts opened by
Friendbot, so they hold XLM). Ratings: WhatsApp and app -> FEEDBACK_LOGGED -> consumer.ts 2566 -> Feedback + Driver.rating.
Bids already print driverRating (whatsapp-notifier.ts 63, 448; ride-page.route.ts 450, 504; ride.js driverStats).
Driver app: app/driver/stellar*.tsx. No fleet owner or agent anywhere in the schema.
OpenZeppelin Relayer (docs, latest stable 1.10.x): three ways in: operations, unsigned XDR, signed XDR with fee_bump:true
(the relayer wraps and pays). Policies it has: max_fee, min_balance, timeout. It has NO contract allowlist, NO daily cap
per account, and does not sponsor reserves: those three are ours. Needs Redis. Docs do not say whether a Soroban inner
transaction can be fee-bumped: to be proven first.

## Deliverable 2: fare split

### Contract `trip-split` (new, upgradable)
Set at deploy: admin, operator, the escrow's contract ID, USDC. It stands as the "driver" of every trip in the escrow.
- set_split(driver, fleet owner?, fleet bps, agent?, agent bps): signed by the driver and the admin. The driver's share
  is what is left; the three add up to 10,000. A change applies to new trips only (the split is copied into each trip
  at lock, as the escrow does with its rules).
- lock(trip, rider, driver, amount, commission): operator. Everyone who may be paid can receive USDC, or it refuses.
  Then escrow.lock with this contract as the payee. One transaction.
- release(trip): the driver and the operator. escrow.release pays Wheelers its commission and the rest here; the same
  transaction pays the fleet owner and the agent (each rounded down) and the remainder to the driver. No fleet owner or
  agent: all of it to the driver. One call, four payments.
- cancel_by_rider(trip): the rider. Through the escrow; a cancellation fee that arrives goes whole to the driver.
- cancel_by_driver(trip): the driver. Through the escrow; all of it back to the rider.
- resolve(trip, outcome): the admin. Through the escrow; a fare paid out is split as a release.
- arrive, start, expire: on the escrow directly, as today.
- rescue(trip): admin. Money that reached this contract outside those calls (someone called the escrow directly). Only
  to that trip's own driver, fleet owner and agent, never more than that trip's fare, once.
- trip(trip): the real driver, the split, how it ended. upgrade(hash): admin, event, version.
Rule: it holds nothing between transactions. Tests: every rule; wrong signer on every call; rounding of 1 unit; a payee
with no USDC line; a split changed mid-trip; double release; money in = money out (property test); upgrade keeps trips
in progress; and FIRST, the release through both contracts against the real escrow wasm.

### Backend (stellar/escrow)
- ESCROW_SPLIT_CONTRACT_ID. Unset: Deliverable 1 exactly as it is. Set: new trips lock through the split contract; a
  trip already open finishes the way it started (its row says which).
- decide.ts: unchanged (same calls, another address). chain.ts: the address per call. The reader of events follows both.
- Tables (additive): StellarPartner (name, phone, fleet owner or agent, account), DriverSplit (driver, partners, bps,
  the transaction that set it), EscrowTrip + split contract, payees, what each was paid.
- Admin (site, branch escrow): add a partner (their account opened by us), link a driver with shares, see the registry
  entry and its transaction; the escrow list shows the four amounts. Evidence export gains them.
- Driver app: a trip's split (Fare, You, Fleet owner, Agent, Wheelers, Network fee: paid by Wheelers, the transaction).
  Kept because the SOW requires it and lists it as evidence (Timi, 3 Dec: whatever the SOW requires is built).
- Commission (Timi, 3 Dec): collected exactly as the code does today (calculateRideFees, as Deliverable 1 already locks
  it). The fleet owner's and agent's shares come out of what is left, never out of the commission.

## Deliverable 3a: paymaster

1. The relayer: Docker image, its own Redis number, Testnet, key in its keystore, API key, 127.0.0.1 only. Its account
   opened by Friendbot. `npm run escrow -- relayer` says its balance and what it has paid.
2. Sending: what chain.ts builds and signs today goes to the relayer as signed XDR with fee_bump; the relayer's account
   pays. Our hash is still known before anything is sent. RELAYER_URL unset: sent directly as today (the SOW's
   fallback: our own fee-bump).
3. Accounts at 0 XLM: a new rider or driver account is opened with a starting balance of 0, its reserves (the account
   and its USDC line) sponsored by Wheelers, the fee by the relayer. A tester who already has a Friendbot account: its
   reserves taken over and its XLM sent back to operations. The Phase 1 XLM mirror skips listed testers (or their
   accounts would hold XLM again).
4. Rules, ours, before anything is sent: only calls to our three contracts, opening an account, the USDC line and a USDC
   withdrawal; a top fee per kind; a daily cap per account. A refusal is kept. The relayer's own max_fee is the second lock.
5. Fee log: one row per sponsored transaction (hash, kind, ride, account, fee, who paid). Cost per trip = its rows.
   Admin and the evidence file.
6. Withdrawal: a tester driver sends USDC out from the app's Send screen; the address must hold a USDC line; fee by
   the relayer.

## Deliverable 3b: driver rating on chain

### Contract `driver-reputation` (new, upgradable)
Set at deploy: admin, the escrow's ID, the split contract's ID. It moves no money, and the money contracts never call it.
- record(trip): anyone. It asks the escrow whether that fare was released and the split contract who the driver was;
  counted once.
- rate(trip, stars 1 to 5): signed by that trip's rider; released fares only; once. Records the trip if it was not.
- driver(address): trips, ratings, total stars. Events on both. upgrade as above.
Tests: a trip not released; a cancelled one; another rider; twice; 0 and 6 stars; a trip that never existed; upgrade.

### Backend, bot, page, app
- After a release lands: the job sends record. When FEEDBACK_LOGGED comes from the rider of a released escrow trip: the
  job sends rate, signed with the rider's key, paid by the relayer. Same rule as the escrow: hash kept before send,
  looked up, never repeated. The naira-side rating is written as today.
- Table DriverReputation follows the contract's events; bids read it (never the network while a rider waits).
- A bid shown to a tester: the on-chain rating and trip count in the WhatsApp line and on the page's offer card, with a
  small Stellar mark that opens the contract. A driver with nothing on chain: as today.
- Driver app: their own score on the Stellar screen.

## Order
A. Laptop only: trip-split and its tests, then driver-reputation and its tests. Nothing live.
B. Proof on Testnet (two days at most): one Soroban call fee-bumped by the relayer, and its result found by our hash.
   Fails: fall back to our own fee-bump and say so to David.
C. Backend split -> admin -> driver app.   D. Paymaster.   E. Rating: backend -> bot and page -> driver app.
F. Week 4: 50 trips, the security checklist (who may sign each call, split totals, refund rules, storage life), evidence.
Every step: off unless its setting is on, testers only, everyone else exactly as today.

## Risks
- Two contracts in one release (nested yes of the driver and the operator): proven by the first test or the design changes.
- The relayer and Soroban fee-bumps: not in its docs. Step B.
- Testnet resets wipe every contract: the deploy command redoes all three; evidence is saved as it is made.
- Upgradable means the admin key can change the rules. Today the admin and operator keys come from the same seed on the
  server; before mainnet the admin key lives elsewhere.
- Laptop disk nearly full (three Rust builds).

## Waiting on Timi
1. Answered 3 Dec: commission as the code has it; partners' shares from the rest.
2. Where the relayer runs: on the AWS box beside the apps (recommended), or a separate staging box.
3. Answered 3 Dec: the driver app pieces the SOW requires stay (the split screen, their own score, sending USDC out).
Older: tester phones, faucet USDC to the treasury, sprint start date, the contract address David has.

## Done so far (3 Dec)
A. contracts/trip-split (27 tests) and contracts/driver-reputation (10 tests), both upgradable, built code in contracts/wasm.
   The tests run the real escrow wasm. Proven: one release through both contracts pays four; the signatures needed reach
   the escrow only when each signer signed the top call (no signature is ever asked "beneath" a call nobody signed, so
   the ordinary dry run works); only the split contract can release or driver-cancel its trips; an upgrade keeps the
   address, the shares and a trip in progress. Known limit, written in the contract: the escrow keeps no record of
   whether a cancelled trip's driver had arrived, so between two trips BOTH ended on the escrow itself the admin's word
   decides whose fee stray money was (`rescue`). Our backend never ends a trip on the escrow itself.
   Not tested here: a payee with no USDC line (the test network has no such accounts); to be shown on Testnet.
B. Proven on Testnet with throwaway keys (scratchpad relayer-proof/, relayer openzeppelin/openzeppelin-relayer:v1.10.0
   in Docker, 127.0.0.1:8087): signed XDR + fee_bump works for a classic 3-operation transaction AND for a Soroban call
   built by chain.prepare; fee_account is the relayer, the operator (source) paid nothing; RPC getTransaction finds both
   by OUR hash (the inner one), so "hash kept before send, looked up, never repeated" stands unchanged. An account was
   opened with 0 XLM (reserve sponsored by the operator) and then authorised a contract call.
   Relayer notes: the keystore is an Ethereum v3 file whose field must be lowercase "crypto" (ethers writes "Crypto");
   an empty webhook URL is refused, so no notification is configured; a relayer whose account does not exist starts
   disabled (SequenceSyncFailed) until funded and restarted; POST answers "pending" with no hash, the hash it shows
   later is the outer (fee-bump) one.
C (backend). Commit f1e2ca8. ESCROW_SPLIT_CONTRACT_ID set: new fares lock through trip-split; lock, release, cancels,
   resolve through it, arrive/start/expire on the escrow; shares read once from the contract; its `shared` event is what
   is written. Owners: POST /admin/stellar/escrow/partners, /splits; the job sends set_split (admin + driver sign).
   npm run escrow -- deploy-split | deploy-reputation. Migration 20261204090000_trip_split.
   STILL TO DO in C: the admin page (Wheelers-Frontend, branch escrow) and the driver app's split screen (+ an endpoint
   for a driver's own escrow trips).
D-i. Commit 6e13c95. RELAYER_URL + RELAYER_API_KEY set: chain.send hands the signed envelope to the relayer (fee bump);
   paymasterRules (our contracts and kinds, RELAYER_MAX_FEE_XLM 5, RELAYER_DAILY_PER_ACCOUNT 40) asked first;
   StellarFeeLog one row a transaction. npm run escrow -- relayer. Migration 20261205090000_stellar_fee_log.
   Found on Testnet: the relayer needs max_fee of about 1.5x the inner fee and, given less, accepts the request
   ("pending") and then drops it; we give 2x + 0.02 XLM.
Real run (scratchpad relayer-proof/testnet-run.js, throwaway keys and issuer, local DB, cleaned after): the gateway's
   own code against the three real contracts, with and without the relayer: shares set; a 4.41 USDC fare paid
   driver 2.73, fleet owner 0.73, agent 0.18, Wheelers 0.77 in one release; the cancellation fee whole to the driver;
   both contracts' events read; rate once, a cancelled trip refused; with the relayer all 21 transactions paid by it,
   the operator untouched; a whole ride costs about 0.0925 XLM (lock 0.0686, release 0.0231).
   A brand-new test asset needs its token contract created first (Operation.createStellarAssetContract); Circle's test
   USDC already has one.
STILL TO DO: D-ii accounts at 0 XLM (sponsored open, take over existing ones, Phase 1 mirror skips testers);
   D-iii USDC withdrawal; E rating wiring (record after release, rate on feedback, bids, driver app); the admin page;
   the driver app screens; F needs phones.

## State at the end of 3 Dec (all committed locally, nothing pushed or deployed)
Backend (rider-app): 5a26078 contracts · f1e2ca8 split · 6e13c95 paymaster · a5368b9 0 XLM accounts · 15fb9af rating job ·
   362fedc bid on the ride page · c5c3fab driver's own view + USDC send · 085a939 admin ratings · the relayer's setup
   (infra/relayer, npm run relayer:setup | relayer:up). Migrations 20261204..20261207 (four, all additive). test/escrow 40.
App (Wheelersapp rider-app): 7760d51 driver Stellar screen: test USDC, rating on Stellar, Send USDC (?asset=usdc on the
   send screen), trips in USDC, app/driver/stellar-trip.tsx (the split). Type-checked, NOT seen on a phone.
Site (Wheelers-Frontend escrow): ac3f228 escrow card + fare shares card + ratings card. Type-checked, NOT seen in a browser.
Proven on Testnet (throwaway keys, relayer paying): the whole run in scratchpad relayer-proof/testnet-run.js, ALL AS EXPECTED.
NOT DONE: the chat's own bid lines (whatsapp-notifier offerFacts / formatBidList) do not show the on-chain rating (the
   ride page's offer card does); nothing seen on a phone or in a browser; no reviewer / adversary / regression pass;
   step F (50 trips, evidence) needs tester phones, Circle faucet USDC and the real deploy by Timi.
Settings to add on the server when deploying: ESCROW_SPLIT_CONTRACT_ID, REPUTATION_CONTRACT_ID (each printed by its
   deploy command), RELAYER_URL=http://127.0.0.1:8087, RELAYER_API_KEY (from infra/relayer/.env). Optional:
   RELAYER_MAX_FEE_XLM (5), RELAYER_DAILY_PER_ACCOUNT (40), RELAYER_ID (wheelers-testnet).

Later on 3 Dec: 7f65f3a the chat's own bid lines now show the on-chain rating too (setBidsOnChain / withOnChain in
   whatsapp-notifier; ed3d831 the relayer's setup). test/escrow 41. So the only things NOT DONE are: nothing seen on a
   phone or in a browser; no reviewer / adversary / regression pass; step F.
   test/booking-conversation.test.js has 2 failing tests about the privacy question ("a first message meets the privacy
   question", "Not now means not agreed"): they fail the same way with the chat and gateway files checked out as they
   were at f5e7d9b, so they are not from this work. Cause not looked into.

## Going back over it (3 Dec, on Timi's "check what you've done"): commit ceba2c0, test/escrow 44
Found and fixed: (1) atZero retried an account it can never take over (one with an entry of its own) every 5 minutes
   for ever, a fee each time: now a doubling wait, 10 minutes to 6 hours, in memory; (2) a transaction that failed on
   the network cost a fee that was not in the fee log: logged with " (failed)" on its kind; (3) the admin page listed
   shares set on an earlier split contract as if on the present one: escrowClient.splits(contractId); (4) shares asked
   for again kept the earlier transaction's link while sending: cleared.
Checked and right: the four migrations against the schema (read-only prisma diff from the local database: empty); an
   account with its OWN USDC line and USDC in it (what today's testers have) is taken over to 0 XLM, USDC untouched, and
   XLM sent later is swept (scratchpad relayer-proof/takeover-check.js, Testnet); the app's cache key prefix refreshes
   the USDC figures after a send.
Left as they are, known: an account with an entry of its own stays as it is (never 0 XLM); after booking, the "X is
   your driver" card still shows our own rating while the bid showed the contract's; with the relayer a lock takes a
   few seconds longer and the 13 s the accept waits is closer (3 of 3 locked in time on Testnet); a failed fee-bumped
   transaction being found by our hash is assumed, not seen.

## Seen on a screen and the last checks (3 Dec, later): backend 7dbaa2b, app c2575ed, site ea4da40
- `npm run preview:stellar` (backend): stand-in API on 127.0.0.1:4599 over the local DB + the driver app's three escrow
  screens bundled for a browser (scripts/preview-stellar). The whole app cannot be web-bundled (react-native-maps).
  Screens shown to Timi: https://claude.ai/artifact/UavpGJP9fWiUvvTfQvYgV6
- Timi on the driver Stellar screen (3 Dec): ONE Stellar balance ("it doesn't matter which it's in"), never XLM and USDC
  as two figures; Send XLM and Send USDC side by side. Built: the naira worth of both together.
- Fixed from looking: admin share forms too wide and their refusal shown in the card above; trips not in the order of
  the time shown; "Sent" text pointing at the XLM activity; a failed USDC send never shown; Wheelers moved under the fare
  on the split screen; the is-your-driver card and trip name line now say what the bid said.
- Failed transaction through the relayer: found by our hash as failed with its fee (Testnet).
- Lock timing, 8 locks each, the real job running: with the relayer 7.8 / 10.1 / 26.8 s (fastest / middle / slowest),
  2 told "pending" at 13 s; WITHOUT it 7.9 / 9.6 / 20.3 s, also 2. So it is Testnet's own speed, not the relayer (about
  half a second more). The ride page gives up on its own request at 20 s, so the 13 s wait cannot simply be raised far.
- Relayer on a server of its own: RELAYER_BIND=<its private address> npm run relayer:up; firewall 8087 from the app
  server's private address (172.31.13.41) only; gateway RELAYER_URL=http://<that address>:8087.

## Handing over to deploy (3 Dec, evening): backend 14 ahead on rider-app
- `npm run escrow -- check` added (read-only): contracts in .env vs this server's keys and each other; relayer and
  operator funded. Run it on the server before pm2:restart. If the escrow David has was deployed from the laptop (another
  master seed), it will say the operator/admin are not this server's: then either deploy a fresh escrow on the server
  or keep that address only as Deliverable 1's record.
- Timi runs: push (backend rider-app, app rider-app, site `git push -u origin escrow`), OTA, then on the server
  pull, db:generate, db:migrate:deploy, build, deploy-split, deploy-reputation, relayer:setup, Friendbot, relayer:up,
  .env lines, check, pm2:restart. Relayer on the SAME server (he asked why not; measured about 35 MB idle).
- Demo-run page for David: https://claude.ai/artifact/4ftJmMKQ7uxW4qLj5fS3tq (private until he shares it).
