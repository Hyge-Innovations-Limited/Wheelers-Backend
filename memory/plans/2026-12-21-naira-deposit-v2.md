# Receive naira v2: one all-in price, USDC always, 2% margin (Timi, 21 Dec 2026)

Design: https://claude.ai/artifact/1HCbcLYMaZp7Z9hx4yoB9D (4 screens: Add with naira, Transfer, Adding, Done)

## What Timi asked
- Rider funds with naira and gets exactly the USDC shown; never short.
- We charge on top of Linq: Linq ₦50 + our 2% + (first deposit) the 1.5 XLM that opens the wallet. One price, no fee list.
- New wallets: Linq sends XLM (opens the wallet), the app switches USDC on and swaps; rider only sees USDC.
- A timer holds the price.

## Flow
1. Add with naira: USDC | XLM toggle, amount (chips 5k/10k/20k/50k), "You get 6.46 USDC", "You pay ₦10,240 · All fees included", "Price held 0:48" ring, Continue (Face ID).
2. Transfer: "Transfer ₦10,240", Wema account number big + Copy, amount + Copy, "29:41 left", "I've sent it".
3. Adding: received ✓ → adding to wallet (spinner) → done. "Keep Wheelers open for a moment."
4. Done: "+6.46 USDC", paid, network, wallet, Done.

## Backend steps
1. Setting NAIRA_MARGIN_PERCENT (default 2) and WHEELERS_FEE_STELLAR (a public G… address with a USDC trustline that Timi makes; receive only, no secret on the server).
2. POST /wallet/own/naira/quote {coin, amountNgn} → {quoteId, get, payNgn, route, expiresAt (60 s)} kept in Redis.
   - get = amountNgn / Linq USDC rate (rounded down to the cent).
   - route DIRECT (wallet started + USDC on): ask Linq for get × (1 + margin) USDC.
   - route OPEN (wallet never started): ask Linq for XLM = DEX price (Horizon strict-receive path for get × (1 + margin) USDC) × 1.01 slippage + 1.6 XLM (1.5 reserve + fees).
   - XLM coin: same, margin taken in XLM.
   - payNgn = what Linq will ask (amount × rate + ₦50), shown as the one price.
3. Order takes {quoteId, walletAddress}; refetch Linq's rate; moved > 0.5% → RATE_CHANGED (app shows the new quote). Keeps route, get, margin, quote on LinqOrder (migration: route, getAmount, marginAmount, finishedAt, finishTx).
4. POST /wallet/own/naira/order/:id/finish {signed}: after Linq says completed. The server reads the signed Stellar tx and submits it only if it is exactly:
   - DIRECT: one payment of marginAmount USDC to WHEELERS_FEE_STELLAR.
   - OPEN: changeTrust USDC, pathPaymentStrictReceive XLM→USDC of exactly get to self (sendMax bound), payment of margin to WHEELERS_FEE_STELLAR.
   Anything else refused (protects the rider too).
5. Unfinished orders (app closed): status says so; wallet home shows "Finish adding your USDC" (one tap, Face ID).

## App steps
- Screens as designed. Keys stay in memory only while the order screen is open (finish runs with no second Face ID); otherwise Face ID at Finish.
- Price-held timer refetches the quote at 0.

## Risks / open
- Linq must send XLM to a never-started wallet with createAccount: Timi's ₦2,000 test or Linq's answer. Until then, OPEN route is off.
- A rider who never finishes keeps the extra coins (our 2% lost on that order only).
- DEX price moves: sendMax guard; on fail the rider holds XLM and gets "Finish" again with a fresh path.
- Margin on conversion = licence question before public launch (compliance plan). Testers only until then.
- 21 Dec late: BUILT. Backend 5a33aa3, 696f284, c7ba6dc; app f400888. Not pushed.
