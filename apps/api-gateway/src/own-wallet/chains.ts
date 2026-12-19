import { Asset, FeeBumpTransaction, Keypair, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { Interface, Transaction as EvmTransaction, getAddress } from 'ethers';
import { DECIMALS, type ChainName, type CoinName, type OwnWalletConfig } from './config';
import { base58Decode, base58Encode, ed25519Verify, normalAddress } from './proof';

/**
 * Talking to the three networks. We read balances and pass on transactions the
 * rider's phone signed; we never sign and never pay a fee. Before passing one
 * on, we check it is a plain send FROM the rider's own address (one coin to one
 * address), so this can never be used to send someone else's transaction, to
 * approve a contract, or to do anything but a send.
 */

export class OwnWalletError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

type Fetch = typeof fetch;

export type Balances = Partial<Record<CoinName, bigint>>;

export interface ChainBalance {
  /** Stellar: the account exists (it needs 1 XLM first). Solana/Base: always true. */
  exists: boolean;
  coins: Balances;
  /** Stellar: the account can hold USDC (its trustline is set). Solana: it has a USDC account. Base: true. */
  usdcReady: boolean;
  /** What the native coin can spend after what the network keeps locked (Stellar's minimum). */
  spendableNative: bigint;
}

/** What a signed transaction does, read from the transaction itself (never from what the app says). */
export interface SendDetail {
  kind: 'send' | 'enable-usdc';
  /** The transaction's id on its network, known before it is sent. */
  hash: string;
  coin: CoinName;
  units: bigint;
  to: string;
}

export interface Sent {
  hash: string;
  status: 'SUBMITTED' | 'SUCCESS' | 'FAILED';
  error?: string;
}

export interface ChainClient {
  balance(address: string): Promise<ChainBalance>;
  /** What the phone needs to build a send. */
  sendInfo(address: string, query: Record<string, string>): Promise<Record<string, unknown>>;
  /** Checks a signed transaction is a send from `address` and says what it does (no network call). */
  inspect(address: string, signed: string, claimedTo?: string): Promise<SendDetail>;
  submit(signed: string): Promise<Sent>;
  status(hash: string): Promise<Sent['status'] | 'PENDING'>;
}

const NOT_SEND = () => new OwnWalletError('NOT_A_SEND', 'That is not a send from your wallet.', 400);

export function unitsFromDecimal(text: string, decimals: number): bigint {
  const [whole, frac = ''] = String(text).split('.');
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac)) return 0n;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

