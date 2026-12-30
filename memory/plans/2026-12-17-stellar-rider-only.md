# Stellar for riders only: drivers paid in naira, never see crypto (Timi, 17 Dec 2026)

Timi: "They don't need to see what they got paid with, money just needs to enter their account… they don't need to see
crypto, cuz they're old people."

## Today (built 15 Dec, behind STELLAR_MAINNET, off)
- A rider can pay with Stellar only when the driver has opened their own Stellar account and ticked "take Stellar rides"
  (`driverTakes`, service.ts:627).
- At trip end the rider's coins are split on chain: the driver's share goes to the driver's Stellar account and the fee
  goes to Wheelers' fee account (`payRide`, service.ts:774).
- The driver app shows a "Stellar wallet · Mainnet" row on Wallet and a Stellar label on the trip. The payout screen says
  "Paid in USDC to your Stellar wallet" (payout.tsx:186).

## After
- **Any driver** can take a rider's Stellar payment. The driver needs no Stellar account and ticks nothing.
- At trip end **all** the rider's coins go to Wheelers' Stellar account (the fee account, index 0).
- The **driver's normal Wheelers wallet is credited in naira**: the same amount and the same moment as a ride the rider
  paid from their naira wallet. The fee is booked in naira as usual.
- The driver sees a normal "paid" ride everywhere: offer, trip, payout, history and earnings. No Stellar row, no coin
  names. The server sends driver-facing screens a mainnet Stellar ride as an in-app paid ride, so even old app versions
  show nothing.
- The rider side is unchanged: the pay sheet, the passkey or PIN, and the lock at accept.

## Steps
1. backend (stellar-mainnet/service.ts, ride settle, driver payloads):
   - `quoteRide`/`lockRide` drop the driver check.
   - `payRide` sends the whole locked amount (up to the fare at the locked rate) to Wheelers' account. It keeps the
     prior-hash check so a ride is never sent twice.
   - The driver's naira credit plus the naira fee entry go through the wallet ride path, once per ride (keyed on the
     ride id).
   - Driver-facing payloads (offer, current ride, history, payout) show a mainnet Stellar ride as paid in the app.
   - The old testnet escrow demo is unchanged; it uses its own switch.
2. driver-app: remove the mainnet Stellar row from Wallet; payout and trip text show "Paid in the app" for these rides.
3. rider-app: the pay sheet offers Stellar with every driver (it no longer waits for the driver to take Stellar).
4. Tests, then reviewer, adversary and regression.
5. Deploy: the server first, then the OTA. Nothing changes until STELLAR_MAINNET is on.

## Decisions for Timi
- **When the driver is credited.** Recommended: at trip end, like a naira-wallet ride, even before the coins land.
  The coins were locked at accept, so they are almost always there; Wheelers carries the rare shortfall, for example a
  fare that rose after accept. The other choice is to credit once the coins land on Stellar (seconds, sometimes minutes).
- **Naira float.** The coins pile up in Wheelers' Stellar account while drivers withdraw naira from Paystack. Someone has
  to sell coins and top up Paystack, which has ₦943 today.
- **Coin price risk.** USDC is locked at the market rate at accept. If the naira moves before Wheelers sells, Wheelers
  gains or loses the difference. NGNC has no price risk.
