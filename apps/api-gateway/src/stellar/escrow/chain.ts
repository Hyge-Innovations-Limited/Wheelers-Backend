import { createHash } from 'node:crypto';
import { Account, Address, Asset, authorizeEntry, Contract, Keypair, nativeToScVal, Operation, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import type { ContractState, EscrowCall } from './decide';

/**
 * The trip escrow contract on Stellar TESTNET, over Stellar RPC. The calls are made by hand: the SDK here reads only the
 * older network's answers, and only these few are needed. Every transaction's source is Wheelers' escrow operator;
 * a rider, driver or admin signs only their own yes, to that exact call.
 *
 * Who pays the fee: with a relayer set (the paymaster, grant deliverable 3), what is built and signed here is handed to
 * the OpenZeppelin Relayer, which wraps it in a fee bump and pays from its own account; our hash (the inner one) is
 * still known before anything is sent, and the network finds the transaction by it. Without one, the operator pays.
 */

export interface RelayerConfig { url: string; apiKey: string; id: string }
export interface EscrowChainConfig { rpcUrl: string; contractId: string; usdcIssuer: string; networkPassphrase: string; relayer?: RelayerConfig | null }
export interface ChainTrip { state: ContractState; amount: bigint; commission: bigint; cancelFeeBps: number; lockedAt: Date; expiresAt: Date }
export interface ChainEvent { id: string; name: string; tripKey: string; ledger: number; txHash: string; at: Date; data: Record<string, unknown> }
/** A trip as the split contract has it: who really drives it, and the shares it was locked with (null: nobody). */
export interface ChainSplit { driver: string; fleet: string | null; fleetBps: number; agent: string | null; agentBps: number }
/** Another of our contracts a call is for (the split contract, the reputation contract), and how it names its refusals. */
export interface ChainTarget { contractId: string; errors: Record<number, string> }
/** `kind`: the call's name, or trustline, usdc, host. `contractId`: the contract called. `account`: whose action it is. `feeStroops`: the most it may cost. */
export interface Prepared { hash: string; envelope: string; kind?: string; contractId?: string; account?: string | null; feeStroops?: number }
/** Our own rules, asked before anything is sent: a reason refuses it. */
export type SendGuard = (prepared: Prepared) => Promise<string | null>;
/**
 * The most the relayer may pay to wrap a transaction: twice the fee already in it, and 0.02 XLM. The relayer asks for
 * about one and a half times the inner fee (seen on Testnet, 3 Dec 2026: 1,651,406 for an inner 1,100,604) and, given
 * less, takes the request and then drops it without a word to us. Only what the network charges is paid.
 */
export const feeBumpMax = (innerFeeStroops: number) => innerFeeStroops * 2 + 200_000;

/** The contract (or the network, on a dry run) said no: trying the same again will not help. */
export class EscrowRefused extends Error {
  constructor(message: string, readonly code: number | null) { super(message); }
}

const STATES: ContractState[] = ['Locked', 'Arrived', 'Started', 'Released', 'Cancelled', 'Frozen', 'Resolved'];
export const ESCROW_ERRORS: Record<number, string> = {
  1: 'already locked', 2: 'no such trip', 3: 'bad amount', 4: 'bad rules', 5: 'not in that state', 6: 'its time is up', 7: 'its time is not up', 8: 'paused',
  9: 'someone cannot receive USDC', 10: 'two parties are the same',
};

/** What the rating contract says when it refuses. */
export const REPUTATION_ERRORS: Record<number, string> = { 1: 'no such trip', 2: 'its fare was not released', 3: 'stars are 1 to 5', 4: 'already rated' };
/** A driver as the rating contract has them. */
export interface ChainStats { trips: number; ratings: number; stars: number }

/** What the split contract says when it refuses. A call through it can also be refused by the escrow beneath it. */
export const SPLIT_ERRORS: Record<number, string> = {
  1: 'already locked', 2: 'no such trip', 3: 'the shares do not add up', 4: 'not in that state', 5: 'someone cannot receive USDC', 6: 'two parties are the same', 7: 'bad amount',
};

export interface EscrowChain {
  trip(tripKey: string): Promise<ChainTrip | null>;
  /** The same trip in the split contract. Null: not locked through it. */
  splitTrip(splitContractId: string, tripKey: string): Promise<ChainSplit | null>;
  /** A read-only call on any of our contracts (a dry run, nothing sent): what it returns, as plain values. */
  read(contractId: string, fn: string, args?: xdr.ScVal[]): Promise<unknown>;
  /** A driver's record in the rating contract (all zeros: nobody has recorded them). */
  driverStats(reputationContractId: string, driverKey: string): Promise<ChainStats>;
  /** Built, dry-run and signed, not sent: its hash is known first. Throws EscrowRefused. `target`: another of our contracts; the escrow when left out. */
  prepare(call: EscrowCall | string, args: xdr.ScVal[], signers: Keypair[], target?: ChainTarget): Promise<Prepared>;
  /** The USDC line, opened by `who`, paid by the operator. */
  prepareTrust(who: Keypair): Promise<Prepared>;
  prepareUsdc(from: Keypair, to: string, units: bigint): Promise<Prepared>;
  /** Uploading and creating the contract (the deploy script): signed by the operator alone; what it will return. */
  prepareHost(operation: xdr.Operation): Promise<Prepared & { returns: string | null }>;
  send(prepared: Prepared): Promise<void>;
  /** null: the network has never seen it. */
  result(hash: string): Promise<{ ok: boolean; ledger: number | null; feeStroops: bigint | null } | null>;
  /** Units of USDC; null: the account has no line for it. */
  usdc(publicKey: string): Promise<bigint | null>;
  contractUsdc(): Promise<bigint>;
  exists(publicKey: string): Promise<boolean>;
  /** An account as the network has it. `reserves`: how many it needs (two for itself, one for each line); `sponsored`: how many of them someone else carries. Null: no such account. */
  account(publicKey: string): Promise<{ xlm: bigint; reserves: number; sponsored: number } | null>;
  /** A new account holding 0 XLM, with its USDC line: the operator carries its reserves. Signed by the operator and `who`. */
  prepareOpen(who: Keypair): Promise<Prepared>;
  /**
   * An account that exists already: the operator takes over its reserves (`takeReserves`), its USDC line is opened if it
   * has none (the operator carrying that too), and all its XLM goes to the operator, so it holds 0. One transaction.
   */
  prepareTakeOver(who: Keypair, state: { xlm: bigint; hasLine: boolean; takeReserves: boolean }): Promise<Prepared>;
  /** Who pays the fees: the relayer's account, or the operator's. Null: the relayer did not say. */
  payer(): Promise<string | null>;
  /** An account's XLM, in stroops; null: no such account. */
  xlm(publicKey: string): Promise<bigint | null>;
  /** `contractId`: another of our contracts; the escrow when left out. */
  events(after: string | null, contractId?: string): Promise<ChainEvent[]>;
}

export const tripArg = (tripKey: string) => xdr.ScVal.scvBytes(Buffer.from(tripKey, 'hex'));
export const addressArg = (publicKey: string) => new Address(publicKey).toScVal();
export const unitsArg = (units: bigint) => nativeToScVal(units, { type: 'i128' });

/** An event's value as plain JSON: big numbers as text, bytes as hex (a Buffer turns itself into a list of numbers before JSON.stringify can be told otherwise, so this is done by hand). */
const plainValue = (v: unknown): unknown =>
  typeof v === 'bigint' ? v.toString()
    : v instanceof Uint8Array ? Buffer.from(v).toString('hex')
      : Array.isArray(v) ? v.map(plainValue)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, plainValue(x)]))
          : v;
