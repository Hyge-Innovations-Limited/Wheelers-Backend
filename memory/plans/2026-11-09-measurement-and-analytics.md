# Plan: measurement, analytics pack export, Studio on real data

Date: 2026-11-09 · Owner: Timi · Status: plan only (no code), waiting for answers + "go"

## What exists today (from the code)
- Admin Health page: per-minute API and DB counts, errors, p95, slowest endpoints split DB / outside services / own work. Kept 8 days (Redis).
- Alerts go to Telegram (packages/config/src/alerts.ts): every console.error, grouped and capped.
- Analytics download: admin Insights → one Excel workbook, one sheet per view (apps/api-gateway/src/analytics/workbook.ts, admin-insights.route.ts).
- Analyst's pack (~/Downloads/wheelers_backend_pack): a Power BI model of 30 files (19 dim_*, 11 fact_*) with _relationships.csv, README_POWERBI.md, 33 operational tables in 01_schema.sql, 30 SQL views (02_powerbi_views.sql), an export script, 20 data checks and an acceptance kit. Its data is simulated.
- Studio (claude.ai/artifact/YJahBQNZCGbLLsBiQdMPzw): a Claude dashboard with 9 datasets, all FIXED simulated CSVs (sessions, intents, offers, notifs, pricechg, trips, payments, shifts, ledger). It is shared "anyone with the link".

## Part 1 — Measurement (approved: all five)
1. Daily summary kept for good (Postgres table): API p95, DB p95, error rate, slowest 10 endpoints, trips/day, active riders and drivers. Written once a day from the Health data.
2. Server vitals per process (gateway, ride-service): CPU, memory, event-loop delay, each minute; on the Health page.
3. Kafka backlog: how far ride-service is behind on ride events; on the Health page.
4. Driver location pings: per second and time to handle each.
5. Weekly summary every Monday morning + an alert when a line is crossed (API p95 > 500 ms for 10 min, event-loop delay > 100 ms, Kafka backlog > 200, errors > 2%). On Telegram, where alerts already go.
Daily trend lines on the Health page ("7 d / 30 d / 90 d / all").

## Part 2 — Analytics download as the analyst's pack
- Admin Insights gets "Download pack (zip)": the 30 CSVs named exactly as reference_powerbi/ (dim_*.csv, fact_*.csv), plus _relationships.csv and README_POWERBI.md, for the chosen date range. The current Excel stays.
- Step 0, a gap table: each of the 30 files' columns against what our database records today. Three kinds:
  a. we have it (rides, bids/offers, wallet ledger, payments, drivers, shifts, areas, pricing quotes);
  b. we have it under another shape (sessions vs rides and search-again, price changes vs offer history);
  c. we do not collect it yet (weather per trip, experiments, session events, request notifications/read receipts, channel messages, support tickets, rating tags).
- Build the export from a and b; c columns are present but empty, with a note in the zip, so Power BI and the Studio load without errors. Collecting c is separate work, one item at a time, when you choose.
- Personal data: rider and driver names, phones and emails are left out of the pack (ids only).
- Check: the analyst's check_powerbi.py runs on our export and passes (the shape), and the 20 data checks run on real data.

## Part 3 — Studio on real data
- Today it shows simulated data. Real data, two ways:
  A. Live (recommended): add read-only analytics tools to our Wheelers MCP server (apps/mcp-server), one per dataset, and switch each Studio dataset to a live call. Each viewer's own Wheelers access applies.
  B. Nightly files: the zip from Part 2 uploaded to the Studio each night. Not automatic from our side; needs a person or a scheduled agent.
- In the admin dashboard (Wheelers-Frontend /admin): a "Studio" button that opens it.
- Before any real data goes in: the Studio must stop being "anyone with the link" and be shared only with named people.

## Order
Part 1 (backend), then Part 2 (backend + admin button), then Part 3. Each: tests, review, then commit; you deploy.

## Questions for Timi
1. Studio: live (A) or nightly files (B)?
2. Not-yet-collected data (weather, experiments, session events, read receipts, support tickets, rating tags): empty columns for now, or start collecting some (which)?
3. Who may see the Studio and the pack (names)? It holds rider and driver behaviour.
