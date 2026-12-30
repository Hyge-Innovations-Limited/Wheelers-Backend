# Plan: prices that match inDrive, never above Linc, outer areas capped

Date: 2026-11-08 · Owner: Timi · Status: plan only, waiting for answers + "go"

## The new target (Timi, 8 Nov), replacing "at or a little above Linc's full price"
1. **Suggested price = inDrive's one-click (recommended) price for the trip, within ₦200** (above or below).
2. **Minimum offer = inDrive's minimum for the trip.** Dynamic, per trip, not today's fixed "suggested − ₦900".
3. **Never above Linc** for the same trip.
4. **Outer areas: ₦17,000 is the most any ride shows** (Alimosho, Ikorodu, Ajah, Ibeju-Lekki, Badagry; not Epe). ₦22–24k scares riders off.

## Today (from the code)
- Linc mode is live: the suggestion is a copy of Linc's price from 40 Linc samples (₦571 + ₦200/km + ₦119/min), floored at inDrive's high end, with a ceiling of max(market top + ₦1,000, Linc × 1.12).
- Minimum = suggested − ₦900 (setting `minOfferGapNgn`), so a ₦3,000 trip and a ₦17,000 trip have the same ₦900 gap.
- We keep inDrive figures (base / per km / per minute, an hour-of-day curve), but each inDrive sample is ONE price: we have never recorded inDrive's minimum, nor which inDrive price is the "one click" one.

## Order of the rules (each trip)
1. Estimate inDrive's one-click price (model below).
2. Suggested = that, rounded to ₦50. (Inside ±₦200 of inDrive by construction; the model error is what we measure.)
3. If suggested > Linc's price for the trip → Linc's price.
4. Outer trip (not Epe) and suggested > ₦17,000 → ₦17,000.
5. Minimum = inDrive's minimum for the trip (model below), never above the suggested.

## Learning inDrive (data first; no hand-tuning)
- Collect 30–40 trips (morning / afternoon / evening / night, weekday + weekend; short, central, Island, outer): for each, **inDrive one-click price, inDrive minimum, Linc price shown (and its bonus)**, km and minutes. A screenshot of each app is enough; I type them in.
- Fit inDrive's one-click price on km + minutes + time of day (the existing inDrive figures and hour curve, refitted on these). Check on trips the fit never saw (8 Nov lesson: a fit that looked good leave-one-out failed on fresh trips).
- Minimum: inDrive's minimum as a share of its one-click price, learned from the samples (by trip length if it differs: short trips may have a bigger share). Minimum = suggested × that share, rounded.
- Success = on fresh trips, our suggested within ±₦200 of inDrive one-click on most trips, minimum within ±₦200 of inDrive's minimum, never above Linc, outer never above ₦17,000. A table of every trip (ours / inDrive / Linc) before anything goes live.

## Build (after "go", small and behind settings)
1. pricing: "inDrive" mode as the guide (Linc mode stays in the code, off). Settings, not code, for the figures.
2. pricing: minimum as a learned share (`minOfferShare`), replacing the fixed gap (the gap setting stays for rollback).
3. pricing: Linc as a ceiling only (never above it), not a target.
4. pricing: outer-area cap (₦17,000, list of areas, Epe out) as a setting.
5. `npm run pricing try` / the simulation table on all samples; live spot checks for a day; then on.
Independent audit before any "done" or commands.

## Questions for Timi
1. "Never above Linc": Linc's price as SHOWN (after its ride bonus) or its full price?
2. ₦17,000 outer cap: only what we SUGGEST, or also the most a rider may offer? (A 45 km Ikorodu → Lekki trip may need more to get a driver.)
3. Outer areas = Alimosho, Ikorodu, Ajah, Ibeju-Lekki, Badagry (Epe out). Anything to add or drop (Lekki? Ojo? Agbara?)
4. ±₦200: aim at inDrive exactly, or a little above (e.g. +₦100) to cover our fee?
