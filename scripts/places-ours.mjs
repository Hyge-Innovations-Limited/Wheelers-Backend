#!/usr/bin/env node
// Places we name ourselves (Timi, 26 Dec 2026: "let it know the address of Genzfest"): data/places/ours.json, put in
// the Place table as src "wheelers". npm run places:load replaces only the free-data sources, so these stay. Each
// place's id comes from its name, so running this again changes the same rows; a place taken out of the file is
// switched off (active false), never deleted, and keeps its picks.
//
//   npm run places:ours            # what would change, writes nothing
//   npm run places:ours -- save    # write it, then places-service reads the table again
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');

const SRC = 'wheelers';
const save = process.argv.slice(2).includes('save');
const file = new URL('../data/places/ours.json', import.meta.url).pathname;
const idFor = (name) => `p${createHash('sha256').update(`${SRC}:${name.trim().toLowerCase()}`).digest('hex').slice(0, 16)}`;

const list = JSON.parse(readFileSync(file, 'utf8'));
const rows = list.map((r, i) => {
  if (typeof r.name !== 'string' || !r.name.trim() || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)
    || r.lat < 4 || r.lat > 14 || r.lng < 2.5 || r.lng > 15) throw new Error(`ours.json item ${i + 1} is not a place in Nigeria: ${JSON.stringify(r).slice(0, 120)}`);
  return { id: idFor(r.name), name: r.name.trim(), kind: 'place', sub: r.sub ?? null, area: r.area ?? null, addr: r.addr ?? null, lat: r.lat, lng: r.lng, src: SRC, active: true };
});
if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new Error('ours.json names the same place twice');

const existing = await prisma.place.findMany({ where: { src: SRC } });
const byId = new Map(existing.map((p) => [p.id, p]));
const same = (a, b) => ['name', 'sub', 'area', 'addr', 'lat', 'lng', 'active'].every((k) => (a[k] ?? null) === (b[k] ?? null));
const add = rows.filter((r) => !byId.has(r.id));
const change = rows.filter((r) => byId.has(r.id) && !same(r, byId.get(r.id)));
const off = existing.filter((p) => p.active && !rows.some((r) => r.id === p.id));

for (const r of add) console.log(`add     ${r.name} · ${r.area ?? ''} · ${r.lat}, ${r.lng}`);
for (const r of change) console.log(`change  ${r.name} · ${r.area ?? ''} · ${r.lat}, ${r.lng}`);
for (const p of off) console.log(`off     ${p.name} (no longer in ours.json)`);
if (!add.length && !change.length && !off.length) console.log('Nothing to change.');

if (!save) {
  console.log(add.length || change.length || off.length ? '\nNothing written. Add save to write it.' : '');
  await prisma.$disconnect();
  process.exit(0);
}

await prisma.$transaction([
  ...add.map((r) => prisma.place.create({ data: r })),
  ...change.map((r) => prisma.place.update({ where: { id: r.id }, data: { name: r.name, sub: r.sub, area: r.area, addr: r.addr, lat: r.lat, lng: r.lng, active: true } })),
  ...off.map((p) => prisma.place.update({ where: { id: p.id }, data: { active: false } })),
]);
console.log(`Saved: ${add.length} added, ${change.length} changed, ${off.length} switched off.`);
await prisma.$disconnect();

const service = (process.env.PLACES_SERVICE_URL || `http://127.0.0.1:${process.env.PLACES_PORT || '3041'}`).replace(/\/+$/, '');
try {
  const answer = await fetch(`${service}/reload`, { method: 'POST', signal: AbortSignal.timeout(60_000) });
  console.log(`places-service read them again: ${(await answer.json()).places} places.`);
} catch {
  console.log('places-service did not answer: it reads the table again within the hour, or on restart.');
}
