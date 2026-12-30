# Pricing ceiling for every area (2026-11-04)

Timi: Ikorodu 30 km quotes ₦17,850 (4 Nov 03:29) and ₦20,800 (1 Nov, 33.1 km); real apps top out around ₦14–15k. Linc same trip at 03:30: ₦12,950 (₦11,950 with its bonus). "Permanent fix for some locations."

## What the server showed (npm run pricing, 4 Nov)
- otherApp ₦15,238 = inDrive quiet guess (₦500 + ₦301/km + ₦28/min = ₦11,042) × night curve 1.15 × Ikorodu pickup 1.2.
- Shown ₦17,850, setBy floor = "never under inDrive's high end": ₦15,238 × 1.17 (learned 4 Nov 03:02) = ₦17,828, rounded up.
- Linc is ON, but the high-end floor lifts the price over it. Linc's figures say ₦13,138 for 30 km / 54 min (Linc's real price was ₦12,950), times the night lift (1.15 until 2 night Linc prices are saved) = about ₦15,100.
- Area 1.2, night 1.15 and high-end 1.17 multiply: ×1.61 over the plain guess. Nothing caps them.
- Ikorodu, last 30 days: 21 trips, 48% no bids (the lowest of any area), drivers ask 0% above. The price there isn't too low.

## Fix (code, backend only)
1. Ceiling setting `ceilingAboveLincNgn` (off until set): the suggested price is never more than Linc's price for the trip (its figures on the live minutes × its time-of-day lift × our surge and rain) + this amount. It beats every lift, including the inDrive high-end floor. setBy 'ceiling'. Only when Linc's minutes are known. Works for every area, not only Ikorodu.
   - `npm run pricing ceiling 1000` / `ceiling off`; shown in `npm run pricing`; `try` shows it; quotes record setBy ceiling.
2. The high-end rule stops stacking on the area: high end = guess × max(area, marketHigh), not area × marketHigh.
3. Tests: this trip, the 1 Nov 33.1 km trip, an in-city rush trip (unchanged), ceiling off = today's prices exactly.

4. Survives a server move (Timi: "permanent if I move to another server"):
   - The ceiling and the stacking fix are code, so they move with the code.
   - The ceiling amount is the code default (on by default), not only a setting.
   - Code defaults = today's live settings (Linc on, extra ₦1,400, margin 3%, high end 1.17, premiums ₦0–500, curve on, surge 0.9–1.15, traffic and busy area on, area factors). A fresh database prices the same as now. Today a fresh DB would fall back to Linc off.
   - The 4 Nov Linc night price is added to the built-in Linc samples.
   - Live settings are already in Postgres (PricingSettings row), backed up nightly to R2, so a move that restores the backup keeps them as well.

## Data (Timi runs, no code)
- `npm run pricing linc sample 30 54 12950 at=2026-11-04T03:30` teaches Linc's night price (needs 2 night samples before the night lift is learned).

## Open
- Ceiling amount: recommend ₦1,000 above Linc.
