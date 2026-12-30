# Our own place search on our server (10 Dec 2026)

Timi, 10 Dec: "we should use our infra not Google Maps", "plan to host on server … let's do the needy"; later the same day: Google refused us (403), so ours main, TomTom the backup, Google only for the map picture, and the WhatsApp bot and ride page included.
Scope: every place lookup and every route: the app, the WhatsApp bot, the ride page. Google stays only for the map picture.

## What runs where
- `places-service` (pm2, new): `apps/api-gateway/dist/places/server.js`, 127.0.0.1:PLACES_PORT (3041). Holds every place in memory
  (~62k, ~100 MB), word lookup table, answers in ~1 ms. Reloads from Postgres every hour. Same pattern as face-service.
- Postgres: two new tables, `Place` (the places) and `PlacePick` (what a rider typed and picked). No existing table changes.
- Gateway: `GET /places/search?q=`, `GET /places/reverse`, `POST /places/pick` (app sign-in). places/lookup.ts is shared
  by the app's routes, the bot (LLM/geocoding.ts) and the ride page: ours → TomTom → nothing. `SEARCH_PROVIDER=google` is
  the way back (default own).
- Routes and prices (packages/config routing.ts): TomTom (live traffic) → our router (OSRM) → error; Google only with
  `ROUTING_PROVIDER=google`. Our router's answers are never cached. `ROUTE_COMPARE=on` keeps ours beside TomTom
  (RouteCompare) for our own traffic table.
- Data: `data/places/lagos-places.jsonl.gz`, built in the sandbox (~/Documents/wheelers-maps-bench) from OpenStreetMap,
  Overture, GRID3 and landmarks from addresses; `npm run places:load` puts it in `Place` (replaces the free-data rows,
  never the riders' own). Refreshed by hand for now; a weekly job later.
- No Redis cache: the engine answers in ~1 ms (measured, run 11), a cache would cost more than it saves.

## Steps
1. Backend (this step): tables + migration, loader, engine (sandbox search3-fast, same answers), places-service, the two
   routes behind the switch, pm2 entry, tests. Nothing changes for anyone while SEARCH_PROVIDER=google.
2. App (OTA): the search box asks /places/search first; `{ provider: "google" }`, an error or a slow answer → Google as today.
   A pick sends /places/pick. Old app versions keep Google.
3. Switch on: SEARCH_PROVIDER=own; watch picks vs "set on map" for a week; one line to switch back.
4. Learning from picks: pins moved by real trip starts, new places from repeated typed words, popular places first.

## Not in step 1
- Rider location in the ranking (the measured engine has none; added once picks show it helps).
- Pin to address name (untested).
- Routes and prices (OSRM, traffic table): later, shadow first.

## Done (10 Dec, not deployed)
Steps 1 to 4 above plus: TomTom backup for search and routes; Google removed from search, spot naming and routes (kept
only as SEARCH_PROVIDER / ROUTING_PROVIDER=google); the bot and the ride page on the same lookup; the OpenStreetMap credit
line in the app's Legal. Audit: TomTom vs Google on 60 trips: distance 0.99, minutes 1.01 (same hour).
Known gaps: a typo in a word under 5 letters is not forgiven ("cty"); house numbers come from TomTom only; Google
Weather (rain in prices) and the internal admin geocoder still use Google.
