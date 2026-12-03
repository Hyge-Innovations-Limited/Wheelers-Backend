import type { IncomingMessage, ServerResponse } from 'http';
import { escrowClient, prisma, stellarClient } from '@wheleers/db';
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
 *   GET  /stellar/escrow/mine      a listed tester driver: their test USDC, rating on chain, fares and who shared each
 *   POST /stellar/escrow/withdraw  { destination, amountUsdc }  a listed tester sends test USDC out; Wheelers pays the fee
 *   GET  /admin/stellar      every transfer, with explorer links, and the operations account
 *   GET  /admin/stellar/escrow?status        the trip escrow: its fares, what it holds, its testers
 *   GET  /admin/stellar/escrow/evidence      the same as one file: every fare, transaction, event and the summary
 *   POST /admin/stellar/escrow/:id/resolve   owners: a frozen fare, { outcome: REFUND_RIDER | PAY_DRIVER, reason }
 *   POST /admin/stellar/escrow/partners      owners: a fleet owner or an agent, { name, phone?, kind: FLEET_OWNER | AGENT }
 *   POST /admin/stellar/escrow/splits        owners: a driver's shares, { driverPhone, fleetPartnerId?, fleetPercent?, agentPartnerId?, agentPercent? }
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

/** A tester driver's own view. `enabled: false`: the escrow is off, or they are not a listed tester (the app shows nothing new). */
async function handleEscrowMine(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps): Promise<void> {
  const user = await authenticateHttpUser(req, deps.jwtSecret);
  const mine = deps.escrow ? await deps.escrow.mine(user.id) : null;
  if (!mine) return sendJson(res, 200, { enabled: false });
  const units = (v: bigint | null) => (v === null ? null : usdcText(v));
  sendJson(res, 200, {
    enabled: true, network: 'testnet',
    account: mine.publicKey ? { publicKey: mine.publicKey, explorerUrl: explorerAccount(EXPLORER, mine.publicKey) } : null,
    usdc: units(mine.usdcUnits), usdcOnItsWay: mine.waitingUnits > 0n ? usdcText(mine.waitingUnits) : null, ngnPerUsdc: mine.ngnPerUsdc,
    // Their record on the rating contract; null until it has a released trip of theirs.
    score: mine.score ? { rating: mine.score.rating, ratings: mine.score.ratings, trips: mine.score.trips, url: explorerContract(mine.score.contractId) } : null,
    // Newest first by the time each row shows (when it ended, else when it was locked).
    trips: [...mine.trips].sort((a, b) => (b.endedAt ?? b.lockedAt ?? b.createdAt).getTime() - (a.endedAt ?? a.lockedAt ?? a.createdAt).getTime()).map((t) => {
      const release = t.txs.find((x) => x.call === 'release' || x.call === 'resolve' || x.call === 'cancel_by_rider' || x.call === 'cancel_by_driver') ?? null;
      return {
        id: t.id, status: t.status, at: (t.endedAt ?? t.lockedAt ?? t.createdAt).toISOString(), fareNgn: Number(t.fareNgn),
        // The fare, and where each part of it went (null: not paid out yet).
        fare: usdcText(t.amountUnits), you: units(t.toDriverUnits), wheelers: units(t.toTreasuryUnits),
        fleetOwner: t.fleetKey ? { percent: (t.fleetBps ?? 0) / 100, paid: units(t.toFleetUnits) } : null,
        agent: t.agentKey ? { percent: (t.agentBps ?? 0) / 100, paid: units(t.toAgentUnits) } : null,
        yourPercent: t.splitContractId ? (10_000 - (t.fleetBps ?? 0) - (t.agentBps ?? 0)) / 100 : 100,
        networkFee: 'Paid by Wheelers',
        tx: release ? { hash: release.hash, url: explorerTx(EXPLORER, release.hash) } : null,
      };
    }),
    sent: mine.sent.map((w) => ({ id: w.id, to: w.toKey, amount: usdcText(w.units), status: w.status, at: w.createdAt.toISOString(), tx: w.txHash ? { hash: w.txHash, url: explorerTx(EXPLORER, w.txHash) } : null, note: w.status === 'FAILED' ? w.lastError : null })),
  });
}

