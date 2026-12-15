import { Asset, Horizon, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { coinOf, type CoinCode } from './config';

/**
 * What the wallet needs from Stellar's public network, narrow so tests hand
 * it a fake. Read calls only, except submit.
 */

export interface ChainBalance {
  coin: CoinCode;
  amount: number;
  /** Promised to open offers; not spendable. */
  sellingLiabilities: number;
}

export interface ChainAccount {
  sequence: string;
  subentries: number;
  balances: ChainBalance[];
  /** Coins this account has a trustline for (XLM always). */
  trusts: CoinCode[];
}

export interface ChainPayment {
  /** Horizon's operation id. */
  id: string;
  pagingToken: string;
  txHash: string;
  from: string;
  to: string;
  /** Null for a coin that is not ours. */
  coin: CoinCode | null;
  amount: string;
  memo: string | null;
  at: string;
  ledger: number | null;
}

export interface ChainPath {
  destinationAmount: string;
  path: Asset[];
}

export interface MainnetNetwork {
  account(publicKey: string): Promise<ChainAccount | null>;
  submit(tx: Transaction | FeeBumpTransaction): Promise<{ hash: string; ledger: number | null }>;
  transaction(hash: string): Promise<{ ledger: number | null; successful: boolean } | null>;
  /** What a path payment in that transaction delivered (its first operation), when Horizon says. */
  delivered(hash: string): Promise<string | null>;
  /** Payments into or out of the account after `cursor`, oldest first. */
  payments(publicKey: string, cursor: string | null, limit: number): Promise<ChainPayment[]>;
  /** Best routes for selling exactly `amount` of `from` for `to`, best first. */
  strictSendPaths(from: Asset, amount: string, to: Asset): Promise<ChainPath[]>;
}

export class MainnetSubmitError extends Error {
  constructor(message: string, readonly codes: string[], readonly timedOut: boolean) {
    super(message);
  }
}

const is404 = (error: unknown) => (error as { response?: { status?: number } })?.response?.status === 404;

function assetOf(record: { asset_type?: string; asset_code?: string; asset_issuer?: string }): Asset {
  return record.asset_type === 'native' ? Asset.native() : new Asset(record.asset_code ?? '', record.asset_issuer ?? '');
}

export function createMainnetHorizon(horizonUrl: string): MainnetNetwork {
  const server = new Horizon.Server(horizonUrl);
  return {
    async account(publicKey) {
      try {
        const account = await server.loadAccount(publicKey);
        const balances: ChainBalance[] = [];
        const trusts: CoinCode[] = [];
        for (const b of account.balances as Array<{ asset_type: string; asset_code?: string; asset_issuer?: string; balance: string; selling_liabilities?: string }>) {
          const coin = coinOf(b.asset_type, b.asset_code, b.asset_issuer);
          if (!coin) continue;
          trusts.push(coin);
          balances.push({ coin, amount: Number(b.balance), sellingLiabilities: Number(b.selling_liabilities ?? 0) });
        }
        return { sequence: account.sequenceNumber(), subentries: Number(account.subentry_count ?? 0), balances, trusts };
      } catch (error) {
        if (is404(error)) return null;
        throw error;
      }
    },

    async submit(tx) {
      try {
        const result = await server.submitTransaction(tx);
        return { hash: result.hash, ledger: typeof result.ledger === 'number' ? result.ledger : null };
      } catch (error) {
        const data = (error as { response?: { status?: number; data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } }).response;
        // Only Stellar's own answer (its result codes) says it was refused. No answer, a 5xx, a 429 or a proxy's error
        // page says nothing about whether it landed: unknown, looked up afterwards, never treated as "nothing moved".
        const txCode = data?.data?.extras?.result_codes?.transaction;
        if (!data || !txCode) throw new MainnetSubmitError(error instanceof Error ? error.message : `Network error ${data?.status ?? ''}`.trim(), ['timeout'], true);
        const codes = [txCode, ...(data.data?.extras?.result_codes?.operations ?? [])].filter((c): c is string => Boolean(c));
        throw new MainnetSubmitError(`Stellar refused: ${codes.join(', ')}`, codes, false);
      }
    },

    async transaction(hash) {
      try {
        const tx = await server.transactions().transaction(hash).call();
        return { ledger: typeof tx.ledger_attr === 'number' ? tx.ledger_attr : null, successful: tx.successful };
      } catch (error) {
        if (is404(error)) return null;
        throw error;
      }
    },

    async delivered(hash) {
      try {
        const ops = await server.operations().forTransaction(hash).limit(5).call();
        const first = ops.records[0] as { amount?: string } | undefined;
        return first?.amount ?? null;
      } catch (error) {
        if (is404(error)) return null;
        throw error;
      }
    },

    async payments(publicKey, cursor, limit) {
      let call = server.payments().forAccount(publicKey).order('asc').limit(limit).join('transactions');
      if (cursor) call = call.cursor(cursor);
      let page;
      try {
        page = await call.call();
      } catch (error) {
        if (is404(error)) return [];
        throw error;
      }
      const out: ChainPayment[] = [];
      for (const r of page.records as unknown as Array<Record<string, unknown>>) {
        const tx = r['transaction'] as { memo?: string; memo_type?: string; ledger_attr?: number } | undefined;
        const base = {
          id: String(r['id']),
          pagingToken: String(r['paging_token']),
          txHash: String(r['transaction_hash']),
          memo: tx?.memo_type && tx.memo_type !== 'none' ? String(tx.memo ?? '') : null,
          at: String(r['created_at']),
          ledger: typeof tx?.ledger_attr === 'number' ? tx.ledger_attr : null,
        };
        if (r['transaction_successful'] === false) continue;
        if (r['type'] === 'create_account') {
          out.push({ ...base, from: String(r['funder']), to: String(r['account']), coin: 'XLM', amount: String(r['starting_balance']) });
        } else if (r['type'] === 'payment' || r['type'] === 'path_payment_strict_send' || r['type'] === 'path_payment_strict_receive') {
          const coin = coinOf(r['asset_type'] as string, r['asset_code'] as string | undefined, r['asset_issuer'] as string | undefined);
          out.push({ ...base, from: String(r['from']), to: String(r['to']), coin, amount: String(r['amount']) });
        } else {
          // account_merge and the rest: kept only so the cursor moves past them.
          out.push({ ...base, from: '', to: '', coin: null, amount: '0' });
        }
      }
      return out;
    },

    async strictSendPaths(from, amount, to) {
      const result = await server.strictSendPaths(from, amount, [to]).call();
      return (result.records as unknown as Array<{ destination_amount: string; path: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }> }>)
        .map((r) => ({ destinationAmount: r.destination_amount, path: r.path.map(assetOf) }))
        .sort((a, b) => Number(b.destinationAmount) - Number(a.destinationAmount));
    },
  };
}
