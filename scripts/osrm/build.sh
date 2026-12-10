#!/usr/bin/env bash
# Builds the Lagos road map for our own router (OSRM). Run on the server; about 2 minutes plus the download.
#   npm run osrm:build                # downloads Nigeria from Geofabrik (~720 MB), cuts Lagos, builds
#   NIGERIA_PBF=/path/nigeria.osm.pbf npm run osrm:build    # use a file already downloaded
# Needs: docker, and osmium (sudo apt-get install -y osmium-tool). Peak memory ~650 MB (run it at a quiet hour).
# Writes ~/osrm/build-<time>/, tests it on a spare port, and only then points ~/osrm/current at it. Keeps the last two
# builds. The running router keeps the old map until `npm run osrm:start`.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="${OSRM_DIR:-$HOME/osrm}"
IMG="ghcr.io/project-osrm/osrm-backend:v5.27.1"
BOX="2.60,6.30,4.50,7.00"           # Lagos and its edges (Ikorodu, Epe, Badagry, Ibeju-Lekki)
OSMIUM="${OSMIUM:-osmium}"

command -v docker >/dev/null || { echo "docker is missing"; exit 1; }
$OSMIUM --version >/dev/null 2>&1 || { echo "osmium is missing: sudo apt-get install -y osmium-tool"; exit 1; }
mkdir -p "$DIR/download"

SRC="${NIGERIA_PBF:-}"
if [ -z "$SRC" ]; then
  SRC="$DIR/download/nigeria.osm.pbf"
  echo "Downloading Nigeria from Geofabrik…"
  curl -fL --retry 3 --progress-bar -o "$SRC.part" https://download.geofabrik.de/africa/nigeria-latest.osm.pbf
  mv "$SRC.part" "$SRC"
fi

NEW="$DIR/build-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$NEW"
echo "Cutting Lagos…"
$OSMIUM extract --bbox "$BOX" --strategy complete_ways --overwrite -o "$NEW/lagos.osm.pbf" "$SRC"
cp "$REPO/infra/osrm/car.lua" "$NEW/car.lua"
echo "Building the router's map…"
docker run --rm -v "$NEW":/data "$IMG" osrm-extract -p /data/car.lua /data/lagos.osm.pbf
docker run --rm -v "$NEW":/data "$IMG" osrm-partition /data/lagos.osrm
docker run --rm -v "$NEW":/data "$IMG" osrm-customize /data/lagos.osrm
rm -f "$NEW/lagos.osm.pbf"

echo "Testing it (Yaba to Lekki Phase 1)…"
docker rm -f wheelers-osrm-test >/dev/null 2>&1 || true
docker run -d --name wheelers-osrm-test -p 127.0.0.1:5099:5000 -v "$NEW":/data "$IMG" osrm-routed --algorithm mld /data/lagos.osrm >/dev/null
ok=""
for _ in $(seq 1 60); do
  if curl -fs "http://127.0.0.1:5099/route/v1/driving/3.3792,6.5095;3.4723,6.4478?overview=false" | grep -q '"code":"Ok"'; then ok=1; break; fi
  sleep 1
done
docker rm -f wheelers-osrm-test >/dev/null 2>&1 || true
[ -n "$ok" ] || { echo "The new map did not answer a route: kept the old one. $NEW left for a look."; exit 1; }

ln -sfn "$NEW" "$DIR/current.tmp" && mv -Tf "$DIR/current.tmp" "$DIR/current" 2>/dev/null || { rm -f "$DIR/current"; mv "$DIR/current.tmp" "$DIR/current"; }
ls -1dt "$DIR"/build-* | tail -n +3 | while read -r old; do rm -rf "$old"; done
if [ -z "${NIGERIA_PBF:-}" ]; then rm -f "$DIR/download/nigeria.osm.pbf"; fi
echo "Built: $NEW ($(du -sh "$NEW" | cut -f1)). Now: npm run osrm:start"
