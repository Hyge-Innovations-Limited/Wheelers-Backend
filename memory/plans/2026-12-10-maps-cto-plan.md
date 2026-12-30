# Maps: CTO plan (10 Dec 2026)

Status: PLAN ONLY. No code until Timi says "go". This replaces 2026-12-10-own-maps.md, which it builds on.
Timi: "Can't we do the streets ourselves? Let's come up with a CTO plan. Google Maps is expensive."

## Where we are
- Google does everything: routes and traffic for every price, address search (the app calls Google straight from the phone), geocoding for WhatsApp addresses, and the map picture.
- 10 Dec: Google refused our key (403), so every price failed in every channel. One supplier, no backup.

## What Linc does (seen 10 Dec, in Timi's WhatsApp and on their ride page)
- **Pickup:** WhatsApp's own Send Location button. The rider drops a pin on WhatsApp's map, so it is free and exact.
- **Ride page map:** Google Maps (Maps JavaScript). So they pay Google too.
- **Search:** goes to *their* server (api.lincride.com/places/autocomplete), never to Google from the phone. There they can cache it, mix in their own places, and hide the key.
- **Recent places:** their own list (places/recent) is shown before anyone types.

## The strategy: own what makes us better; rent only what we cannot build
| Piece | Own it? | How |
|---|---|---|
| Pickup point | Own, now | WhatsApp Send Location, and a pin on the map in the app |
| Address search | Own, mostly | Our address book first (every place picked and every real pickup spot); OpenStreetMap search (Photon) next; Google last, capped |
| Routes and distance | Own | OSRM on our server, with the OpenStreetMap map of Lagos |
| Traffic | Own, learned | From our own trips: zone × hour → slow-down. Google traffic as a capped backup |
| The streets themselves | Own and improve | Our drivers' GPS trails fix the Lagos map (below) |
| Map picture | Phones: Google (free on phones). Web page: our own tiles (MapLibre plus a Lagos tile file on R2), $0 |

## "Doing the streets ourselves"
We already record where every driver drives. That is a map-making fleet.
1. **Find what is wrong in the map.** A trail where the map has no road, or drivers always driving against a "one-way", or a road no one ever uses: flagged automatically, fixed weekly in our copy of OpenStreetMap.
2. **Real pickup points.** Where drivers actually stop to pick people up (estate gates, bus stops, "Yabatech Front Gate") goes into our address book. Over time this is better than Google for Lagos pickups.
3. **Drivers report.** A one-tap "road closed / flooded / blocked" in the driver app, used in routing for some hours.
4. **Give back.** Fixes go back to OpenStreetMap (Bolt does this with a team), so the free map of Lagos keeps getting better for us too. The licence (ODbL): using it inside our service is fine; a map we publish must say "© OpenStreetMap" and share map fixes.

## Phases
**0. Tonight (Timi):** fix the Google 403. Set a budget cap and daily limits per API.

**1. Cut the bill without changing quality (about 2 weeks)**
- WhatsApp Send Location for pickup in the bot.
- All address search goes through our server (the app stops calling Google directly). It is cached, our address book comes first, and Google is used in session mode.
- Recent and saved places are shown before typing.
- Expected: the Google bill down by more than half, and the key no longer inside the app.

**2. Our own routes and traffic (2 to 6 weeks)**
- OSRM for Lagos on our server.
- A traffic table seeded from past Google traffic, then learned nightly from trips.
- Shadow week: both answer, Google's is used, prices are compared. Then we switch, with Google as the capped backup.
- Expected: route cost near $0, and prices keep working when Google fails.

**3. Our own streets (months 2 to 6)**
- Error-finding from driver trails, real pickup points, driver road reports, and a monthly map refresh.
- The ride page map on our own tiles.

**4. Later**
- Interstate (a bigger map, a bigger server), and our traffic replacing Google's fully when it is as good.

