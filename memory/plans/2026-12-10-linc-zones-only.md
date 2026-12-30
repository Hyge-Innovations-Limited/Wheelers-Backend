# Linc zone lifts for chosen zones only (plan, 10 Dec 2026)

Asked by Timi: "plan the outer only fix". Status: PLAN ONLY, waiting for "go".

## Why
`linc zones on` (applied live 10 Dec 20:18, with Timi's Linc price 19.7 km 46 min ₦8,055 saved) applies every zone's lift.
Server check, each Linc price guessed without it:
- outer: +21% over Linc → +4%
- short: −15% → +3%
- central: 0 → +2%

Replay of 300 quotes, caps kept:
- outer −13.5%
- short +7.7% (41 of 69 up >5%, most +18%)
- central +1%
- island +3%

Timi wants the outer correction without the short-trip rise.

## Change (backend only: packages/config, scripts/pricing.mjs, test)
1. New setting `lincZonesOnly: LincZone[] | null`. Null means every zone (today's meaning of "on").
   - Normalize: keep only known zone names, no repeats; an empty list or anything else becomes null.
   - A saved setting without the field reads as null, so nothing changes on deploy.
2. In calculateSuggestedFare, the zone lift applies only when `lincZonesOn` is on AND (`lincZonesOnly` is null OR it lists the trip's zone).
   Every other zone is ×1, as with zones off.
   The ceiling and the under-Linc 98% use the same Linc estimate, so they follow.
3. `npm run pricing linc zones outer` (one or more names, e.g. `linc zones outer island`) sets on + the list.
   - `linc zones on` means all zones, the list cleared.
   - `linc zones off` stays as is.
   - Status and `npm run pricing linc` print which zones apply.
4. Tests in test/pricing-linc.test.js:
   - The default is null.
   - Normalize drops bad names and treats an empty list as null.
   - With only outer: an outer trip gets ×outer, while short, central and island trips match zones off exactly.
   - With null: the same as today's zones on.
   - An old settings blob without the field gives today's prices.
5. Before deploy: replay the last 300 quotes on the server (read-only), outer-only against live.
   Expected: outer as now (−13.5% against zones off), short/central/island back to their zones-off prices.
   Numbers go to Timi first.

## Not in this change
- The inDrive high end ×1.28 floor: with no caps it sets 123 of 131 outer quotes, and one quote jumps +278%.
  The caps stay until that is planned separately.
- The part-of-day lifts are still learned before zones, so short trips pull the evening lift up.

## Ship
Commit (Timi16). Timi:
1. Push.
2. On the server: pull, build, `npm run pm2:restart`.
3. `npm run pricing -- linc zones outer`.

Undo: `npm run pricing -- linc zones on` (all zones) or `linc zones off`. No app or OTA change.
Audits: reviewer + regression (pricing touches money).
