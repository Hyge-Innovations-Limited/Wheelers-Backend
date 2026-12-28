import { createServer, type ServerResponse } from 'node:http';
import { loadWorkspaceEnv } from '@wheleers/config';
import { prisma } from '@wheleers/db';
import { buildPlaceIndex, isLandmark, type PlaceIndex, type PlaceRow } from './engine';

/**
 * places-service (pm2): our own place search in a process of its own (Timi, 10 Dec 2026: our infra, not Google Maps),
 * so its ~100 MB of places never counts against the gateway, the face-service pattern. Listens on 127.0.0.1 only;
 * the gateway is its one caller (http/places.route.ts).
 *
 *   GET  /search?q=&limit=   → { places, areas, ms }   up to 8, and the areas the words name; 503 while none loaded
 *   GET  /place?id=          → { place }          one place by its id, or null
 *   GET  /near?lat=&lng=     → { place, area }    the named place within 60 m, and the area around (4 km)
 *   GET  /spots?q=           → { area, spots }    bus stops, junctions, markets… in the area the words name
 *   GET  /health             → { ok, places, loadedAt }
 *   POST /reload             → { places }         read the Place table again now (npm run places:load calls it)
 * The Place table is read at start and again every hour when it changed. A failed read keeps the places it has.
 */
loadWorkspaceEnv();
const port = Number(process.env.PLACES_PORT || 3041);
const RELOAD_EVERY_MS = 60 * 60 * 1000;
const MAX_LIMIT = 8;
const PAGE = 5000;

let index: PlaceIndex | null = null;
let loadedAt: Date | null = null;
let loadedMark = '';
let loading: Promise<void> | null = null;

/** Every active place, once; rebuilt only when the table changed (count or last change) or when forced. */
function load(force = false): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const started = Date.now();
    const mark = await prisma.place.aggregate({ where: { active: true }, _count: { _all: true }, _max: { updatedAt: true } });
    const next = `${mark._count._all}:${mark._max.updatedAt?.toISOString() ?? ''}`;
    if (!force && index && next === loadedMark) return;
    // In pages, so the whole table is never in flight at once (the process stays small).
    const rows: PlaceRow[] = [];
    for (let after: string | undefined; ;) {
      const page: PlaceRow[] = await prisma.place.findMany({
        where: { active: true, ...(after ? { id: { gt: after } } : {}) },
        select: { id: true, name: true, kind: true, sub: true, area: true, addr: true, lat: true, lng: true, src: true, conf: true, w: true },
        orderBy: { id: 'asc' },
        take: PAGE,
      });
      rows.push(...page);
      if (page.length < PAGE) break;
      after = page[page.length - 1].id;
    }
    index = null; // the old index can go before the new one is built
    index = buildPlaceIndex(rows);
    rows.length = 0;
    loadedAt = new Date();
    loadedMark = next;
    console.log(`[places-service] ${index.size} places ready in ${Date.now() - started} ms`);
  })()
    .catch((error) => {
      console.error('[places-service] could not read the places; keeping what it had', { error: error instanceof Error ? error.message : String(error) });
    })
    .finally(() => { loading = null; });
  return loading;
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      const mem = process.memoryUsage();
      return send(res, 200, {
        ok: Boolean(index && index.size), places: index?.size ?? 0, loadedAt: loadedAt?.toISOString() ?? null,
        memoryMb: { rss: Math.round(mem.rss / 1e6), heap: Math.round(mem.heapUsed / 1e6) },
      });
    }
    if (req.method === 'POST' && url.pathname === '/reload') {
      await load(true);
      return send(res, 200, { places: index?.size ?? 0 });
    }
    if (req.method !== 'GET') return send(res, 404, { error: 'not found' });
    if (!index || !index.size) return send(res, 503, { error: 'no places loaded' });
    if (url.pathname === '/place') {
      return send(res, 200, { place: index.byId(url.searchParams.get('id') ?? '') });
    }
    if (url.pathname === '/near') {
      // What is at a point: the nearest named place within 60 m, and the area it is in (within 4 km).
      const lat = Number(url.searchParams.get('lat'));
      const lng = Number(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return send(res, 400, { error: 'lat and lng' });
      // A shop's long name is not how a rider names a pickup ("Casvo Gadgets - Best Tech Gadgets…"): only landmarks
      // (bus stops, junctions, markets, hospitals, schools, hotels) and places from the map itself; else the road.
      const [place] = index.near(lat, lng, 0.06, (p) => p.kind === 'place' && p.name.length <= 40 && (p.src === 'osm' || p.src === 'mined' || isLandmark(p)), 1);
      // The area from the map's own areas (not estates we placed from addresses), nearest first.
      const [area] = index.near(lat, lng, 4, (p) => p.kind === 'area' && p.src === 'osm' && p.sub !== 'city' && p.sub !== 'town', 1);
      return send(res, 200, { place: place ?? null, area: area ?? null });
    }
    if (url.pathname === '/spots') {
      return send(res, 200, index.spotsIn((url.searchParams.get('q') ?? '').slice(0, 100), MAX_LIMIT));
    }
    if (url.pathname !== '/search') return send(res, 404, { error: 'not found' });
    const q = (url.searchParams.get('q') ?? '').slice(0, 100);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '', 10) || MAX_LIMIT));
    const started = performance.now();
    const places = index.search(q, limit);
    return send(res, 200, { places, areas: index.areasNamed(q), ms: +(performance.now() - started).toFixed(2) });
  })().catch((error) => {
    console.error('[places-service] search failed', { error: error instanceof Error ? error.message : String(error) });
    if (!res.headersSent) send(res, 500, { error: 'search failed' });
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[places-service] listening on 127.0.0.1:${port}`);
  void load(true);
});
const timer = setInterval(() => void load(), RELOAD_EVERY_MS);
timer.unref();

const stop = () => server.close(() => { void prisma.$disconnect().finally(() => process.exit(0)); });
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