async function handleEscrowWithdraw(req: IncomingMessage, res: ServerResponse, deps: StellarRouteDeps): Promise<void> {
  const user = await authenticateHttpUser(req, deps.jwtSecret);
  if (!deps.escrow) return sendJson(res, 404, { error: 'This is not switched on.', code: 'ESCROW_OFF' });
  const body = await readJsonBody(req).catch(() => null);
  const destination = isRecord(body) && typeof body.destination === 'string' ? body.destination : '';
  const amountUsdc = isRecord(body) ? Number(body.amountUsdc) : NaN;
  const asked = await deps.escrow.askWithdrawal(user.id, destination, amountUsdc);
  if (typeof asked === 'string') return sendJson(res, 400, { error: asked });
  sendJson(res, 202, { ok: true, id: asked.id, amount: asked.amountUsdc });
}

const explorerContract = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;
const EXPLORER = { explorerBase: 'https://stellar.expert/explorer/testnet' };

function escrowView(t: Awaited<ReturnType<typeof escrowClient.list>>[number]) {
  const units = (v: bigint | null) => (v === null ? null : usdcText(v));
  return {
    id: t.id, rideId: t.rideId, attempt: t.attempt, tripKey: t.tripKey, status: t.status, fareNgn: Number(t.fareNgn), ngnPerUsdc: Number(t.ngnPerUsdc),
    amountUsdc: usdcText(t.amountUnits), commissionUsdc: usdcText(t.commissionUnits), toRider: units(t.toRiderUnits), toDriver: units(t.toDriverUnits), toWheelers: units(t.toTreasuryUnits),
    rider: { key: t.riderKey, url: explorerAccount(EXPLORER, t.riderKey) }, driver: { key: t.driverKey, url: explorerAccount(EXPLORER, t.driverKey) },
    // Locked through the split contract: who shares the driver's part, and what each was paid.
    split: t.splitContractId ? {
      fleet: t.fleetKey ? { key: t.fleetKey, url: explorerAccount(EXPLORER, t.fleetKey), percent: (t.fleetBps ?? 0) / 100, paid: units(t.toFleetUnits) } : null,
      agent: t.agentKey ? { key: t.agentKey, url: explorerAccount(EXPLORER, t.agentKey), percent: (t.agentBps ?? 0) / 100, paid: units(t.toAgentUnits) } : null,
    } : null,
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
  if (url.pathname === '/admin/stellar/escrow/partners' || url.pathname === '/admin/stellar/escrow/splits') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    if (auth.role !== 'OWNER') return sendJson(res, 404, { error: 'Not found' });
    if (!escrow.config.splitContractId) return sendJson(res, 409, { error: 'The split contract is not set up.' });
    const body = await readJsonBody(req).catch(() => null);
    if (!isRecord(body)) return sendJson(res, 400, { error: 'Nothing was sent.' });
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    if (url.pathname.endsWith('/partners')) {
      const kind = body.kind === 'FLEET_OWNER' || body.kind === 'AGENT' ? body.kind : null;
      if (!text(body.name)) return sendJson(res, 400, { error: 'Give a name.' });
      if (!kind) return sendJson(res, 400, { error: 'Choose fleet owner or agent.' });
      const partner = await escrow.addPartner({ name: text(body.name), phone: text(body.phone) || null, kind, by: auth.adminName });
      recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/stellar', detail: { what: kind === 'AGENT' ? 'added an agent for fare shares' : 'added a fleet owner for fare shares', partnerId: partner.id, name: partner.name }, ip: clientIp(req) });
      return sendJson(res, 200, { ok: true, id: partner.id });
    }
    // Percent with up to two decimals, as a person types it; the contract counts hundredths of a percent.
    const bps = (v: unknown) => (v === undefined || v === null || v === '' ? 0 : Math.round(Number(v) * 100));
    const asked = await escrow.askSplit({ driverPhone: text(body.driverPhone), driverId: text(body.driverId) || undefined, fleetPartnerId: text(body.fleetPartnerId) || null, fleetBps: bps(body.fleetPercent), agentPartnerId: text(body.agentPartnerId) || null, agentBps: bps(body.agentPercent) }, auth.adminName);
    if (typeof asked === 'string') return sendJson(res, 400, { error: asked });
    recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/stellar', detail: { what: 'set a driver\'s fare shares', splitId: asked.id, fleetPercent: bps(body.fleetPercent) / 100, agentPercent: bps(body.agentPercent) / 100 }, ip: clientIp(req) });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });

  const evidence = url.pathname === '/admin/stellar/escrow/evidence';
  const rows = await escrowClient.list(evidence ? 2000 : 100, evidence ? null : url.searchParams.get('status'));
  const [counts, held, onChain, testers, operator, admin, treasury] = await Promise.all([
    escrowClient.counts(), escrowClient.held(escrow.config.contractId), escrow.chain.contractUsdc().catch(() => null), escrow.testers().catch(() => []),
    escrow.accounts.operator(), escrow.accounts.admin(), escrow.accounts.treasury(),
  ]);
  const splitId = escrow.config.splitContractId ?? null;
  const [partners, splits] = splitId ? await Promise.all([escrowClient.partners(), escrowClient.splits(splitId)]) : [[], []];
  const partnerOf = new Map(partners.map((p) => [p.id, p]));
  const drivers = splits.length ? await prisma.driver.findMany({ where: { id: { in: splits.map((x) => x.driverId) } }, select: { id: true, user: { select: { name: true, phone: true } } } }) : [];
  const driverOf = new Map(drivers.map((d) => [d.id, d.user]));
  const keyed = (key: string) => ({ key, url: explorerAccount(EXPLORER, key) });
  /** `named`: with names and phones (the admin page); without, public keys only (the reviewer's file). */
  const sharesView = (named: boolean) => ({
    contract: splitId ? { id: splitId, url: explorerContract(splitId) } : null,
    partners: partners.map((p) => ({ id: p.id, kind: p.kind, ...keyed(p.publicKey), ...(named ? { name: p.name, phone: auth.role === 'OWNER' ? p.phone : null } : {}) })),
    drivers: splits.map((x) => {
      const fleet = x.fleetPartnerId ? partnerOf.get(x.fleetPartnerId) : null; const agent = x.agentPartnerId ? partnerOf.get(x.agentPartnerId) : null;
      return {
        driver: { ...keyed(x.driverKey), ...(named ? { name: driverOf.get(x.driverId)?.name ?? null, phone: auth.role === 'OWNER' ? driverOf.get(x.driverId)?.phone ?? null : null } : {}) },
        driverPercent: (10_000 - x.fleetBps - x.agentBps) / 100,
        fleet: fleet ? { ...keyed(fleet.publicKey), percent: x.fleetBps / 100, ...(named ? { name: fleet.name } : {}) } : null,
        agent: agent ? { ...keyed(agent.publicKey), percent: x.agentBps / 100, ...(named ? { name: agent.name } : {}) } : null,
        status: x.status, tx: x.txHash ? { hash: x.txHash, url: explorerTx(EXPLORER, x.txHash) } : null, ...(named ? { note: x.lastError } : {}), at: x.updatedAt.toISOString(),
      };
    }),
  });
  // Drivers as the rating contract has them (our copy of it, refreshed after each change).
  const repId = escrow.config.reputationContractId ?? null;
  const rated = repId ? await escrowClient.reputations(repId) : [];
  const ratedDrivers = rated.length ? await prisma.driver.findMany({ where: { id: { in: rated.map((r) => r.driverId) } }, select: { id: true, user: { select: { name: true } } } }) : [];
  const ratedName = new Map(ratedDrivers.map((d) => [d.id, d.user.name]));
  const ratingsView = (named: boolean) => ({
    contract: repId ? { id: repId, url: explorerContract(repId) } : null,
    drivers: rated.map((r) => ({ ...keyed(r.driverKey), ...(named ? { name: ratedName.get(r.driverId) ?? null } : {}), trips: r.trips, ratings: r.ratings, rating: r.ratings > 0 ? Math.round((r.stars / r.ratings) * 10) / 10 : null })),
  });
  // The paymaster: who pays the fees, and what it has paid (today, and in all).
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const [payer, feesToday, feesAll] = await Promise.all([Promise.resolve().then(() => escrow.chain.payer()).catch(() => null), escrowClient.feeTotals(today), escrowClient.feeTotals(null)]);
  const feeSum = (rows: Awaited<ReturnType<typeof escrowClient.feeTotals>>) => {
    const paid = rows.filter((r) => r.status === 'PAID');
    return { transactions: paid.reduce((n, r) => n + r.count, 0), feeXlm: Number(paid.reduce((n, r) => n + r.feeStroops, 0n)) / 1e7, refused: rows.filter((r) => r.status === 'REFUSED').reduce((n, r) => n + r.count, 0) };
  };
  const paymaster = {
    relayer: Boolean(escrow.config.relayer), paidBy: payer ? keyed(payer) : null,
    rules: escrow.config.relayer ? { maxFeeXlm: (escrow.config.maxFeeStroops ?? 0) / 1e7, dailyPerAccount: escrow.config.dailyPerAccount ?? null } : null,
    today: feeSum(feesToday), all: feeSum(feesAll),
    byKind: feesAll.filter((r) => r.status === 'PAID').map((r) => ({ kind: r.kind, transactions: r.count, feeXlm: Number(r.feeStroops) / 1e7 })).sort((a, b) => a.kind.localeCompare(b.kind)),
  };
  const base = {
    enabled: true, network: 'testnet', paymaster,
    contract: { id: escrow.config.contractId, url: explorerContract(escrow.config.contractId) },
    accounts: Object.fromEntries(Object.entries({ operator, admin, treasury }).map(([name, k]) => [name, { key: k.publicKey(), url: explorerAccount(EXPLORER, k.publicKey()) }])),
    // What our open fares come to, and what the contract really holds: the same, unless something is mid-way.
    held: { ours: usdcText(held), contract: onChain === null ? null : usdcText(onChain), match: onChain === null ? null : onChain === held },
    counts,
  };
  if (!evidence) {
    // The phones of the testers are for owners.
    return sendJson(res, 200, { ...base, shares: sharesView(true), ratings: ratingsView(true), testers: testers.map((t) => ({ name: t.name, phone: auth.role === 'OWNER' ? t.phone : null, role: t.role, key: t.publicKey, ready: t.usdc !== null, usdc: t.usdc === null ? null : usdcText(t.usdc), xlm: t.xlm === null ? null : Number(t.xlm) / 1e7 })), trips: rows.map(escrowView) });
  }
  const done = rows.filter((t) => t.status !== 'FAILED');
  const fees = done.filter((t) => ['RELEASED', 'CANCELLED', 'RESOLVED'].includes(t.status)).map((t) => t.txs.reduce((sum, x) => sum + Number(x.feeStroops ?? 0n), 0) / 1e7);
  const events = await escrowClient.eventsFor(done.map((t) => t.tripKey));
  // No names, phones or ride IDs: this file goes to the reviewer.
  return sendJson(res, 200, {
    ...base, shares: sharesView(false), ratings: ratingsView(false), madeAt: new Date().toISOString(),
    // The riders' and drivers' accounts, by public key only: what each holds (with a paymaster, 0 XLM).
    accounts: testers.filter((t) => t.publicKey).map((t) => ({ role: t.role, ...keyed(t.publicKey!), xlm: t.xlm === null ? null : Number(t.xlm) / 1e7, usdc: t.usdc === null ? null : usdcText(t.usdc) })),
    summary: {
      trips: done.length, completed: counts.RELEASED ?? 0, cancelled: counts.CANCELLED ?? 0,
      cancelledByRider: done.filter((t) => t.status === 'CANCELLED' && t.cancelledBy === 'rider').length, cancelledByDriver: done.filter((t) => t.status === 'CANCELLED' && t.cancelledBy !== 'rider').length,
      refundedInFull: done.filter((t) => t.status === 'CANCELLED' && t.toDriverUnits === 0n).length, withCancellationFee: done.filter((t) => t.status === 'CANCELLED' && (t.toDriverUnits ?? 0n) > 0n).length,
      frozen: counts.FROZEN ?? 0, resolved: counts.RESOLVED ?? 0, stillOpen: (counts.LOCKED ?? 0) + (counts.ARRIVED ?? 0) + (counts.STARTED ?? 0) + (counts.LOCKING ?? 0),
      averageFeeXlm: fees.length ? Math.round((fees.reduce((a, b) => a + b, 0) / fees.length) * 1e7) / 1e7 : null,
      sharedWithAPartner: done.filter((t) => t.status === 'RELEASED' && ((t.toFleetUnits ?? 0n) > 0n || (t.toAgentUnits ?? 0n) > 0n)).length,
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
    '/stellar/escrow/mine': { method: 'GET', run: () => handleEscrowMine(req, res, deps) },
    '/stellar/escrow/withdraw': { method: 'POST', run: () => handleEscrowWithdraw(req, res, deps) },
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
