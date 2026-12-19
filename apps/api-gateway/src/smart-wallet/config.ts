import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';

/**
 * The passkey crypto wallet (plan: memory/plans/2026-12-19-passkey-smart-wallet.md).
 * Riders only (Timi, 19 Dec 2026: drivers see no crypto). One Soroban wallet
 * contract per rider; only the passkeys on their phones can move its coins.
 * Wheelers' relayer key only pays network fees: it cannot move anyone's coins.
 *
 *   CRYPTO_WALLET=off|testers|on        off (the default): nothing at all
 *   CRYPTO_WALLET_TESTERS=<phones>      who sees it while "testers"
 *   CRYPTO_NETWORK=testnet|mainnet      default testnet
 *   CRYPTO_RPC_URL                      Soroban RPC; testnet has a default, mainnet must be set (a paid provider)
 *   CRYPTO_HORIZON_URL                  default horizon.stellar.org / horizon-testnet (only the relayer's sequence is read)
 *   CRYPTO_RELAYER_SECRET               S…: the fee payer. Never a key that holds anyone's coins.
 *   CRYPTO_WALLET_WASM_HASH             the wallet code, uploaded (64 hex)
 *   CRYPTO_VERIFIER_ID                  C…: the passkey signature checker
 *   CRYPTO_POLICY_ID                    C…: the daily cap
 *   CRYPTO_USDC_DAILY / CRYPTO_XLM_DAILY  daily caps written into each new wallet (default 500 USDC, 4000 XLM)
 *   CRYPTO_SWAP=off|on, CRYPTO_RIDE_PAY=off|on   off until the lawyer says yes (D5)
 *
 * A wrong setting turns the wallet off and says so in the log; it never stops the gateway.
 */

export type WalletMode = 'testers' | 'on';
export type WalletNetwork = 'testnet' | 'mainnet';
export type Coin = 'USDC' | 'XLM';
export const COINS: Coin[] = ['USDC', 'XLM'];
export const isCoin = (v: unknown): v is Coin => v === 'USDC' || v === 'XLM';

/** Both coins have 7 decimals on Stellar. */
export const DECIMALS = 7;

export interface SmartWalletConfig {
  mode: WalletMode;
  network: WalletNetwork;
  passphrase: string;
  rpcUrl: string;
  /** Horizon, only to read the relayer's sequence number. */
  horizonUrl: string;
  relayer: Keypair;
  wasmHash: Buffer;
  verifierId: string;
  policyId: string;
  /** Token contracts, in rule order: rule 0 is USDC, rule 1 is XLM, rule 2 the settings. */
  tokens: Record<Coin, string>;
  daily: Record<Coin, bigint>;
  /** The cap's window in ledgers (17280 is about a day at 5 s). */
  periodLedgers: number;
  testers: ReadonlySet<string>;
  swap: boolean;
  ridePay: boolean;
  /** The partner's fee on a ride paid in USDC, in percent (CRYPTO_USDC_FEE_PERCENT, default 1). Shown in the USDC price; the partner keeps it. */
  usdcFeePercent: number;
  explorerBase: string;
  /** Relayer limits: the most one transaction may cost, and moves per wallet per day. */
  maxFeeStroops: number;
  movesPerDay: number;
}

/** USDC and XLM token contracts (the Stellar asset contracts). Circle's USDC on each network. */
export const TOKENS: Record<WalletNetwork, Record<Coin, string>> = {
  testnet: {
    USDC: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    XLM: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  },
  mainnet: {
    USDC: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    XLM: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
  },
};

const DEFAULT_RPC: Record<WalletNetwork, string | null> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: null,
};

export const phoneKey = (phone: string) => phone.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '234');

const toUnits = (whole: string): bigint | null => (/^\d{1,12}$/.test(whole) && Number(whole) > 0 ? BigInt(whole) * 10n ** BigInt(DECIMALS) : null);

