/**
 * Our own place search (Timi, 10 Dec 2026: our infra, not Google Maps). A port of the maps sandbox's trial 2
 * (~/Documents/wheelers-maps-bench/search/search3-fast.mjs), same rules, same answers:
 *  A. kind words (bus stop, market, hospital, road…) say what KIND of thing is wanted; they need not be in the name
 *  B. a free-list place whose name says one area but whose pin is far from it is pushed down (bad pins)
 *  C. an area in the search ("Sheraton Hotel Ikeja") pulls answers near that area
 *  D. short names Lagos people use (LASUTH, UNILAG, VGC…)  E. the map's own pin beats a free-list copy  F. no twins
 * Measured in the sandbox on 140 searches never tuned on one by one: 77 to 80% right first against Google Maps;
 * 0.7 ms a keystroke (median), 8.5 ms at worst, with the word lookup table.
 * Pure: no database, no network. places/server.ts feeds it the Place rows.
 */

export interface PlaceRow {
  id: string;
  name: string;
  kind: string;
  sub: string | null;
  area: string | null;
  addr?: string | null;
  lat: number;
  lng: number;
  src: string;
  conf?: number | null;
  w?: number | null;
}

export interface PlaceHit {
  id: string;
  name: string;
  kind: string;
  sub: string | null;
  area: string | null;
  lat: number;
  lng: number;
  src: string;
  score: number;
}

const SHORT: Record<string, string> = {
  st: 'street', str: 'street', rd: 'road', ave: 'avenue', av: 'avenue', cl: 'close', cres: 'crescent', dr: 'drive', wy: 'way',
  hosp: 'hospital', uni: 'university', univ: 'university', mkt: 'market', intl: 'international', int: 'international',
  bstop: 'bus stop', 'b/stop': 'bus stop', busstop: 'bus stop', 'bus-stop': 'bus stop', ph: 'phase', est: 'estate',
  vi: 'victoria island', 'v/i': 'victoria island', ikj: 'ikeja',
  lasuth: 'lagos state university teaching hospital', luth: 'lagos university teaching hospital', unilag: 'university of lagos',
  yabatech: 'yaba college of technology', lasu: 'lagos state university', laspotech: 'lagos state polytechnic',
  mmia: 'murtala muhammed international airport', vgc: 'victoria garden city', tbs: 'tafawa balewa square',
  lcc: 'lekki conservation centre', mohammed: 'muhammed', center: 'centre', underbridge: 'under bridge',
};
const KEEP_SHORT = new Set(['lasu']); // "LASU Isheri Road" is a road's own name
const STOP = new Set(['nigeria', 'the', 'of', 'at', 'in', 'and', 'by', 'near', 'opposite', 'beside']);
const KIND: Record<string, string[]> = {
  transit: ['bus', 'stop', 'station', 'terminal', 'terminus', 'garage', 'park', 'brt', 'motor', 'jetty'],
  spot: ['under', 'bridge', 'roundabout', 'junction', 'gate', 'tollgate', 'toll'],
  market: ['market', 'mall', 'plaza', 'shopping', 'supermarket'],
  health: ['hospital', 'clinic', 'medical'],
  school: ['school', 'university', 'college', 'polytechnic'],
  lodging: ['hotel', 'hotels', 'suites', 'lodge'],
  road: ['road', 'street', 'avenue', 'way', 'drive', 'close', 'crescent', 'lane', 'expressway'],
  estate: ['estate', 'phase', 'gra'],
};
const KIND_OF = new Map(Object.entries(KIND).flatMap(([k, ws]) => ws.map((w) => [w, k] as const)));
const SUB_KIND: [RegExp, string][] = [
  [/bus|transit|platform|station|ferry/, 'transit'], [/market|mall|retail|supermarket|shopping/, 'market'],
  [/hospital|clinic|health|doctor/, 'health'], [/school|university|college|learning|education/, 'school'],
  [/hotel|lodging|guest/, 'lodging'], [/street/, 'road'],
];
const RANK: Record<string, number> = { city: 0, town: 1, suburb: 2, neighbourhood: 3, quarter: 3, island: 4, village: 5, hamlet: 6 };
const REACH: Record<string, number> = { city: 8, town: 8, suburb: 5, island: 5, neighbourhood: 3, quarter: 3, village: 3, hamlet: 3 };
const AREA_WEIGHT: Record<string, number> = { city: 0.1, town: 0.08, suburb: 0.06, island: 0.05, neighbourhood: 0.04, quarter: 0.04, village: 0, hamlet: 0 };

