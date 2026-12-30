# Plan: Studio inside our own admin dashboard

Date: 2026-11-09 · Owner: Timi · Status: plan only, waiting for "go"
Replaces the outside Studio link (claude.ai artifact). Same idea as its 52 charts, built in Wheelers-Frontend on our real data.

## Shape
- New page: Admin → Studio (/admin/dashboard/studio), owners only, the same date / zone / channel filters as Overview.
- One backend call (/admin/insights/studio) returns every chart's numbers for the filters, worked out from the same rows as the Power BI pack (one source of truth). Cached a few minutes like the other insights.
- Charts: the admin's own BarChart / AreaChart / BreakdownBars, plus three new ones the Studio needs (lines with two measures, stacked bars, a weekday × hour grid). Each chart: a one-line finding, the chart, and its numbers on hover.
- Sections as tabs: Demand & matching · Prices & bargaining · Driver offers · Supply · Money · Rider behaviour · Every search (table).

## Charts we can draw now (real data)
Demand & matching: demand and match rate by day; how searches end; by hour; outcome mix by weekday; request funnel (searched → offers → matched → arrived → started → completed); match rate weekday × day part; where riders drop off before searching (shown a price vs searched).
Prices & bargaining: opening price vs success; how far riders move their price; final fare vs suggested; price ladder by opening price; driver offers vs suggested price; bargaining per km; rider behaviour by fare size; driver appetite by fare size; do raises land on round numbers; how drivers counter.
Driver offers: offer fate by gap above rider price; rider price moves drivers; offer status mix; winning premium by driver rating; by pickup distance; choice overload (offers on screen vs booking); decision time vs options.
Supply: drivers online and utilisation by day (shifts).
Money: Wheelers net by day; fares by payment method; net per completed trip by channel; driver wallet movements; payments by method.
Rider behaviour: by channel the rider came from; sunk time (waiting vs cancelling); peak-end (late pickup vs rating).
Every search: the table, row by row, sortable.

## Charts that wait for data we do not record yet (shown later, not as empty boxes)
Free drivers nearby; retries pay off and how intents end (needs search-again grouping — Stage B of the pack); why riders changed their price; experiments; list position; broadcast rounds; speed and attention; why drivers decline; ping funnel; promos; odd suggested prices.

## Order
1. Backend: /admin/insights/studio (from the pack's rows), with tests.
2. Frontend: the page, tabs, the three new chart types, then the sections one tab at a time.
3. Owner-only, same as the download. Visual check of each tab at desktop and phone width with screenshots.
About two days. Reviewed and tested before commit; you deploy.
