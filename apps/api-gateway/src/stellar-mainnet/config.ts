import { Asset, Networks } from '@stellar/stellar-sdk';

/**
 * The Stellar wallet on the PUBLIC network (Timi, 15 Dec 2026). Apart from
 * the testnet code in ../stellar, which stays testnet-only: its own seed, its
 * own Horizon, its own tables.
 *
 *   STELLAR_MAINNET=off|testers|on     off (the default): no wallet at all
 *   STELLAR_MAINNET_SEED=<hex>         64 to 128 hex characters; every account's key comes from it.
 *                                      Never the testnet STELLAR_MASTER_SEED.
 *   STELLAR_MAINNET_TESTERS=<phones>   who sees it while "testers"
 *   STELLAR_MAINNET_HORIZON_URL        default https://horizon.stellar.org (public one: ~3,600 calls an hour)
 *   STELLAR_MAINNET_DAILY_USD          default 500: what may leave an account in a Lagos day
 *
 * A setting that is wrong turns the wallet off (and says so in the log); it
 * never stops the gateway.
 */

export type MainnetMode = 'testers' | 'on';
export type CoinCode = 'XLM' | 'USDC' | 'NGNC';

export interface MainnetConfig {
  mode: MainnetMode;
  horizonUrl: string;
  networkPassphrase: string;
  masterSeed: Buffer;
  testers: ReadonlySet<string>;
  dailyLimitUsd: number;
  explorerBase: string;
}

/** Circle's USDC and LINK's NGNC on the public network. Pinned: other coins also call themselves NGNC. */
export const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const NGNC_ISSUER = 'GASBV6W7GGED66MXEVC7YZHTWWYMSVYEY35USF2HJZBLABLYIFQGXZY6';

export const COINS: Record<CoinCode, Asset> = {
  XLM: Asset.native(),
  USDC: new Asset('USDC', USDC_ISSUER),
  NGNC: new Asset('NGNC', NGNC_ISSUER),
};
export const COIN_CODES: CoinCode[] = ['XLM', 'USDC', 'NGNC'];
export const TRUSTED: CoinCode[] = ['USDC', 'NGNC'];

export const isCoin = (value: unknown): value is CoinCode => value === 'XLM' || value === 'USDC' || value === 'NGNC';

/** Which of our coins a Horizon asset is, or null for anything else. */
export function coinOf(assetType: string | undefined, code?: string, issuer?: string): CoinCode | null {
  if (assetType === 'native') return 'XLM';
  if (code === 'USDC' && issuer === USDC_ISSUER) return 'USDC';
  if (code === 'NGNC' && issuer === NGNC_ISSUER) return 'NGNC';
  return null;
}

/** Stellar's base reserve: an account holds (2 + its trustlines and offers) × this. */
export const BASE_RESERVE_XLM = 0.5;
/** Kept on top of the reserve, for network fees (a move costs 0.00001 XLM). */
export const FEE_FLOAT_XLM = 1;
/** What the person is asked to send to open: 2 reserve with both coins, 1 for fees. */
export const OPEN_WITH_XLM = 3;
/** The most a transaction may bid per operation (stroops); it is charged far less when the network is quiet. */
export const MAX_FEE_STROOPS = '10000';

const PUBLIC_HORIZON = 'https://horizon.stellar.org';
export const phoneKey = (phone: string) => phone.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '234');

export function mainnetConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MainnetConfig | null {
  const raw = (env.STELLAR_MAINNET ?? 'off').trim().toLowerCase();
  if (raw === 'off' || raw === '') return null;
  const off = (why: string) => {
    console.error(`[stellar-mainnet] off: ${why}`);
    return null;
  };
  if (raw !== 'testers' && raw !== 'on') return off(`STELLAR_MAINNET=${raw} (use off, testers or on)`);
  const seedHex = (env.STELLAR_MAINNET_SEED ?? '').trim();
  if (!/^[0-9a-fA-F]{64,128}$/.test(seedHex)) return off('STELLAR_MAINNET_SEED must be 64 to 128 hex characters (make one with: openssl rand -hex 32)');
  if (seedHex.toLowerCase() === (env.STELLAR_MASTER_SEED ?? '').trim().toLowerCase()) return off('STELLAR_MAINNET_SEED must not be the testnet seed');
  const horizonUrl = (env.STELLAR_MAINNET_HORIZON_URL ?? PUBLIC_HORIZON).trim().replace(/\/+$/, '');
  if (/testnet|futurenet/i.test(horizonUrl) || !/^https:\/\//.test(horizonUrl)) return off(`STELLAR_MAINNET_HORIZON_URL=${horizonUrl} is not a public-network https Horizon`);
  const daily = env.STELLAR_MAINNET_DAILY_USD ? Number(env.STELLAR_MAINNET_DAILY_USD) : 500;
  if (!Number.isFinite(daily) || daily <= 0) return off('STELLAR_MAINNET_DAILY_USD must be a positive number');
  const testers = new Set((env.STELLAR_MAINNET_TESTERS ?? '').split(/[,\s]+/).filter(Boolean).map(phoneKey));
  return {
    mode: raw,
    horizonUrl,
    networkPassphrase: Networks.PUBLIC,
    masterSeed: Buffer.from(seedHex, 'hex'),
    testers,
    dailyLimitUsd: daily,
    explorerBase: 'https://stellar.expert/explorer/public',
  };
}

/** Where to get coins. Plain official sites, no referral codes. Changed here, it needs a server deploy, not an OTA. */
export interface BuyOption {
  id: string;
  name: string;
  url: string;
  /** What it sends on the Stellar network. */
  coins: CoinCode[];
  /** Pay in naira there. */
  naira: boolean;
}

export const BUY_OPTIONS: BuyOption[] = [
  { id: 'busha', name: 'Busha', url: 'https://busha.io', coins: ['XLM'], naira: true },
  { id: 'binance', name: 'Binance', url: 'https://www.binance.com', coins: ['XLM', 'USDC'], naira: false },
  { id: 'bybit', name: 'Bybit', url: 'https://www.bybit.com', coins: ['XLM'], naira: false },
  { id: 'kraken', name: 'Kraken', url: 'https://www.kraken.com', coins: ['USDC'], naira: false },
  { id: 'link', name: 'LINK', url: 'https://www.linkio.africa/ngnc', coins: ['NGNC'], naira: true },
];
