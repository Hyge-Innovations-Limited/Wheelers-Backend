# Status page + SEO words (plan, 11 Dec 2026)

Timi: a public status page for Wheelers, "very important"; and use the keywords Juwon gave for SEO
on the website.

## Status page

What exists already: the gateway checks Postgres, Redis, Kafka, the API servers and Stellar every
minute (apps/api-gateway/src/health/checks.ts), keeps minute/quarter/hour stats in Redis and a
row per Lagos day (HealthDay), and the admin Health page shows uptime bars and past incidents
(health/report.ts). The public page reuses that; nothing new is measured at first.

1. **Backend: GET /status** (no sign-in, cached 30 s, 60 a minute per IP)
   Public parts only, named for riders and drivers, never our inside names, versions, IPs or errors:
   - Booking on WhatsApp, Rider app, Driver app, Payments and wallet, Maps and prices.
   - Each: Working / Slow / Down now, and a bar per day for 90 days (from HealthDay and the
     incident list), uptime %.
   - Incidents: start, end, which parts, one plain line; plus a note an owner writes (below).
   Mapping (inside → public): API servers + Postgres + Redis → all parts; WhatsApp webhook
   errors → Booking on WhatsApp; Paystack / wallet errors → Payments; route and places errors →
   Maps and prices. Stellar and Kafka are not shown (testers only / no rider effect).
2. **Admin: a status note** on the Health page (owners): "Payments are slow, we are on it",
   shown at the top of the public page until cleared; logged on Team.
3. **Website: wheelersng.com/status**
   App-identical look; one line at the top (All working / Some parts slow / ...), the five parts
   with 90-day bars, past incidents; refreshes every 60 s; in the sitemap; a link in the footer.
4. Tests: the public answer never carries inside names or numbers; cache; rate limit; mapping;
   the note. Then reviewer, adversary, regression, ux.

## SEO words (Juwon's list)

Fit Wheelers (use, in Wheelers' words, on the home and drivers pages and the page metadata):
real-time GPS tracking, background vehicle GPS monitoring, turn-by-turn navigation (driver app),
pickup and drop-off, trip logs with time and location, account profile and password,
notifications, driver app, ready-made messages to riders.

Do not fit (these are a chauffeur / limo reservation product: flight status, meet-and-greet
sign, reservations for companies, managers and permissions, charge card on file): leave out, or
only if Wheelers does it. Google ignores the meta keywords tag; words count when they are on the
page, so a short "What you get" section, not a hidden list.

## Decisions for Timi

1. Address: wheelersng.com/status (no DNS work) or status.wheelersng.com?
2. The five public parts above: right?
3. Owner status note on the Health page: yes?
4. Keywords: only the ones that fit, as a short section on home and drivers pages + metadata?

Recommended: /status, the five parts, yes, yes.
