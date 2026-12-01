import type { IncomingMessage, ServerResponse } from 'http';
import { escrowClient, stellarClient } from '@wheleers/db';
import { clientIp, recordAdminActivity } from '../admin/activity';
import { explorerAccount, explorerTx } from './config';
import { usdcText, type EscrowService } from './escrow/service';
import { authenticateHttpUser } from '../http/authenticate';
import { verifyAdminAuth } from '../http/admin-auth.route';
import { readJsonBody, sendJson } from '../http/utils';
import { isRecord } from '../utils/object';
import { RESERVE_XLM, StellarUserError, type StellarService } from './service';

/**
 * Stellar Testnet, over HTTP. Public addresses only, ever.
 *
 *   GET  /stellar/me         the signed-in person's testnet account, balance and recent transfers
 *   POST /stellar/withdraw   { destination, amountXlm }  send testnet XLM out
 *   GET  /admin/stellar      every transfer, with explorer links, and the operations account
 *   GET  /admin/stellar/escrow?status        the trip escrow: its fares, what it holds, its testers
 *   GET  /admin/stellar/escrow/evidence      the same as one file: every fare, transaction, event and the summary
 *   POST /admin/stellar/escrow/:id/resolve   owners: a frozen fare, { outcome: REFUND_RIDER | PAY_DRIVER, reason }
 */

export interface StellarRouteDeps {
  jwtSecret: string;
  adminApiKey: string;
  stellar: StellarService | null;
  escrow?: EscrowService | null;
}

async function handleMe(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps): Promise<void> {
  const user = await authenticateHttpUser(req, deps.jwtSecret);
  const stellar = deps.stellar;
  if (!stellar) return sendJson(res, 200, { enabled: false });
  // Everyone has one by default; someone the background pass has not reached yet gets theirs now.
  const account = await stellarClient.accountForUser(user.id) ?? await stellar.ensureUserAccount(user.id);
  const [balanceXlm, transfers, rate] = await Promise.all([
    account?.openedAt ? stellar.balanceOf(account.publicKey) : Promise.resolve(null),
    // In and out of this address, looked up by the address itself.
    account ? stellarClient.listForAccount(account.publicKey, 15) : Promise.resolve([]),
    stellar.rates.current().catch(() => null),
  ]);
  sendJson(res, 200, {
    enabled: true,
    network: 'testnet',
    // The live naira value of 1 XLM, shown as an equivalent only; null when no price could be had.
    rate: rate ? { ngnPerXlm: rate.ngnPerXlm, source: rate.source, at: rate.at } : null,
    reserveXlm: RESERVE_XLM,
    account: account
      ? {
          publicKey: account.publicKey,
          opened: Boolean(account.openedAt),
          balanceXlm: balanceXlm === null ? null : String(balanceXlm),
          balanceNgnEquivalent: balanceXlm === null || !rate ? null : Math.round(balanceXlm * rate.ngnPerXlm),
          explorerUrl: stellar.accountUrl(account.publicKey),
        }
      : null,
    transfers: transfers.map((t) => ({ ...stellar.describe(t), direction: t.toPublicKey === account?.publicKey ? 'in' : 'out' })),
  });
}

async function handleWithdraw(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps): Promise<void> {
  const user = await authenticateHttpUser(req, deps.jwtSecret);
  if (!deps.stellar) return sendJson(res, 404, { error: 'Stellar is not switched on.', code: 'STELLAR_OFF' });
  const body = await readJsonBody(req).catch(() => null);
  const destination = isRecord(body) && typeof body.destination === 'string' ? body.destination : '';
  const amountXlm = isRecord(body) ? Number(body.amountXlm) : NaN;
  const transfer = await deps.stellar.requestWithdrawal({ userId: user.id, destination, amountXlm });
  sendJson(res, 202, { transfer: deps.stellar.describe(transfer) });
}

