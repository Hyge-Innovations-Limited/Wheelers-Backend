# Plan 2026-11-04: one wallet, Naira + crypto (multichain), convert to naira with Yellow Card

Planning only (Timi: no code yet). Built by the orchestrator when Timi says go.

## What exists today (checked)
- packages/multi-chain-wallet: one 12/24-word phrase per user → addresses on 6 chains: Solana, Ethereum, BNB Chain,
  Eclipse, 0G, Injective EVM. Can read balances, send native coin and tokens, swap.
- wallet-service makes a wallet for every new user at sign-up (CRYPTO_WALLET_CREATE_REQUESTED), encrypting the phrase
  with a password the server itself derives (HMAC of JWT secret + userId).
- NOT finished: the created wallet (CRYPTO_WALLET_CREATED) is consumed by nothing and there is no table, so no wallet is
  ever saved; no deposit watching; no UI. Riders' only crypto today is Stellar testnet XLM (stellar/ in the gateway).
- Problems to fix before anything goes live:
  1. Alchemy API keys are written in constant.ts (in git): move to .env, and rotate them in Alchemy.
  2. Solana and Eclipse both have chainId 501: one overwrites the other.
  3. The phrase and its password travel in Kafka messages (kept on disk by Kafka): never again.
  4. The "password" is derived by the server, so the wallet is custodial in practice anyway.

## Decisions to take (Timi)
1. Custody: **Wheelers holds the keys (custodial, recommended)** — one master secret in a key vault, each user an
   address number on each chain (as Stellar already works: keys.ts), nothing per user to lose — or each user keeps
   their own phrase (self-custody: they can lose it; we cannot help).
2. Which coins and which 7 chains. Recommend: USDT and USDC first (a stable naira value), on cheap networks Yellow Card
   accepts. Confirm Yellow Card's list of networks per coin before choosing.
3. Yellow Card: business account status, their KYC rules for our users, limits, fees, settlement time.
4. Drivers: paid in naira only (recommended at first), or may choose crypto.
5. Licensing: holding users' crypto in Nigeria falls under SEC rules for digital-asset providers; using Yellow Card
   (licensed) for the conversion helps. Get a lawyer's yes before mainnet.

## How it works (rider and driver)
### Onboarding
- Nothing extra at sign-up: the Naira wallet as today; the crypto side is opened the first time they tap Crypto
  (PIN they already have; a one-screen "Crypto is held by Wheelers, price moves, wrong network = lost" ok).
### Wallet home (app and WhatsApp page, the same)
- Total in ₦ at the top. Two cards: **Naira** (as today) and **Crypto** (₦ value; each coin with network badges).
- Buttons: Add money · Convert · Withdraw · History.
### Add money
- Naira: bank transfer to their account (as today).
- Crypto: pick coin → pick network → address + QR + "only send USDT on BNB Chain to this address", minimum, and how many
  confirmations. Credited automatically when it lands (we watch every user address: Alchemy/Helius webhooks), with a
  WhatsApp/app notification.
### Convert (crypto → naira, Yellow Card)
- Pick coin, amount → a quote from Yellow Card: rate, fee, "you get ₦X", valid 30 seconds → Confirm with PIN.
- Behind it: we send the coin from Wheelers' wallet to Yellow Card, they pay naira, we credit the Naira wallet.
  Until Yellow Card confirms, the naira shows as "on the way".
### Withdraw
- Naira → bank: as today (Paystack, PIN, limits, new-account delay).
- Crypto → an outside address: coin, network, address (checked), amount, network fee shown, PIN; first-time
  addresses wait 24 h (as bank accounts do).
### Pay for a ride
- If the Naira balance is short, "Pay with crypto": the ride price in ₦ is held from crypto at a locked rate; the driver
  is paid in naira as today (converted in batches with Yellow Card). Stellar XLM pay stays as it is (testnet).
### History
- One list: deposits, conversions, rides, withdrawals, each with status and the chain's link for crypto.

## Under the hood
- Tables: CryptoAccount (user, chain, address, number), CryptoBalance (user, coin, network, amount),
  CryptoMovement (deposit / convert / ride / withdraw, status, chain tx hash, ₦ value at the time),
  ConversionQuote (Yellow Card quote id, rate, expiry).
- Keys: master secret in a key vault (not .env), signing only in wallet-service; never in Kafka, never in logs.
- Deposits: webhook → wait N confirmations → credit once (tx hash unique) → move to Wheelers' wallet (EVM tokens need gas:
  top the address up with a little native coin first, or use a forwarder contract).
- Reconcile daily: on-chain totals vs our balances; alert on any gap.
- Rates: one place for coin → ₦ (Yellow Card quote for converting; a market feed for showing).

## Build order (each phase ships on its own, behind a switch)
1. Foundations: fix the 4 problems; custody model; tables; addresses per user (2 chains, USDT/USDC); no UI.
2. Deposits in: watch + credit + notify; Crypto card in the wallet (read only).
3. Convert to naira with Yellow Card (sandbox first).
4. Pay a ride from crypto.
5. Withdraw crypto out; then the other chains, one at a time.