const raw = (s: string | null | undefined): string[] =>
  String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9/ -]+/g, ' ').split(/[\s]+/).filter(Boolean);

/** A name or a search as words: lower case, no accents, short forms spelled out, little words dropped. */
export function tokens(s: string | null | undefined, isQuery = false): string[] {
  const r = raw(s);
  const keep = isQuery && r.some((w) => KEEP_SHORT.has(w)) && r.some((w) => KIND_OF.get(SHORT[w] ?? w) === 'road');
  return r
    .flatMap((w) => (keep && KEEP_SHORT.has(w) ? [w] : (SHORT[w] ?? w).split(' ')))
    .flatMap((w) => w.split('-'))
    .map((w) => (w === '1' ? 'i' : w === '2' ? 'ii' : w === '3' ? 'iii' : w))
    .filter((w) => w && !STOP.has(w));
}

/** One letter added, dropped or changed. */
function near1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return d + (a.length - i) + (b.length - j) <= 1;
}

/** How well a search word matches a name word: whole 1, its start 0.8 (3+ letters), one letter off 0.7 (5+ letters). */
const hit = (q: string, w: string): number => (q === w ? 1 : w.startsWith(q) && q.length >= 3 ? 0.8 : q.length >= 5 && near1(q, w) ? 0.7 : 0);

