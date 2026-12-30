# Switch: riders hold their own keys (like Freighter), Stellar + Solana + Base (plan, 19 Dec 2026)

Timi, 19 Dec: "I prefer 2, that's what Freighter and co do … $3 min deposit on crypto … same with Solana and Base, not only Stellar."
Status: GO (Timi, 19 Dec: "do for everything, do the needy and cook, Wheelers doesn't pay network fees"). D1 12 words, D2 ALL THREE chains together, D3 keep + "Add $X more to start", D4 smart-wallet commits stay unpushed/off, deleted once this is live.

## The idea in one line
Each rider's phone holds one set of 12 secret words. They make a Stellar, a Solana and a Base wallet. Riders pay their own network fees. Wheelers pays no fees and holds no key.

## What changes from the smart wallet (steps 1–6, built, not pushed)
- Gone: the relayer, passkey signing, the wallet contract, wallet creation costs (0.69 XLM each), code rent (~56 XLM a month).
- Kept:
  - USDC prices on rides (rate, 1% fee).
  - The crypto ride flow: rider pays USDC → partner pays naira → driver's naira wallet.
  - The arrival message: same wording and rules, but now for all 3 chains.
  - The WhatsApp page link: the page becomes balance-only.
- The smart-wallet code stays switched off (CRYPTO_WALLET=off) until the new wallet is live. It is then removed in a separate step.
  - It is not deployed anywhere, so nobody loses anything.

## The $3 minimum first deposit
- The rule: a rider's first crypto deposit must be at least $3.
- The network can't refuse a deposit, so the app says it and checks it:
  - Receive screen, before the first deposit: "First deposit: at least $3." It shows what to send on that chain.
  - Under $3, the app shows "Add $X more to start". Sending stays off until the wallet can pay its own fees.
- Why $3: it covers what each chain needs, with room to spare.

| Chain | What the rider's money must cover | First deposit must include |
|---|---|---|
| Stellar | The account exists only after ≥1 XLM arrives (USDC sent before that bounces at the sender). +0.5 XLM to hold USDC. | XLM, at least about 2 XLM. The app then switches on USDC by itself (one Face ID tap). |
| Solana | Fees in SOL. Opening the USDC account costs about 0.002 SOL (the sender usually pays). | Some SOL (about $1 of the $3). |
| Base | No locked amount. Every send pays a fee in ETH. | A little ETH on Base (about $1 of the $3). |

- Exact numbers per chain come from the network at the time, not from code.
- The "at least $3" figure is fixed (CRYPTO_MIN_FIRST_DEPOSIT_USD=3).

## Keys and safety
- **One set of 12 words for all 3 chains.** It uses the standard paths Phantom, Freighter and MetaMask use:
  - Stellar: m/44'/148'/0'
  - Solana: m/44'/501'/0'/0'
  - Base (EVM): m/44'/60'/0'/0/0
  - So the same words work in those apps, and riders can leave Wheelers with their money.
- **Where the words live:** expo-secure-store on the phone, readable only after Face ID or fingerprint (expo-local-authentication). Both are already in the store build.
  - They are never sent to Wheelers, never logged, and never stored in the browser.
- **Backup:**
  - At creation the app shows the 12 words once.
  - The rider must type back 3 of them before sending is allowed.
  - "Import wallet" takes 12 or 24 words from Freighter, Phantom or MetaMask.
- **Losing the phone without the words means the money is lost.** The app says this plainly, once, at creation.
- **Wheelers stores only the 3 public addresses.** The rider proves each is theirs by signing a one-time challenge with that chain's key, so nobody can link someone else's address to an account.
- **WhatsApp page:** balance and receive only (address + QR). No keys in a browser, ever. Sending is only in the app.
- **Drivers:** still no crypto (Timi, 19 Dec).

## Screens (app, riders only)
- **Crypto tab:**
  - Total in naira at the half-hour rate.
  - Coins listed under it: USDC and XLM on Stellar, USDC and SOL on Solana, USDC and ETH on Base, each with its chain logo.
