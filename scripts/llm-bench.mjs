#!/usr/bin/env node
// Which OpenRouter model reads riders best, for the money (Timi, 26 Dec 2026: "let's look for a good cheap model").
// Each model is asked straight, with no backup behind it, through the bot's own code: parseRideIntent (a first
// message) and classifyBookingIntent (an answer mid-booking). Prints right answers, the time per call, and what the
// model costs per million tokens. Needs OPENROUTER_API_KEY; writes nothing.
//
//   npm run llm:bench                                   # the default candidates
//   npm run llm:bench -- openai/gpt-6-luna qwen/qwen4-35b-a3b
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dist = (p) => require(path.join(process.cwd(), 'apps/api-gateway/dist', p));
const { OpenRouterClient } = dist('LLM/openrouter.client.js');
const { parseRideIntent } = dist('LLM/ride-intent-parser.js');
const { classifyBookingIntent } = dist('LLM/booking-intent.js');

const key = process.env.OPENROUTER_API_KEY?.trim();
if (!key) { console.log('OPENROUTER_API_KEY is not set.'); process.exit(1); }
const asked = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const MODELS = asked.length ? asked : [
  'openai/gpt-6-luna', 'anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash-1214', 'qwen/qwen4-35b-a3b',
  'mistralai/mistral-5-flash', 'google/gemini-3.5-flash-lite',
];

const has = (loc, ...words) => Boolean(loc) && words.every((w) => `${loc.address} ${loc.area}`.toLowerCase().includes(w));
// First messages: what a rider types to start. check(intent) → right or not.
const FIRST = [
  ['take me from 31 emily akinola akoka to 7 osaro isokpan yaba', (r) => r?.intent === 'ride_request' && has(r.pickup, 'akoka') && has(r.destination, 'yaba')],
  ['abeg i dey go ikeja city mall from ojuelegba', (r) => r?.intent === 'ride_request' && has(r.pickup, 'ojuelegba') && has(r.destination, 'ikeja')],
  ['From Charly boy bus stop to Nautica beach', (r) => r?.intent === 'ride_request' && has(r.pickup, 'charly') && has(r.destination, 'nautica')],
  ['I need ride to genz fest from palmgrove', (r) => r?.intent === 'ride_request' && has(r.pickup, 'palm') && /gen\s*z/i.test(r.destination?.address ?? '')],
  ['Pick me at 108 Opebi, going to Lekki phase 1', (r) => r?.intent === 'ride_request' && has(r.pickup, 'opebi') && has(r.destination, 'lekki')],
  ['unilag to vi 3500', (r) => r?.intent === 'ride_request' && has(r.pickup, 'unilag') && r.offerNgn === 3500],
  ['I am going to harvesters', (r) => r?.intent === 'ride_request' && has(r.destination, 'harvesters') && !r.pickup],
  ['where my driver dey', (r) => r?.intent === 'ride_status'],
  ['cancel the ride abeg', (r) => r?.intent === 'cancel_ride'],
  ['I want to fund my wallet', (r) => r?.intent === 'deposit'],
  ['withdraw 5k to my bank', (r) => r?.intent === 'withdraw'],
  ['me and 3 friends going to the beach from surulere, can we share', (r) => (r?.intent === 'ride_request' || r?.intent === 'group_ride_request') && has(r.pickup, 'surulere')],
  ['from shoprite lekki to eiffel tower', (r) => r?.outsideNigeria === true],
  ['good evening', (r) => r?.intent === 'other'],
  ['Is there a ride pool for those attending the Gen Z Fest at Nautical Beach', (r) => r?.intent !== 'cancel_ride' && r?.intent !== 'deposit' && r?.intent !== 'withdraw'],
  ['take me from ikorodu garage to Caleb University, I will pay cash', (r) => r?.intent === 'ride_request' && r.paymentMethod === 'CASH' && has(r.destination, 'caleb')],
];
// Mid-booking: what the bot asked, what came back, what it means.
const MID = [
  [{ step: 'pickup', message: 'Palm groove bus stop', context: { destinationAddress: 'Nautica Beach Resort' } }, 'answer'],
  [{ step: 'price', message: 'ok book it', context: { pickupAddress: 'Yaba', destinationAddress: 'Ikeja' } }, 'confirm'],
  [{ step: 'price', message: 'no change destination to lekki phase 1', context: { pickupAddress: 'Yaba', destinationAddress: 'Ikeja' } }, 'change_destination'],
  [{ step: 'confirm', message: 'abeg cancel am', context: { pickupAddress: 'Yaba', destinationAddress: 'Ikeja' } }, 'cancel'],
  [{ step: 'destination', message: 'Harvesters', context: { pickupAddress: 'Yaba' } }, 'answer'],
  [{ step: 'price', message: '4500', context: { pickupAddress: 'Yaba', destinationAddress: 'Ikeja' } }, 'answer'],
  [{ step: 'confirm', message: 'stop at shoprite on the way', context: { pickupAddress: 'Yaba', destinationAddress: 'Ikeja' } }, 'add_stop'],
  [{ step: 'pickup', message: 'I need to talk to a person', context: {} }, 'help'],
];

const prices = {};
try {
  const list = await (await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(20_000) })).json();
  for (const m of list.data ?? []) prices[m.id] = { in: Number(m.pricing?.prompt) * 1e6, out: Number(m.pricing?.completion) * 1e6 };
} catch { /* prices are shown when the list answers */ }

const quiet = console.warn;
const results = [];
for (const model of MODELS) {
  const client = new OpenRouterClient({ apiKey: key, model, timeoutMs: 20_000 });
  // The bot's readers catch a model's error and fall back to their own word rules, so a model that never answered
  // still scored those (seen 26 Dec 2026: three models "11/24" in 0.02 s). Every call is counted here, and the
  // first error kept.
  const errors = [];
  const llm = new Proxy(client, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      return async (...args) => {
        try { return await value.apply(target, args); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); throw error; }
      };
    },
  });
  let right = 0; let ms = 0; const wrong = [];
  console.warn = () => {};
  for (const [message, check] of FIRST) {
    const t = Date.now();
    const before = errors.length;
    try { const r = await parseRideIntent(llm, message, []); if (errors.length === before && check(r)) right += 1; else wrong.push(message); } catch { wrong.push(`${message} (failed)`); }
    ms += Date.now() - t;
  }
  for (const [input, want] of MID) {
    const t = Date.now();
    const before = errors.length;
    try { const r = await classifyBookingIntent(llm, input); if (errors.length === before && r.intent === want) right += 1; else wrong.push(`${input.step}: ${input.message} → ${r.intent}`); } catch { wrong.push(`${input.message} (failed)`); }
    ms += Date.now() - t;
  }
  console.warn = quiet;
  const total = FIRST.length + MID.length;
  const p = prices[model];
  const failed = errors.length;
  results.push({ model, right: `${right}/${total}`, failed, 'avg s': +(ms / total / 1000).toFixed(2), '$ in/M': p ? +p.in.toFixed(3) : '?', '$ out/M': p ? +p.out.toFixed(3) : '?' });
  console.log(`${model}: ${right}/${total}${failed ? `, ${failed} calls failed: ${errors[0].slice(0, 300)}` : ''}${wrong.length ? `\n   wrong: ${wrong.join(' | ')}` : ''}`);
}
console.table(results);