export function smartWalletConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmartWalletConfig | null {
  const raw = (env.CRYPTO_WALLET ?? 'off').trim().toLowerCase();
  if (raw === 'off' || raw === '') return null;
  const off = (why: string) => {
    console.error(`[smart-wallet] off: ${why}`);
    return null;
  };
  if (raw !== 'testers' && raw !== 'on') return off(`CRYPTO_WALLET=${raw} (use off, testers or on)`);
  const network = (env.CRYPTO_NETWORK ?? 'testnet').trim().toLowerCase();
  if (network !== 'testnet' && network !== 'mainnet') return off(`CRYPTO_NETWORK=${network} (use testnet or mainnet)`);
  const rpcUrl = (env.CRYPTO_RPC_URL ?? DEFAULT_RPC[network] ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(rpcUrl)) return off('CRYPTO_RPC_URL must be an https Soroban RPC (mainnet has no default)');
  if (network === 'mainnet' && /testnet|futurenet/i.test(rpcUrl)) return off('CRYPTO_RPC_URL is a test network but CRYPTO_NETWORK=mainnet');
  if (network === 'testnet' && !/testnet/i.test(rpcUrl) && !env.CRYPTO_RPC_URL) return off('testnet needs a testnet RPC');
  const horizonUrl = (env.CRYPTO_HORIZON_URL ?? (network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org')).trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(horizonUrl) || (network === 'mainnet') === /testnet/i.test(horizonUrl)) return off(`CRYPTO_HORIZON_URL=${horizonUrl} does not match CRYPTO_NETWORK=${network}`);
  const secret = (env.CRYPTO_RELAYER_SECRET ?? '').trim();
  if (!StrKey.isValidEd25519SecretSeed(secret)) return off('CRYPTO_RELAYER_SECRET must be a Stellar secret key (S…)');
  const wasm = (env.CRYPTO_WALLET_WASM_HASH ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(wasm)) return off('CRYPTO_WALLET_WASM_HASH must be 64 hex characters');
  const verifierId = (env.CRYPTO_VERIFIER_ID ?? '').trim();
  const policyId = (env.CRYPTO_POLICY_ID ?? '').trim();
  if (!StrKey.isValidContract(verifierId)) return off('CRYPTO_VERIFIER_ID must be a contract address (C…)');
  if (!StrKey.isValidContract(policyId)) return off('CRYPTO_POLICY_ID must be a contract address (C…)');
  const usdc = toUnits((env.CRYPTO_USDC_DAILY ?? '500').trim());
  const xlm = toUnits((env.CRYPTO_XLM_DAILY ?? '4000').trim());
  if (!usdc || !xlm) return off('CRYPTO_USDC_DAILY and CRYPTO_XLM_DAILY must be whole numbers above 0');
  const on = (v: string | undefined) => (v ?? 'off').trim().toLowerCase() === 'on';
  const fee = Number((env.CRYPTO_USDC_FEE_PERCENT ?? '1').trim());
  if (!Number.isFinite(fee) || fee < 0 || fee > 10) return off('CRYPTO_USDC_FEE_PERCENT must be a number from 0 to 10');
  return {
    mode: raw,
    network,
    passphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
    rpcUrl,
    horizonUrl,
    relayer: Keypair.fromSecret(secret),
    wasmHash: Buffer.from(wasm, 'hex'),
    verifierId,
    policyId,
    tokens: TOKENS[network],
    daily: { USDC: usdc, XLM: xlm },
    periodLedgers: 17_280,
    testers: new Set((env.CRYPTO_WALLET_TESTERS ?? '').split(/[,\s]+/).filter(Boolean).map(phoneKey)),
    swap: on(env.CRYPTO_SWAP),
    ridePay: on(env.CRYPTO_RIDE_PAY),
    usdcFeePercent: fee,
    explorerBase: `https://stellar.expert/explorer/${network === 'mainnet' ? 'public' : 'testnet'}`,
    maxFeeStroops: 5 * 10_000_000,
    movesPerDay: 40,
  };
}
