#!/usr/bin/env bash
# Starts (or restarts onto the newest map) our own router: Docker, 127.0.0.1:OSRM_PORT (default 5055) only, comes back
# by itself after a reboot, at most 400 MB of memory. Run after `npm run osrm:build`.
set -euo pipefail
DIR="${OSRM_DIR:-$HOME/osrm}"
PORT="${OSRM_PORT:-5055}"
IMG="ghcr.io/project-osrm/osrm-backend:v5.27.1"
[ -e "$DIR/current/lagos.osrm.mldgr" ] || { echo "No map built yet: npm run osrm:build"; exit 1; }
MAP="$(cd "$DIR/current" && pwd -P)"
docker rm -f wheelers-osrm >/dev/null 2>&1 || true
docker run -d --name wheelers-osrm --restart unless-stopped --memory 400m \
  -p "127.0.0.1:$PORT:5000" -v "$MAP":/data "$IMG" osrm-routed --algorithm mld /data/lagos.osrm >/dev/null
for _ in $(seq 1 60); do
  if answer="$(curl -fs "http://127.0.0.1:$PORT/route/v1/driving/3.3792,6.5095;3.4723,6.4478?overview=false")"; then
    echo "Router up on 127.0.0.1:$PORT with $MAP"
    echo "Yaba to Lekki Phase 1: $(echo "$answer" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).routes[0];console.log((r.distance/1000).toFixed(1)+" km, "+Math.round(r.duration/60)+" min")})')"
    exit 0
  fi
  sleep 1
done
echo "The router did not answer within a minute: docker logs wheelers-osrm"; exit 1
