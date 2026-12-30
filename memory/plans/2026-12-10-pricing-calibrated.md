# Pricing without caps: market-anchored and calibrated (plan, 10 Dec 2026)

Asked by Timi (CEO unhappy: "we shouldn't be capping"; "a world class solution, not ML").
Status: PLAN ONLY. Nothing built or changed. Needs Timi's (and the CEO's) answers to the decisions below.

## What the data says (server, 10 Dec 18:00, the last 20 real quotes replayed exactly)
- Replay is faithful: 19 of 20 quotes priced again give exactly what the rider saw (the 1.3 km one sits on the minimum fare).
- With every cap off AND the 6% cut off, prices rise by exactly 6% (the cut). The caps changed 1 quote of 20.
  So the caps are not what holds prices down. The level is: we price at Linc's level (₦571 + ₦200/km + ₦119/min,
  fitted 6 Nov on Google minutes) minus 3.5%, then 6% more off.
- Opebi-length trip (12.1 km, 29 min, evening): shown ₦7,000, no caps/no cut ₦7,400; inDrive showed ₦8,900–9,800.
- Our inDrive estimate for that trip was ₦5,681: about 40% under the real one, so "never under inDrive" never acts.
- Rain adds nothing since Google was refused (weather came from Google).

## The design (no ML)
Price = base(trip) × time of day × live demand × rain, and nothing cuts it afterwards.

1. **A source of truth: the market panel.** A fixed list of ~40 reference trips (short, medium, long; every zone
   incl. outer; morning, afternoon, evening, night). Each week someone prices them on inDrive and Linc (and Bolt
   if wanted) and saves them (`npm run pricing linc sample …`, plus an inDrive equivalent). Every price we show
   is judged against this panel. This replaces caps: if the market charges ₦22k for Ikorodu–Lekki, so do we (±
   our position), and the rider can still offer less down to the minimum.
2. **The base: one fitted formula on our own minutes.** base + per km + per minute, fitted by least squares
   (a straight-line fit, not ML) to the panel, on TomTom's km and minutes as we see them, so the Google/TomTom
   minutes gap disappears instead of being patched. If long trips are cheaper per km in the market, the fit gets a
   lower per-km rate past ~20 km ("taper"), learned from the panel, not a cap.
3. **One position knob.** "We are X% against the market reference" (Linc, inDrive, or their middle). One number,
   visible in `pricing status`, replacing: the −3.5%, the 98% cap, the ₦1,000 ceiling, the outer cap and the 6% cut.
4. **Time of day and demand: keep what works.** The hour curve (learned nightly) and live surge (×0.9–×1.15) stay.
5. **Rain back, without Google.** A free weather source with no key (Open-Meteo) read for the pickup, cached
   15 min; the rain lift as before.
6. **Calibration from our own rides (the friend's idea), as a slow feedback loop.** Per segment (trip length ×
   zone class × part of day), weekly: agreed price / our price, how often a driver bid and how fast, how often a
   quote became a request. If drivers keep settling above us, the segment moves up; if riders stop requesting,
   down. At most ±3% a week, only with enough rides in the segment; until then it only reports.
7. **Minutes calibration from real trips.** Real trip time (start→end) against the minutes we priced on; replaces
   the hand-set TOMTOM_MINUTES_FIX factors once there are enough completed trips per part of day.
8. **Guardrails that warn, not cut.** A daily report: quotes more than 20% from the panel, segments drifting,
   prices the replay cannot reproduce. A person looks; no rule silently trims a price.
9. **How every change ships.** Replay the last day's real quotes with the change (the replay works: 19/20 exact),
   show old vs new to Timi, ship behind a switch, compare a week later against the panel.

## Decisions for Timi and the CEO
1. Who is the reference: Linc, inDrive, or the middle of the two? And our position against it (e.g. −3%)?
   (Today: Linc −3.5% then −6%: about 9–10% under Linc, ~20% under inDrive on Opebi.)
2. Remove the caps and the 6% cut together with the new base, or the 6% cut first as a quick step (+6% on every
   quote, all of today's 20 rose by exactly 6%)?
3. Who prices the ~40 panel trips each week, and on which apps?

## Order of work (each step: replay first, numbers to Timi, switch defaulting to today's behaviour)
1. Panel trip list + a command to save inDrive prices like Linc's (backend, small).
2. Fit command on the panel with our minutes, with leave-out checking (trips the fit never saw).
3. Position knob; caps and cut become off once the fit is live (settings).
4. Rain from Open-Meteo (backend, small).
5. Weekly calibration report (read only), then the slow nudge behind a switch.
6. Minutes from real trips (report first).

## Learning (Timi asked)
Not ML. What this needs: a straight-line fit (least squares), checking a fit on data it never saw, and reading
price against how often riders book (price elasticity). ML (the model already built, now off) is worth it only
with thousands of rides a week; with few rides it learns noise.
