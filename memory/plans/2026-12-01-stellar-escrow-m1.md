# Plan 2026-12-01: Stellar Deliverable 1, trip escrow (Testnet). No code yet.

Checked: gateway stellar/ (custodial keys from one seed, fee-bump by operations, queue with hash saved before send, settleRide at completion in kafka/consumer.ts). No Rust on the laptop; Stellar CLI 30.0.1 is. SOW: USDC only, Testnet only, no live customers.

## Contract (Rust, Soroban)
Set at deploy, no upgrade function: USDC contract, operator (backend), admin (different key), Wheelers commission address, cancel fee 2000 bps, expiry 3 h. Rule values are copied into each trip at lock: a change applies to new trips only.
Trip key = hash(rideId + attempt): a driver who cancels sends the ride back to matching, and the next driver is a new lock.
States: Locked -> Arrived -> Started -> Released | Cancelled | Frozen -> Resolved. Final states never move again.
- lock: rider + operator. Amount > 0, commission <= amount, key unused, all trustlines exist.
- arrive, start: operator. (start is not in the SOW; without it a rider could cancel mid-trip for 80%.)
- release: driver + operator; before expiry. Driver = amount - commission; Wheelers = commission.
- cancel_by_rider: rider. Before arrive: full refund. After: 20% driver (floor), remainder rider. After start: refused.
- cancel_by_driver: driver; before start. Full refund.
- expire: anyone after 3 h -> Frozen.
- resolve: admin; Frozen only; refund rider or pay driver (commission as at lock). Nowhere else.
- pause: admin; stops new locks only, never an exit.
Event on every change. i128, 7 decimals, checked maths, state written before transfer, TTL extended on every touch.

## Backend
stellar/escrow/: build, simulate, sign auth, fee-bump by operations (D3 swaps in the relayer), submit, look the hash up before any retry.
Tables EscrowTrip, EscrowEvent (additive). Hooks: accept -> lock first (booked only once locked; refused -> offer stays open), arrived, started, completed -> release INSTEAD of settleRide, every cancel path, expiry job each minute.
Indexer: getEvents with saved cursor, plus a sweep reading each open trip from the contract (RPC keeps about 7 days). Ledger of truth: contract; ours follows it.
Admin Stellar page: escrow list, frozen trips (owners resolve, reason kept), totals match, evidence export.
ESCROW_ENABLED + tester list. Off or not listed: every ride exactly as today. Cash and group rides never.

## Test matrix
Contract: every rule, wrong signer on every function, double lock/release/cancel, cancel after start, release after expiry, expire at 2:59/3:00, rounding 1 unit, zero/negative/overflow, no trustline, pause, frozen resolve twice, TTL restore, totals in = totals out property test.
Backend: RPC down, timeout after submit, duplicate taps, two accepts at once, driver cancel then new driver, app killed, testnet reset, indexer gap, non-testers untouched.

## Evidence
See the reply: 5 transactions, contract ID + matching wasm hash, public repo + CI run, video, Week 4 summary generated from EscrowTrip. Screenshots + JSON of each tx kept (testnet resets wipe the explorer).
