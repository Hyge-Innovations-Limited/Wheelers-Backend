# Analytics Studio, Power BI style (plan, 18 Nov 2026, no code yet)

Goal (Timi): the admin Studio looks and works exactly like the "Wheelers Analytics Studio" mock-up (10 tabs, one filter
bar, click any bar/slice/band to cross-filter the whole page, a session explorer with drill-down), on REAL data, and
the Excel / Power BI export carries the same data structure.

## What exists today
- Backend: apps/api-gateway/src/analytics/pack.ts builds the analyst's 30-file Power BI pack (dim_* / fact_*,
  headers.json, _relationships.csv, NOTES.md); studio.ts works the Studio charts out of those rows; workbook.ts is the
  Excel; GET /admin/insights/studio (owners only), &format=zip for workbook + pack.
- Frontend: Wheelers-Frontend app/admin/(panel)/dashboard/studio/page.tsx, 7 tabs, hand-made SVG charts
  (components/admin/charts.tsx: BarChart, BreakdownBars). No cross-filter, no session drill-down.
- Not recorded yet (NOTES.md): pings per driver (sent/delivered/seen), price changes, session events, rating tags,
  experiment variants, intents across retries, drivers online, messaging cost, offer list position/expiry, fuel.

## Mock-up -> data it needs (gaps in bold)
| Tab | Needs |
|---|---|
| Overview | sessions (searched/opened), outcome, time to match, Wheelers net, by day/hour/weekday |
| Demand & supply | intents across retries, **free drivers within 6.5 km at search start**, **drop-off stage before search** (after destination / fare shown / pickup) |
| Rider pricing | opening vs suggested, final vs opening, **price changes with trigger** (no offers / offers above / matched lowest / got takers), rider type, **offer-timeout experiment** |
| Offers & choice | offer gap vs rider price, status (incl. **voided by price change**), **list position**, **broadcast round**, **driver response latency**, **profile views** |
| Drivers (internal) | **pings sent/delivered/seen/bid**, **decline reasons**, **car ownership**, online hours & utilisation (shifts: have), last trip outcome -> next bid |
| Money | fares + fees, booking fees, **processor fees**, **messaging cost**, payment attempts by method + failures, driver wallet ledger, **fuel estimate** |
| Price anatomy | price ladder (opened / best offer / agreed vs suggested), floor huggers, ask per km, premium by rating / distance / class |
| Price psychology | odd vs round suggested fares, typed exactly / rounded, raise step sizes, counters exactly +₦100 |
| People & promos | **rider joined via**, **promo on ride**, choice overload, decision time, rounds, **lateness vs rating** |
| Session explorer | every session row + drill-down: offers, price changes, driver pings, trip |

## Phases
1. **Data structure first (backend, additive only).** Agree the target schema = the mock-up's dataset (get its
   generator / Sources CSVs from Timi). Extend the pack's headers.json to it. New capture, each a small additive table
   or column, written where the event already happens:
   - RequestNotification: one row per driver pinged (sent, delivered, seen, bid / declined + reason, latency, round).
   - PriceChange: one row per rider price change (old, new, trigger = what the rider had just seen).
   - SessionEvent: app/page/chat steps before search (destination set, fare shown, pickup set) -> drop-off stage.
   - Search snapshot on Ride: free drivers within 6.5 km and broadcast rounds at search start.
   - DriverBid: list position when shown, voided-by-price-change status, profile viewed.
   - Costs: messaging cost per session (WhatsApp sends counted), processor fee per payment (Paystack fee known).
   - Experiment assignment (only if Timi wants the 40 s / 60 s test run for real).
2. **Studio API.** One owner-only endpoint returns the chosen days as compact columnar rows (sessions, offers, price
   changes, ping aggregates per session, trips, payments, shifts per day); no names/phones. At ~400 rides/day that is
   ~12k sessions and ~40k offers a month: small enough for the browser to filter instantly (true cross-filter, like
   Power BI). Pings are aggregated per session server-side (too many raw).
