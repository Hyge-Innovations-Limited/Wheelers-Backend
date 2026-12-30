# Crypto compliance check and plan (19 Dec 2026)

Not legal advice. Read from secondary guides of the CBN rules (Archer Protect's guide, updated 17 Dec 2026; Chambers 2026 Nigeria guide; news on SEC rules). A Nigerian fintech lawyer must confirm before anything goes live.

## What is live today (checked on the live database, 19 Dec 2026)
- Mainnet: 0 accounts, 0 moves. STELLAR_MAINNET is off. No real-money crypto has ever run.
- Testnet "pay with XLM": 20 rides from 1 Oct to 8 Nov 2026 (17 completed). Mostly the team (Timmy, Ike, oke). On 5–8 Nov, four other riders took part: Engr_Timmaj, Israel (twice), Ola-Ola and Yuubi. Test coins have no value.

## The rules that matter
1. **CBN Regulations for the Operations of Non-Security Virtual Assets, in force 5 Nov 2026.** A CBN licence is needed for any of:
   - custodial wallets (s. 9.1(a)), and even non-custodial wallet services (s. 9.1(b));
   - exchange or conversion between coins, or coins and naira (s. 9.1(c));
   - on/off-ramps;
   - payments, merchant acceptance and stored value (s. 9.13, and the coin must also be an "Approved Virtual Asset Payment Instrument");
   - market access and intermediation.

   Charging no fee does not take you out of scope: the CBN judges by substance. A smart contract or "decentralised" set-up controlled by us is still in scope (s. 26.23).
2. **USDC (foreign-currency stablecoin):** retail use in Nigeria needs a Nigerian-licensed Class 2 issuer. It can never settle a naira-priced domestic bill, and a ride in Lagos is exactly that. A foreign stablecoin is recognised for wholesale cross-border use only.
3. **NGNC (naira stablecoin):** legal only from a CBN Class 1 licensed issuer (₦10bn capital). Check whether LINK is licensed. If not, it is not a lawful payment token.
4. **XLM (unbacked):** waits for classification by the Virtual Asset Council. In the meantime, trading belongs to the SEC and payment use to the CBN.
5. **The licence we would need:** CBN "Other Services Licence", ₦1bn paid-up capital at all times, plus fees, a board, compliance staff and reporting. On the SEC side (ISA 2025: digital assets are securities), custodians and exchanges register with the SEC; proposed capital is ₦2bn.
6. **No transition relief for us.** The 180-day window covers only operators already running on 5 Nov 2026. Mainnet was off, so switching it on now would be a brand-new unlicensed activity.
7. **Also:** AML/CFT duties under the MLPPA 2022 (NFIU reports, Travel Rule), and VASP registration and monthly reporting with the NRS under the Nigeria Tax Act 2025.

## Consequences if mainnet went on as built
- CBN: a fine of at least ₦100m, plus at least ₦1m for every day it continues (s. 51.1(a)).
- AML breach: at least ₦50m each.
- BOFIA: a company running an unlicensed OFI business pays at least ₦10m plus ₦200k a day. Individuals face up to 5+ years in prison.
- SEC (ISA 2025): operating unregistered is a criminal offence.
- Being named on the CBN's unauthorised-operator list.
- **Business risk:** banks and payment firms must not serve unlicensed VASPs. That puts Paystack and the Titan accounts, and so all naira rides, at risk.

## Plan
1. **Now:** keep STELLAR_MAINNET off. Do not switch on "testers" with real money either: testers are still Nigerian persons. Take the "Buy XLM" exchange links out (Binance and Bybit are not licensed in Nigeria).
2. **Testnet:** testers only, labelled "test coins, no value". This also covers the Stellar grant evidence, which runs on Testnet. Check the grant terms (SOW) for any mainnet requirement.
3. **The way crypto comes in:** Wheelers never holds keys, never holds coins and never converts. A licensed partner does all of that in its own hosted flow, under its own brand and its own terms:
   - the rider turns crypto into naira with the partner;
   - the naira lands in the rider's Wheelers naira wallet (Paystack virtual account) or pays the ride.

   Wheelers only ever receives naira. No white-label inside the app, and Wheelers is not the partner's agent unless the CBN approves it.
4. **Checks on the provider Timi names:**
   - Nigerian company;
   - CBN interim registration under the 2026 rules (due 5 Dec 2026) or a licence;
   - registered with the SEC or in its ARIP programme;
   - KYC, Travel Rule and NRS reporting done on their side;
   - a written agreement;
   - a list of which coins they accept, and whether they turn USDC into naira through an approved FX channel.
5. **Code to change:**
   - Send riders to the partner's flow and receive naira (a webhook to the existing naira wallet).
   - Leave the custodial mainnet code off. Later, delete it or keep it switched off.
   - The plan to pay drivers in naira (2026-12-17-stellar-rider-only.md) becomes moot. Drivers never touch crypto.
6. **Later:** take payments in a naira stablecoin (Class 1) once one is licensed and approved as a payment instrument, and only through a licensed payment gateway.
7. **Lawyer:** questions for counsel:
   - Does the partner-redirect model keep Wheelers out of scope?
   - Is the testnet use fine?
   - Do the 8 Nov testnet rides with outside riders need any notice?
   - Should we ask the CBN for a classification opinion (s. 4.5)?