## What it costs
- **Server:** probably the 8 GB size (roughly double today's server bill) for OSRM plus Photon.
- **Google:** from an estimated ~$1,000 a month at 5,000 users down to ~$100–200 as a backup.
- **People:** the builds are ours. Ongoing: a monthly map refresh (automatic), and someone checking flagged street errors weekly (about 1 hour).

## How we know it works (checked weekly)
- The Google bill per 1,000 trips.
- The share of searches answered by our own address book.
- The price difference ours vs Google (target ±5%) and the time error: our predicted trip time vs the real one.
- Prices failing: target zero, even with Google down.

## Questions for Timi
1. Lagos only for now?
2. OK to move to the 8 GB server when Phase 2 starts?
3. Start Phase 1 now (after the 403 is fixed)?

## Timi's choices (10 Dec, later)
- **OpenStreetMap plus TomTom, not Google.** The server stays at **4 GB**.
  - **Routes:** OSRM on our server, Lagos only, about 1 GB. Fits.
  - **Traffic:** TomTom (what Bolt uses) together with our own trip-learned table.
  - **Address search fallback:** TomTom Search, not a self-hosted Photon (too heavy for 4 GB).
  - **Google:** emergency backup only, or switched off.
- **Before switching:** a shadow test of TomTom against Google on 50 real Lagos trips and 50 real searches (Lagos coverage of estates and landmarks is the risk).
- **One search endpoint on our server for both the app and the ride page.** The ride page already goes through our server (ride-page-places.ts); the app calls Google directly today.
- **TomTom pricing (checked 10 Dec, not confirmed):** the FAQ says 2,500 non-tile plus 50,000 tile requests free a day; paid Search about $2.50 per 1,000. Confirm on developer.tomtom.com/pricing.

## Our own search: how we build and host it (10 Dec, plan only, no code)
Timi: "since Bolt can do it we can do ours". WhatsApp Send Location is already live: a data source, nothing to build.

**What it is:** one table of Lagos places in the Postgres we already run, one search endpoint in the gateway, a nightly job that learns from our trips. No new server, no new process.

**Checked in the code (10 Dec):** Postgres is 16 (infra/docker-compose.yml), so typo-tolerant search (pg_trgm) is one migration; no PostGIS, so nearness is plain lat/lng. Ride keeps pickup and destination name + lat/lng. GpsLog keeps each trip's points with times, so the first point after Start is the real pickup spot. The ride page already searches through our server (ride-page-places.ts); the app calls Google from the phone (lib/google-places.ts).

**Pieces**
1. Place table: name, other spellings, area, lat/lng, kind, source (osm | trip | pin | tomtom), trips count, last used.
2. Import (on the laptop, never the server): download OpenStreetMap Nigeria, cut Lagos, keep named things, load as a file. Refresh monthly.
3. Search endpoint (gateway): clean the text, match by prefix and by typo distance, rank by match × trips × nearness, top 8. Redis keeps common answers. App and ride page both call it.
4. Fallback: nothing good in ours → TomTom Search from the server. Read TomTom's terms before saving any of its results.
5. Learner (nightly): finished trips raise a place's count; first GPS point after Start becomes its pickup spot; WhatsApp pins and map pin-drops add new spots.
6. Admin page (later): merge doubles, fix names.

**Order, each behind its own switch**
A. App search moves to our endpoint, still Google behind it; log typed text and the pick. Nothing changes for riders.
B. Import OSM; run our search silently beside Google; measure how often ours had the picked place in its top 8.
C. At about 8 in 10: ours first, TomTom fallback, Google off. One switch back.
D. Learner on. E. Admin page.

**Hard parts (honest):** doubles and spellings ("Shoprite Ikeja" vs "Ikeja City Mall"); few house numbers in Lagos OSM, so street level plus pin-drop; Google-sourced names in old trips must not seed the table (Google terms; not legal advice).

**To measure, not assumed:** table size (guess: under 200 MB), search time (target under 50 ms), TomTom calls a day (free tier said 2,500, unconfirmed).