const plain = (value: unknown): Record<string, unknown> => {
  const out = plainValue(value);
  return out && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>) : {};
};

/** The most one transaction may cost (a first use that renews the contract's storage costs more than a trip ever does). */
const MAX_FEE_STROOPS = 300_000_000;

export function createEscrowChain(config: EscrowChainConfig, operator: () => Promise<Keypair>, fetcher: typeof fetch = fetch, guard?: SendGuard): EscrowChain {
  const relayer = config.relayer ?? null;
  const relayerBase = relayer ? `${relayer.url}/api/v1/relayers/${encodeURIComponent(relayer.id)}` : '';
  let relayerAddress: string | null = null;
  const contract = new Contract(config.contractId);
  const usdc = new Asset('USDC', config.usdcIssuer);

  async function rpc<T>(method: string, params?: unknown): Promise<T> {
    const response = await fetcher(config.rpcUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Stellar RPC ${method}: HTTP ${response.status}`);
    const body = (await response.json()) as { result?: T; error?: { message?: string } };
    if (body.error) throw new Error(`Stellar RPC ${method}: ${body.error.message ?? 'error'}`);
    return body.result as T;
  }
  const entry = async (key: xdr.LedgerKey): Promise<xdr.LedgerEntryData | null> => {
    const r = await rpc<{ entries?: Array<{ xdr: string }> }>('getLedgerEntries', { keys: [key.toXDR('base64')] });
    const found = r.entries?.[0]?.xdr;
    return found ? xdr.LedgerEntryData.fromXDR(found, 'base64') : null;
  };
  const accountEntry = (publicKey: string) => entry(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(publicKey).xdrAccountId() })));

  async function build(operation: xdr.Operation, fee: number, sorobanData?: string) {
    const source = (await operator()).publicKey();
    const account = await accountEntry(source);
    if (!account) throw new Error('The escrow operator account is not open yet');
    const builder = new TransactionBuilder(new Account(source, account.account().seqNum().toString()), { fee: String(fee), networkPassphrase: config.networkPassphrase })
      .addOperation(operation).setTimeout(60);
    if (sorobanData) builder.setSorobanData(sorobanData);
    return builder.build();
  }
  /** Several classic operations in one transaction, the operator its source. */
  async function buildMany(operations: xdr.Operation[]) {
    const source = (await operator()).publicKey();
    const account = await accountEntry(source);
    if (!account) throw new Error('The escrow operator account is not open yet');
    const builder = new TransactionBuilder(new Account(source, account.account().seqNum().toString()), { fee: '250', networkPassphrase: config.networkPassphrase });
    for (const operation of operations) builder.addOperation(operation);
    return builder.setTimeout(60).build();
  }
  type Simulated = { error?: string; transactionData?: string; minResourceFee?: string; latestLedger: number; results?: Array<{ auth?: string[]; xdr: string }> };
  const simulate = async (operation: xdr.Operation, errors: Record<number, string> = ESCROW_ERRORS): Promise<Simulated> => {
    const sim = await rpc<Simulated>('simulateTransaction', { transaction: (await build(operation, 100)).toXDR() });
    if (sim.error) {
      const code = /Error\(Contract, #(\d+)\)/.exec(sim.error);
      const number = code ? Number(code[1]) : null;
      throw new EscrowRefused(number !== null ? errors[number] ?? `contract error ${number}` : sim.error.split('\n')[0]!.slice(0, 200), number);
    }
    return sim;
  };

  return {
    async trip(tripKey) {
      const sim = await simulate(contract.call('trip', tripArg(tripKey)));
      const t = scValToNative(xdr.ScVal.fromXDR(sim.results![0]!.xdr, 'base64')) as { state: number; amount: bigint; commission: bigint; cancel_fee_bps: number; locked_at: bigint; expires_at: bigint } | null | undefined;
      if (!t) return null;
      return { state: STATES[t.state]!, amount: t.amount, commission: t.commission, cancelFeeBps: t.cancel_fee_bps, lockedAt: new Date(Number(t.locked_at) * 1000), expiresAt: new Date(Number(t.expires_at) * 1000) };
    },

    async splitTrip(splitContractId, tripKey) {
      const sim = await simulate(new Contract(splitContractId).call('trip', tripArg(tripKey)), SPLIT_ERRORS);
      const t = scValToNative(xdr.ScVal.fromXDR(sim.results![0]!.xdr, 'base64')) as { driver: string; split: { fleet: string | null; fleet_bps: number; agent: string | null; agent_bps: number } } | null | undefined;
      if (!t) return null;
      return { driver: t.driver, fleet: t.split.fleet ?? null, fleetBps: Number(t.split.fleet_bps), agent: t.split.agent ?? null, agentBps: Number(t.split.agent_bps) };
    },

    async read(contractId, fn, args = []) {
      const sim = await simulate(new Contract(contractId).call(fn, ...args), {});
      const out = sim.results?.[0]?.xdr;
      return out ? (scValToNative(xdr.ScVal.fromXDR(out, 'base64')) as unknown) : null;
    },

    async driverStats(reputationContractId, driverKey) {
      const sim = await simulate(new Contract(reputationContractId).call('driver', addressArg(driverKey)), REPUTATION_ERRORS);
      const t = scValToNative(xdr.ScVal.fromXDR(sim.results![0]!.xdr, 'base64')) as { trips: number; ratings: number; stars: number };
      return { trips: Number(t.trips), ratings: Number(t.ratings), stars: Number(t.stars) };
    },

    async prepare(call, args, signers, target) {
      const plainCall = (target ? new Contract(target.contractId) : contract).call(call, ...args);
      // A call through another contract can be refused by either: its own names for its own numbers would mislead.
      const errors = target ? Object.fromEntries(Object.keys({ ...ESCROW_ERRORS, ...target.errors }).map((n) => [n, `refused by the contracts (error ${n})`])) : ESCROW_ERRORS;
      const first = await simulate(plainCall, errors);
      const auth: xdr.SorobanAuthorizationEntry[] = [];
      for (const raw of first.results?.[0]?.auth ?? []) {
        const e = xdr.SorobanAuthorizationEntry.fromXDR(raw, 'base64');
        if (e.credentials().switch().name === 'sorobanCredentialsSourceAccount') { auth.push(e); continue; }
        const who = Address.fromScAddress(e.credentials().address().address()).toString();
        const signer = signers.find((k) => k.publicKey() === who);
        // Never sign for anyone this call was not given: a changed contract asking for more is refused here.
        if (!signer) throw new EscrowRefused(`${call} asks for a signature that was not expected`, null);
        auth.push(await authorizeEntry(e, signer, first.latestLedger + 24, config.networkPassphrase));
      }
      const operation = Operation.invokeHostFunction({ func: plainCall.body().invokeHostFunctionOp().hostFunction(), auth });
      const sim = await simulate(operation, errors);
      const fee = 1_000 + Number(sim.minResourceFee ?? 0);
      if (!(fee > 0) || fee > MAX_FEE_STROOPS) throw new EscrowRefused(`the fee is too high (${fee} stroops)`, null);
      const tx = await build(operation, fee, sim.transactionData);
      tx.sign(await operator());
      // Whose action: the last signer given (a rider or a driver; with the admin, the driver after them).
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: call, contractId: target?.contractId ?? config.contractId, account: signers.at(-1)?.publicKey() ?? null, feeStroops: fee };
    },

    async prepareTrust(who) {
      const tx = await build(Operation.changeTrust({ asset: usdc, source: who.publicKey() }), 1_000);
      tx.sign(await operator(), who);
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: 'trustline', account: who.publicKey(), feeStroops: 1_000 };
    },

    async prepareUsdc(from, to, units) {
      const amount = `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, '0')}`;
      const tx = await build(Operation.payment({ asset: usdc, destination: to, amount, source: from.publicKey() }), 1_000);
      const op = await operator();
      if (from.publicKey() === op.publicKey()) tx.sign(op); else tx.sign(op, from);
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: 'usdc', account: from.publicKey(), feeStroops: 1_000 };
    },

    async prepareHost(operation) {
      const sim = await simulate(operation);
      const raw = operation.body().invokeHostFunctionOp();
      const auth = (sim.results?.[0]?.auth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64'));
      if (auth.some((a) => a.credentials().switch().name !== 'sorobanCredentialsSourceAccount')) throw new EscrowRefused('a signature that was not expected', null);
      const fee = 1_000 + Number(sim.minResourceFee ?? 0);
      const tx = await build(Operation.invokeHostFunction({ func: raw.hostFunction(), auth }), fee, sim.transactionData);
      tx.sign(await operator());
      const value = sim.results?.[0]?.xdr ? (scValToNative(xdr.ScVal.fromXDR(sim.results[0].xdr, 'base64')) as unknown) : null;
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: 'host', account: null, feeStroops: fee, returns: typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('hex') : null };
    },

    async send(prepared) {
      const refused = guard ? await guard(prepared) : null;
      if (refused) throw new Error(`Not sent, by our own rules: ${refused}`);
      if (relayer) {
        // Signed already, by the operator and whoever else it needed: the relayer only wraps it and pays.
        const response = await fetcher(`${relayerBase}/transactions`, {
          method: 'POST', headers: { authorization: `Bearer ${relayer.apiKey}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ network: 'testnet', transaction_xdr: prepared.envelope, fee_bump: true, max_fee: feeBumpMax(Number(TransactionBuilder.fromXDR(prepared.envelope, config.networkPassphrase).fee)) }),
        });
        const body = (await response.json().catch(() => null)) as { success?: boolean; error?: unknown } | null;
        if (!response.ok || !body?.success) throw new Error(`The relayer would not take it: HTTP ${response.status}${body?.error ? ` ${String(body.error).slice(0, 160)}` : ''}`);
        return;
      }
      const r = await rpc<{ status: string; errorResultXdr?: string }>('sendTransaction', { transaction: prepared.envelope });
      if (r.status === 'PENDING' || r.status === 'DUPLICATE') return;
      throw new Error(`Stellar would not take it: ${r.status}`);
    },

    async result(hash) {
      const r = await rpc<{ status: string; ledger?: number; resultXdr?: string }>('getTransaction', { hash });
      if (r.status === 'NOT_FOUND') return null;
      let feeStroops: bigint | null = null;
      try { feeStroops = r.resultXdr ? BigInt(xdr.TransactionResult.fromXDR(r.resultXdr, 'base64').feeCharged().toString()) : null; } catch { /* a newer result shape: the fee is only a note */ }
      return { ok: r.status === 'SUCCESS', ledger: r.ledger ?? null, feeStroops };
    },

    async usdc(publicKey) {
      const line = await entry(xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(publicKey).xdrAccountId(), asset: usdc.toTrustLineXDRObject() })));
      return line ? BigInt(line.trustLine().balance().toString()) : null;
    },

    async contractUsdc() {
      const sac = new Contract(usdc.contractId(config.networkPassphrase));
      const sim = await simulate(sac.call('balance', new Address(config.contractId).toScVal()));
      return BigInt(scValToNative(xdr.ScVal.fromXDR(sim.results![0]!.xdr, 'base64')) as bigint);
    },

    exists: async (publicKey) => (await accountEntry(publicKey)) !== null,

    async account(publicKey) {
      const found = await accountEntry(publicKey);
      if (!found) return null;
      const a = found.account();
      let sponsored = 0;
      const ext = a.ext();
      if (ext.switch() === 1) { const more = ext.v1().ext(); if (more.switch() === 2) sponsored = more.v2().numSponsored(); }
      return { xlm: BigInt(a.balance().toString()), reserves: 2 + a.numSubEntries(), sponsored };
    },

    async prepareOpen(who) {
      const tx = await buildMany([
        Operation.beginSponsoringFutureReserves({ sponsoredId: who.publicKey() }),
        Operation.createAccount({ destination: who.publicKey(), startingBalance: '0' }),
        Operation.changeTrust({ asset: usdc, source: who.publicKey() }),
        Operation.endSponsoringFutureReserves({ source: who.publicKey() }),
      ]);
      tx.sign(await operator(), who);
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: 'open-account', account: who.publicKey(), feeStroops: Number(tx.fee) };
    },

    async prepareTakeOver(who, state) {
      const key = who.publicKey();
      const operations: xdr.Operation[] = [];
      if (state.takeReserves || !state.hasLine) {
        operations.push(Operation.beginSponsoringFutureReserves({ sponsoredId: key }));
        // An entry nobody sponsors is handed over by its owner; inside these two it goes to the operator.
        if (state.takeReserves) operations.push(Operation.revokeAccountSponsorship({ account: key, source: key }));
        if (state.takeReserves && state.hasLine) operations.push(Operation.revokeTrustlineSponsorship({ account: key, asset: usdc, source: key }));
        if (!state.hasLine) operations.push(Operation.changeTrust({ asset: usdc, source: key }));
        operations.push(Operation.endSponsoringFutureReserves({ source: key }));
      }
      // With nothing left to keep in reserve, all of it can go: the fee is not this account's.
      if (state.xlm > 0n) operations.push(Operation.payment({ asset: Asset.native(), destination: (await operator()).publicKey(), amount: `${state.xlm / 10_000_000n}.${(state.xlm % 10_000_000n).toString().padStart(7, '0')}`, source: key }));
      if (!operations.length) throw new Error('Nothing to take over');
      const tx = await buildMany(operations);
      tx.sign(await operator(), who);
      return { hash: tx.hash().toString('hex'), envelope: tx.toXDR(), kind: 'take-over', account: key, feeStroops: Number(tx.fee) };
    },

    async payer() {
      if (!relayer) return (await operator()).publicKey();
      if (!relayerAddress) {
        const response = await fetcher(relayerBase, { headers: { authorization: `Bearer ${relayer.apiKey}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
        const body = response?.ok ? ((await response.json().catch(() => null)) as { data?: { address?: string } } | null) : null;
        relayerAddress = typeof body?.data?.address === 'string' ? body.data.address : null;
      }
      return relayerAddress;
    },

    async xlm(publicKey) {
      const account = await accountEntry(publicKey);
      return account ? BigInt(account.account().balance().toString()) : null;
    },

    async events(after, contractId = config.contractId) {
      const out: ChainEvent[] = [];
      const health = await rpc<{ latestLedger: number; oldestLedger: number }>('getHealth');
      // From just after the last one kept; the first time (or after a long stop), all the network still has.
      const ledgerOf = (id: string) => Number(BigInt(id.split('-')[0]!) >> 32n);
      let startLedger: number | undefined = Math.max(health.oldestLedger + 10, after ? ledgerOf(after) : 0);
      let cursor: string | undefined;
      if (after && ledgerOf(after) > health.oldestLedger + 10) { cursor = after; startLedger = undefined; }
      if (startLedger !== undefined && startLedger > health.latestLedger) return out;
      for (let page = 0; page < 40; page += 1) {
        const r: { events: Array<{ id: string; ledger: number; ledgerClosedAt: string; txHash: string; topic: string[]; value: string }>; cursor?: string; latestLedger: number } = await rpc('getEvents', {
          ...(cursor ? {} : { startLedger }), filters: [{ type: 'contract', contractIds: [contractId] }], pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
        });
        for (const e of r.events) {
          const [name, about] = e.topic.map((t) => scValToNative(xdr.ScVal.fromXDR(t, 'base64')) as unknown);
          if (typeof name !== 'string') continue;
          const data = plain(scValToNative(xdr.ScVal.fromXDR(e.value, 'base64')));
          // About a trip (the escrow's and the split contract's), or about a driver with the trip inside (the rating contract's).
          const tripKey = about instanceof Uint8Array ? Buffer.from(about).toString('hex') : typeof about === 'string' && typeof data.trip === 'string' ? data.trip : null;
          if (!tripKey) continue;
          out.push({ id: e.id, name, tripKey, ledger: e.ledger, txHash: e.txHash, at: new Date(e.ledgerClosedAt), data: typeof about === 'string' ? { driver: about, ...data } : data });
        }
        if (!r.cursor || r.cursor === cursor) break;
        cursor = r.cursor;
        if (ledgerOf(cursor) >= r.latestLedger) break;
      }
      return out;
    },
  };
}

export const wasmHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
