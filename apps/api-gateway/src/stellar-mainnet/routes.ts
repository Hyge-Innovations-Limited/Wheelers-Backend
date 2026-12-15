import type { IncomingMessage, ServerResponse } from 'http';
import { authenticateHttpUser } from '../http/authenticate';
import { readJsonBody, sendJson } from '../http/utils';
import { isRecord } from '../utils/object';
import type { RedisClient } from '../redis/client';
import { overLimit } from '../trip-chat/limits';
import { ApprovalError, approvalOf } from './approvals';
import { BUY_OPTIONS, OPEN_WITH_XLM } from './config';
import { WalletError, type MainnetWallet } from './service';

/**
 * The Stellar wallet on the public network, over HTTP. Signed in; while
 * STELLAR_MAINNET=testers only listed testers see it (everyone else gets
 * { enabled: false }, as when it is off).
 *
 *   GET  /stellar-wallet/me                  the wallet: address, state, coins, worth, today's limit, history
 *   POST /stellar-wallet/open                "Get my Stellar address"
 *   GET  /stellar-wallet/buy-options         where to buy XLM, USDC, NGNC (plain links)
 *   POST /stellar-wallet/swap/quote          { from, to, amount } the market price now, held 60 s
 *   POST /stellar-wallet/send/check          { asset, amount, destination, memo?, requestId } can it go?
 *   POST /stellar-wallet/approve             { kind: swap|ride, quoteId } | { kind: send, …the send } a passkey challenge for it
 *   POST /stellar-wallet/swap                { quoteId, approval }
 *   POST /stellar-wallet/send                { asset, amount, destination, memo?, requestId, approval }
 *   POST /stellar-wallet/take-rides          { on } a driver takes rides paid on Stellar
 *   POST /stellar-wallet/ride/quote          { rideId, driverId, fareNgn, coin } this offer in USDC or NGNC, held 2 min;
 *                                            then approve { kind: ride, quoteId } and accept the offer with
 *                                            paymentMethod 'stellar', stellarQuoteId and stellarApproval
 *
 * approval is { challengeId, response } (the passkey's answer) or { pin }.
 */

export interface MainnetRouteDeps {
  jwtSecret: string;
  wallet: MainnetWallet | null;
  /** Each call reads Stellar: a few a minute per person, so one phone cannot spend the network's limits for everyone. */
  redis?: RedisClient;
}

export async function handleMainnetRoute(req: IncomingMessage, res: ServerResponse, deps: MainnetRouteDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith('/stellar-wallet/')) return false;

  let user: Awaited<ReturnType<typeof authenticateHttpUser>>;
  try {
    user = await authenticateHttpUser(req, deps.jwtSecret);
  } catch {
    sendJson(res, 401, { error: 'Please sign in again.', code: 'SIGN_IN_AGAIN' });
    return true;
  }
  const wallet = deps.wallet;
  if (!wallet || !wallet.allowed(user)) {
    if (req.method === 'GET') sendJson(res, 200, { enabled: false });
    else sendJson(res, 403, { error: 'The Stellar wallet is not available yet.', code: 'NOT_AVAILABLE' });
    return true;
  }

  if (deps.redis) {
    const reads = req.method === 'GET';
    if (await overLimit(deps.redis, `stellar-wallet:${reads ? 'reads' : 'moves'}:${user.id}`, reads ? 60 : 30, 60)) {
      sendJson(res, 429, { error: 'Too many tries. Try again in a minute.', code: 'TOO_MANY' });
      return true;
    }
  }

  try {
    if (path === '/stellar-wallet/me' && req.method === 'GET') {
      sendJson(res, 200, await wallet.summary(user) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/stellar-wallet/buy-options' && req.method === 'GET') {
      sendJson(res, 200, { openWithXlm: OPEN_WITH_XLM, network: 'Stellar', wheelersFee: 0, options: BUY_OPTIONS });
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    const raw = await readJsonBody(req).catch(() => null);
    const body = isRecord(raw) ? raw : {};

    if (path === '/stellar-wallet/open') {
      sendJson(res, 200, await wallet.open(user) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/stellar-wallet/swap/quote') {
      sendJson(res, 200, await wallet.quoteSwap(user, { from: body['from'], to: body['to'], amount: body['amount'] }));
      return true;
    }
    if (path === '/stellar-wallet/send/check') {
      const checked = await wallet.checkSend(user, body);
      sendJson(res, 200, { ok: true, asset: checked.s.asset, amount: checked.s.amount, destination: checked.s.destination, usd: Math.round(checked.usd * 100) / 100, opensAccount: checked.createsAccount, networkFeeXlm: '0.00001', wheelersFee: 0 });
      return true;
    }
    if (path === '/stellar-wallet/approve') {
      sendJson(res, 200, await wallet.startApproval(user, body) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/stellar-wallet/swap') {
      const move = await wallet.swap(user, { quoteId: body['quoteId'], approval: approvalOf(body) });
      sendJson(res, move.status === 'SUBMITTED' ? 202 : 200, { move });
      return true;
    }
    if (path === '/stellar-wallet/send') {
      const move = await wallet.send(user, { ...body, approval: approvalOf(body) });
      sendJson(res, move.status === 'SUBMITTED' ? 202 : 200, { move });
      return true;
    }
    if (path === '/stellar-wallet/ride/quote') {
      sendJson(res, 200, await wallet.quoteRide(user, body));
      return true;
    }
    if (path === '/stellar-wallet/take-rides') {
      sendJson(res, 200, await wallet.setTakeRides(user, body['on']));
      return true;
    }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (error instanceof WalletError || error instanceof ApprovalError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    console.error('[stellar-mainnet] route failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'The Stellar wallet is not working right now. Your coins have not moved.', code: 'WALLET_FAILED' });
    return true;
  }
}
