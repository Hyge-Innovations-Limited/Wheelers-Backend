#!/usr/bin/env node
// The bot's side of the last week, back into the saved chats (Timi, 26 Dec 2026: "store chats in db, don't let's
// clear the chats, it's important"). From 4 Nov 2026 until a9e0816 was deployed nothing the bot sent was saved
// (WhatsappMessage); each chat's last ten turns are still in Redis for a week (whatsapp:conversation:<phone>). This
// copies the bot's turns from there into WhatsappMessage, at the time each was sent, so admin Chats shows them.
//
// Only the bot's turns (riders' own were saved all along). A turn is skipped when that person already has a bot
// message saved within two minutes of it: the fixed transcript saves each one as Meta takes it (word for word, so
// not always the window's words), and an earlier run of this saved the rest. So running it again adds nothing, and
// nothing from after the fix is doubled. Reads Redis, never changes or clears it. Writes nothing without save.
//
//   npm run chats:backfill            # what would be added
//   npm run chats:backfill -- save    # add it
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');
const { RedisClient } = require(path.join(process.cwd(), 'apps/api-gateway/dist/redis/client.js'));

const save = process.argv.slice(2).includes('save');
const NEAR_MS = 2 * 60 * 1000;

const redis = new RedisClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
await redis.connect();

const keys = [];
let cursor = '0';
do {
  const [next, batch] = await redis.send('SCAN', cursor, 'MATCH', 'whatsapp:conversation:*', 'COUNT', '500');
  cursor = String(next);
  keys.push(...batch);
} while (cursor !== '0');

const userFor = new Map();
async function userIdOf(key) {
  const digits = key.slice('whatsapp:conversation:'.length).replace(/\D/g, '');
  if (!digits) return null;
  if (userFor.has(digits)) return userFor.get(digits);
  const user = await prisma.user.findFirst({ where: { privyDid: { in: [`whatsapp:+${digits}`, `whatsapp:${digits}`] } }, select: { id: true } });
  userFor.set(digits, user?.id ?? null);
  return user?.id ?? null;
}

const rows = [];
let noPerson = 0;
for (const key of keys) {
  let turns;
  try { turns = JSON.parse((await redis.send('GET', key)) || '[]'); } catch { continue; }
  if (!Array.isArray(turns)) continue;
  const bot = turns.filter((t) => t && t.role === 'assistant' && typeof t.content === 'string' && t.content.trim() && !Number.isNaN(Date.parse(t.timestamp)));
  if (!bot.length) continue;
  const userId = await userIdOf(key);
  if (!userId) { noPerson += bot.length; continue; }
  for (const t of bot) {
    const content = t.content.trim();
    rows.push({ userId, role: 'assistant', content, kind: /^\[sent .*\]$/.test(content) ? 'note' : 'text', createdAt: new Date(t.timestamp) });
  }
}

// Already saved: this person has a bot message within two minutes of it.
const fresh = [];
for (const r of rows) {
  const there = await prisma.whatsappMessage.findFirst({
    where: { userId: r.userId, role: 'assistant', createdAt: { gte: new Date(r.createdAt.getTime() - NEAR_MS), lte: new Date(r.createdAt.getTime() + NEAR_MS) } },
    select: { id: true },
  });
  if (!there) fresh.push(r);
}

const people = new Set(fresh.map((r) => r.userId)).size;
console.log(`Chats in Redis: ${keys.length}. Bot turns to add: ${fresh.length} for ${people} ${people === 1 ? 'person' : 'people'} (${rows.length - fresh.length} already saved${noPerson ? `, ${noPerson} for a number with no account` : ''}).`);
for (const r of fresh.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 8)) {
  console.log(' ', r.createdAt.toISOString().slice(0, 16).replace('T', ' '), '|', r.content.replace(/\s+/g, ' ').slice(0, 100));
}

if (save && fresh.length) {
  const { count } = await prisma.whatsappMessage.createMany({ data: fresh });
  console.log(`Saved ${count}.`);
} else if (fresh.length) {
  console.log('Nothing written. Add save to add them.');
}
await prisma.$disconnect();
process.exit(0);
