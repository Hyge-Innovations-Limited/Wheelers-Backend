import { createHash } from 'node:crypto';

/**
 * The search box's backup (Timi, 10 Dec 2026: the backup is TomTom, not Google): TomTom Search, asked by the gateway
 * only when our own search found nothing or did not answer, with TOMTOM_API_KEY from the server's .env (never in the
 * app). Inside Lagos only. On the 139 sandbox test searches TomTom was right first on 69 (ours 117) but right on 4 that
 * ours missed, so it is a backup, never the first answer. Its answers are kept in memory for 10 minutes (the same
 * letters typed again cost nothing) and never written down anywhere.
 */
export interface BackupPlace { id: string; name: string; kind: string; sub: null; area: string | null; lat: number; lng: number }

const TIME_LIMIT_MS = 1_500;
const KEEP_MS = 10 * 60 * 1000;
const KEPT = 500;
const LAGOS = { north: 7.0, west: 2.6, south: 6.3, east: 4.5 };
const kept = new Map<string, { at: number; places: BackupPlace[] }>();

/** A backup place's id: "b" + 16 hex, saying nothing about where it came from. */
export const backupId = (tomtomId: string) => `b${createHash('sha1').update(tomtomId).digest('hex').slice(0, 16)}`;
export const isBackupId = (id: string) => /^b[0-9a-f]{16}$/.test(id);

interface TomTomResult {
  id?: string;
  type?: string;
  poi?: { name?: string };
  address?: { freeformAddress?: string; streetName?: string; municipalitySubdivision?: string; municipality?: string };
  position?: { lat?: number; lon?: number };
}

export async function tomtomSearch(query: string, apiKey: string, limit = 8): Promise<BackupPlace[]> {
  const key = query.trim().toLowerCase();
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.places;

  const url = new URL(`https://api.tomtom.com/search/2/search/${encodeURIComponent(query.trim())}.json`);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('countrySet', 'NG');
  url.searchParams.set('typeahead', 'true');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('language', 'en-GB');
  url.searchParams.set('topLeft', `${LAGOS.north},${LAGOS.west}`);
  url.searchParams.set('btmRight', `${LAGOS.south},${LAGOS.east}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(TIME_LIMIT_MS) });
  if (!response.ok) throw new Error(`TomTom search answered ${response.status}`);
  const body = (await response.json()) as { results?: TomTomResult[] };

  const places: BackupPlace[] = [];
  for (const r of body.results ?? []) {
    const lat = r.position?.lat;
    const lng = r.position?.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number' || lat > LAGOS.north || lat < LAGOS.south || lng < LAGOS.west || lng > LAGOS.east) continue;
    const name = (r.poi?.name || r.address?.streetName || r.address?.freeformAddress?.split(',')[0] || '').trim();
    if (!name || !r.id) continue;
    const area = r.address?.municipalitySubdivision || r.address?.municipality || null;
    const kind = r.type === 'Street' || r.type === 'Cross Street' ? 'street' : r.type === 'Geography' ? 'area' : 'place';
    places.push({ id: backupId(r.id), name, kind, sub: null, area: area && area.toLowerCase() !== 'lagos' ? area : null, lat, lng });
  }
  kept.delete(key);
  kept.set(key, { at: Date.now(), places });
  if (kept.size > KEPT) { const oldest = kept.keys().next().value; if (oldest !== undefined) kept.delete(oldest); }
  return places;
}
