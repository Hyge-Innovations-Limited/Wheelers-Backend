#!/usr/bin/env node
// Puts the free-data places (data/places/lagos-places.jsonl.gz, see data/places/NOTICE.md) into the Place table,
// then asks places-service to read them again. Replaces only the rows from the sources in the file (osm, overture,
// grid3, mined): places learned from riders stay, and every place keeps its picks count. One transaction: a failed
// load leaves the table as it was.
//
//   npm run places:load                       # data/places/lagos-places.jsonl.gz
//   npm run places:load -- path/to/file.jsonl.gz
//   npm run places:load -- --dry-run          # read and count, write nothing
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const file = args.find((a) => !a.startsWith('--')) ?? new URL('../data/places/lagos-places.jsonl.gz', import.meta.url).pathname;
const CHUNK = 5000;

const text = file.endsWith('.gz') ? gunzipSync(readFileSync(file)).toString('utf8') : readFileSync(file, 'utf8');
const rows = text.split('\n').filter(Boolean).map((line, i) => {
  const r = JSON.parse(line);
  if (typeof r.id !== 'string' || typeof r.name !== 'string' || !r.name || typeof r.kind !== 'string' || typeof r.src !== 'string'
    || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) throw new Error(`line ${i + 1} is not a place: ${line.slice(0, 120)}`);
  return r;
});
const sources = [...new Set(rows.map((r) => r.src))];
if (sources.includes('pick')) throw new Error('the file has src "pick" rows: those are learned from riders, never loaded from a file');
const bySource = Object.fromEntries(sources.map((s) => [s, rows.filter((r) => r.src === s).length]));
console.log(`${rows.length} places in ${file}`, bySource);
if (dryRun) { console.log('dry run: nothing written'); process.exit(0); }

const started = Date.now();
const kept = new Map((await prisma.place.findMany({ where: { picks: { gt: 0 } }, select: { id: true, picks: true } })).map((p) => [p.id, p.picks]));
const result = await prisma.$transaction(async (tx) => {
  const gone = await tx.place.deleteMany({ where: { src: { in: sources } } });
  let added = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const data = rows.slice(i, i + CHUNK).map((r) => ({
      id: r.id, name: r.name, kind: r.kind, sub: r.sub ?? null, area: r.area ?? null, addr: r.addr ?? null,
      lat: r.lat, lng: r.lng, src: r.src, conf: r.conf ?? null, w: r.w ?? null, picks: kept.get(r.id) ?? 0,
    }));
    added += (await tx.place.createMany({ data, skipDuplicates: true })).count;
  }
  return { removed: gone.count, added };
}, { timeout: 180_000, maxWait: 10_000 });
console.log(`Place table: ${result.removed} old rows from ${sources.join(', ')} replaced by ${result.added} in ${((Date.now() - started) / 1000).toFixed(1)} s; picks kept on ${kept.size} places.`);
await prisma.$disconnect();

const service = (process.env.PLACES_SERVICE_URL || `http://127.0.0.1:${process.env.PLACES_PORT || '3041'}`).replace(/\/+$/, '');
try {
  const answer = await fetch(`${service}/reload`, { method: 'POST', signal: AbortSignal.timeout(60_000) });
  console.log(`places-service read them again: ${(await answer.json()).places} places.`);
} catch {
  console.log('places-service is not running: it reads the table when it starts (pm2 start ecosystem.config.cjs --only places-service).');
}
