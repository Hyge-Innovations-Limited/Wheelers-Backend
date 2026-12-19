import { createHash, randomBytes } from 'crypto';
import { Asset, FeeBumpTransaction, Keypair, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { Interface, Transaction as EvmTransaction, getAddress } from 'ethers';
import type { RedisClient } from '../redis/client';
import { NATIVE, SWAP_SLIPPAGE_BPS, type ChainName, type CoinName, type OwnWalletConfig } from './config';
import { OwnWalletError, getJson, jsonRpc, unitsFromDecimal, type ChainClient } from './chains';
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
 * and gets at least the price less 0.5%. A Solana swap is built by Jupiter, so
 * it must be exactly the transaction we fetched for this rider minutes before.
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
  inspect(address: string, signed: string[], quoteId?: string): Promise<SwapDetail>;
}

const NOT_SWAP = () => new OwnWalletError('NOT_A_SWAP', 'That is not a swap in your wallet.', 400);
const PRICE_GONE = () => new OwnWalletError('QUOTE_EXPIRED', 'That price ran out. Get a new one.', 409);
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
const QUOTE_SECONDS = 120;

/** A Solana transaction's signatures and message (any version, lookup tables allowed: we compare the message, not read it). */
export function splitSolanaTx(bytes: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array; requiredSignatures: number; feePayer: string } | null {
  try {
    let at = 0;
    let count = 0;
    for (let shift = 0; ; shift += 7) {
      const b = bytes[at++];
      count |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      if (shift > 14) return null;
    }
    if (count < 1 || count > 8) return null;
    const signatures = Array.from({ length: count }, (_, i) => bytes.subarray(at + i * 64, at + (i + 1) * 64));
    at += count * 64;
    const message = bytes.subarray(at);
    let h = 0;
    if (message[0] & 0x80) {
      if ((message[0] & 0x7f) !== 0) return null; // v0 only
      h = 1;
    }
    const requiredSignatures = message[h];
    const keysAt = h + 3;
    if (message[keysAt] === 0 || message[keysAt] >= 0x80) return null;
    const feePayer = base58Encode(message.subarray(keysAt + 1, keysAt + 33));
    if (signatures.some((s) => s.length !== 64) || message.length < keysAt + 33) return null;
    return { signatures, message, requiredSignatures, feePayer };
  } catch {
    return null;
  }
}

export function solanaSwaps(config: OwnWalletConfig, redis: RedisClient, fetchImpl: Fetch = fetch): SwapClient {
  const mint = config.usdc.solanaMint;
  const headers: Record<string, string> = config.jupiter?.key ? { 'x-api-key': config.jupiter.key } : {};
  const keyFor = (address: string, quoteId: string) => `own-wallet:jupiter:${address}:${quoteId}`;

  return {
    async quote(address, from, units) {
      if (!config.jupiter) throw new OwnWalletError('NOT_ON_TEST', 'Swaps on Solana work on the main network only.', 409);
      const to = otherCoin('solana', from)!;
      const inputMint = from === 'SOL' ? WSOL : mint;
      const outputMint = from === 'SOL' ? mint : WSOL;
      const q = await getJson(
        fetchImpl,
        `${config.jupiter.url}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${units}&slippageBps=${SWAP_SLIPPAGE_BPS}&restrictIntermediateTokens=true`,
        { headers },
      );
      if (q.status !== 200 || !q.body?.outAmount) {
        if (q.status === 400) throw NO_ROUTE();
        throw new Error(`jupiter quote answered ${q.status}`);
      }
      if (q.body.inputMint !== inputMint || q.body.outputMint !== outputMint || String(q.body.inAmount) !== units.toString()) throw NO_ROUTE();
      const s = await getJson(fetchImpl, `${config.jupiter.url}/swap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          quoteResponse: q.body,
          userPublicKey: address,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 200_000, priorityLevel: 'medium' } },
        }),
      });
      const unsigned = typeof s.body?.swapTransaction === 'string' ? s.body.swapTransaction : null;
      if (s.status !== 200 || !unsigned) throw new Error(`jupiter swap answered ${s.status}`);
      const parts = splitSolanaTx(Uint8Array.from(Buffer.from(unsigned, 'base64')));
      // Only the rider signs, and the rider pays: anything else is not a swap we pass on.
      if (!parts || parts.requiredSignatures !== 1 || parts.feePayer !== address) throw NO_ROUTE();
      const minOut = BigInt(q.body.otherAmountThreshold);
      const quoteId = randomBytes(12).toString('hex');
      const kept = {
        message: createHash('sha256').update(parts.message).digest('hex'),
        from,
        to,
        inUnits: units.toString(),
        minOutUnits: minOut.toString(),
      };
      await redis.set(keyFor(address, quoteId), JSON.stringify(kept), QUOTE_SECONDS);
      const priority = BigInt(Number(s.body?.prioritizationFeeLamports ?? 0) || 0);
      return {
        chain: 'solana',
        from,
        to,
        inUnits: units.toString(),
        outUnits: String(q.body.outAmount),
        minOutUnits: minOut.toString(),
        feeUnits: (5000n + priority).toString(),
        build: { tx: unsigned, quoteId, lastValidBlockHeight: s.body?.lastValidBlockHeight ?? null },
      };
    },

    async inspect(address, signed, quoteId) {
      if (signed.length !== 1 || !quoteId || !/^[0-9a-f]{24}$/.test(quoteId)) throw NOT_SWAP();
      const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(signed[0]) && signed[0].length < 4000 ? Uint8Array.from(Buffer.from(signed[0], 'base64')) : null;
      const parts = raw ? splitSolanaTx(raw) : null;
      if (!parts || parts.requiredSignatures !== 1 || parts.signatures.length !== 1 || parts.feePayer !== address) throw NOT_SWAP();
      const keptRaw = await redis.get(keyFor(address, quoteId));
      if (!keptRaw) throw PRICE_GONE();
      const kept = JSON.parse(keptRaw) as { message: string; from: CoinName; to: CoinName; inUnits: string; minOutUnits: string };
      if (createHash('sha256').update(parts.message).digest('hex') !== kept.message) throw NOT_SWAP();
      if (!ed25519Verify(base58Decode(address)!, parts.message, parts.signatures[0])) throw new OwnWalletError('NOT_SIGNED', 'That swap is not signed by your wallet.', 400);
      return { hash: base58Encode(parts.signatures[0]), from: kept.from, inUnits: BigInt(kept.inUnits), to: kept.to, minOutUnits: BigInt(kept.minOutUnits) };
    },
  };
}

export function swapClients(config: OwnWalletConfig, chains: Record<ChainName, ChainClient>, redis: RedisClient, fetchImpl: Fetch = fetch): Record<ChainName, SwapClient> {
  return { stellar: stellarSwaps(config, chains.stellar, fetchImpl), solana: solanaSwaps(config, redis, fetchImpl), base: baseSwaps(config, fetchImpl) };
}

