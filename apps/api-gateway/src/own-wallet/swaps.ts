import { createHash } from 'crypto';
import { Asset, FeeBumpTransaction, Keypair, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { Interface, Transaction as EvmTransaction, getAddress } from 'ethers';
import { NATIVE, SWAP_SLIPPAGE_BPS, type ChainName, type CoinName, type OwnWalletConfig } from './config';
import { OwnWalletError, getJson, jsonRpc, u64le, unitsFromDecimal, type ChainClient } from './chains';
import { base58Decode, base58Encode, ed25519Verify } from './proof';

/**
 * Swaps (Timi, 19 Dec 2026: "click on asset, swap"): one coin for the other
 * on the SAME chain, back into the rider's own wallet. The rider's phone signs;
 * the rider's own coin pays the network fee; Wheelers takes no fee.
 *
 *   Stellar  XLM ⇄ USDC  on Stellar's own exchange (a path payment to oneself)
 *   Base     ETH ⇄ USDC  on Uniswap v3 (USDC → ETH first approves exactly the amount)
 *   Solana   SOL ⇄ USDC  through Jupiter (main network only: Jupiter has no devnet)
 *
 * Before passing a swap on we check it pays back into the rider's own address
 * and gets at least the price less 0.5%. A Solana swap is built by Jupiter for
 * the phone, so we read it whole: only Jupiter and Solana's own programs.
 */

type Fetch = typeof fetch;

export interface SwapQuote {
  chain: ChainName;
  from: CoinName;
  to: CoinName;
  inUnits: string;
  outUnits: string;
  /** The least the swap may get (the price less 0.5%); below that it does not happen. */
  minOutUnits: string;
  /** About what the network takes, in the chain's own coin (paid by the rider). */
  feeUnits: string;
  /** What the phone needs to build and sign it. */
  build: Record<string, unknown>;
}

export interface SwapDetail {
  hash: string;
  from: CoinName;
  inUnits: bigint;
  to: CoinName;
  minOutUnits: bigint;
  /** Base, USDC → ETH: the approval that goes first (signed, 0x hex). */
  before?: string;
}

export interface SwapClient {
  quote(address: string, from: CoinName, units: bigint): Promise<SwapQuote>;
  inspect(address: string, signed: string[]): Promise<SwapDetail>;
}

const NOT_SWAP = () => new OwnWalletError('NOT_A_SWAP', 'That is not a swap in your wallet.', 400);
const NO_ROUTE = () => new OwnWalletError('NO_ROUTE', 'No one is swapping that just now. Try a different amount.', 409);

export const otherCoin = (chain: ChainName, coin: CoinName): CoinName | null =>
  coin === 'USDC' ? NATIVE[chain] : coin === NATIVE[chain] ? 'USDC' : null;

const lessSlippage = (units: bigint) => (units * BigInt(10_000 - SWAP_SLIPPAGE_BPS)) / 10_000n;
const decimalText = (units: bigint, decimals: number) => {
  const whole = units / 10n ** BigInt(decimals);
  const frac = (units % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/* ------------------------------------------------------------------ Stellar */

type StellarHop = { native: true } | { code: string; issuer: string };

export function stellarSwaps(config: OwnWalletConfig, chain: ChainClient, fetchImpl: Fetch = fetch): SwapClient {
  const horizon = config.horizonUrl;
  const usdc = new Asset('USDC', config.usdc.stellarIssuer);
  const assetQuery = (coin: CoinName, prefix: string) =>
    coin === 'XLM' ? `${prefix}_asset_type=native` : `${prefix}_asset_type=credit_alphanum4&${prefix}_asset_code=USDC&${prefix}_asset_issuer=${config.usdc.stellarIssuer}`;
  const coinOf = (a: Asset): CoinName | null => (a.isNative() ? 'XLM' : a.equals(usdc) ? 'USDC' : null);

  return {
    async quote(address, from, units) {
      const to = otherCoin('stellar', from)!;
      const balance = await chain.balance(address);
      if (!balance.exists) throw new OwnWalletError('NOT_STARTED', 'Your Stellar wallet starts when at least 1 XLM arrives.', 409);
      if (!balance.usdcReady) throw new OwnWalletError('NEEDS_USDC', 'Switch on USDC on Stellar first.', 409);
      const dest = to === 'XLM' ? 'native' : `USDC:${config.usdc.stellarIssuer}`;
      const { status, body } = await getJson(fetchImpl, `${horizon}/paths/strict-send?${assetQuery(from, 'source')}&source_amount=${decimalText(units, 7)}&destination_assets=${encodeURIComponent(dest)}`);
      if (status !== 200) throw new Error(`horizon paths answered ${status}`);
      const best = ((body?._embedded?.records ?? []) as any[])
        .map((r) => ({ out: unitsFromDecimal(String(r.destination_amount), 7), path: (r.path ?? []) as any[] }))
        .filter((r) => r.out > 0n && r.path.length <= 5)
        .sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0];
      if (!best) throw NO_ROUTE();
      const path: StellarHop[] = best.path.map((p) =>
        p.asset_type === 'native' ? { native: true as const } : { code: String(p.asset_code), issuer: String(p.asset_issuer) },
      );
      const info = await chain.sendInfo(address, {});
      return {
        chain: 'stellar',
        from,
        to,
        inUnits: units.toString(),
        outUnits: best.out.toString(),
        minOutUnits: lessSlippage(best.out).toString(),
        feeUnits: String(info['baseFee'] ?? '100'),
        build: { sequence: info['sequence'], baseFee: info['baseFee'], path },
      };
    },

    async inspect(address, signed) {
      if (signed.length !== 1) throw NOT_SWAP();
      let tx: Transaction | FeeBumpTransaction;
      try {
        tx = TransactionBuilder.fromXDR(signed[0], config.stellarPassphrase);
      } catch {
        throw NOT_SWAP();
      }
      if (tx instanceof FeeBumpTransaction || tx.source !== address || tx.operations.length !== 1) throw NOT_SWAP();
      const op = tx.operations[0] as any;
      if (op.type !== 'pathPaymentStrictSend' || (op.source && op.source !== address) || op.destination !== address) throw NOT_SWAP();
      const from = coinOf(op.sendAsset);
      const to = coinOf(op.destAsset);
      if (!from || !to || from === to || (op.path ?? []).length > 5) throw NOT_SWAP();
      const key = Keypair.fromPublicKey(address);
      if (!tx.signatures.some((s) => key.verify(tx.hash(), s.signature()))) throw new OwnWalletError('NOT_SIGNED', 'That swap is not signed by your wallet.', 400);
      const inUnits = unitsFromDecimal(op.sendAmount, 7);
      const minOutUnits = unitsFromDecimal(op.destMin, 7);
      if (inUnits <= 0n || minOutUnits <= 0n) throw NOT_SWAP();
      return { hash: tx.hash().toString('hex'), from, inUnits, to, minOutUnits };
    },
  };
}

/* ------------------------------------------------------------------ Base */

const QUOTER = new Interface([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);
export const ROUTER = new Interface([
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
]);
const TOKEN = new Interface(['function approve(address spender, uint256 amount) returns (bool)', 'function allowance(address owner, address spender) view returns (uint256)']);
const ORACLE = '0x420000000000000000000000000000000000000F';
const ORACLE_ABI = new Interface(['function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)']);
/** Uniswap's "this router" recipient: USDC → ETH swaps into the router, which then unwraps the ETH to the rider. */
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
const FEE_TIERS = [100, 500, 3000, 10000];
const APPROVE_GAS = 70_000n;

export function baseSwaps(config: OwnWalletConfig, fetchImpl: Fetch = fetch): SwapClient {
  const rpc = jsonRpc(fetchImpl, config.baseRpcUrl);
  const { router, quoter, weth } = config.uniswap;
  const usdcToken = config.usdc.baseToken;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  return {
    async quote(address, from, units) {
      const to = otherCoin('base', from)!;
      const tokenIn = from === 'ETH' ? weth : usdcToken;
      const tokenOut = from === 'ETH' ? usdcToken : weth;
      const quotes = await Promise.all(
        FEE_TIERS.map((fee) =>
          rpc<string>('eth_call', [{ to: quoter, data: QUOTER.encodeFunctionData('quoteExactInputSingle', [[tokenIn, tokenOut, units, fee, 0]]) }, 'latest'])
            .then((raw) => {
              const r = QUOTER.decodeFunctionResult('quoteExactInputSingle', raw);
              return { fee, out: BigInt(r[0]), gas: BigInt(r[3]) };
            })
            .catch(() => null),
        ),
      );
      const best = quotes.filter((q): q is NonNullable<typeof q> => Boolean(q && q.out > 0n)).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0];
      if (!best) throw NO_ROUTE();
      const [nonce, block, tip, allowance, l1] = await Promise.all([
        rpc<string>('eth_getTransactionCount', [address, 'pending']),
        rpc<{ baseFeePerGas?: string }>('eth_getBlockByNumber', ['latest', false]),
        rpc<string>('eth_maxPriorityFeePerGas', []).catch(() => '0xf4240'),
        from === 'USDC'
          ? rpc<string>('eth_call', [{ to: usdcToken, data: TOKEN.encodeFunctionData('allowance', [address, router]) }, 'latest']).then((v) => BigInt(v === '0x' ? 0 : v))
          : Promise.resolve(0n),
        rpc<string>('eth_call', [{ to: ORACLE, data: ORACLE_ABI.encodeFunctionData('getL1FeeUpperBound', [600n]) }, 'latest']).then((v) => BigInt(v)).catch(() => 0n),
      ]);
      const priority = BigInt(tip);
      const maxFeePerGas = BigInt(block?.baseFeePerGas ?? '0x0') * 2n + priority;
      // The quoter's own estimate is the pool part; the router's multicall (and unwrapping ETH) needs room on top.
      const swapGas = (best.gas * 3n) / 2n + 100_000n;
      const needsApproval = from === 'USDC' && allowance < units;
      const fee = (swapGas + (needsApproval ? APPROVE_GAS : 0n)) * maxFeePerGas + l1 * (needsApproval ? 2n : 1n);
      return {
        chain: 'base',
        from,
        to,
        inUnits: units.toString(),
        outUnits: best.out.toString(),
        minOutUnits: lessSlippage(best.out).toString(),
        feeUnits: fee.toString(),
        build: {
          router,
          weth,
          usdcToken,
          poolFee: best.fee,
          nonce: BigInt(nonce).toString(),
          maxFeePerGas: maxFeePerGas.toString(),
          maxPriorityFeePerGas: priority.toString(),
          swapGas: swapGas.toString(),
          approveGas: APPROVE_GAS.toString(),
          needsApproval,
        },
      };
    },

    async inspect(address, signed) {
      if (signed.length < 1 || signed.length > 2) throw NOT_SWAP();
      const read = (raw: string) => {
        if (!/^0x[0-9a-fA-F]+$/.test(raw) || raw.length > 4000) throw NOT_SWAP();
        let tx: EvmTransaction;
        try {
          tx = EvmTransaction.from(raw);
        } catch {
          throw NOT_SWAP();
        }
        if (!tx.isSigned() || !tx.from || !same(tx.from, address) || tx.type !== 2 || tx.chainId !== BigInt(config.baseChainId) || !tx.to) throw NOT_SWAP();
        return tx;
      };
      const swap = read(signed[signed.length - 1]);
      if (!same(swap.to!, router)) throw NOT_SWAP();
      let outer;
      try {
        outer = ROUTER.parseTransaction({ data: swap.data, value: swap.value });
      } catch {
        throw NOT_SWAP();
      }
      if (!outer || outer.name !== 'multicall') throw NOT_SWAP();
      const calls = (outer.args[1] as string[]).map((d) => {
        try {
          return ROUTER.parseTransaction({ data: d });
        } catch {
          throw NOT_SWAP();
        }
      });
      const first = calls[0];
      if (!first || first.name !== 'exactInputSingle') throw NOT_SWAP();
      const p = first.args[0];
      const tokenIn = String(p.tokenIn);
      const tokenOut = String(p.tokenOut);
      const amountIn = BigInt(p.amountIn);
      const minOut = BigInt(p.amountOutMinimum);
      if (BigInt(p.sqrtPriceLimitX96) !== 0n || amountIn <= 0n || minOut <= 0n || !FEE_TIERS.includes(Number(p.fee))) throw NOT_SWAP();

      if (same(tokenIn, weth) && same(tokenOut, usdcToken)) {
        // ETH → USDC: the ETH goes with the call, the USDC straight to the rider.
        if (calls.length !== 1 || !same(String(p.recipient), address) || swap.value !== amountIn || signed.length !== 1) throw NOT_SWAP();
        return { hash: swap.hash!, from: 'ETH', inUnits: amountIn, to: 'USDC', minOutUnits: minOut };
      }
      if (same(tokenIn, usdcToken) && same(tokenOut, weth)) {
        // USDC → ETH: into the router as WETH, then unwrapped to the rider as ETH, all in one call.
        const unwrap = calls[1];
        if (calls.length !== 2 || swap.value !== 0n || !same(String(p.recipient), ADDRESS_THIS)) throw NOT_SWAP();
        if (!unwrap || unwrap.name !== 'unwrapWETH9' || !same(String(unwrap.args[1]), address) || BigInt(unwrap.args[0]) !== minOut) throw NOT_SWAP();
        if (signed.length === 2) {
          // The approval: USDC only, to the router only, exactly this swap's amount, just before it.
          const approve = read(signed[0]);
          if (!same(approve.to!, usdcToken) || approve.value !== 0n || approve.nonce + 1 !== swap.nonce) throw NOT_SWAP();
          let a;
          try {
            a = TOKEN.parseTransaction({ data: approve.data });
          } catch {
            throw NOT_SWAP();
          }
          if (!a || a.name !== 'approve' || !same(String(a.args[0]), router) || BigInt(a.args[1]) !== amountIn) throw NOT_SWAP();
          return { hash: swap.hash!, from: 'USDC', inUnits: amountIn, to: 'ETH', minOutUnits: minOut, before: signed[0] };
        }
        return { hash: swap.hash!, from: 'USDC', inUnits: amountIn, to: 'ETH', minOutUnits: minOut };
      }
      throw NOT_SWAP();
    },
  };
}

/* ------------------------------------------------------------------ Solana */

const WSOL = 'So11111111111111111111111111111111111111112';
const SYSTEM = '11111111111111111111111111111111';
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
export const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
/** The most a Solana swap may pay to be picked up sooner (what the phone asks Jupiter for). */
export const SOLANA_MAX_PRIORITY_LAMPORTS = 200_000n;
const MAX_COMPUTE_UNITS = 1_400_000n;

/**
 * Every standard Jupiter v6 swap that takes an exact amount in (from the
 * program's own IDL on Solana, read 19 Dec 2026), with where the rider, the
 * rider's coin accounts in and out, the token programs and the unused slots
 * (Jupiter's own id) sit among its accounts, and where its amounts are.
 *   v1: route_plan first, then in u64, quoted out u64, slippage u16, platform fee u8 (the last 19 bytes)
 *   v2: in u64, quoted out u64, slippage u16, platform fee u16, positive slippage u16, then route_plan
 * Not taken: "exact out" swaps (we never ask for them) and the "token ledger"
 * ones (their amount in is not written in the swap, so it cannot be checked).
 */
interface JupiterRoute {
  signer: number;
  source: number;
  destination: number;
  /** Must be the SPL Token program (USDC and wrapped SOL both use it). */
  tokenPrograms: number[];
  /** Optional slots that must be empty (Jupiter's own id). */
  unused: number[];
  amounts: (d: Uint8Array) => { inUnits: bigint; quotedOutUnits: bigint; slippage: number; platformFee: number } | null;
}
const v1Amounts = (d: Uint8Array) => {
  if (d.length < 8 + 4 + 19) return null;
  const t = d.length - 19;
  return { inUnits: u64le(d, t), quotedOutUnits: u64le(d, t + 8), slippage: d[t + 16] | (d[t + 17] << 8), platformFee: d[t + 18] };
};
const v2Amounts = (at: number) => (d: Uint8Array) => {
  if (d.length < at + 22 + 4) return null;
  return { inUnits: u64le(d, at), quotedOutUnits: u64le(d, at + 8), slippage: d[at + 16] | (d[at + 17] << 8), platformFee: d[at + 18] | (d[at + 19] << 8) };
};
const ROUTE_V2: Omit<JupiterRoute, 'amounts'> = { signer: 0, source: 1, destination: 2, tokenPrograms: [5, 6], unused: [7] };
const SHARED_V2: Omit<JupiterRoute, 'amounts'> = { signer: 1, source: 2, destination: 5, tokenPrograms: [8, 9], unused: [] };
export const JUPITER_ROUTES: Record<string, JupiterRoute> = {
  e517cb977ae3ad2a: { signer: 1, source: 2, destination: 3, tokenPrograms: [0], unused: [4, 6], amounts: v1Amounts }, // route
  c1209b3341d69c81: { signer: 2, source: 3, destination: 6, tokenPrograms: [0], unused: [9], amounts: v1Amounts }, // shared_accounts_route
  bb64facc31c4af14: { ...ROUTE_V2, amounts: v2Amounts(8) }, // route_v2
  a0752c34dc4d5140: { ...ROUTE_V2, amounts: v2Amounts(8) }, // route_with_attestation
  d19853937cfed8e9: { ...SHARED_V2, amounts: v2Amounts(9) }, // shared_accounts_route_v2 (after the 1-byte id)
  '252ef97ec9a238ca': { ...SHARED_V2, amounts: v2Amounts(9) }, // shared_accounts_route_with_attestation
};

// ed25519: is this 32-byte value a point on the curve? (A Solana account address worked out from seeds must not be.)
const P = 2n ** 255n - 19n;
const powMod = (b: bigint, e: bigint) => {
  let r = 1n;
  b %= P;
  for (; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
  }
  return r;
};
const D = (P - ((121665n * powMod(121666n, P - 2n)) % P)) % P;
function onCurve(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  if (u === 0n) return true;
  return powMod((u * powMod(v, P - 2n)) % P, (P - 1n) / 2n) === 1n;
}

/** Someone's account for a token on Solana (their "associated token account"): always the same address for the same person and token. */
export function tokenAccountOf(owner: string, mint: string): string {
  const seeds = Buffer.concat([base58Decode(owner)!, base58Decode(SPL_TOKEN)!, base58Decode(mint)!]);
  for (let bump = 255; bump >= 0; bump -= 1) {
    const h = createHash('sha256').update(seeds).update(Uint8Array.of(bump)).update(base58Decode(ATA)!).update('ProgramDerivedAddress').digest();
    if (!onCurve(h)) return base58Encode(h);
  }
  throw new Error('no token account address');
}

export interface JupiterSwap {
  signature: Uint8Array;
  message: Uint8Array;
  from: CoinName;
  to: CoinName;
  inUnits: bigint;
  quotedOutUnits: bigint;
  /** The least it gets: written in the swap itself (quoted out less the slippage). */
  minOutUnits: bigint;
  /** What it pays to be picked up sooner, on top of the 5,000 lamport fee. */
  priorityLamports: bigint;
}

/**
 * Reads a Jupiter swap (signed or not) and returns it only if it is a plain
 * SOL ⇄ USDC swap for this rider: the rider alone signs and pays; nothing but
 * Solana's own programs and one Jupiter swap; the coins leave from and come
 * back to the rider's own accounts; no platform fee; slippage at most 0.5%;
 * priority fee within the cap. The phone runs the same check before signing.
 */
export function readJupiterSwap(bytes: Uint8Array, owner: string, usdcMint: string): JupiterSwap | null {
  let at = 0;
  const byte = () => {
    if (at >= bytes.length) throw new Error('short');
    return bytes[at++];
  };
  const take = (n: number) => {
    if (at + n > bytes.length) throw new Error('short');
    const out = bytes.subarray(at, at + n);
    at += n;
    return out;
  };
  const shortVec = () => {
    let len = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const b = byte();
      len |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return len;
    }
    throw new Error('bad length');
  };
  try {
    if (shortVec() !== 1) return null;
    const signature = take(64);
    const start = at;
    let first = byte();
    const versioned = Boolean(first & 0x80);
    if (versioned) {
      if ((first & 0x7f) !== 0) return null;
      first = byte();
    }
    if (first !== 1) return null; // the rider alone signs
    byte();
    byte();
    const keyCount = shortVec();
    if (keyCount < 2 || keyCount > 64) return null;
    const keys = Array.from({ length: keyCount }, () => base58Encode(take(32)));
    if (keys[0] !== owner) return null; // and pays
    take(32); // recent blockhash
    const ixCount = shortVec();
    if (ixCount < 1 || ixCount > 16) return null;
    const instructions: { program: string; accounts: (string | null)[]; data: Uint8Array }[] = [];
    for (let i = 0; i < ixCount; i += 1) {
      const p = byte();
      if (p >= keyCount) return null;
      const n = shortVec();
      // An account from a lookup table is not known here (null): never one the rules below need.
      const accounts = Array.from(take(n), (k) => (k < keyCount ? keys[k] : versioned ? null : undefined));
      if (accounts.includes(undefined)) return null;
      instructions.push({ program: keys[p], accounts: accounts as (string | null)[], data: take(shortVec()) });
    }
    if (versioned) {
      const tables = shortVec();
      if (tables > 8) return null;
      for (let t = 0; t < tables; t += 1) {
        take(32);
        take(shortVec());
        take(shortVec());
      }
    }
    if (at !== bytes.length) return null;

    const usdcAccount = tokenAccountOf(owner, usdcMint);
    const solAccount = tokenAccountOf(owner, WSOL);
    const mine = (a: string | null | undefined) => a === usdcAccount || a === solAccount;
    let limit: bigint | null = null;
    let price: bigint | null = null;
    let wrapped = 0n;
    let swap: Omit<JupiterSwap, 'signature' | 'message' | 'priorityLamports'> | null = null;
    for (const { program, accounts: a, data: d } of instructions) {
      if (program === COMPUTE_BUDGET) {
        if (d.length === 5 && d[0] === 2 && limit === null) limit = BigInt(d[1] | (d[2] << 8) | (d[3] << 16)) + (BigInt(d[4]) << 24n);
        else if (d.length === 9 && d[0] === 3 && price === null) price = u64le(d, 1);
        else return null;
        continue;
      }
      if (program === ATA) {
        // Open the rider's own USDC or wrapped SOL account, paid by the rider: [payer, account, owner, mint, system, token].
        if (d.length > 1 || (d.length === 1 && d[0] > 1) || a[0] !== owner || a[2] !== owner || !mine(a[1])) return null;
        continue;
      }
      if (program === SYSTEM) {
        // Wrapping SOL: a transfer into the rider's own wrapped SOL account.
        if (d.length !== 12 || d[0] !== 2 || d[1] || d[2] || d[3] || a[0] !== owner || a[1] !== solAccount) return null;
        wrapped += u64le(d, 4);
        continue;
      }
      if (program === SPL_TOKEN) {
        if (d.length === 1 && d[0] === 17 && a[0] === solAccount) continue; // sync the wrapped SOL
        if (d.length === 1 && d[0] === 9 && a[0] === solAccount && a[1] === owner && a[2] === owner) continue; // unwrap, back to the rider
        return null;
      }
      if (program === JUPITER && !swap) {
        const r = d.length >= 8 ? JUPITER_ROUTES[Buffer.from(d.subarray(0, 8)).toString('hex')] : undefined;
        if (!r || a[r.signer] !== owner || r.tokenPrograms.some((i) => a[i] !== SPL_TOKEN) || r.unused.some((i) => a[i] !== JUPITER)) return null;
        const source = a[r.source];
        const destination = a[r.destination];
        if (!mine(source) || !mine(destination) || source === destination) return null;
        const m = r.amounts(d);
        if (!m || m.platformFee !== 0 || m.slippage > SWAP_SLIPPAGE_BPS) return null;
        const from: CoinName = source === usdcAccount ? 'USDC' : 'SOL';
        swap = { from, to: from === 'USDC' ? 'SOL' : 'USDC', inUnits: m.inUnits, quotedOutUnits: m.quotedOutUnits, minOutUnits: (m.quotedOutUnits * BigInt(10_000 - m.slippage)) / 10_000n };
        continue;
      }
      return null;
    }
    if (!swap || swap.inUnits <= 0n || swap.minOutUnits <= 0n) return null;
    if (swap.from === 'SOL' ? wrapped > swap.inUnits : wrapped !== 0n) return null;
    const units = limit ?? MAX_COMPUTE_UNITS;
    if (units > MAX_COMPUTE_UNITS) return null;
    const priorityLamports = (units * (price ?? 0n) + 999_999n) / 1_000_000n;
    if (priorityLamports > SOLANA_MAX_PRIORITY_LAMPORTS) return null;
    return { ...swap, signature, message: bytes.subarray(start), priorityLamports };
  } catch {
    return null;
  }
}

/**
 * Solana swaps through Jupiter (main network only: Jupiter has no devnet).
 * The phone asks Jupiter for the price and the swap itself (Timi, 19 Dec 2026),
 * checks it and signs it; our server never builds one. Before passing it on we
 * read it again: what it swaps and the least it gets come from the signed swap,
 * not from anything the phone says.
 */
export function solanaSwaps(config: OwnWalletConfig): SwapClient {
  const onTest = () => new OwnWalletError('NOT_ON_TEST', 'Swaps on Solana work on the main network only.', 409);
  return {
    async quote() {
      if (config.network !== 'main') throw onTest();
      throw new OwnWalletError('UPDATE_APP', 'Update the app to swap on Solana.', 409);
    },

    async inspect(address, signed) {
      if (config.network !== 'main') throw onTest();
      if (signed.length !== 1) throw NOT_SWAP();
      const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(signed[0]) && signed[0].length < 4000 ? Uint8Array.from(Buffer.from(signed[0], 'base64')) : null;
      const s = raw ? readJupiterSwap(raw, address, config.usdc.solanaMint) : null;
      if (!s) throw NOT_SWAP();
      if (!ed25519Verify(base58Decode(address)!, s.message, s.signature)) throw new OwnWalletError('NOT_SIGNED', 'That swap is not signed by your wallet.', 400);
      return { hash: base58Encode(s.signature), from: s.from, inUnits: s.inUnits, to: s.to, minOutUnits: s.minOutUnits };
    },
  };
}

export function swapClients(config: OwnWalletConfig, chains: Record<ChainName, ChainClient>, fetchImpl: Fetch = fetch): Record<ChainName, SwapClient> {
  return { stellar: stellarSwaps(config, chains.stellar, fetchImpl), solana: solanaSwaps(config), base: baseSwaps(config, fetchImpl) };
}
