import { Interface } from 'ethers';
import type { RedisClient } from '../redis/client';
import { COINS_ON, DECIMALS, type ChainName, type CoinName, type OwnWalletConfig } from './config';
import { jsonRpc, type Balances, type ChainClient } from './chains';

/**
 * Coins arriving in riders' own-key wallets (Timi, 19 Dec 2026: "if you
 * deposit we send you a message"), on Stellar, Solana and Base. Like a naira
 * top-up: one WhatsApp line, "₦8,150 in USDC arrived in your crypto wallet."
 *
 * Every minute the wallets' balances are read in batches and compared with the
 * last read; a coin that went up is told. A balance can only go up by coins
 * arriving or by the rider's own swap into it (those are skipped by the
 * service), so it never says more than arrived. Many small sends in one minute
 * add up to one line, and a stranger's dust is never told (under ₦100).
 * The first read of an address only sets where it starts: a wallet brought back
 * from its 12 words does not get its old coins told as new.
 *
 * Reads, per minute, at most WALLETS_PER_MINUTE wallets (in turn, so with many
 * wallets each is read every few minutes): Base one Multicall3 call per 100,
 * Solana one batched request per 50, Stellar one Horizon call each (it has no
 * batch), 6 at a time.
 */

type Fetch = typeof fetch;

export const WALLETS_PER_MINUTE = 300;
const BASE_PER_CALL = 100;
const SOLANA_PER_CALL = 50;
const STELLAR_AT_ONCE = 6;
/** Multicall3: the same address on Base and Base Sepolia (and most EVM chains). */
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTI = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
]);
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)']);

/** Dust is not worth a message (and a stranger sending dust cannot make us spam a rider). */
export const MIN_ARRIVAL_NGN = 100;
/** With no naira price just now: about ₦100 or more of the coin. */
const MIN_UNPRICED: Record<CoinName, bigint> = {
  USDC: 100_000n, // 0.1 USDC at 6 places (Stellar's 7 places are scaled)
  XLM: 10_000_000n, // 1 XLM
  SOL: 1_000_000n, // 0.001 SOL
  ETH: 50_000_000_000_000n, // 0.00005 ETH
};

/** Balances by address; null: that address could not be read just now (never taken as zero). */
export type Reads = Map<string, Balances | null>;

export function createBalanceReader(deps: { config: OwnWalletConfig; chains: Record<ChainName, ChainClient>; fetch?: Fetch }) {
  const fetchImpl = deps.fetch ?? fetch;
  const { config } = deps;

  async function base(addresses: string[]): Promise<Reads> {
    const out: Reads = new Map();
    const call = jsonRpc(fetchImpl, config.baseRpcUrl);
    for (let i = 0; i < addresses.length; i += BASE_PER_CALL) {
      const chunk = addresses.slice(i, i + BASE_PER_CALL);
      try {
        const calls = chunk.flatMap((a) => [
          { target: MULTICALL3, allowFailure: true, callData: MULTI.encodeFunctionData('getEthBalance', [a]) },
          { target: config.usdc.baseToken, allowFailure: true, callData: ERC20.encodeFunctionData('balanceOf', [a]) },
        ]);
        const raw = await call<string>('eth_call', [{ to: MULTICALL3, data: MULTI.encodeFunctionData('aggregate3', [calls]) }, 'latest']);
        const [results] = MULTI.decodeFunctionResult('aggregate3', raw) as unknown as [Array<{ success: boolean; returnData: string }>];
        chunk.forEach((a, j) => {
          const eth = results[2 * j];
          const usdc = results[2 * j + 1];
          const ok = eth?.success && usdc?.success && eth.returnData.length === 66 && usdc.returnData.length === 66;
          out.set(a, ok ? { ETH: BigInt(eth.returnData), USDC: BigInt(usdc.returnData) } : null);
        });
      } catch (error) {
        warn('base', error);
        chunk.forEach((a) => out.set(a, null));
      }
    }
    return out;
  }

  async function solana(addresses: string[]): Promise<Reads> {
    const out: Reads = new Map();
    const mint = config.usdc.solanaMint;
    for (let i = 0; i < addresses.length; i += SOLANA_PER_CALL) {
      const chunk = addresses.slice(i, i + SOLANA_PER_CALL);
      const body = chunk.flatMap((a, j) => [
        { jsonrpc: '2.0', id: 2 * j, method: 'getBalance', params: [a, { commitment: 'confirmed' }] },
        { jsonrpc: '2.0', id: 2 * j + 1, method: 'getTokenAccountsByOwner', params: [a, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }] },
      ]);
      try {
        const res = await fetchImpl(config.solanaRpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        const answers = res.ok ? ((await res.json()) as Array<{ id: number; result?: any; error?: unknown }>) : null;
        if (!Array.isArray(answers)) throw new Error(`solana batch answered ${res.status}`);
        const byId = new Map(answers.map((x) => [x.id, x] as const));
        chunk.forEach((a, j) => {
          const sol = byId.get(2 * j);
          const usdc = byId.get(2 * j + 1);
          if (!sol?.result || !usdc?.result || typeof sol.result.value !== 'number' || !Array.isArray(usdc.result.value)) return out.set(a, null);
          const units = (usdc.result.value as any[]).reduce((s, v) => s + BigInt(v?.account?.data?.parsed?.info?.tokenAmount?.amount ?? '0'), 0n);
          out.set(a, { SOL: BigInt(sol.result.value), USDC: units });
        });
      } catch (error) {
        // A provider without batches: one at a time, as the wallet screen reads.
        warn('solana', error);
        await each(chunk, STELLAR_AT_ONCE, async (a) => out.set(a, await deps.chains.solana.balance(a).then((b) => b.coins, () => null)));
      }
    }
    return out;
  }

  async function stellar(addresses: string[]): Promise<Reads> {
    const out: Reads = new Map();
    await each(addresses, STELLAR_AT_ONCE, async (a) => out.set(a, await deps.chains.stellar.balance(a).then((b) => b.coins, () => null)));
    return out;
  }

  return { base, solana, stellar } satisfies Record<ChainName, (addresses: string[]) => Promise<Reads>>;
}

