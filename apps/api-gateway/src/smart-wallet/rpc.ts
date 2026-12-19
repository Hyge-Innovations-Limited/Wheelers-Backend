/**
 * Soroban RPC over plain JSON-RPC. The gateway's @stellar/stellar-sdk (15)
 * cannot read protocol 30 ledger headers (both networks, Dec 2026), but
 * transactions and auth entries are unchanged XDR, so we send and receive
 * base64 XDR ourselves, as stellar/escrow/chain.ts does.
 */

export interface Simulated {
  latestLedger: number;
  minResourceFee?: string;
  transactionData?: string;
  results?: Array<{ auth?: string[]; xdr?: string }>;
  error?: string;
}

export interface SentTx {
  status: 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'ERROR';
  hash: string;
  errorResultXdr?: string;
}

export interface TxStatus {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  /** Base64 TransactionResult; its feeCharged is what the relayer paid. */
  resultXdr?: string;
}

/** One contract event as getEvents gives it: topics and value are base64 ScVal XDR. */
export interface RpcEvent {
  id: string;
  ledger: number;
  contractId: string;
  txHash: string;
  topic: string[];
  value: string;
  inSuccessfulContractCall?: boolean;
}

export interface EventsQuery {
  /** First ledger (ignored when cursor is given). */
  startLedger?: number;
  /** Up to, not including, this ledger (ignored when cursor is given). */
  endLedger?: number;
  cursor?: string;
  /** At most 5 filters, each with at most 5 topic patterns (base64 ScVal or "*"). */
  filters: Array<{ contractIds: string[]; topics: string[][] }>;
  limit: number;
}

export interface SorobanRpc {
  simulate(txXdr: string, enforceAuth?: boolean): Promise<Simulated>;
  send(txXdr: string): Promise<SentTx>;
  status(hash: string): Promise<TxStatus>;
  latestLedger(): Promise<number>;
  events(query: EventsQuery): Promise<{ events: RpcEvent[]; cursor?: string; oldestLedger?: number }>;
}

export class RpcError extends Error {}

export function createSorobanRpc(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): SorobanRpc {
  let id = 0;
  async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: controller.signal,
      });
      if (!res.ok) throw new RpcError(`${method}: HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: { message?: string } };
      if (body.error) throw new RpcError(`${method}: ${body.error.message ?? 'error'}`);
      return body.result as T;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    simulate: (transaction, enforceAuth = false) =>
      call<Simulated>('simulateTransaction', enforceAuth ? { transaction, authMode: 'enforce' } : { transaction }),
    send: (transaction) => call<SentTx>('sendTransaction', { transaction }),
    status: (hash) => call<TxStatus>('getTransaction', { hash }),
    latestLedger: async () => (await call<{ sequence: number }>('getLatestLedger', {})).sequence,
    events: (q) =>
      call('getEvents', {
        // A cursor carries its own place: the node refuses a ledger range beside it.
        ...(q.cursor ? {} : { startLedger: q.startLedger, ...(q.endLedger ? { endLedger: q.endLedger } : {}) }),
        filters: q.filters.map((f) => ({ type: 'contract', contractIds: f.contractIds, topics: f.topics })),
        pagination: { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) },
      }),
  };
}
