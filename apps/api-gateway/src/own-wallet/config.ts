/**
 * The own-key crypto wallet (plan: memory/plans/2026-12-19-own-key-wallets.md).
 * Riders only (drivers see no crypto). The rider's phone holds one set of 12
 * words that make a Stellar, a Solana and a Base wallet; Wheelers keeps only
 * the public addresses, holds no key and pays no network fee.
 *
 *   CRYPTO_OWN_KEYS=off|testers|on          off (the default): nothing at all
 *   CRYPTO_OWN_KEYS_TESTERS=<phones>        who sees it while "testers"
 *   CRYPTO_OWN_NETWORK=test|main            default test (Stellar Testnet, Solana devnet, Base Sepolia)
 *   CRYPTO_OWN_HORIZON_URL                  Stellar Horizon; test has a default, main must be set
 *   CRYPTO_OWN_SOLANA_RPC_URL               Solana RPC; test has a default, main must be set
 *   CRYPTO_OWN_BASE_RPC_URL                 Base RPC; test has a default, main must be set
 *   CRYPTO_MIN_FIRST_DEPOSIT_USD            the first deposit's minimum in dollars (default 3)
 *   CRYPTO_USDC_FEE_PERCENT                 the partner's fee on a ride paid in USDC (default 1, shared with the passkey wallet)
 *   CRYPTO_OWN_JUPITER_URL                  Solana swaps (main only; Jupiter has no devnet). Default https://lite-api.jup.ag/swap/v1
 *   CRYPTO_OWN_JUPITER_KEY                  Jupiter API key, when the URL is the keyed one (api.jup.ag)
 *
 * Main needs its three addresses set on purpose (a paid provider), so a
 * missing setting can never point real money at a public test default.
 * A wrong setting turns the wallet off and says so in the log; it never stops the gateway.
 */

export type OwnMode = 'testers' | 'on';
export type OwnNetwork = 'test' | 'main';
export type ChainName = 'stellar' | 'solana' | 'base';
export const CHAINS: ChainName[] = ['stellar', 'solana', 'base'];
export const isChain = (v: unknown): v is ChainName => v === 'stellar' || v === 'solana' || v === 'base';

export type CoinName = 'USDC' | 'XLM' | 'SOL' | 'ETH';
/** Each chain's own coin pays its fees. */
export const NATIVE: Record<ChainName, CoinName> = { stellar: 'XLM', solana: 'SOL', base: 'ETH' };
export const COINS_ON: Record<ChainName, CoinName[]> = { stellar: ['USDC', 'XLM'], solana: ['USDC', 'SOL'], base: ['USDC', 'ETH'] };
/** Decimal places of each coin on each chain (USDC: 7 on Stellar, 6 on Solana and Base). */
export const DECIMALS: Record<ChainName, Partial<Record<CoinName, number>>> = {
  stellar: { USDC: 7, XLM: 7 },
  solana: { USDC: 6, SOL: 9 },
  base: { USDC: 6, ETH: 18 },
};

/** Circle's USDC on each network, checked on-chain 19 Dec 2026. */
export const USDC: Record<OwnNetwork, { stellarIssuer: string; solanaMint: string; baseToken: string }> = {
  test: {
    stellarIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    solanaMint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    baseToken: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  },
  main: {
    stellarIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    solanaMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    baseToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  },
};

/** Base's chain ids: Sepolia (test) and Base (main). */
export const BASE_CHAIN_ID: Record<OwnNetwork, number> = { test: 84532, main: 8453 };

