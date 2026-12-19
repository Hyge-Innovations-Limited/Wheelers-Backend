import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { RedisClient } from '../redis/client';
import { COINS, DECIMALS, type Coin } from './config';
import type { RpcEvent, SorobanRpc } from './rpc';

/**
 * Coins arriving in riders' crypto wallets (Timi, 19 Dec 2026): "if you deposit we send you a message",
 * like a naira top-up. Every minute the wallet job asks the network for USDC and XLM sent TO our
 * wallets since the last look; the rider gets one WhatsApp line per arrival.
 *
 * Only transfers to our own wallet addresses are asked for (never every payment on the network):
 * a "transfer" [transfer, from, to, asset] or a "mint" [mint, to, asset] (the coin's issuer sending,
 * as Circle's faucet does). A request names at most 25 patterns, so 12 wallets per request.
 */

export interface Arrival {
  eventId: string;
  coin: Coin;
  /** In the coin's smallest unit (7 decimals). */
  units: bigint;
  to: string;
  from: string | null;
  txHash: string;
  ledger: number;
}

const WALLETS_PER_REQUEST = 12;
const PAGE = 200;
const PAGES_PER_CHUNK = 10;
/** Never look further back than a day (the network keeps about a week). */
const MAX_BACK_LEDGERS = 17_280;
/** Dust is not worth a message (and a stranger sending dust cannot make us spam a rider). */
export const MIN_ARRIVAL_NGN = 100;
const MIN_UNPRICED_UNITS: Record<Coin, bigint> = { USDC: 1_000_000n, XLM: 10_000_000n }; // 0.1 USDC, 1 XLM

const symbol = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
const addressXdr = (a: string) => new Address(a).toScVal().toXDR('base64');

function decodeAddress(b64: string): string | null {
  try {
    return Address.fromScVal(xdr.ScVal.fromXDR(b64, 'base64')).toString();
  } catch {
    return null;
  }
}

/** The amount: an i128, or (a transfer carrying a memo id) a map holding `amount`. */
function decodeAmount(b64: string): bigint | null {
  try {
    const v = scValToNative(xdr.ScVal.fromXDR(b64, 'base64')) as unknown;
    if (typeof v === 'bigint') return v;
    if (v && typeof v === 'object' && typeof (v as { amount?: unknown }).amount === 'bigint') return (v as { amount: bigint }).amount;
    return null;
  } catch {
    return null;
  }
}

/** The arrivals in a page of events: our coins, to one of our wallets, a real positive amount, never a wallet to itself. */
export function arrivalsFromEvents(events: RpcEvent[], tokens: Record<Coin, string>, wallets: Set<string>): Arrival[] {
  const coinOf = new Map(COINS.map((c) => [tokens[c], c] as const));
  const out: Arrival[] = [];
  for (const e of events) {
    if (e.inSuccessfulContractCall === false) continue;
    const coin = coinOf.get(e.contractId);
    if (!coin || !Array.isArray(e.topic)) continue;
    const kind = e.topic[0] === symbol('transfer') ? 'transfer' : e.topic[0] === symbol('mint') ? 'mint' : null;
    if (!kind) continue;
    const from = kind === 'transfer' ? decodeAddress(e.topic[1] ?? '') : null;
    const to = decodeAddress(e.topic[kind === 'transfer' ? 2 : 1] ?? '');
    if (!to || !wallets.has(to) || from === to) continue;
    const units = decodeAmount(e.value);
    if (units === null || units <= 0n) continue;
    out.push({ eventId: e.id, coin, units, to, from, txHash: e.txHash, ledger: e.ledger });
  }
  return out;
}