export type BalanceReader = ReturnType<typeof createBalanceReader>;

async function each<T>(items: T[], atOnce: number, fn: (item: T) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += atOnce) await Promise.all(items.slice(i, i + atOnce).map(fn));
}

function warn(chain: string, error: unknown) {
  console.warn('[own-wallet] arrivals read failed', { chain, error: error instanceof Error ? error.message : String(error) });
}

/** What went up since the last read, per coin on that chain (a coin missing from either read is left out). */
export function increases(chain: ChainName, before: Balances, after: Balances): Array<{ coin: CoinName; units: bigint }> {
  const out: Array<{ coin: CoinName; units: bigint }> = [];
  for (const coin of COINS_ON[chain]) {
    const was = before[coin];
    const now = after[coin];
    if (was === undefined || now === undefined || now <= was) continue;
    out.push({ coin, units: now - was });
  }
  return out;
}

/** What the rider reads; null when it is too small to tell them about. Never says more than arrived. */
export function arrivalText(chain: ChainName, coin: CoinName, units: bigint, ngn: number | null): string | null {
  if (ngn !== null) {
    if (!Number.isFinite(ngn) || ngn < MIN_ARRIVAL_NGN) return null;
    return `₦${Math.floor(ngn).toLocaleString('en-NG')} in ${coin} arrived in your crypto wallet.`;
  }
  const decimals = DECIMALS[chain][coin] ?? 6;
  const floor = coin === 'USDC' ? MIN_UNPRICED.USDC * 10n ** BigInt(decimals - 6) : MIN_UNPRICED[coin];
  if (units < floor) return null;
  // No price right now: the coin amount, cut (never rounded up) to what reads well.
  const places = coin === 'USDC' || coin === 'XLM' ? 2 : 4;
  const scaled = units / 10n ** BigInt(decimals - places);
  const whole = scaled / 10n ** BigInt(places);
  const frac = (scaled % 10n ** BigInt(places)).toString().padStart(places, '0').replace(/0+$/, '');
  return `${whole.toLocaleString('en-NG')}${frac ? `.${frac}` : ''} ${coin} arrived in your crypto wallet.`;
}

/** The last read of each address, kept a month (a lost one only means the next read sets where it starts). */
export function seenStore(redis: RedisClient, network: string) {
  const key = (chain: ChainName, address: string) => `own-wallet:seen:${network}:${chain}:${address}`;
  return {
    async get(chain: ChainName, address: string): Promise<Balances | null> {
      const raw = await redis.get(key(chain, address));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as Record<string, string>;
        const out: Balances = {};
        for (const coin of COINS_ON[chain]) if (typeof parsed[coin] === 'string' && /^\d+$/.test(parsed[coin])) out[coin] = BigInt(parsed[coin]);
        return out;
      } catch {
        return null;
      }
    },
    async set(chain: ChainName, address: string, balances: Balances) {
      const plain: Record<string, string> = {};
      for (const coin of COINS_ON[chain]) if (balances[coin] !== undefined) plain[coin] = balances[coin]!.toString();
      await redis.set(key(chain, address), JSON.stringify(plain), 30 * 24 * 3600);
    },
  };
}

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