export async function getJson(fetchImpl: Fetch, url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json', ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

export function jsonRpc(fetchImpl: Fetch, url: string) {
  let id = 0;
  return async function call<T>(method: string, params: unknown[]): Promise<T> {
    const { status, body } = await getJson(fetchImpl, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (body?.error) throw new OwnWalletError('NETWORK_REFUSED', String(body.error.message ?? 'refused').slice(0, 300), 400);
    if (status >= 400 || !body || !('result' in body)) throw new Error(`${method} answered ${status}`);
    return body.result as T;
  };
}

/* ------------------------------------------------------------------ Stellar */

export function stellarClient(config: OwnWalletConfig, fetchImpl: Fetch = fetch): ChainClient {
  const horizon = config.horizonUrl;
  const usdc = new Asset('USDC', config.usdc.stellarIssuer);
  const isUsdc = (a: { asset_type?: string; asset_code?: string; asset_issuer?: string }) =>
    a.asset_type === 'credit_alphanum4' && a.asset_code === 'USDC' && a.asset_issuer === config.usdc.stellarIssuer;

  async function account(address: string): Promise<any | null> {
    const { status, body } = await getJson(fetchImpl, `${horizon}/accounts/${address}`);
    if (status === 404) return null;
    if (status !== 200 || !body) throw new Error(`horizon accounts answered ${status}`);
    return body;
  }

  return {
    async balance(address) {
      const a = await account(address);
      if (!a) return { exists: false, coins: { USDC: 0n, XLM: 0n }, usdcReady: false, spendableNative: 0n };
      const native = (a.balances ?? []).find((b: any) => b.asset_type === 'native');
      const line = (a.balances ?? []).find(isUsdc);
      const xlm = unitsFromDecimal(native?.balance ?? '0', 7);
      // Stellar keeps (2 + entries) × 0.5 XLM locked, plus whatever is on offer.
      const entries = BigInt(Number(a.subentry_count ?? 0) + Number(a.num_sponsoring ?? 0) - Number(a.num_sponsored ?? 0));
      const locked = (2n + entries) * 5_000_000n + unitsFromDecimal(native?.selling_liabilities ?? '0', 7);
      return {
        exists: true,
        coins: { USDC: line ? unitsFromDecimal(line.balance, 7) : 0n, XLM: xlm },
        usdcReady: Boolean(line),
        spendableNative: xlm > locked ? xlm - locked : 0n,
      };
    },

    async sendInfo(address, query) {
      const a = await account(address);
      if (!a) throw new OwnWalletError('NOT_STARTED', 'Your Stellar wallet starts when at least 1 XLM arrives.', 409);
      const fees = await getJson(fetchImpl, `${horizon}/fee_stats`);
      const baseFee = Math.max(100, Math.min(100_000, Number(fees.body?.fee_charged?.p70 ?? fees.body?.last_ledger_base_fee ?? 100) || 100));
      const out: Record<string, unknown> = { network: config.network, passphrase: config.stellarPassphrase, sequence: String(a.sequence), baseFee: String(baseFee) };
      const to = normalAddress('stellar', query['to']);
      if (to) {
        const r = await account(to);
        out['recipient'] = { exists: Boolean(r), usdcReady: Boolean(r && (r.balances ?? []).some(isUsdc)) };
      }
      return out;
    },

    async inspect(address, signed) {
      let tx: Transaction | FeeBumpTransaction;
      try {
        tx = TransactionBuilder.fromXDR(signed, config.stellarPassphrase);
      } catch {
        throw NOT_SEND();
      }
      if (tx instanceof FeeBumpTransaction) throw NOT_SEND();
      if (tx.source !== address || tx.operations.length !== 1) throw NOT_SEND();
      const op = tx.operations[0] as any;
      if (op.source && op.source !== address) throw NOT_SEND();
      const key = Keypair.fromPublicKey(address);
      if (!tx.signatures.some((s) => key.verify(tx.hash(), s.signature()))) throw new OwnWalletError('NOT_SIGNED', 'That send is not signed by your wallet.', 400);
      const hash = tx.hash().toString('hex');
      if (op.type === 'payment') {
        const asset = op.asset as Asset;
        const coin: CoinName | null = asset.isNative() ? 'XLM' : asset.equals(usdc) ? 'USDC' : null;
        if (!coin || !StrKey.isValidEd25519PublicKey(op.destination) || op.destination === address) throw NOT_SEND();
        return { kind: 'send', hash, coin, units: unitsFromDecimal(op.amount, 7), to: op.destination };
      }
      if (op.type === 'createAccount') {
        if (op.destination === address) throw NOT_SEND();
        return { kind: 'send', hash, coin: 'XLM', units: unitsFromDecimal(op.startingBalance, 7), to: op.destination };
      }
      // Switching USDC on (or off at 0) for this account, Circle's USDC only.
      if (op.type === 'changeTrust' && op.line instanceof Asset && op.line.equals(usdc)) {
        return { kind: 'enable-usdc', hash, coin: 'USDC', units: 0n, to: address };
      }
      throw NOT_SEND();
    },

    async submit(signed) {
      const tx = TransactionBuilder.fromXDR(signed, config.stellarPassphrase);
      const hash = tx.hash().toString('hex');
      const res = await fetchImpl(`${horizon}/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: `tx=${encodeURIComponent(signed)}`,
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (!res) return { hash, status: 'SUBMITTED' };
      const body: any = await res.json().catch(() => null);
      if (res.ok && body?.successful !== false) return { hash: body?.hash ?? hash, status: 'SUCCESS' };
      if (res.status === 504 || res.status >= 500) return { hash, status: 'SUBMITTED' };
      const codes = body?.extras?.result_codes;
      return { hash, status: 'FAILED', error: [codes?.transaction, ...(codes?.operations ?? [])].filter(Boolean).join(',').slice(0, 200) || `horizon ${res.status}` };
    },

    async status(hash) {
      const { status, body } = await getJson(fetchImpl, `${horizon}/transactions/${hash}`);
      if (status === 404) return 'PENDING';
      if (status !== 200) throw new Error(`horizon transactions answered ${status}`);
      return body?.successful ? 'SUCCESS' : 'FAILED';
    },
  };
}

/* ------------------------------------------------------------------ Solana */

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

interface SolanaTx {
  signatures: Uint8Array[];
  message: Uint8Array;
  requiredSignatures: number;
  keys: string[];
  instructions: { program: string; accounts: string[]; data: Uint8Array }[];
}

/** Reads a signed Solana transaction (legacy or v0 without lookup tables). Null when it is anything else. */
export function readSolanaTx(bytes: Uint8Array): SolanaTx | null {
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
    const sigCount = shortVec();
    if (sigCount < 1 || sigCount > 8) return null;
    const signatures = Array.from({ length: sigCount }, () => take(64));
    const start = at;
    let first = byte();
    let versioned = false;
    if (first & 0x80) {
      if ((first & 0x7f) !== 0) return null;
      versioned = true;
      first = byte();
    }
    const requiredSignatures = first;
    byte();
    byte();
    const keyCount = shortVec();
    if (keyCount < 1 || keyCount > 64) return null;
    const keys = Array.from({ length: keyCount }, () => base58Encode(take(32)));
    take(32); // recent blockhash
    const ixCount = shortVec();
    if (ixCount > 16) return null;
    const instructions = [];
    for (let i = 0; i < ixCount; i += 1) {
      const p = byte();
      const n = shortVec();
      const accountIdx = Array.from(take(n));
      const data = Uint8Array.from(take(shortVec()));
      if (p >= keyCount || accountIdx.some((k) => k >= keyCount)) return null;
      instructions.push({ program: keys[p], accounts: accountIdx.map((k) => keys[k]), data });
    }
    if (versioned && shortVec() !== 0) return null; // lookup tables: refused (every account must be visible)
    if (at !== bytes.length || requiredSignatures !== sigCount) return null;
    return { signatures, message: bytes.subarray(start, at), requiredSignatures, keys, instructions };
  } catch {
    return null;
  }
}

export const u64le = (d: Uint8Array, o: number) => {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(d[o + i]);
  return v;
};

export function solanaClient(config: OwnWalletConfig, fetchImpl: Fetch = fetch): ChainClient {
  const rpc = jsonRpc(fetchImpl, config.solanaRpcUrl);
  const mint = config.usdc.solanaMint;

  async function usdcAccounts(owner: string): Promise<{ pubkey: string; units: bigint }[]> {
    const r = await rpc<{ value: any[] }>('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return (r.value ?? []).map((v) => ({ pubkey: String(v.pubkey), units: BigInt(v.account?.data?.parsed?.info?.tokenAmount?.amount ?? '0') }));
  }

  return {
    async balance(address) {
      const [lamports, accounts] = await Promise.all([rpc<{ value: number }>('getBalance', [address, { commitment: 'confirmed' }]), usdcAccounts(address)]);
      const sol = BigInt(lamports.value ?? 0);
      return { exists: true, coins: { USDC: accounts.reduce((s, a) => s + a.units, 0n), SOL: sol }, usdcReady: accounts.length > 0, spendableNative: sol };
    },

    async sendInfo(_address, query) {
      const [hash, rent] = await Promise.all([
        rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: 'confirmed' }]),
        rpc<number>('getMinimumBalanceForRentExemption', [165]),
      ]);
      const out: Record<string, unknown> = { network: config.network, blockhash: hash.value.blockhash, lastValidBlockHeight: hash.value.lastValidBlockHeight, feeLamports: '5000', tokenAccountRent: String(rent), usdcMint: mint };
      // The phone works out the recipient's USDC account; we say whether it is there yet (if not, the send opens it, at the sender's cost).
      const tokenAccount = normalAddress('solana', query['toTokenAccount']);
      if (tokenAccount) {
        const info = await rpc<{ value: unknown }>('getAccountInfo', [tokenAccount, { encoding: 'base64', commitment: 'confirmed' }]);
        out['recipientTokenAccountExists'] = Boolean(info.value);
      }
      return out;
    },

    async inspect(address, signed, claimedTo) {
      const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(signed) && signed.length < 3000 ? Uint8Array.from(Buffer.from(signed, 'base64')) : null;
      const tx = raw ? readSolanaTx(raw) : null;
      if (!tx || tx.requiredSignatures !== 1 || tx.keys[0] !== address) throw NOT_SEND();
      if (!ed25519Verify(base58Decode(address)!, tx.message, tx.signatures[0])) throw new OwnWalletError('NOT_SIGNED', 'That send is not signed by your wallet.', 400);
      let detail: SendDetail | null = null;
      let openedFor: { ata: string; owner: string } | null = null;
      for (const ix of tx.instructions) {
        if (ix.program === COMPUTE_BUDGET) continue;
        if (ix.program === ATA_PROGRAM) {
          // Create (0 or empty) or create-idempotent (1): [payer, account, owner, mint, system, token]. Our mint only, paid by the rider.
          const kind = ix.data.length === 0 ? 0 : ix.data[0];
          if ((kind !== 0 && kind !== 1) || ix.data.length > 1 || ix.accounts[0] !== address || ix.accounts[3] !== mint) throw NOT_SEND();
          openedFor = { ata: ix.accounts[1], owner: ix.accounts[2] };
          continue;
        }
        if (detail) throw NOT_SEND(); // one send per transaction
        if (ix.program === SYSTEM_PROGRAM && ix.data.length === 12 && ix.data[0] === 2 && ix.data[1] === 0 && ix.data[2] === 0 && ix.data[3] === 0) {
          if (ix.accounts[0] !== address || ix.accounts[1] === address) throw NOT_SEND();
          detail = { kind: 'send', hash: base58Encode(tx.signatures[0]), coin: 'SOL', units: u64le(ix.data, 4), to: ix.accounts[1] };
          continue;
        }
        // transferChecked: [source, mint, destination, owner], data 12 | amount u64 | decimals u8.
        if (ix.program === TOKEN_PROGRAM && ix.data.length === 10 && ix.data[0] === 12) {
          if (ix.accounts[1] !== mint || ix.accounts[3] !== address || ix.data[9] !== DECIMALS.solana.USDC) throw NOT_SEND();
          detail = { kind: 'send', hash: base58Encode(tx.signatures[0]), coin: 'USDC', units: u64le(ix.data, 1), to: ix.accounts[2] };
          continue;
        }
        throw NOT_SEND();
      }
      if (!detail) throw NOT_SEND();
      // An account opened here must be the one this send pays into.
      if (openedFor && (detail.coin !== 'USDC' || openedFor.ata !== detail.to)) throw NOT_SEND();
      if (detail.coin === 'USDC') {
        // Show the person it went to, not their token account: from the account this send opens, or the account's owner on the network.
        let owner: string | null = openedFor && openedFor.ata === detail.to ? openedFor.owner : null;
        if (!owner) {
          const info = await rpc<{ value: any }>('getAccountInfo', [detail.to, { encoding: 'jsonParsed', commitment: 'confirmed' }]).catch(() => null);
          const parsed = info?.value?.data?.parsed?.info;
          owner = parsed?.mint === mint ? String(parsed.owner) : null;
        }
        if (!owner) throw new OwnWalletError('BAD_RECIPIENT', 'That address cannot take USDC on Solana.', 400);
        if (owner === address) throw NOT_SEND();
        if (claimedTo && claimedTo !== owner) throw NOT_SEND();
        detail.to = owner;
      }
      return detail;
    },

    async submit(signed) {
      // The first signature is the id (a send, or a Jupiter swap with lookup tables: both start "1 signature, 64 bytes").
      const hash = base58Encode(Uint8Array.from(Buffer.from(signed, 'base64')).subarray(1, 65));
      try {
        await rpc<string>('sendTransaction', [signed, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }]);
        return { hash, status: 'SUBMITTED' };
      } catch (error) {
        if (error instanceof OwnWalletError) return { hash, status: 'FAILED', error: error.message };
        return { hash, status: 'SUBMITTED' };
      }
    },

    async status(hash) {
      const r = await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[hash], { searchTransactionHistory: true }]);
      const s = r.value?.[0];
      if (!s) return 'PENDING';
      if (s.err) return 'FAILED';
      return s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized' ? 'SUCCESS' : 'PENDING';
    },
  };
}

/* ------------------------------------------------------------------ Base */

const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 amount) returns (bool)']);
const ORACLE = '0x420000000000000000000000000000000000000F';
const ORACLE_ABI = new Interface(['function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)']);

export function baseClient(config: OwnWalletConfig, fetchImpl: Fetch = fetch): ChainClient {
  const rpc = jsonRpc(fetchImpl, config.baseRpcUrl);
  const token = config.usdc.baseToken;

  return {
    async balance(address) {
      const [eth, usdcRaw] = await Promise.all([
        rpc<string>('eth_getBalance', [address, 'latest']),
        rpc<string>('eth_call', [{ to: token, data: ERC20.encodeFunctionData('balanceOf', [address]) }, 'latest']),
      ]);
      const wei = BigInt(eth);
      return { exists: true, coins: { USDC: BigInt(usdcRaw === '0x' ? 0 : usdcRaw), ETH: wei }, usdcReady: true, spendableNative: wei };
    },

    async sendInfo(address, query) {
      const coin = query['coin'] === 'USDC' ? 'USDC' : 'ETH';
      const to = normalAddress('base', query['to']);
      const [nonce, block, tip] = await Promise.all([
        rpc<string>('eth_getTransactionCount', [address, 'pending']),
        rpc<{ baseFeePerGas?: string }>('eth_getBlockByNumber', ['latest', false]),
        rpc<string>('eth_maxPriorityFeePerGas', []).catch(() => '0xf4240'),
      ]);
      const baseFee = BigInt(block?.baseFeePerGas ?? '0x0');
      const priority = BigInt(tip);
      let gas = 21_000n;
      if (coin === 'USDC') {
        const data = ERC20.encodeFunctionData('transfer', [to ?? address, 1n]);
        gas = await rpc<string>('eth_estimateGas', [{ from: address, to: token, data }])
          .then((g) => (BigInt(g) * 12n) / 10n)
          .catch(() => 80_000n);
      }
      // Base also charges for posting the send to Ethereum; this is its upper bound for a send's size.
      const l1 = await rpc<string>('eth_call', [{ to: ORACLE, data: ORACLE_ABI.encodeFunctionData('getL1FeeUpperBound', [200n]) }, 'latest'])
        .then((v) => BigInt(v))
        .catch(() => 0n);
      return {
        network: config.network,
        chainId: config.baseChainId,
        nonce: BigInt(nonce).toString(),
        gas: gas.toString(),
        maxFeePerGas: (baseFee * 2n + priority).toString(),
        maxPriorityFeePerGas: priority.toString(),
        l1FeeUpperBound: l1.toString(),
        usdcToken: token,
      };
    },

    async inspect(address, signed) {
      if (!/^0x[0-9a-fA-F]+$/.test(signed) || signed.length > 2000) throw NOT_SEND();
      let tx: EvmTransaction;
      try {
        tx = EvmTransaction.from(signed);
      } catch {
        throw NOT_SEND();
      }
      if (!tx.isSigned() || !tx.from || tx.from.toLowerCase() !== address.toLowerCase()) throw NOT_SEND();
      if (tx.type !== 2 || tx.chainId !== BigInt(config.baseChainId) || !tx.to) throw NOT_SEND();
      if (tx.data === '0x') {
        if (tx.to.toLowerCase() === address.toLowerCase()) throw NOT_SEND();
        return { kind: 'send', hash: tx.hash!, coin: 'ETH', units: tx.value, to: getAddress(tx.to) };
      }
      if (tx.to.toLowerCase() !== token.toLowerCase() || tx.value !== 0n) throw NOT_SEND();
      let parsed;
      try {
        parsed = ERC20.parseTransaction({ data: tx.data });
      } catch {
        throw NOT_SEND();
      }
      if (!parsed || parsed.name !== 'transfer') throw NOT_SEND();
      const to = getAddress(String(parsed.args[0]));
      if (to.toLowerCase() === address.toLowerCase()) throw NOT_SEND();
      return { kind: 'send', hash: tx.hash!, coin: 'USDC', units: BigInt(parsed.args[1]), to };
    },

    async submit(signed) {
      const hash = EvmTransaction.from(signed).hash!;
      try {
        await rpc<string>('eth_sendRawTransaction', [signed]);
        return { hash, status: 'SUBMITTED' };
      } catch (error) {
        if (error instanceof OwnWalletError) {
          // "already known": this same send went before (a retry); it is on its way.
          if (/already known/i.test(error.message)) return { hash, status: 'SUBMITTED' };
          return { hash, status: 'FAILED', error: error.message };
        }
        return { hash, status: 'SUBMITTED' };
      }
    },

    async status(hash) {
      const r = await rpc<{ status?: string } | null>('eth_getTransactionReceipt', [hash]);
      if (!r) return 'PENDING';
      return r.status === '0x1' ? 'SUCCESS' : 'FAILED';
    },
  };
}

export function chainClients(config: OwnWalletConfig, fetchImpl: Fetch = fetch): Record<ChainName, ChainClient> {
  return { stellar: stellarClient(config, fetchImpl), solana: solanaClient(config, fetchImpl), base: baseClient(config, fetchImpl) };
}