- **Create wallet:** words shown → type 3 back → done. Or **Import** from words.
- **Receive:** pick the chain → address + QR. Before the first deposit, also the $3 rule and what to send.
- **Send:** chain, coin, to, amount, the fee (paid by the rider, in that chain's own coin), confirm with Face ID.
- **Settings:** "Show my words" (Face ID first), "Remove wallet from this phone".
- **WhatsApp:** no crypto menus. Only the arrival line "₦8,150 in USDC arrived in your crypto wallet." (same rules: none under ₦100, none while on the ride page, max 10 a day).

## Backend
- Address book: POST /wallet/crypto/addresses {chain, address, proof}. Checks the signature and keeps the address. GET returns the addresses and balances.
- Balances read from each chain:
  - Stellar: Horizon.
  - Solana: a public RPC first. A paid RPC (Helius or similar) only if needed.
  - Base: a public RPC first. A paid one (Alchemy or similar) only if needed.
- Arrival watch per chain, in the same minute job:
  - Stellar: today's watcher, pointed at G addresses.
  - Solana: token account changes.
  - Base: USDC Transfer logs to our addresses.
- USDC rate and ride prices unchanged.
- Off unless CRYPTO_OWN_KEYS=testers|on. Testnet / Solana devnet / Base Sepolia first.

## App libraries (plain JavaScript, so this can ship by OTA; the store build already has the native parts)
- @scure/bip39 for the words. @noble/curves and @noble/hashes for the keys.
- Stellar: stellar-base for building transactions.
- Solana: @solana/kit (smaller than web3.js).
- Base: viem.
- Random numbers from react-native-get-random-values, already in the store build.
  - Step 0 proves it is the phone's secure random generator, not Math.random.
- Check bundle size before adding. If one chain makes the app too heavy, that chain loads only when the Crypto tab opens.

## Steps (one at a time, audited, then the next)
0. Proofs:
   - The same 12 words give the same 3 addresses as Freighter, Phantom and MetaMask (published test words).
   - Secure random on Android and iPhone.
   - Face ID-locked storage survives an app update.
   - Bundle size.
1. Backend: address book with proof, balances on 3 chains, switches, tests.
2. App: create / import / backup check, Crypto tab, receive with the $3 rule, send on 3 chains, Face ID.
3. WhatsApp page: balance + receive only (reuse today's page, signing removed).
4. Arrival message on 3 chains.
5. Audits (myself): key never leaves the phone, wrong-chain sends, address-proof replay, $3 rule, old app and old server, WhatsApp messages.
6. Testers on test networks → lawyer's answer → mainnet testers → everyone.
7. Remove the smart-wallet code (contract, relayer, passkey wallet page, walletOnly passkeys) once nothing uses it.

## Decisions for Timi
- **D1.** 12 words (recommended; Phantom and MetaMask default) or 24 (Freighter's default)? Import takes both either way.
- **D2.** All 3 chains in the first release, or Stellar first and Solana and Base right after? (Recommended: Stellar first. It is the one already proven. Then Solana and Base together.)
- **D3.** Under $3 on the first deposit: keep the money and show "Add $X more to start" (recommended; we can't send it back without the rider's key anyway).
- **D4.** Smart-wallet commits (d32f05e … eac5c09): keep them unpushed and off until this is live, then delete (recommended). Or drop them now.

## Not changing
- Legal gate: mainnet only after the lawyer's answer on non-custodial wallets (CBN rules s. 9.1(b)).
- Partner pays naira for crypto ride payments (partner still to be named).
- No rider price cap. Naira wallet untouched.

## Progress
### Step 0 proofs (19 Dec) — done, sandbox only
- Derivation (@scure/bip39 + own SLIP-10 ed25519 + @scure/bip32): Stellar = SEP-5 vectors 1 and 5; Solana = ed25519-hd-key + web3.js (abandon…about → HAgk14…, Phantom's); Base = viem (abandon…about → 0x9858…, MetaMask's). Bad checksum refused.
- USDC verified on-chain: Base Sepolia 0x036C…CF7e / Base 0x8335…2913 (6 dp); Solana devnet 4zMM…ncDU / mainnet EPjF…Dt1v (6 dp); Stellar USDC issuer testnet GBBD47…LFLA5 / mainnet GA5ZSE…KZVN (Circle toml).
- Secure random: react-native-get-random-values is required on line 3 of index.js (before the app).
- Stellar arrival watcher (getEvents) sees payments to G accounts, including create_account (Friendbot).
- Size (minified/gzip): Stellar tx code 421/102 KB, Solana web3+spl 272/86, Base viem parts 90/30; keys alone big only because of stellar-base Keypair → encode G addresses ourselves.

### Step 1 backend (19 Dec) — committed 5071ee8, not pushed
- apps/api-gateway/src/own-wallet/ (config, proof, chains, prices, service, routes); routes /wallet/own/*; migration 20261219200000_own_key_wallet (CryptoOwnWallet, CryptoAddress, CryptoSend; additive).
- Proof message (the app must write exactly this): lines "Wheelers wallet" / "I own this {Stellar|Solana|Base} address. This does not move any coins." / "Address: …" / "Network: test|main" / "Code: …". Stellar signs SEP-53 sha256("Stellar Signed Message:\n"+msg), base64; Solana signs the bytes, base64; Base personal_sign, 0x hex.
- Send rules: one plain send from the rider's own address (Stellar payment/createAccount XLM|USDC, changeTrust USDC; Solana System transfer or SPL transferChecked of our USDC mint + optional create-ATA-idempotent + compute budget, no lookup tables, one signer; Base type-2 ETH transfer or USDC transfer(), our chain id). Saved before sending; refused → row deleted; no answer → SUBMITTED, settled by the minute job (give up: Stellar/Solana 10 min, Base 24 h).
- Live proof: Stellar full; Base/Solana reads + refusals. Solana success send still to prove (faucet.solana.com needs a person).
- 19 Dec: Solana sends PROVEN on LiteSVM (local Solana, real System/SPL Token/ATA programs; sandbox scratchpad/litesvm/proof.cjs, 9/9): app's signSolana → server inspect/submit/status/balance (RPC answered from LiteSVM) for SOL, USDC opening the recipient's account (rent as quoted), USDC to an existing account, over-balance FAILED; Approve, two sends in one and an extra account opened are run by the network but refused by our server. Devnet/testnet RPC airdrops are closed (410), then Timi funded a throwaway devnet key and a REAL devnet SOL send passed (app builds → server inspect/submit/status SUCCESS, coins arrived; tx 2tXGKWpP…uAyDp). Then REAL devnet USDC sends passed (Timi used Circle's faucet): 1 USDC to a new person opened their account (rider paid fee 5000 + rent 754475 lamports, exactly as the server quoted), then 0.5 USDC to the same person (fee only); both SUCCESS. Solana sends fully proven on devnet. SOL ignores the claimed `to` (records the real one); only USDC uses it.
- Open for Timi: an app login alone can replace the three addresses (the WhatsApp page then shows the new ones). Option: ask the wallet PIN to replace an existing set.

## Redesign + swaps (Timi, 19 Dec 2026 night): "make it like MetaMask … click on asset, swap or do stuff"
Decided (Timi's answers): ONE USDC row across the 3 chains (tap → per-network split); swaps SAME CHAIN ONLY.
Step 4 (arrival messages) paused for this; nothing of it written yet.

- Home (app Crypto tab + WhatsApp page): network filter "All networks ▾", naira total (+ ≈$), round Send / Receive / Swap,
  $3 + words banners, Tokens | Activity tabs. Token rows: USDC (all chains summed), SOL, ETH, XLM.
- Asset page: amount, naira, Send / Receive / Swap pre-filled; USDC lists each network; that coin's activity.
- Swap: XLM⇄USDC on Stellar's exchange (path payment strict send to self), ETH⇄USDC on Uniswap v3 (SwapRouter02;
  USDC→ETH = approve exact amount + multicall(exactInputSingle → router, unwrapWETH9 → rider)), SOL⇄USDC via Jupiter
  (lite-api, MAIN ONLY: devnet has no Jupiter). Slippage 0.5%. Rider pays network fees; Wheelers takes no fee, pays no fee.
  Server checks: Stellar 1 op pathPaymentStrictSend to self, XLM/USDC; Base router/approve shapes, recipient = rider;
  Solana = fetched from Jupiter by the PHONE (19 Dec, 62bc478 + app 6dfc31a); phone and server both read the whole swap
  (only Solana's own programs + one Jupiter swap, rider's own accounts, no platform fee, ≤0.5%, priority ≤200k lamports).
- Checked 19 Dec: SwapRouter02 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4 / QuoterV2 0xC5290058841028F1614F3A6F0F5816cAd0df5E27
  on Base Sepolia quote ETH/USDC (all 4 fee tiers); mainnet SwapRouter02 0x2626664c2603336E57B271c5C0b26F421741e481,
  QuoterV2 0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a; Horizon testnet + public strict-send paths XLM⇄USDC; Jupiter lite quote SOL→USDC.
- WhatsApp page: same look, read only (asset page + Receive, no Send/Swap).
- Backend swaps built (own-wallet/swaps.ts, GET /wallet/own/swap-quote, POST /wallet/own/swap, migration 20261219220000_own_wallet_swaps
  adds CryptoSend.toCoin/toUnits). Proven 19 Dec: real Testnet Stellar swap 10 XLM → 22.21 USDC and back; over-market destMin refused
  (op_under_dest_min → "The price moved…"); mainnet read-only quotes on Base (0.001 ETH → 1.567 USDC), Stellar, and a Jupiter-built
  Solana tx for a mainnet address that passes our checks. Real-money swaps: Timi from the phone (I can't trade with real coins).
- Step 4 (paused) must NOT tell "USDC arrived" for a coin the rider just swapped into: skip increases with a swap row in the last minutes.

## Step 4 built (19 Dec): arrival messages on all 3 chains
- apps/api-gateway/src/own-wallet/arrivals.ts: batched balance reads (Base Multicall3 0xcA11…CA11, 100 wallets a call; Solana one batched JSON-RPC per 50 wallets, falls back to one by one when a provider refuses batches; Stellar Horizon per account, 6 at a time). The minute job compares with the last read (Redis own-wallet:seen:<net>:<chain>:<address>, 30 days) and tells what went up.
- Same wording and rules as the passkey wallet: "₦8,150 in USDC arrived in your crypto wallet."; nothing under ₦100 (no price: 0.1 USDC / 1 XLM / 0.001 SOL / 0.00005 ETH); never on the ride page; chat users only; 10 a day; drivers and non-testers never.
- First read of an address only sets its start (a wallet brought back from its words is not told its old coins). A network that does not answer keeps the old start.
- A coin the rider swapped into (swap row on that chain into that coin, still SUBMITTED or in the last 15 min) is not told; a real deposit of that same coin in that window is missed (rare, accepted).
- Net per minute: a send out and a deposit in the same minute show as the difference (never more than arrived).
- At most 300 riders a minute, in turn (cursor own-wallet:arrivals:after:<net>); one gateway at a time (lock 55 s).
- Mainnet: Stellar reads are one call per account (up to 300/min, 18k/h): needs the paid Horizon. Solana provider must allow batches or it falls back to 2 calls per wallet.
- Step 7 (remove smart-wallet code): arrivalTeller lives in smart-wallet/arrivals.ts and is used by own-wallet wiring in index.ts — move it first.
- Proven read-only on test networks: batched reads equal the per-address reads (Base Sepolia, Solana devnet via fallback after a 429 on batch, Stellar testnet).
