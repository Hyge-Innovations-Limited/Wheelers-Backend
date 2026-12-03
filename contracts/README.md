# Wheelers contracts (Stellar Testnet)

Three Soroban contracts. The first holds the money; the second shares out a driver's part of it; the third keeps drivers' ratings and moves no money.

| Contract | What it does | Upgradable |
|---|---|---|
| `trip-escrow` | holds a trip's fare from the moment a rider picks a driver until the trip ends | no: its address and code are fixed |
| `trip-split` | stands in the driver's place in the escrow and, in the same transaction, pays the fleet owner, the agent and the driver | yes, by the admin |
| `driver-reputation` | counts a driver's released trips and their riders' ratings | yes, by the admin |

On Testnet the riders' and drivers' keys are held by Wheelers, so the contracts limit where a fare can go; they do not stop Wheelers signing for them.

## trip-escrow

Holds a trip's fare in Testnet USDC. The fare can only go to three places, all fixed when it is locked: the rider, that trip's payee, and Wheelers' commission account.

| Call | Signed by | What it does |
|---|---|---|
| `lock` | rider and Wheelers | the fare goes from the rider into the contract |
| `arrive`, `start` | Wheelers | where the trip is, which decides the refund rule |
| `release` | payee and Wheelers | the payee is paid, and Wheelers its commission |
| `cancel_by_rider` | rider | before arrival: all of it back. After: 20% to the payee, the rest back. After the start: refused |
| `cancel_by_driver` | payee | before the start: all of it back |
| `expire` | anyone, once 3 hours are up | the fare is frozen |
| `resolve` | admin | a frozen fare only: the rider refunded, or the payee paid |
| `set_rules`, `set_operator`, `set_paused` | admin | rules for new trips only; a pause stops new locks, never a payout |

Every change publishes an event. The contract cannot be upgraded.

## trip-split

A trip locked through it has this contract as the escrow's payee, so only this contract can release it or cancel it for the driver. It holds nothing between transactions: what the escrow sends it is counted and paid on in the same call.

| Call | Signed by | What it does |
|---|---|---|
| `set_split` | driver and admin | the driver's shares with a fleet owner and an agent, in basis points that add up to 10,000; for trips locked from now on |
| `lock` | rider and Wheelers | the fare into the escrow, with the driver and their shares written down here |
| `release` | driver and Wheelers | the escrow pays Wheelers its commission; the rest goes to the fleet owner and the agent (each rounded down) and the remainder to the driver |
| `cancel_by_rider` | rider | as the escrow's; a cancellation fee is the driver's alone |
| `cancel_by_driver` | driver | as the escrow's |
| `resolve` | the escrow's admin | as the escrow's; a fare paid out is shared as a release |
| `rescue` | admin | a trip ended on the escrow itself left its money here: to that trip's own people only, never more than that ending could have paid, once |
| `upgrade` | admin | new code at the same address; the version goes up by one |

`arrive`, `start` and `expire` are called on the escrow itself. Wheelers' commission is the escrow's business and never passes through here.

## driver-reputation

| Call | Signed by | What it does |
|---|---|---|
| `record` | anyone | counts a trip for its driver, once, if the escrow says its fare was released |
| `rate` | that trip's rider | 1 to 5 stars, once |
| `driver` | nobody (a read) | trips, ratings, and the stars added up |
| `upgrade` | admin | new code at the same address |

No rating or count can be set by anyone, the admin included. The escrow and the split contract never call this one: it asks them.

## Settings (the gateway's .env)

All Testnet. Each is off until set, and the fares of everyone who is not a listed tester never come near any of it.

| Setting | What it turns on |
|---|---|
| `ESCROW_ENABLED=true`, `ESCROW_CONTRACT_ID`, `ESCROW_TESTERS` | the escrow, for the listed phone numbers (`npm run escrow -- deploy`) |
| `ESCROW_SPLIT_CONTRACT_ID` | new fares are locked through `trip-split` (`npm run escrow -- deploy-split`) |
| `REPUTATION_CONTRACT_ID` | released trips are counted and riders' stars put on `driver-reputation` (`npm run escrow -- deploy-reputation`) |
| `RELAYER_URL`, `RELAYER_API_KEY` | the paymaster: the relayer pays every fee, and riders, drivers and partners hold 0 XLM (`npm run relayer:setup`, `npm run relayer:up`) |
| `RELAYER_MAX_FEE_XLM` (5), `RELAYER_DAILY_PER_ACCOUNT` (40), `RELAYER_ID` (`wheelers-testnet`) | the paymaster's limits, if the defaults do not suit |

After a new deploy of `trip-split` (a Testnet reset wipes every contract) drivers' shares are set again from the admin page: the ones set on the old contract are not on the new one.

## Build and test

Rust (stable) with the `wasm32v1-none` target, and the Stellar CLI. The built code is kept in `wasm/`; its SHA-256 is the code hash on chain.

`trip-split` is built against `wasm/trip_escrow.wasm`, and `driver-reputation` against both, so the tests run the code that is on chain, not stand-ins. Build in this order and copy each result into `wasm/` before the next:

```
stellar contract build --package trip-split
cp target/wasm32v1-none/release/trip_split.wasm wasm/
stellar contract build --package driver-reputation
cp target/wasm32v1-none/release/driver_reputation.wasm wasm/
cargo test
shasum -a 256 wasm/*.wasm
```

`wasm/trip_escrow.wasm` is the escrow as deployed. Do not rebuild it over the kept file: a different build is a different contract.