/** What the rider reads; null when it is too small to tell them about. */
export function arrivalText(coin: Coin, units: bigint, ngn: number | null): string | null {
  if (ngn !== null) {
    if (ngn < MIN_ARRIVAL_NGN) return null;
    return `₦${ngn.toLocaleString('en-NG')} in ${coin} arrived in your crypto wallet.`;
  }
  if (units < MIN_UNPRICED_UNITS[coin]) return null;
  // No rate right now: the coin amount, rounded down to the cent so it never says more than arrived.
  const cents = units / 10n ** BigInt(DECIMALS - 2);
  const amount = `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
  return `${amount} ${coin} arrived in your crypto wallet.`;
}

export function createArrivalWatcher(deps: { rpc: Pick<SorobanRpc, 'latestLedger' | 'events'>; redis: RedisClient; tokens: Record<Coin, string>; network: string }) {
  const fromKey = `smart-wallet:arrivals:from:${deps.network}`;

  /** Arrivals to these wallets since the last scan. The first scan starts now: history is never replayed. */
  async function scan(addresses: string[]): Promise<Arrival[]> {
    const latest = await deps.rpc.latestLedger();
    const kept = Number(await deps.redis.get(fromKey));
    let from = Number.isFinite(kept) && kept > 0 ? kept : latest;
    if (latest - from > MAX_BACK_LEDGERS) from = latest - MAX_BACK_LEDGERS;
    if (from > latest) return [];
    const wallets = new Set(addresses);
    const contractIds = COINS.map((c) => deps.tokens[c]);
    const out: Arrival[] = [];
    // Where the next scan starts. A batch flooded past its pages (a stranger spraying a wallet with dust)
    // pulls this back to where its reading stopped, so the other riders in it are read next minute, not skipped.
    let next = latest + 1;
    for (let i = 0; i < addresses.length; i += WALLETS_PER_REQUEST) {
      const chunk = addresses.slice(i, i + WALLETS_PER_REQUEST);
      const patterns: string[][] = chunk.flatMap((a) => [
        [symbol('transfer'), '*', addressXdr(a), '*'],
        [symbol('mint'), addressXdr(a), '*'],
      ]);
      const filters: Array<{ contractIds: string[]; topics: string[][] }> = [];
      for (let j = 0; j < patterns.length; j += 5) filters.push({ contractIds, topics: patterns.slice(j, j + 5) });
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        const got = await deps.rpc.events({ startLedger: from, endLedger: latest + 1, cursor, filters, limit: PAGE });
        const events = got.events ?? [];
        // A later page can run past `latest`: those are left for the next scan, which starts after it.
        out.push(...arrivalsFromEvents(events, deps.tokens, wallets).filter((a) => a.ledger <= latest));
        const lastLedger = events.length ? events[events.length - 1].ledger : latest + 1;
        if (events.length < PAGE || !got.cursor || lastLedger > latest) break;
        if (page + 1 >= PAGES_PER_CHUNK) {
          // Not finished: start again from the ledger it stopped in (what was told is not told twice),
          // and always at least one ledger on, so even a flood inside one ledger cannot stop the watch.
          next = Math.min(next, Math.max(lastLedger, from + 1));
          break;
        }
        cursor = got.cursor;
      }
    }
    // A week, so a gateway down for a while still catches up (to a day back).
    await deps.redis.set(fromKey, String(next), 7 * 24 * 3600);
    return out;
  }

  return { scan };
}

export type ArrivalWatcher = ReturnType<typeof createArrivalWatcher>;

/**
 * The WhatsApp side of an arrival: only to a rider who uses the chat (their phone is known from it),
 * and never while they are on the ride page (the same rules as a naira top-up message).
 */
export function arrivalTeller(deps: {
  onRidePage: (userId: string) => Promise<boolean>;
  chatPhone: (userId: string) => Promise<string | null>;
  send: (phone: string, text: string) => Promise<void>;
}) {
  return async (userId: string, text: string): Promise<void> => {
    if (await deps.onRidePage(userId).catch(() => false)) return;
    const phone = await deps.chatPhone(userId);
    if (phone) await deps.send(phone, text);
  };
}
