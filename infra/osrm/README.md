# Our own router (OSRM)

`car.lua` is OSRM 5.27.1's car profile with Lagos road speeds (the maps sandbox's "lagos-speeds", run 5: minutes 1.10 of
Google's at night; day traffic not measured yet). Built by `npm run osrm:build`, served by `npm run osrm:start` on
127.0.0.1:OSRM_PORT (default 5055), never public. The gateway asks it only with ROUTING_PROVIDER=shadow, and then only
to compare (RouteCompare, `npm run routes:compare`); prices stay on Google.

Road data © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright).