async function handleAdmin(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps, url: URL): Promise<void> {
  if (!(await verifyAdminAuth(req, deps))) return sendJson(res, 401, { error: 'Unauthorized' });
  const stellar = deps.stellar;
  if (!stellar) return sendJson(res, 200, { enabled: false });
  const ops = await stellarClient.operationsAccount();
  const before = url.searchParams.get('before');
  const transfers = await stellarClient.list({
    limit: Number(url.searchParams.get('limit')) || 50,
    kind: url.searchParams.get('kind'),
    status: url.searchParams.get('status'),
    before: before ? new Date(before) : null,
  });
  const rate = await stellar.rates.current().catch(() => null);
  sendJson(res, 200, {
    enabled: true,
    network: 'testnet',
    rate: rate ? { ngnPerXlm: rate.ngnPerXlm, source: rate.source, at: rate.at } : null,
    operations: ops
      ? { publicKey: ops.publicKey, balanceXlm: String(await stellar.balanceOf(ops.publicKey) ?? '0'), explorerUrl: stellar.accountUrl(ops.publicKey) }
      : null,
    counts: await stellarClient.counts(),
    transfers: transfers.map((t) => ({ reference: t.reference, ...stellar.describe(t) })),
    nextBefore: transfers.length ? transfers[transfers.length - 1]!.createdAt.toISOString() : null,
  });
}

/* ── the trip escrow ── */

const explorerContract = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;
const EXPLORER = { explorerBase: 'https://stellar.expert/explorer/testnet' };

function escrowView(t: Awaited<ReturnType<typeof escrowClient.list>>[number]) {
  const units = (v: bigint | null) => (v === null ? null : usdcText(v));
  return {
    id: t.id, rideId: t.rideId, attempt: t.attempt, tripKey: t.tripKey, status: t.status, fareNgn: Number(t.fareNgn), ngnPerUsdc: Number(t.ngnPerUsdc),
    amountUsdc: usdcText(t.amountUnits), commissionUsdc: usdcText(t.commissionUnits), toRider: units(t.toRiderUnits), toDriver: units(t.toDriverUnits), toWheelers: units(t.toTreasuryUnits),
    rider: { key: t.riderKey, url: explorerAccount(EXPLORER, t.riderKey) }, driver: { key: t.driverKey, url: explorerAccount(EXPLORER, t.driverKey) },
    lockedAt: t.lockedAt?.toISOString() ?? null, expiresAt: t.expiresAt?.toISOString() ?? null, endedAt: t.endedAt?.toISOString() ?? null, cancelledBy: t.cancelledBy,
    resolve: t.resolveOutcome ? { outcome: t.resolveOutcome, by: t.resolvedBy, reason: t.resolveReason } : null, pending: t.pendingCall, note: t.lastError, createdAt: t.createdAt.toISOString(),
    txs: t.txs.map((x) => ({ call: x.call, hash: x.hash, url: explorerTx(EXPLORER, x.hash), ledger: x.ledger, feeXlm: x.feeStroops === null ? null : Number(x.feeStroops) / 1e7 })),
  };
}

