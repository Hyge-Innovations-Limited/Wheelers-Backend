# Maps: what we have, what moving off Google changes (10 Dec 2026, audit, no code)

Timi: "check what we have currently, what a rewrite or migration would change, and how to do this accurately so it's ready for prod asap". Checked in Wheelers-Backend (rider-app) and Wheelersapp.

## Verdict: migrate, do not rewrite
Every Google use already sits behind one file or one class. Swap what is inside; callers stay.

## Inventory
| # | What | Where | Google product | Callers |
|---|---|---|---|---|
| 1 | Routes: distance, minutes, line, traffic ratio | packages/config/src/routing.ts `GoogleMapsRoutePlanner.planRoute` (+ gateway maps/cached-route-planner.ts, Redis 6 h; 5 min with traffic) | Routes API computeRoutes | 29 call sites: gateway (app socket, ride page, WhatsApp chat + Flows, trip edits), ride-service, group-ride |
| 2 | Server address look-up (WhatsApp typed addresses, pin names) | apps/api-gateway/src/LLM/geocoding.ts (1,108 lines; geocodeAddress, findPlaceOptions, findPlace, searchPlaces, findAreaSpots, textSearchPlaces, geocodeAddressCandidates, reverseGeocode) | Geocoding, Places autocomplete, Places text search | 14 files, about 50 calls |
| 3 | Ride page search | apps/api-gateway/src/http/ride-page-places.ts (105 lines) | Places autocomplete + place details | the ride page |
| 4 | App search | Wheelersapp lib/google-places.ts (736 lines), called from the phone with the app's key | Places autocomplete, place details, Geocoding | 8 files |
| 5 | App map picture | react-native-maps with PROVIDER_GOOGLE: components/GoogleMapView.tsx (used by live-map, static-map, driver active-trip, navigation), driver home, stations | Maps SDK (native) | 6 screens |
| 6 | Ride page map | apps/api-gateway/widget/ride/ride.js (Map, Polyline, LatLngBounds, markers) + http/ride-page-csp.ts | Maps JavaScript API | the ride page |
| 7 | Rain for pricing | apps/api-gateway/src/pricing/weather.ts, every 15 min per zone | Weather API, same key | pricing |
| 8 | Small ones | apps/mcp-server geocoding (103 lines), scripts/pricing.mjs, scripts/check-places.mjs, usage/service-usage.ts (the admin Usage page counts Google only), scripts/check-env.mjs | | |

Not maps, untouched: Gemini, Google sign-in, fonts. Already not Google: driver ETAs (straight-line maths, lib/geo + estimateEtaSeconds), the phone's own reverse geocode (expo-location).

## What each move changes
1. Routes -> OSRM (ours, Lagos) for distance and line; minutes from TomTom or from our own trips. Same `planRoute` answer, so 29 callers do not change. **Biggest accuracy risk:** the price uses trip minutes as well as distance (pricing.ts marketFareNgn), and OSRM minutes are empty-road minutes. Switching blind would move every price.
2. Server look-up -> our places table first, TomTom Search/Reverse behind it, same function names. Risk: WhatsApp booking lives on "Shoprite Ikeja"-style text; a worse match is a wrong pickup.
3. Ride page search -> same endpoint, our place ids instead of Google's.
4. App search -> calls our server. JS only, so an OTA. Old app versions keep calling Google until they take the OTA: the app's Google key stays alive through the change.
5. App map picture -> leave on Google for now. Changing it needs a native library (MapLibre) = store build, not OTA. To confirm: Google's native map display is free of charge.
6. Ride page map -> MapLibre + OSM-based tiles (TomTom tiles or another). One file + CSP. Server deploy only.
7. Rain -> Open-Meteo (free, no key) or keep.
8. Usage page learns TomTom; scripts follow.

## How to do it accurately: shadow first, one switch per piece
- A. Routes seam + shadow (server only): ROUTE_ENGINE=google|shadow|ours. In shadow Google still answers; ours is asked too; both km, minutes and the price each would give are logged. Nothing a rider sees changes.
- B. Read the log: km gap, minutes gap, price gap per trip. Fix minutes (TomTom or a table learned from our own finished trips: GpsLog has every trip's real time) until the price gap is small (target: 9 in 10 trips within 3%).
- C. Flip routes to ours; Google stays as the automatic fallback when ours fails or times out.
- D. Search: endpoint + places table + shadow against Google picks (the earlier own-search plan), then ride page, then app by OTA.
- E. WhatsApp look-up last, behind the same shadow, because a wrong match there is a wrong pickup.
- F. Ride page map, rain.
- G. App map picture: later, with a store build, only if it costs money.

## Hosting
- OSRM: Lagos cut and prepared on the laptop, files copied to the server, one small process under pm2. Memory to measure on the laptop before it goes near the 4 GB box.
- Places table: existing Postgres 16 (pg_trgm). Cache: existing Redis. TomTom key: server .env only, never in the app.

## Not known yet (the shadow answers them)
Route calls per day; how far OSRM km and minutes are from Google in Lagos; OSRM memory for Lagos; TomTom's Lagos coverage and free limits; whether the traffic factor is on in production.

## Making OSM directions better: a laptop test bench (10 Dec, asked by Timi, not started)
- Answer key: our own finished trips (GpsLog: driven path, real km, real minutes, hour).
- Variants, one change each: stock car profile; Lagos speeds per road type; speeds learned per road from our GPS (map-matching + a speed file); turn and U-turn costs; gates allowed or not; then the best mix.
- Score over a few hundred real trips: km error, minutes error, share of the driven path the route follows, price gap against today.
- Two kinds of fix: edits to public OpenStreetMap (missing roads, one-ways, seen from driver trails, as Bolt does) and our private layer (learned speeds per road and hour, gates, pickup spots, closures).
- Limit to confirm: the router has no time-of-day speeds; plan is one router plus a minutes table per area and hour, to stay in 4 GB.
- Unknown: how dense GpsLog is in production.
- Needs Timi's yes: downloading the Nigeria OSM file (Geofabrik) and the router's Docker image to the laptop.
