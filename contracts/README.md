# Wheelers trip escrow (Stellar Testnet)

`trip-escrow` is a Soroban contract that holds a trip's fare in Testnet USDC from the moment a rider picks a driver until the trip ends. The fare can only go to three places, all fixed when it is locked: the rider, that trip's driver, and Wheelers' commission account.

| Call | Signed by | What it does |
|---|---|---|
| `lock` | rider and Wheelers | the fare goes from the rider into the contract |
| `arrive`, `start` | Wheelers | where the trip is, which decides the refund rule |
| `release` | driver and Wheelers | the driver is paid, and Wheelers its commission |
| `cancel_by_rider` | rider | before arrival: all of it back. After: 20% to the driver, the rest back. After the start: refused |
| `cancel_by_driver` | driver | before the start: all of it back |
| `expire` | anyone, once 3 hours are up | the fare is frozen |
| `resolve` | admin | a frozen fare only: the rider refunded, or the driver paid |
| `set_rules`, `set_operator`, `set_paused` | admin | rules for new trips only; a pause stops new locks, never a payout |

Every change publishes an event. The contract cannot be upgraded.

On Testnet the riders' and drivers' keys are held by Wheelers, so the contract limits where a fare can go; it does not stop Wheelers signing for them.

## Build and test

Rust (stable) with the `wasm32v1-none` target, and the Stellar CLI:

```
cargo test
stellar contract build
shasum -a 256 target/wasm32v1-none/release/trip_escrow.wasm
```

The built code is kept in `wasm/`; its SHA-256 is the code hash on chain.