type Point = { lat: number; lng: number };
const hav = (a: Point, b: Point): number => {
  const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

interface Entry extends PlaceRow { n: string[]; plain: number; kinds: Set<string>; far: boolean; a: string[] }

export interface PlaceIndex {
  size: number;
  search(query: string, limit?: number): PlaceHit[];
  /** One place by its id. */
  byId(id: string): PlaceHit | null;
  /** Places within `radiusKm` of a point, nearest first, with their distance. */
  near(lat: number, lng: number, radiusKm: number, accept?: (p: PlaceHit) => boolean, limit?: number): Array<PlaceHit & { km: number }>;
  /** Bus stops, junctions, markets and other landmarks in an area the words name ("Ikorodu"): the area, and its spots. */
  spotsIn(area: string, limit?: number): { area: PlaceHit | null; spots: Array<PlaceHit & { km: number }> };
  /** The areas a search names beside other words ("harvesters gbagada" → ["gbagada"]), as plain words. */
  areasNamed(query: string): string[];
}

/** Kinds of place a Lagos rider names a pickup by. */
const LANDMARK_KINDS = new Set(['transit', 'spot', 'market', 'health', 'school']);
/** A place's kinds of thing, from its name words and the map's type ("bus_stop", "hospital"). */
function kindsOf(name: string, sub: string | null): Set<string> {
  const kinds = new Set(tokens(name).map((w) => KIND_OF.get(w)).filter((k): k is string => Boolean(k)));
  for (const [re, k] of SUB_KIND) if (re.test(sub || '')) kinds.add(k);
  return kinds;
}
/** A bus stop, junction, market, hospital, school or hotel: how Lagos riders name a pickup. */
export const isLandmark = (p: { name: string; sub: string | null }): boolean => [...kindsOf(p.name, p.sub)].some((k) => LANDMARK_KINDS.has(k) || k === 'lodging');
const hitOf = (e: PlaceRow, score = 0): PlaceHit => ({ id: e.id, name: e.name, kind: e.kind, sub: e.sub, area: e.area, lat: e.lat, lng: e.lng, src: e.src, score });

export function buildPlaceIndex(rows: PlaceRow[]): PlaceIndex {
  const data = rows.filter((e) => e.name && Number.isFinite(e.lat) && Number.isFinite(e.lng));

  // Known areas, best kind first, one list per name: for "the search names an area" and "the name says an area".
  const areaByName = new Map<string, PlaceRow[]>();
  for (const e of data) {
    if (e.kind !== 'area') continue;
    const key = tokens(e.name).join(' ');
    if (!key || key === 'lagos') continue;
    (areaByName.get(key) ?? areaByName.set(key, []).get(key)!).push(e);
  }
  for (const list of areaByName.values()) list.sort((x, y) => (RANK[x.sub ?? ''] ?? 99) - (RANK[y.sub ?? ''] ?? 99));
  const areaFirst = new Map<string, { t: string[]; a: PlaceRow[] }[]>();
  for (const [key, a] of areaByName) { const t = key.split(' '); (areaFirst.get(t[0]) ?? areaFirst.set(t[0], []).get(t[0])!).push({ t, a }); }
  const nearestOf = (e: Point, list: PlaceRow[]): number => Math.min(...list.map((a) => hav(e, a)));
  const family = (list: PlaceRow[]): PlaceRow[] => {
    const key = tokens(list[0].name).join(' ') + ' ';
    const more: PlaceRow[] = [];
    for (const [k, l] of areaByName) if (k.startsWith(key)) more.push(...l);
    return [...list, ...more];
  };
  const areasIn = (toks: string[]) => {
    const found: { at: number; len: number; a: PlaceRow[] }[] = [];
    for (let i = 0; i < toks.length; i++) for (const c of areaFirst.get(toks[i]) ?? []) if (c.t.every((w, k) => toks[i + k] === w)) found.push({ at: i, len: c.t.length, a: c.a });
    return found.sort((x, y) => y.len - x.len);
  };

  const index: Entry[] = data.map((e) => {
    const n = tokens(e.name);
    const kinds = new Set(n.map((w) => KIND_OF.get(w)).filter((k): k is string => Boolean(k)));
    for (const [re, k] of SUB_KIND) if (re.test(e.sub || '')) kinds.add(k);
    const plain = n.filter((w) => !KIND_OF.has(w));
    let far = false;
    if (e.kind !== 'area' && e.src !== 'osm') { const said = areasIn(n); far = said.length > 0 && said.every((f) => nearestOf(e, f.a) > 6); }
    return { ...e, n, plain: plain.length || n.length, kinds, far, a: tokens((e.area || '') + ' ' + (e.addr || '')) };
  });

  // Lookup table: each name word -> the places that have it. A place is only found when a search word hits one of its
  // name words, so only those are scored (the sandbox checked: same answers as scoring every place, 25 times faster).
  const byWord = new Map<string, number[]>();
  index.forEach((e, i) => { for (const w of new Set(e.n)) (byWord.get(w) ?? byWord.set(w, []).get(w)!).push(i); });
  const vocab = [...byWord.keys()];
  const candidates = (core: string[]): Entry[] => {
    const ids = new Set<number>();
    for (const t of new Set(core)) for (const w of t.length >= 3 ? vocab : [t]) if (hit(t, w)) for (const i of byWord.get(w) ?? []) ids.add(i);
    return [...ids].sort((a, b) => a - b).map((i) => index[i]);
  };

  function search(query: string, limit = 5): PlaceHit[] {
    const all = tokens(query, true);
    if (!all.length) return [];
    // "lagos" alone is a place; with other words it is only where the rider is.
    const joined = all.join(' ');
    const q0 = all.length > 1
      ? all.filter((w) => w !== 'lagos' || joined.includes('lagos state') || joined.includes('university lagos') || joined.includes('lagos university') || joined.includes('lagos island'))
      : all;
    let core = q0.filter((w) => !KIND_OF.has(w));
    const wanted = new Set(q0.map((w) => KIND_OF.get(w)).filter((k): k is string => Boolean(k)));
    const kindWords = q0.filter((w) => KIND_OF.has(w));
    if (!core.length) { core = q0; wanted.clear(); }
    // An area named in the search, with other words beside it, is a hint of where.
    const hints: PlaceRow[][] = [];
    const hintOf = new Map<number, number>();
    let taken = 0;
    for (const f of areasIn(core)) {
      if (taken + f.len >= core.length) continue;
      let free = true;
      for (let k = 0; k < f.len; k++) if (hintOf.has(f.at + k)) free = false;
      if (!free) continue;
      hints.push(family(f.a));
      for (let k = 0; k < f.len; k++) hintOf.set(f.at + k, hints.length - 1);
      taken += f.len;
    }
    const res: { s: number; e: Entry }[] = [];
    for (const e of candidates(core)) {
      let score = 0, inName = 0, ok = true, nearHint = 0, farHint = 0;
      const used = new Set<number>();
      const dH = hints.map((list) => nearestOf(e, list));
      const named = new Set<number>();
      for (let qi = 0; qi < core.length; qi++) {
        const t = core[qi];
        let best = 0, bi = -1;
        for (let i = 0; i < e.n.length; i++) { const h = hit(t, e.n[i]); if (h > best) { best = h; bi = i; } }
        if (best) { score += best; inName++; used.add(bi); if (hintOf.has(qi)) named.add(hintOf.get(qi)!); continue; }
        if (hintOf.has(qi)) {
          const h = hintOf.get(qi)!;
          if (dH[h] <= REACH[hints[h][0].sub ?? '']) { score += 0.6; continue; }
          ok = false; break;
        }
        let ab = 0;
        for (const w of e.a) { const h = hit(t, w); if (h > ab) ab = h; }
        if (!ab) { ok = false; break; }
        score += 0.5 * ab;
      }
      if (!ok || !inName) continue;
      let kindHit = 0;
      for (const w of kindWords) for (let i = 0; i < e.n.length; i++) if (e.n[i] === w) { used.add(i); kindHit++; break; }
      const usedPlain = [...used].filter((i) => !KIND_OF.has(e.n[i])).length;
      const cover = Math.min(1, (usedPlain || used.size) / e.plain);
      let total = score / core.length + 0.6 * cover + 0.05 * Math.min(2, kindHit);
      if (wanted.size) {
        const same = [...wanted].some((k) => e.kinds.has(k));
        if (same) total += 0.3;
        if (e.kind === 'area' && (wanted.has('transit') || wanted.has('spot'))) total += 0.2;
        if (e.kind === 'street' && !wanted.has('road')) total -= 0.25;
      } else total += (e.kind === 'area' ? 0.3 : e.kind === 'place' ? 0.1 : 0) * cover;
      for (let h = 0; h < hints.length; h++) {
        if (named.has(h)) continue;
        const reach = REACH[hints[h][0].sub ?? ''];
        if (dH[h] <= reach * 0.75) nearHint++;
        else if (dH[h] > reach * 1.5) farHint++;
      }
      total += 0.3 * Math.min(1, nearHint) - 0.4 * Math.min(1, farHint);
      if (e.far) total -= 0.6;
      total += e.src === 'osm' ? 0.12 : 0.1 * (e.conf ?? 0.5);
      if (e.kind === 'street') total += Math.min(0.1, (e.w || 0) / 20);
      if (e.kind === 'area') total += AREA_WEIGHT[e.sub ?? ''] ?? 0;
      res.push({ s: total, e });
    }
    res.sort((x, y) => y.s - x.s);
    const out: (PlaceHit & { key: string })[] = [];
    for (const r of res) {
      if (out.length >= limit) break;
      const key = r.e.n.join(' ');
      if (out.some((o) => o.key === key && hav(o, r.e) < 0.3)) continue;
      out.push({ key, id: r.e.id, name: r.e.name, kind: r.e.kind, sub: r.e.sub, area: r.e.area, lat: r.e.lat, lng: r.e.lng, src: r.e.src, score: +r.s.toFixed(2) });
    }
    return out.map(({ key: _key, ...o }) => o);
  }

  // A grid of about 1.1 km squares, for "what is near this point".
  const CELL = 0.01;
  const cellKey = (lat: number, lng: number) => `${Math.floor(lat / CELL)},${Math.floor(lng / CELL)}`;
  const grid = new Map<string, number[]>();
  index.forEach((e, i) => { const k = cellKey(e.lat, e.lng); (grid.get(k) ?? grid.set(k, []).get(k)!).push(i); });
  const ids = new Map(index.map((e, i) => [e.id, i]));

  function near(lat: number, lng: number, radiusKm: number, accept: (p: PlaceHit) => boolean = () => true, limit = 10): Array<PlaceHit & { km: number }> {
    const reach = Math.ceil(radiusKm / 1.1) + 1;
    const [cy, cx] = [Math.floor(lat / CELL), Math.floor(lng / CELL)];
    const found: Array<PlaceHit & { km: number }> = [];
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      for (const i of grid.get(`${cy + dy},${cx + dx}`) ?? []) {
        const e = index[i];
        const km = hav({ lat, lng }, e);
        if (km > radiusKm) continue;
        const hit = hitOf(e);
        if (accept(hit)) found.push({ ...hit, km: Math.round(km * 1000) / 1000 });
      }
    }
    return found.sort((a, b) => a.km - b.km).slice(0, limit);
  }

  function spotsIn(words: string, limit = 8) {
    const area = search(words, 8).find((p) => p.kind === 'area') ?? null;
    if (!area) return { area: null, spots: [] };
    const reachKm = REACH[area.sub ?? ''] ? Math.min(3, REACH[area.sub ?? '']) : 2;
    const trust = (p: PlaceHit) => (p.src === 'osm' || p.src === 'mined' ? 0 : 1);
    const spots = near(area.lat, area.lng, reachKm, (p) => p.kind === 'place' && [...kindsOf(p.name, p.sub)].some((k) => LANDMARK_KINDS.has(k)), 200)
      .sort((a, b) => trust(a) - trust(b) || a.km - b.km);
    // One per name: a bus stop listed twice is one stop.
    const seen = new Set<string>();
    const distinct = spots.filter((p) => { const k = tokens(p.name).join(' '); if (seen.has(k)) return false; seen.add(k); return true; });
    return { area, spots: distinct.slice(0, limit) };
  }

  // The areas a search names with other words beside them (rule C's hints): "harvesters gbagada" → gbagada. An area
  // searched alone is the place wanted, not a hint, so it is not listed (Timi, 28 Dec 2026: TomTom is asked when ours
  // does not carry the area).
  function areasNamed(query: string): string[] {
    const all = tokens(query, true).filter((w) => w !== 'lagos');
    const core = all.filter((w) => !KIND_OF.has(w));
    const toks = core.length ? core : all;
    const named: string[] = [];
    let taken = 0;
    for (const f of areasIn(toks)) {
      if (taken + f.len >= toks.length) continue;
      const key = toks.slice(f.at, f.at + f.len).join(' ');
      if (named.some((n) => n.includes(key))) continue;
      named.push(key);
      taken += f.len;
    }
    return named;
  }

  return {
    size: index.length,
    search,
    areasNamed,
    byId: (id) => { const i = ids.get(id); return i === undefined ? null : hitOf(index[i]); },
    near,
    spotsIn,
  };
}
