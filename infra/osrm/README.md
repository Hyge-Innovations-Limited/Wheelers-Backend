# Our own router (OSRM)

`car.lua` is OSRM 5.27.1's car profile with Lagos road speeds (the maps sandbox's "lagos-speeds", run 5: minutes 1.10 of
Google's at night; day traffic not measured yet). Built by `npm run osrm:build`, served by `npm run osrm:start` on
127.0.0.1:OSRM_PORT (default 5055), never public.

Prices come from TomTom first (live traffic); this router answers when TomTom fails (packages/config routing.ts), and
names the road at a GPS spot (places/lookup.ts). With ROUTE_COMPARE=on it is also asked beside every TomTom route and both
are kept (RouteCompare, `npm run routes:compare`): what our own Lagos traffic table will be built from.

Road data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright).
