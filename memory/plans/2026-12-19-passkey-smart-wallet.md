# Passkey smart wallet on Stellar mainnet (plan, 19 Dec 2026)

Timi: "plan the passkey smart wallet … do for mainnet and screens so we can have in the app and bot, design and plan". Status: GO (Timi, 19 Dec): yes to D1, D2, D4, D5, D6. D3 REVERSED: drivers see no crypto (app 1ffcf58 stays and can be OTA'd). Riders only. Driver money comes through the partner off-ramp below.

## Paying a ride with crypto (Timi 19 Dec: "users crypto land into the drivers bank accounts")
1. Rider picks Crypto. Backend asks the partner for a quote (USDC for the naira price, ~60 s, partner fee shown).
2. Rider confirms with Face ID; their wallet sends USDC straight to the partner's deposit address, memo = ride reference. Wheelers never holds it.
3. Partner pays the naira into Wheelers' collection account (same path as a bank top-up) with the ride reference.
4. Backend credits it as an ordinary wallet ride payment (locked); trip ends → driver's naira wallet → driver withdraws to bank as today.
- Cancel/refund: naira back to the rider's naira wallet, never crypto; said before paying.
- Not partner → driver bank: per-ride payout fees, cannot take our cut or cash debts, messy cancels, driver bank details to the partner.
- Needs from the partner: name (CBN/SEC licence check), quote API, deposit address + memo, naira payout to our account with reference, webhook, fee.
- Behind CRYPTO_RIDE_PAY (D5), off until the lawyer says yes.

## The idea in one line
Each person's crypto wallet is a small Soroban contract on Stellar whose only signer is the passkey on their phone (Face ID or fingerprint). Wheelers never has a key that can move their coins. Our relayer pays the network fees, so people never need XLM to use it.

## What changes from the 15 Dec build
- 15 Dec (`apps/api-gateway/src/stellar-mainnet/`): the server derives every key from STELLAR_MAINNET_SEED and the passkey only approves. That is custodial.
- Now: the server holds no key. It only builds the transaction, asks the phone to sign it with the passkey, and hands it to the relayer.
- The live database has 0 MainnetAccount rows and 0 StellarMove rows, so nothing needs moving. The old custodial routes stay switched off and are deleted at the end (step 9).

## Decisions for Timi before building
- **D1. Who can upgrade a wallet's code.** Your rule says contracts are upgradable by an admin. For a wallet, a Wheelers admin key that can swap the code can take the coins, which makes it custodial again (the CBN counts "administrative keys", s. 26.23).
  - Proposal: the wallet stays upgradable and keeps its address (the point of the rule), but **the owner's passkey approves the upgrade**. Wheelers publishes new code; the person taps "Update wallet" and confirms with Face ID.
- **D2. Recovery when every passkey is lost.**
  - Proposal: passkeys synced by Apple and Google (they survive a new phone on the same account), plus "add this phone" approved from an old phone.
  - No Wheelers recovery key: that would be custody again.
  - The person is told plainly, once, at creation: "Lose every phone and your Apple or Google account, and these coins are gone."
- **D3. Drivers.** On 17 Dec you said drivers see no crypto, and app 1ffcf58 (not OTA'd yet) hides it. On 19 Dec you asked for naira and crypto side by side in the driver app.
  - This plan follows 19 Dec: drivers get a Crypto tab beside Naira.
  - Confirm before the 1ffcf58 OTA goes out. Either way, the hidden-for-drivers state is safe to ship now: crypto mainnet is off.
- **D4. Coins.** USDC and XLM. NGNC only if LINK holds a CBN Class 1 licence.
  - The balance is shown as one naira figure, coins listed under it (your 3 Dec rule).
- **D5. Swaps and paying for rides in coins.** Built behind switches that stay off until the lawyer says yes; the wallet works without them.
  - USDC cannot settle a naira-priced ride under the CBN rules.
  - Before then, a ride is paid in crypto only through the partner turning it into naira.
- **D6. Waiting period on upgrades** (your rule asks me to ask): 48 hours between "new wallet code published" and the "Update wallet" button appearing? Recommended yes.

## Legal gate (unchanged from 2026-12-19-crypto-compliance.md)
- Mainnet goes on only after a Nigerian fintech lawyer answers whether a non-custodial wallet in the app needs a CBN licence (the CBN rules list "non-custodial wallet services", s. 9.1(b)).
- Testers first, then everyone.
- Everything is built and proven on Testnet with the same code. Mainnet is a config change (network, contract hash, relayer).

## How it works
1. **Create** (first time a person opens Crypto):
   - The app or page asks for a passkey. If the person already has one for wheelersng.com, it is reused; if not, a new one is made (most people: only 6 of 227 have one today).
   - Their P-256 public key (already stored in Passkey.publicKey) is the wallet's signer.
   - The backend deploys their wallet contract through the relayer (Wheelers pays, about 1 XLM: to be measured in step 1) and adds the USDC line.
   - The wallet address is a C… contract address.
2. **Receive:** the C… address and a QR code. Coins sent from an exchange that cannot send to a contract address must be warned about (step 0 checks Binance, Busha and Bybit).
3. **Send, pay or swap:**
   - The backend builds the Soroban call and simulates it; the authorization payload's hash becomes the WebAuthn challenge.
   - The phone signs with Face ID. The contract's __check_auth checks the signature (secp256r1_verify, the clientDataJSON challenge, the rpId hash, user-verified flag).
   - The relayer pays the fee and sends.
4. **Add a phone:**
   - The new phone makes a passkey.
   - An existing passkey approves "add signer".
   - The new key starts working 24 hours later, and the person can cancel it from any phone. This is the "passkey under 24 h confirms nothing" rule, moved on-chain.
5. **Limits in the contract:** a daily send cap per wallet, $500 like the 15 Dec plan, enforced by the contract itself so even a stolen session cannot go past it.

## Contract
- Start from an audited smart account: OpenZeppelin's Stellar smart account with its WebAuthn verifier, or passkey-kit's smart wallet. Pick in step 1 after checking audit status and how much we change.
- Add only:
  - owner-approved upgrade with version, event and waiting period (D1, D6);
  - signer add with a 24 h delay and cancel;
  - the daily cap.
- Tests (your rule): a stranger can't upgrade; after an upgrade the address and balances are the same; a payment in flight during an upgrade still finishes.

## Backend (apps/api-gateway/src/stellar-wallet/, new)
- Tables: `SmartWallet` (userId, contractId, network, version, createdAt), `WalletSigner` (wallet, credentialId, activeFrom, removedAt), `WalletMove` (kind, amount, asset, to, hash, status, fee). Additive migration only.
- Routes:
  - POST /wallet/crypto/create;
  - GET /wallet/crypto (balances from the chain, with a naira figure from the price job);
  - POST /wallet/crypto/prepare (returns the challenge);
  - POST /wallet/crypto/submit (signature in, relayer out);
  - signer add, cancel and list.
- The relayer gets a fee rule per kind and the existing caps (5 XLM a transaction, 40 a day per account), plus a cap of creates per person.
- Switch: CRYPTO_WALLET=off|testers|on, plus CRYPTO_SWAP and CRYPTO_RIDE_PAY, all off by default.
- Prices: the 15 Dec median job is reused for the naira figure only.

## App (Wheelersapp)
- `react-native-passkeys` is already in the build. Its native module must be checked for presence before use, per the 17 Oct crash rule, so the app ships by OTA.
- Rider: Wallet → Naira | Crypto tabs.
- Driver: NO crypto (D3 reversed 19 Dec). Crypto ride payments reach drivers as naira trips.
- Screens: create, wallet home, receive, send, confirm (Face ID), done, add phone, phones list, update wallet (D1), history, and pay a ride with crypto (behind CRYPTO_RIDE_PAY).

## Webview (apps/api-gateway/widget/wallet/crypto*.html)
- The same screens for WhatsApp riders, on app.wheelersng.com, with passkeys under rpId wheelersng.com (PASSKEY_ORIGINS must include https://app.wheelersng.com).
- **Risk, step 0:** passkeys inside WhatsApp's own browser.
  - iPhone opens links in Safari's view, which supports passkeys.
  - Android's in-app browser may not.
  - Fallback: an "Open in Chrome" button. Test on real phones before building the page.

## WhatsApp bot
- No signing in chat, ever.
- The bot shows the balance and gives links: Quick actions → Wallet → "Naira ₦12,400 · Crypto ₦8,150" with [Open crypto wallet] [Top up with crypto] buttons.
- "Top up with crypto" goes to the partner's page.
- A received payment sends a short message: "₦8,150 in USDC arrived in your crypto wallet."

## Steps (order: contract and backend before the apps; one builder per step)
0. **Proofs on real phones and Testnet:**
   - an app passkey signs a Soroban auth payload;
   - WhatsApp's browser does passkeys on Android and iPhone;
   - Binance, Busha and Bybit can send to a C… address;
   - the relayer can pay for a contract deploy.
1. Contract on Testnet: wallet, owner upgrade, signer delay, cap. Measure create and send fees.
2. Backend: tables, routes, relayer rules, switches, tests.
3. App: rider and driver Crypto tabs, all screens, OTA-safe passkey use.
4. Webview pages.
5. Bot: wallet message, buttons, arrival message.
6. Audits: reviewer, adversary (key theft, replay, signer-add takeover, relayer drain), regression.
7. Testers on Testnet, then lawyer's answer, then mainnet testers, then everyone.
8. Mainnet: deploy the wallet code, fund the relayer about 200 XLM (₦34k), set CRYPTO_WALLET=testers.
9. Remove the 15 Dec custodial module once nobody can reach it.

## Costs (mainnet)
- Relayer about 200 XLM to start: about 100 wallets and 1,000 moves.
- Measured trips cost about 0.09 XLM each. A wallet create is about 1 XLM, to be measured in step 1.

## Progress
### Step 1 done (19 Dec): contract on Testnet, commits d32f05e + 4fee4bd (local, not pushed)
- contracts/smart-wallet: own workspace (OpenZeppelin stellar-accounts 0.8.0, audited, needs soroban-sdk 28).
- Wallet: one rule per coin (USDC, XLM) with a daily cap, one settings rule, no catch-all rule, no `execute` (OpenZeppelin's execute would let a call skip the cap). Phone add/remove waits 24 h, cancellable, last phone stays. Upgrade: owner's passkey approves, applies 48 h later, cancellable (D6 is now enforced on-chain, so a hacked backend cannot rush new code either). OpenZeppelin's instant rule/signer/policy changes are switched off.
- Verifier and cap policy are NOT upgradable on purpose (an upgradable verifier is a master key). Exception to the upgradable rule; wallets move to new ones through their own 48 h upgrade.
- 17 tests pass (real P-256 WebAuthn signatures through __check_auth).
- Testnet (protocol 30): verifier CC6YUMRSAKYXRYXFPLEOCNE6XSYYUMHJWG6OX7DYZQGPM67FYMNJAWVF, policy CCJY6HJ2TLSZDETWI2SCRXLMNF2SUHLDWM4FWZZX4DIKQIUOZCDWMDHF, wallet code d462aa61…e09b, test wallet CDVK6RIVIXDXCIZ4X6X66CML5NQ4WRKB2B3BBLWBBEZNM2Q7UFSROPV6. Relayer key: stellar CLI alias wheelers-wallet-testnet (testnet only).
- Measured fees: code upload 16.3 XLM per version; create a wallet 0.69 XLM; keep the shared code alive ~56 XLM/month (extending it from the constructor cost the first wallet 380 XLM, fixed); first send of a day 0.26 XLM, later sends 0.024 XLM. A send claiming the uncapped rule was refused on Testnet.
- Mainnet budget: ~200 XLM start still fits (upload ~16 x3 contracts, ~70 XLM/month to keep code alive, 0.69 per wallet, ~0.03-0.26 per send).
- Found: the gateway's @stellar/stellar-sdk 15 cannot parse protocol 30 ledger headers (mainnet and testnet are on 30). The new wallet module must use raw JSON-RPC (as escrow/chain.ts already does) or SDK 17.5.
- Still for step 0 (needs Timi's phones): an app passkey signs a real challenge; WhatsApp browser passkeys; exchanges sending to C… addresses.
### Step 2 done (19 Dec): backend, commit b9c8e72 (local, not pushed)
- apps/api-gateway/src/smart-wallet/ (config, rpc, scval, chain, service, routes) + tables SmartWallet, WalletSigner, WalletMove (migration 20261219120000_smart_wallet, additive, `chain` column for later chains).
- Routes: GET /wallet/crypto; POST /wallet/crypto/create, /prepare, /submit; GET /wallet/crypto/moves/:id. Drivers and non-testers get { enabled: false }. A job every 60 s settles moves, applies phone changes (24 h) and upgrades (48 h).
- Proven on Testnet through the gateway's own code: deploy 0.69 XLM at the predicted address, passkey send 0.27 XLM, stranger + wrong challenge refused, phone proposal 0.40 XLM, early apply refused (#101). test/smart-wallet.test.js 7 pass.
- To switch on for Testnet testers (server): run migration; CRYPTO_WALLET=testers, CRYPTO_WALLET_TESTERS, CRYPTO_RELAYER_SECRET (new testnet key made on the server, funded by friendbot), CRYPTO_WALLET_WASM_HASH=d462aa61dc000a758b97b283a8e3d0ef8b9c147c2987c9a0555ca1af2b81e09b, CRYPTO_VERIFIER_ID, CRYPTO_POLICY_ID (above).
- Open: Solana + Base asked by Timi (19 Dec); waiting on his pick (pay-in via partner vs own passkey wallets per chain).
### Step 3 done (19 Dec): rider app 3e19447 (Wheelersapp, local) + backend 3b823aa, d07a831 (local)
- Rider Wallet: Naira | Crypto tab (only when GET /wallet/crypto says enabled). Create with Face ID, home (naira balance, Receive, Send, coins, phones, update, history), Receive (QR, Copy, Share), Send (form → confirm → sent), Phones (cancel within 24 h, remove, add from the account's other passkeys), Update (approve, 48 h, cancel).
- Backend for it: prepare returns ready passkey options (rpId); submit checks authData rpIdHash = sha256(rpId) (the verifier does not); summary gives rpId and checks a wallet being made at once.
- OTA-safe (no new native code). Android: passkeys off unless EXPO_PUBLIC_ANDROID_PASSKEYS=on, so Android riders see the tab but cannot create yet.
- Tests: app __tests__/crypto-wallet.test.mjs 8 pass; full app 739/740 (hydrateBidRecords, old); backend smart-wallet 7 pass.
- Not built: pay a ride with crypto (needs the partner). Not checked on a real phone yet (step 0).
- Order to ship: server (migration + env) before the OTA.
### USDC ride prices (19 Dec): backend 903db64, app 55481ce (local)
- Timi: show ride prices in USDC, rate refreshed every 30 min, 1% fee the partner keeps; "use the market rates these apps are using" (₦1,495, not official).
- Rate = last USDT/NGN trade on Quidax (app.quidax.io public ticker), ₦1,503.54 on 19 Dec; official (CoinGecko) ₦1,377; Stellar's NGNC market ₦856 (38% off, not used; the 15 Dec mainnet module still uses it for its own USDC ride quotes, mainnet off).
- Checks: inside day low–high, 5% below to 35% above official; else no USDC shown. One rate per half hour for everyone (Redis), last kept 2 h.
- USDC = naira / rate × 1.01 rounded up to the cent. CRYPTO_USDC_FEE_PERCENT (default 1).
- Shown under price card, driver offers, late offers; Crypto tab shows the rate. Wallet naira balance uses the same rate.
- Display only: paying in USDC waits for the partner (their quote replaces Quidax at checkout).
### Next: step 4 webview, step 5 bot, step 6 audits.

### Step 4 webview (19 Dec) — 376dc20, local, not pushed
- widget/wallet/crypto.{html,css,js}; 'crypto' page scope (30 min, #fragment); page endpoints /wallet/crypto/page{,/pin,/passkey/options,/passkey/verify}; create on page needs PIN; cryptoPageUrl() for step 5.
- Checked on a stand-in at phone width: XSS names show as text, no javascript: links, no console errors.
- Attack tests (smart-wallet.test.js, 12 pass): forged/alg-none/expired/edited links refused; link ≠ app login; crypto link refused on withdraw, PIN, PIN reset, resolve-account, recovery email; ride page, socket, events need other scopes.
- OPEN (Timi to decide): rider with NO PIN forwards link → link holder sets PIN → makes passkey = full app sign-in + can make the wallet. Options: A page passkeys wallet-only (migration), B no first PIN on crypto page, C WhatsApp alert on wallet made / phone added. Recommended A+C. Unreachable until step 5 sends links.
- Low: crypto link reads /wallet-page/session (own balance + account no., same as ride link); PIN lock text says "Withdrawals are locked"; Open-in-Chrome intent puts token in query (access logs).
- Regression: no local DB (Docker off) → DB tests could not run; passkey.test.js (covers the registration refactor) still to run with the DB up.
- Server before step 5: PASSKEY_ORIGINS must include the page origin.
- 19 Dec: Timi chose A only (no C). Built c67165c: Passkey.walletOnly (migration 20261219180000_passkey_wallet_only), page passkeys can't sign in or confirm Stellar tab moves; page challenge key passkey:register:wallet:<user>. Remaining accepted risk: forwarded link + no PIN → holder can make the rider's crypto wallet on their phone (no alert, Timi's call). passkey.test.js + stellar-mainnet.test.js need the DB.
- 19 Dec: Timi narrowed step 5: NO crypto menus/buttons in the bot; only an arrival message like the naira top-up one. Built 20cc16a (smart-wallet/arrivals.ts, in the minute job): "₦8,150 in USDC arrived in your crypto wallet." once per arrival; under ₦100 (0.1 USDC / 1 XLM unpriced) silent; max 10/day/rider; only chat users (phone lookup key). Testnet-proven. Free-form WhatsApp text, so like naira it only lands inside the 24 h chat window. Scale note: 12 wallets per getEvents request (one request per 12 wallets per minute) — fine for testers; at thousands of wallets, move to our own event indexer.
- 19 Dec step 6 audit (done myself, no agents): fixes eac5c09 — create race/lock, failed create never undoes READY, FAILED-but-on-chain → READY, failed-on-network moves count to 40/day, arrival message silent on ride page, page Receive QR + padding. Contract 17 pass; spending policy refuses non-transfer calls (approve can't bypass cap); policy install/uninstall/set need wallet auth (no rule allows). Open design notes: a phone being removed can cancel its own removal (cancel war; needs biometrics on that phone); each new wallet costs ~0.69 XLM, so mode "on" invites fake-account drain (testers only today). Full backend suite after eac5c09 was still running when committed.