3. **Frontend Studio, exact UI.** 10 tabs, the 14-control filter bar + active-filter chips + Reset all, KPI tiles per
   tab, the chart types in the mock-up (bars + line, donut, 100% stacked bars, horizontal bars, funnel, heat table),
   click-to-cross-filter, session explorer (search, sort, pages of 15, drill-down panel). One client-side filter
   engine: every chart is a function of (rows, filters).
4. **Excel and Power BI pack to match.** Workbook sheets per tab (same numbers as the screen), every table downloadable
   as CSV, the pack's 30 files with the new columns filled, NOTES.md updated for what is still empty.
5. **Prove it.** The existing reconcile check extended: every KPI on screen equals the same number from the export;
   tests per new capture point; old app versions keep working (new fields optional).

## Decisions needed from Timi
1. Rider type (Student / Young professional / Business / Occasional): ask at sign-up, or derive from behaviour?
2. Promos: none exist today (only referral cashback). Build promos, or show referral there?
3. Offer timeout test (40 s vs 60 s): run it for real (changes live behaviour for half of searches) or leave empty?
4. Driver app: add a decline reason picker and a car ownership question (owns / hire purchase / rented)?
5. Chart library: keep hand-made SVG charts or move to one library (ECharts: combo, donut, heat, click events built in).
6. Send the mock-up's data generator or its Sources CSVs, so the column names match exactly.

## Update 18 Nov (Timi): UI first, endpoints later
- Use a chart library (ECharts via echarts-for-react, loaded client-side only). Copy the mock-up exactly: the 10 tabs,
  the filter bar, chips, KPI tiles, every chart listed above, the session explorer and drill-down.
- Write the schemas now: one TypeScript contract for the Studio dataset (dims + sessions, offers, price changes, pings
  per session, trips, payments, shifts, ledger), shared by the page and the future endpoint.
- Until the endpoint exists the page runs on a generated sample dataset that follows the schema, with a clear
  "Sample data" badge; switching to real data is one data source change.
- Excel sheets per tab come with the endpoints.

## Built 18 Nov (Wheelers-Frontend, committed locally, not deployed)
- /admin/dashboard/studio: the mock-up's 10 tabs, filter bar + chips, KPI tiles, all charts (ECharts 5.6), click-to-cross-filter
  (the clicked chart keeps its bars, highlighted; offer / driver picks narrow their own charts), Session explorer + drill-down.
- Contract: lib/studio/schema.ts (StudioDataset). Sample: lib/studio/sample.ts (seeded, Oct 2026, 4,453 sessions).
  Switch to real data: lib/studio/source.ts only.
- The old live-data Studio is at /admin/dashboard/studio/live.
- Next (not started): the endpoint returning StudioDataset from real rows (needs the Phase 1 capture: pings per driver,
  price changes, session events, decline reasons, car ownership, rider type, promos, experiment), then Excel sheets per tab.

## Real data (18 Nov, later; committed locally, not deployed)
- Capture (migration 20261118180000_studio_capture, additive): Ride.driversFoundAtSearch; SearchPing (who a search went
  to, per round, and bid / declined); RidePriceChange (every rider price change, with open offers and the lowest).
  Written beside the flow, never awaited, errors swallowed (packages/db studio-capture.client.ts; ride-service at search
  start and each price change; gateway driver:accept / driver:reject).
- GET /admin/insights/studio-dataset?from&to (owners): StudioDataset from real rows (gzipped); &format=xlsx = the
  tables as sheets. Retries for the same trip within 30 min are one intent. Group rides left out for now.
- Studio page: Live (last 30 days) / Sample switch; "Not recorded yet" on charts whose data we do not capture; Download
  Excel = one sheet per tab with the numbers on screen, then the data sheets.
- Still not recorded (needs Timi's decisions): rider type, the 40s/60s experiment, promos, car ownership, decline
  reasons, ping delivered/seen, processor + messaging cost per ride, failed charges; a driver's last trip (doable, not built).