async function handleEscrowAdmin(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps, url: URL): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) return sendJson(res, 401, { error: 'Unauthorized' });
  const escrow = deps.escrow;
  if (!escrow) return sendJson(res, 200, { enabled: false });

  const act = /^\/admin\/stellar\/escrow\/([0-9a-f-]{36})\/resolve$/.exec(url.pathname);
  if (act) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    if (auth.role !== 'OWNER') return sendJson(res, 404, { error: 'Not found' });
    const body = await readJsonBody(req).catch(() => null);
    const outcome = isRecord(body) && (body.outcome === 'REFUND_RIDER' || body.outcome === 'PAY_DRIVER') ? body.outcome : null;
    const reason = isRecord(body) && typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!outcome) return sendJson(res, 400, { error: 'Choose to refund the rider or pay the driver.' });
    if (!reason) return sendJson(res, 400, { error: 'Say why.' });
    if (!(await escrow.resolve(act[1]!, outcome, auth.adminName, reason))) return sendJson(res, 409, { error: 'This fare is not frozen, or was already decided.' });
    recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/stellar', detail: { what: outcome === 'PAY_DRIVER' ? 'paid a frozen escrow fare to the driver' : 'refunded a frozen escrow fare', escrowId: act[1], reason }, ip: clientIp(req) });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

  const evidence = url.pathname === '/admin/stellar/escrow/evidence';
  const rows = await escrowClient.list(evidence ? 2000 : 100, evidence ? null : url.searchParams.get('status'));
  const [counts, held, onChain, testers, operator, admin, treasury] = await Promise.all([
    escrowClient.counts(), escrowClient.held(escrow.config.contractId), escrow.chain.contractUsdc().catch(() => null), escrow.testers().catch(() => []),
    escrow.accounts.operator(), escrow.accounts.admin(), escrow.accounts.treasury(),
  ]);
  const base = {
    enabled: true, network: 'testnet',
    contract: { id: escrow.config.contractId, url: explorerContract(escrow.config.contractId) },
    accounts: Object.fromEntries(Object.entries({ operator, admin, treasury }).map(([name, k]) => [name, { key: k.publicKey(), url: explorerAccount(EXPLORER, k.publicKey()) }])),
    // What our open fares come to, and what the contract really holds: the same, unless something is mid-way.
    held: { ours: usdcText(held), contract: onChain === null ? null : usdcText(onChain), match: onChain === null ? null : onChain === held },
    counts,
  };
  if (!evidence) {
    // The phones of the testers are for owners.
    return sendJson(res, 200, { ...base, testers: testers.map((t) => ({ name: t.name, phone: auth.role === 'OWNER' ? t.phone : null, role: t.role, key: t.publicKey, ready: t.usdc !== null, usdc: t.usdc === null ? null : usdcText(t.usdc) })), trips: rows.map(escrowView) });
  }
  const done = rows.filter((t) => t.status !== 'FAILED');
  const fees = done.filter((t) => ['RELEASED', 'CANCELLED', 'RESOLVED'].includes(t.status)).map((t) => t.txs.reduce((sum, x) => sum + Number(x.feeStroops ?? 0n), 0) / 1e7);
  const events = await escrowClient.eventsFor(done.map((t) => t.tripKey));
  // No names, phones or ride IDs: this file goes to the reviewer.
  return sendJson(res, 200, {
    ...base, madeAt: new Date().toISOString(),
    summary: {
      trips: done.length, completed: counts.RELEASED ?? 0, cancelled: counts.CANCELLED ?? 0,
      cancelledByRider: done.filter((t) => t.status === 'CANCELLED' && t.cancelledBy === 'rider').length, cancelledByDriver: done.filter((t) => t.status === 'CANCELLED' && t.cancelledBy !== 'rider').length,
      refundedInFull: done.filter((t) => t.status === 'CANCELLED' && t.toDriverUnits === 0n).length, withCancellationFee: done.filter((t) => t.status === 'CANCELLED' && (t.toDriverUnits ?? 0n) > 0n).length,
      frozen: counts.FROZEN ?? 0, resolved: counts.RESOLVED ?? 0, stillOpen: (counts.LOCKED ?? 0) + (counts.ARRIVED ?? 0) + (counts.STARTED ?? 0) + (counts.LOCKING ?? 0),
      averageFeeXlm: fees.length ? Math.round((fees.reduce((a, b) => a + b, 0) / fees.length) * 1e7) / 1e7 : null,
    },
    trips: done.map((t) => { const { rideId: _r, note: _n, resolve: r, ...v } = escrowView(t); return { ...v, resolve: r ? { outcome: r.outcome, reason: r.reason } : null }; }),
    events: events.map((e) => ({ id: e.id, name: e.name, tripKey: e.tripKey, ledger: e.ledger, txHash: e.txHash, url: explorerTx(EXPLORER, e.txHash), at: e.at.toISOString(), data: e.data })),
  });
}

/** Every /stellar/* and /admin/stellar request. Returns false when the path is not ours. */
export async function handleStellarRoute(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps, url: URL): Promise<boolean> {
  const routes: Record<string, { method: string; run: () => Promise<void> }> = {
    '/stellar/me': { method: 'GET', run: () => handleMe(req, res, deps) },
    '/stellar/withdraw': { method: 'POST', run: () => handleWithdraw(req, res, deps) },
    '/admin/stellar': { method: 'GET', run: () => handleAdmin(req, res, deps, url) },
  };
  const escrowPath = url.pathname === '/admin/stellar/escrow' || url.pathname.startsWith('/admin/stellar/escrow/');
  const route = routes[url.pathname] ?? (escrowPath ? { method: req.method ?? 'GET', run: () => handleEscrowAdmin(req, res, deps, url) } : undefined);
  if (!route) return false;
  if (req.method !== route.method) {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    await route.run();
  } catch (error) {
    if (error instanceof StellarUserError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
    } else if (error instanceof Error && /token|unauthori[sz]ed|jwt/i.test(error.message)) {
      sendJson(res, 401, { error: 'Unauthorized' });
    } else {
      console.error('[stellar] route failed', { path: url.pathname, error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: 'Something went wrong on our side.' });
    }
  }
  return true;
}
