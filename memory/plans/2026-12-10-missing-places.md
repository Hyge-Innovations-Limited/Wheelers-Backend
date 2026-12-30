# Streets no map knows: a permanent fix (plan, 10 Dec 2026)

Asked by Timi: "9 Tayo Joseph Street" not found; "permanent fix, think well, commands on the server for the other ones".
Status: PLAN ONLY. Nothing built.

## What was checked (10 Dec)
- Our place list (OpenStreetMap, 57,847 places): no "Tayo Joseph" anywhere.
- TomTom: asked 15 ways across Nigeria (with and without house number, typeahead, street and address indexes): no answer
  with "Tayo"; it offers Joseph Street (Opebi, Lagos Island) and Bunmi Joseph Street (Shomolu) instead.
- Overture (Meta and Microsoft listings): nothing.
- So this is missing data, not a search fault. Google likely has it; Google is refused (billing off).
- Today a search that finds nothing is not recorded anywhere (PlacePick records only picks), so we cannot see how
  many riders hit this.

## The fix, four layers

1. **See what is missing (backend).** When a search ends with nothing chosen and our list had no answer carrying the
   typed street name, record what was typed (once per rider per search, not per keystroke; kept 30 days).
   `npm run places:missing` lists the last 7 days, counted ("9 Tayo Joseph Street: 3 riders").
2. **Add a place in one command (backend).** `npm run places:add -- "Tayo Joseph Street" LAT LNG AREA` puts a street or
   place in our own list (source "manual") and tells places-service to read it again: found by the next search, no
   app update, no deploy. `places:remove` takes one out. `places:load` already replaces only the sources in its file,
   so a map refresh never wipes manual places.
3. **A rider is never stuck (rider app): "Set on map".** Last row of the search list ("Can't find it? Set it on the
   map"): a map with a pin in the middle, the rider moves the map, our server names the spot, the rider may type the
   house and street ("9 Tayo Joseph Street"). Booked at that exact point. The typed name and the point go to the
   server as a suggestion.
4. **Learn from riders, safely (backend).** A suggestion becomes a searchable place only when 2 different riders set
   the same name within ~150 m (one rider's typo never becomes a place), or when staff approve it in
   `places:missing`. Streets the team adds are also added to OpenStreetMap itself (free, open), so the next monthly
   map refresh (`places:load` + `osrm:build`) gives our router the road too.

## Order
1 and 2 first (backend, small, together). Then 3 (app, store-safe: no native module; OTA). Then 4.
Each with tests through the real routes, replayed searches before and after, nothing changes for searches that
already work.

## Now, for 9 Tayo Joseph Street
Needs its location from Timi (area, or a Google Maps pin). Then one server command adds it (until places:add exists,
a one-off insert + places-service reload).