/** Uniswap v3 on Base (SwapRouter02 + QuoterV2), checked on-chain 19 Dec 2026; WETH is Base's own. */
export const UNISWAP: Record<OwnNetwork, { router: string; quoter: string; weth: string }> = {
  test: { router: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4', quoter: '0xC5290058841028F1614F3A6F0F5816cAd0df5E27', weth: '0x4200000000000000000000000000000000000006' },
  main: { router: '0x2626664c2603336E57B271c5C0b26F421741e481', quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', weth: '0x4200000000000000000000000000000000000006' },
};
/** A swap may get at most 0.5% less than its price (or it does not happen). */
export const SWAP_SLIPPAGE_BPS = 50;

const DEFAULTS: Record<'horizon' | 'solana' | 'base', string> = {
  horizon: 'https://horizon-testnet.stellar.org',
  solana: 'https://api.devnet.solana.com',
  base: 'https://sepolia.base.org',
};

export interface OwnWalletConfig {
  mode: OwnMode;
  network: OwnNetwork;
  horizonUrl: string;
  stellarPassphrase: string;
  solanaRpcUrl: string;
  baseRpcUrl: string;
  baseChainId: number;
  usdc: (typeof USDC)[OwnNetwork];
  testers: ReadonlySet<string>;
  minFirstDepositUsd: number;
  usdcFeePercent: number;
  explorers: Record<ChainName, (tx: string) => string>;
  /** Sends a rider may pass through us a day (each one is their own fee; this only stops a flood). */
  sendsPerDay: number;
  uniswap: (typeof UNISWAP)[OwnNetwork];
  /** Solana swaps: Jupiter (null on test: it has no devnet). */
  jupiter: { url: string; key: string | null } | null;
}

export const phoneKey = (phone: string) => phone.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '234');

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';
const looksTest = (url: string) => /testnet|devnet|sepolia|localhost|127\.0\.0\.1/i.test(url);

export function ownWalletConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OwnWalletConfig | null {
  const raw = (env.CRYPTO_OWN_KEYS ?? 'off').trim().toLowerCase();
  if (raw === 'off' || raw === '') return null;
  const off = (why: string) => {
    console.error(`[own-wallet] off: ${why}`);
    return null;
  };
  if (raw !== 'testers' && raw !== 'on') return off(`CRYPTO_OWN_KEYS=${raw} (use off, testers or on)`);
  const network = (env.CRYPTO_OWN_NETWORK ?? 'test').trim().toLowerCase();
  if (network !== 'test' && network !== 'main') return off(`CRYPTO_OWN_NETWORK=${network} (use test or main)`);

  const url = (name: string, fallback: string): string | null => {
    const given = (env[name] ?? '').trim().replace(/\/+$/, '');
    const value = given || (network === 'test' ? fallback : '');
    if (!value) return off(`${name} must be set for main (a paid provider; there is no default)`);
    if (!/^https:\/\//.test(value)) return off(`${name} must be an https address`);
    if (network === 'main' && looksTest(value)) return off(`${name} is a test network but CRYPTO_OWN_NETWORK=main`);
    if (network === 'test' && !looksTest(value)) return off(`${name} is not a test network but CRYPTO_OWN_NETWORK=test`);
    return value;
  };
  const horizonUrl = url('CRYPTO_OWN_HORIZON_URL', DEFAULTS.horizon);
  if (!horizonUrl) return null;
  const solanaRpcUrl = url('CRYPTO_OWN_SOLANA_RPC_URL', DEFAULTS.solana);
  if (!solanaRpcUrl) return null;
  const baseRpcUrl = url('CRYPTO_OWN_BASE_RPC_URL', DEFAULTS.base);
  if (!baseRpcUrl) return null;

  const min = Number((env.CRYPTO_MIN_FIRST_DEPOSIT_USD ?? '3').trim());
  if (!Number.isFinite(min) || min < 0 || min > 100) return off('CRYPTO_MIN_FIRST_DEPOSIT_USD must be a number from 0 to 100');
  const fee = Number((env.CRYPTO_USDC_FEE_PERCENT ?? '1').trim());
  if (!Number.isFinite(fee) || fee < 0 || fee > 10) return off('CRYPTO_USDC_FEE_PERCENT must be a number from 0 to 10');

  const main = network === 'main';
  const jupiterUrl = (env.CRYPTO_OWN_JUPITER_URL ?? 'https://lite-api.jup.ag/swap/v1').trim().replace(/\/+$/, '');
  if (main && !/^https:\/\//.test(jupiterUrl)) return off('CRYPTO_OWN_JUPITER_URL must be an https address');
  return {
    mode: raw,
    network,
    horizonUrl,
    stellarPassphrase: main ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE,
    solanaRpcUrl,
    baseRpcUrl,
    baseChainId: BASE_CHAIN_ID[network],
    usdc: USDC[network],
    testers: new Set((env.CRYPTO_OWN_KEYS_TESTERS ?? '').split(/[,\s]+/).filter(Boolean).map(phoneKey)),
    minFirstDepositUsd: min,
    usdcFeePercent: fee,
    explorers: {
      stellar: (tx) => `https://stellar.expert/explorer/${main ? 'public' : 'testnet'}/tx/${tx}`,
      solana: (tx) => `https://explorer.solana.com/tx/${tx}${main ? '' : '?cluster=devnet'}`,
      base: (tx) => `https://${main ? '' : 'sepolia.'}basescan.org/tx/${tx}`,
    },
    sendsPerDay: 40,
    uniswap: UNISWAP[network],
    jupiter: main ? { url: jupiterUrl, key: (env.CRYPTO_OWN_JUPITER_KEY ?? '').trim() || null } : null,
  };
}
