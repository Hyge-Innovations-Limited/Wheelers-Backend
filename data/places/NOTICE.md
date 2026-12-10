# Lagos places: where the data comes from

`lagos-places.jsonl.gz` is one place per line (`id, name, kind, sub, area, lat, lng, src`, and `addr, conf, w` when known). The id (`p` + 16 hex) is what the app sees; `src` never leaves the server.
Built on 10 Dec 2026 in the maps sandbox (`~/Documents/wheelers-maps-bench/search/build-index2.mjs`), loaded with
`npm run places:load`. `src` says where a row came from:

- `osm`: © OpenStreetMap contributors, Open Database License (ODbL 1.0). https://www.openstreetmap.org/copyright
- `overture`: Overture Maps Foundation, places theme, release 2026-11-18.0, CDLA-Permissive-2.0 (a few rows CC0 / Apache-2.0). https://overturemaps.org
- `grid3`: GRID3 Nigeria health facilities and schools (HDX), CC BY 4.0. https://grid3.org
- `mined`: bus stops, junctions, roundabouts and estates placed by us from the addresses in the Overture rows above.

Wherever these places are shown to riders, the map credit "© OpenStreetMap contributors" must be visible.
