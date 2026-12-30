# Stellar wallet on mainnet: own accounts, passkey confirms (Timi, 15 Dec 2026)

Status: stage 1 (the wallet) BUILT 15 Dec: backend 7c97a94, app 791737b. Stage 2 (rides) BUILT 15 Dec: backend 0506561, app a68dd2d. None pushed. Both coins (Timi: "Do both"). Changed from the plan: the payment is picked at accept, so no offer fan-out filter (the quote refuses a driver who doesn't take the coin); the lock is a RIDE_PAY StellarMove (HELD), not a separate table. Admin view not built yet.
Design: https://claude.ai/artifact/HD4qSsiVRqajGwupUhqbHi

## What Timi decided (15 Dec)
- **Mainnet.**
- **Accounts:** every rider and driver gets their **own Stellar account**, and **they fund it themselves**. Wheelers keeps no money in a master wallet.
- **Keys:** Wheelers keeps the keys (custodial, like the testnet wallets we already have). People confirm every money move with **the passkey they already sign in with** (OTA, no store build). Older builds use Face ID or the PIN.
- **Swaps** go at **the standard market rate**: Stellar's own market, the order book and pools. Wheelers takes **no swap fee**.
- **Limit:** $500 a day per person going out (sends, swaps, ride payments).
- **Deposits:** free.
- **No naira:** no crypto to bank, no crypto to the NGN wallet, no buying with naira.
- **Coins:** USDC (Circle) and NGNC (LINK), plus XLM, which every account needs for Stellar's own fees.
- **The driver screen** is built from today's Stellar screen, with a **Take Stellar rides** switch.

## How it works
- **Keys:** each account's key comes from a mainnet master secret plus the account's number (SEP-0005, the same code as apps/api-gateway/src/stellar/keys.ts). No secret is stored per person.
  - The mainnet secret is a **new, separate** seed, kept in AWS Secrets Manager (not .env, never the testnet seed).
  - Whoever has it can move every account, so it is the one thing to guard.
- **Opening an account:** Stellar only creates an account when someone sends it XLM. The app shows the person's address and asks them to **send at least 3 XLM** from an exchange or another wallet.
  - When the XLM lands, Wheelers adds the USDC and NGNC trustlines (signed with their key, paid from their XLM).
  - Stellar keeps 2 XLM locked as the account's reserve; the rest pays fees.
  - Until then, the wallet says "Waiting for your first XLM".
- **Balances:** read from Stellar itself, so the chain is the truth. The database keeps only locks for rides, the history, and each account's number.
- **Deposits:** people send to their own G… address. There is no memo, so any exchange works. A job checks each open account's payments (on app open, and every minute for accounts used in the last day) and records them.
- **Sends:** to any Stellar address, with an optional memo. Network fee about 0.00001 XLM, from their own XLM.
- **Swaps:** a Stellar path payment (strict send), USDC ⇄ NGNC (or XLM).
  - The quote comes from Horizon's paths endpoint, at the best market price, held for 30 s.
  - Slippage is limited to 1%; the swap fails, rather than giving less.
  - No Wheelers fee.

## Getting coins (Timi, 15 Dec: Buy XLM screen with exchange links, no Wheelers fee)
- **Buy XLM screen** (from "Where to buy XLM ›" on the waiting screen):
  - exchange rows that open the exchange's own app or site;
  - three steps: buy at least 3 XLM, withdraw on network Stellar (XLM), paste your address with the memo left empty;
  - the address with Copy, and "1 XLM ≈ ₦…" from our rates (rates.ts, the mainnet book).
- **The exchange list** lives on the server (GET /stellar/buy-options: name, url, coins it sends on Stellar, naira yes/no), so it changes without an OTA. To start:
  - XLM: Busha (busha.io, naira), Binance, Bybit;
  - USDC on Stellar: Binance, Kraken;
  - NGNC: LINK (linkio.africa, naira bank transfer).
  - Timi or a tester proves each with a real withdrawal before switch-on; any that fails is dropped from the list.
  - No referral or affiliate codes; links are the plain official sites.
- **Opening, as states** (the server's view of the address):
  1. Not on Stellar yet: "Waiting for your first XLM". The app checks every 5 s while the screen is open; a job checks waiting addresses every minute, for 7 days after "Get my address".
  2. Open with under 2.01 XLM: "Send X more XLM" (the two trustlines need 1 XLM above Stellar's 1 XLM minimum, plus a tiny fee).
  3. 2.01 XLM or more: Wheelers sends one transaction from their account (two change-trust ops: USDC, NGNC), signed with their key and paid from their XLM. No passkey needed, as nothing leaves.
  4. Open: the "Add USDC or NGNC" screen, then home.
- **3 XLM always stays:** 2 is Stellar's reserve (1 for the account, 0.5 per coin), 1 pays fees (a move costs 0.00001 XLM, so 1 XLM covers about 100,000). Free XLM = balance − 3, never below 0. Under 0.1 XLM of fee money: "Add a little XLM for fees".
- **Add USDC or NGNC:**
  - **Swap your XLM** here: strict-send path payment XLM → USDC or NGNC, up to the free XLM, at Horizon's best path, 1% slippage stop, no Wheelers fee. If there's no path: "No market for this right now".
  - **USDC from an exchange:** opens the list (network Stellar).
  - **NGNC from LINK:** opens LINK.
- **What comes in:** only XLM, Circle's USDC (GA5Z…KZVN) and LINK's NGNC (issuer pinned in config). Stellar itself refuses any other coin, since the account has no trustline for it. A coin sent on another network (Tron, BSC…) is lost, so the deposit and buy screens say "network Stellar" in plain words.
- **Fees:** Wheelers takes nothing on buying, deposits, swaps or sends. The exchange's own withdrawal fee is theirs. Rides keep the normal ride commission (Ride bonus rules).

## Rides
- **The rider's pay sheet:** a third row, "Stellar wallet", with USDC or NGNC to pick. The fare stays in naira:
  - NGNC pays 1:1;
  - USDC pays at the market rate locked at accept.
- **At accept:** a passkey confirm, then a lock in our database on that amount in the rider's account. Their key only signs what we build, so a locked amount can't be sent away.
- **At trip end:** one Stellar transaction with two payments from the rider's account:
  - the driver's share to the driver's account (Ride bonus rules: ₦3,120 on ₦3,300);
  - Wheelers' ₦180 (5% + levy) to the Wheelers fee account.
- **On cancel:** the lock goes, and nothing moves.
- **Drivers who get Stellar ride requests:** only those with an **open account that has the coin's trustline** and **Take Stellar rides** on. The offer fan-out skips the rest for STELLAR rides.

## Data (one additive migration)
- **MainnetAccount:** userId, derivation index (unique), publicKey (unique), openedAt, trustlines.
- **StellarLock:** a ride hold: userId, rideId, asset, amount, status.
- **StellarMove:** the history: deposit / send / swap / ride pay / ride earn, with the tx hash (unique), amounts and status.
- **MoneyApproval:** the passkey challenge, bound to one move, used once, expires in 2 min.
- **Driver.takeStellarRides:** boolean.

## Steps (one builder each, in order)
1. **backend**:
   - a mainnet config kept apart from the testnet code (that stays testnet-only by construction), with its own seed;
   - accounts and the trustline job;
   - the deposit watcher;
   - send, swap (path quote + strict send) and the $500 daily check;
   - passkey approvals (reusing the sign-in WebAuthn code);
   - paymentMethod STELLAR for rides, with lock, settle and cancel;
   - the offer filter;
   - admin: accounts opened, moves, failed settles, a kill switch.
   - Behind STELLAR_MAINNET=off|testers|on.
2. **rider-app (OTA)**:
   - the wallet's Naira | Stellar tabs;
   - the "Open your Stellar wallet" card (address + 3 XLM);
   - home (worth in ₦, then USDC, NGNC and XLM);
   - Deposit, Swap and Send, and the passkey sheet;
   - the pay sheet row and the receipt.
3. **driver-app (OTA)**: from today's app/driver/stellar.tsx:
   - the Mainnet tag, the balance card with the coins, **Take Stellar rides**, the address card;
   - Send USDC / Send NGNC, Swap, "Trips paid on Stellar";
   - the coin tag on requests and the payout total line.
   - The grant testnet view stays for listed testers only.
4. **webview**: the ride page shows Stellar as "Pay in the Wheelers app" for now.
5. **ux**, then **adversary** (approval replay, a lock bypass, settling twice, a swap at a stale quote, deposits counted twice, the daily limit), then **regression** (naira wallet, cash, testnet Stellar and the Ride bonus all unchanged).

Deploy: server (switch off) → OTA → testers → on.

## Open for Timi
1. ~~Where to get XLM~~: decided 15 Dec, a Buy XLM screen with exchange links (see Getting coins).
2. **Take Stellar rides:** on by default once a driver's account is open, or off until they turn it on?
3. **NGNC:** LINK's last reserve report is a 2023 self-check. Both coins for testers, or USDC first?
4. **Legal:** holding customers' keys is custody under SEC VASP rules. Testers only until a check is done?
