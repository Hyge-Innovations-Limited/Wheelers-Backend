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

export interface SorobanRpc {
  simulate(txXdr: string, enforceAuth?: boolean): Promise<Simulated>;
  send(txXdr: string): Promise<SentTx>;
  status(hash: string): Promise<TxStatus>;
  latestLedger(): Promise<number>;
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
  };
}
