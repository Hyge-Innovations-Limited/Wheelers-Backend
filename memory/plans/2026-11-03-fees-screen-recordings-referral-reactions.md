# Plan 2026-11-03 (final): new fee rules, earnings screen, recordings page, referral text, lifetime booking link, reactions, arrival message, marketing tick

Built by the orchestrator directly (Timi: no coding agents). Each part ships on its own.

## Decisions (Timi, 3 Nov)
- Fees, pricing version 4 (new rides only), on a ₦3,300 ride:
  Rider paid 3,300 → WhatsApp fee −300 = **base 3,000** → VAT 7.5% of base −225 → State levy −30 → Commission 5% of base −150
  → **driver 2,595**. No ₦350 booking fee. Rider prices unchanged. Wheelers keeps 300 + commission.
  (Commission kept: Timi agreed the table with it.)
- Recording pill: "Recording started".
- Referral: the link types "Hi W, my referral code is TIMI". Nothing else on referrals.
- Booking page link: lifetime. Safety: "new link" in the chat ends all earlier links.
- Marketing: optional second tick on the Terms screen, "Send me news and offers by email".
- Reactions (phone notification "Wheelers reacted …"): 👍 request received, 🙋 driver offer, 🚗 accepted, 📍 arrived, ✅ trip done.
  They replace the matching short texts; real cards stay.
- Arrival message: one Quick Actions button instead of Repeat / Reverse.

## Where the fee rules live (checked)
- Server: packages/config/src/pricing.ts (calculateRideFees, CURRENT_PRICING_VERSION = 3, pricingVersionOf accepts 1-3).
  Used by: kafka/consumer.ts (ride created with CURRENT_PRICING_VERSION; match, completion, receipts),
  packages/db wallet.client.ts (the real money split at settlement; whatsappFeeNgn stored only for v3).
- App: lib/ride-fees.ts (rideFees, pricingVersionOf), payout.tsx, incoming-request.tsx and pending-bid.tsx (rate per km).
- Admin analytics / Excel: fee columns and the "Pricing" note.

## Steps, in order
1. Fees v4, app first (OTA): lib/ride-fees.ts knows v4 (base = fare − 300; VAT, levy, commission off base);
   pricingVersionOf accepts 4. Rate per km shown to drivers = base ÷ km for v4.
   Ride complete screen: one list, no small print:
   Rider paid · WhatsApp fee · VAT · State levy · Commission 5% · You earned (v3 rides keep their own lines incl. booking fee).
   Must be live BEFORE the server makes v4 rides: an old app reads an unknown version as 3 and would show v3 maths.
2. Fees v4, server: calculateRideFees v4; CURRENT_PRICING_VERSION = 4; pricingVersionOf accepts 4; wallet settlement
   stores whatsappFeeNgn for v4 too; receipts / ride page / bot texts that name the booking fee read v4 correctly;
   admin fees and reconcile count v4 (no booking fee; VAT now from the base). Tests: ₦3,300 → 2,595 exactly;
   v1-v3 rides unchanged; the money split sums to what the rider paid (driver + Wheelers + VAT + levy).
3. Recording pill text "Recording started" (app, same OTA).
4. Referral link text "Hi W, my referral code is TIMI" (server; the bot already reads "my referral code is").
5. Lifetime booking link: ride-scope page tokens with no expiry + a per-user link version; "new link" in the chat bumps it,
   so every earlier link is refused ("This link was replaced. Send any message for a new one.").
6. Welcome form marketing tick: User.marketingEmailOptIn + marketingEmailOptInAt (expand-only), the Terms screen's second
   OptIn (not required), saved with the agreement. flow:push:welcome again.
7. Arrival message: one Quick Actions button; rating ask stays.
8. Reactions: keep each person's last message id (Redis, 30 days); at the 5 moments the bot reacts to it; the matching
   short texts go. If there is no message id to react to, the old text is sent (never silent).
9. Trip recordings admin page: GET /admin/trip-recordings?from&to&q (owner/support, logged) + admin web page:
   ride ID, trip code, driver, rider, start/end, pieces, minutes, size, bucket + object keys
   (trips/<rideId>/segment-NNN.m4a) with copy buttons, uploaded / delete dates, changed flag, Listen; link from the ride page.

## Ship order
OTA (KYC + pill + fees v4 screen) → backend deploy (e431380 + steps 2, 4-9) → flow:push:welcome → test → on.

## Not live yet
- App eb8066c (KYC required) + 8a8d77d (recording pill).
- Backend e431380 (Excel raw sheets, tank size, ride columns, Welcome form off).
