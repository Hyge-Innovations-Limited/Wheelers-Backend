// Before and after Google, on the server, through the real lookup (places/lookup.ts) with the live places-service,
// TomTom and the server's Google key. Changes nothing; the gateway's switch is not touched. About one Google call a
// search that ours and TomTom miss, plus one pin; nothing for the ones they find.
//
//   npm run build
//   node scripts/run-with-env.cjs env GOOGLE_PLACES_FALLBACK=on node scripts/google-fallback-check.mjs
//   node scripts/run-with-env.cjs env GOOGLE_PLACES_FALLBACK=on node scripts/google-fallback-check.mjs "9 Tayo Joseph Street" "another search"
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { searchPlaces, placeById } = require('../apps/api-gateway/dist/places/lookup.js');
const google = require('../apps/api-gateway/dist/places/google-search.js');

const asked = process.argv.slice(2);
const searches = asked.length ? asked : [
  '9 Tayo Joseph Street', '15 Aiyetoro Street Akoka', 'Ikeja City Mall', 'Dopemu bus stop', 'shoprite', '3 Admiralty Way', 'yaba bus stop',
];
if (!google.googleReady()) {
  console.log('Google is not ready: GOOGLE_PLACES_FALLBACK=on must come after run-with-env, and GOOGLE_MAPS_API_KEY must be in .env.');
  process.exit(1);
}
const near = { lat: 6.5, lng: 3.37 }; // Yaba, as a rider somewhere in the middle
const line = (p) => `${p.name}${p.area ? `, ${p.area}` : ''}`;
console.warn = () => {};

for (const q of searches) {
  const before = await searchPlaces(q, 8, near);
  const started = Date.now();
  const after = await searchPlaces(q, 8, near, { google: { session: `check${Date.now().toString(36)}` } });
  const ms = Date.now() - started;
  console.log(`\n"${q}"`);
  console.log(`  before (ours${before.from === 'own' ? '' : ` + ${before.from}`}): ${before.places.slice(0, 3).map(line).join(' | ') || 'nothing'}`);
  if (!after.google.length) { console.log(`  after: the same (Google not needed or found nothing) · ${ms} ms`); continue; }
  console.log(`  after, Google first: ${after.google.map(line).join(' | ')} · ${ms} ms`);
  const pin = await placeById(after.google[0].id).catch((e) => `error: ${e.message}`);
  console.log(`  its pin: ${pin && typeof pin === 'object' ? `${pin.lat.toFixed(5)}, ${pin.lng.toFixed(5)}  https://www.google.com/maps?q=${pin.lat},${pin.lng}` : pin ?? 'not found / outside Lagos'}`);
}
console.log(`\nGoogle calls by this check: ${await google.googleCallsToday()} (this process only; the gateway counts its own in Redis)`);
