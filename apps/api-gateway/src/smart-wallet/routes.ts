import type { IncomingMessage, ServerResponse } from 'http';
import { authenticateHttpUser } from '../http/authenticate';
import { readJsonBody, sendJson } from '../http/utils';
import type { RedisClient } from '../redis/client';
import { overLimit } from '../trip-chat/limits';
import { isRecord } from '../utils/object';
import { SmartWalletError, type SmartWallet } from './service';

/**
 * The passkey crypto wallet over HTTP (riders only; drivers get { enabled: false }).
 *
 *   GET  /wallet/crypto                 the wallet: address, coins, one naira figure, phones, update, history
 *   GET  /wallet/crypto/rate            the half-hour rate ride prices are shown at in USDC (+ the partner's fee); show: false until the wallet is made
 *   POST /wallet/crypto/create          { credentialId }  make the wallet with this passkey as its first phone
 *   POST /wallet/crypto/prepare         { kind: send, coin, amount, to, requestId }
 *                                       | { kind: add-phone|remove-phone, credentialId } | { kind: cancel-change, changeId }
 *                                       | { kind: upgrade|cancel-upgrade }
 *                                       → { moveId, challenge, allowCredentials, … }: ask the passkey to sign `challenge`
 *   POST /wallet/crypto/submit          { moveId, credentialId, authenticatorData, clientDataJSON, signature } (base64url)
 *   GET  /wallet/crypto/moves/:id       where a move is: SUBMITTED, SUCCESS, FAILED
 *
 * Off (CRYPTO_WALLET=off), every path answers as if there were no wallet: GET { enabled: false }, others 403.
 */

export interface SmartWalletRouteDeps {
  jwtSecret: string;
  wallet: SmartWallet | null;
  redis?: RedisClient;
}

export async function handleSmartWalletRoute(req: IncomingMessage, res: ServerResponse, deps: SmartWalletRouteDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/wallet/crypto' && !path.startsWith('/wallet/crypto/')) return false;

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
    else sendJson(res, 403, { error: 'The crypto wallet is not available yet.', code: 'NOT_AVAILABLE' });
    return true;
  }

  if (deps.redis) {
    const reads = req.method === 'GET';
    if (await overLimit(deps.redis, `smart-wallet:${reads ? 'reads' : 'moves'}:${user.id}`, reads ? 60 : 20, 60)) {
      sendJson(res, 429, { error: 'Too many tries. Try again in a minute.', code: 'TOO_MANY' });
      return true;
    }
  }

  try {
    if (path === '/wallet/crypto' && req.method === 'GET') {
      sendJson(res, 200, (await wallet.summary(user)) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/crypto/rate' && req.method === 'GET') {
      sendJson(res, 200, (await wallet.usdcRate(user)) as unknown as Record<string, unknown>);
      return true;
    }
    const moveMatch = /^\/wallet\/crypto\/moves\/([0-9a-f-]{36})$/.exec(path);
    if (moveMatch && req.method === 'GET') {
      sendJson(res, 200, { move: await wallet.move(user, moveMatch[1]) });
      return true;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    const raw = await readJsonBody(req).catch(() => null);
    const body = isRecord(raw) ? raw : {};
    if (path === '/wallet/crypto/create') {
      sendJson(res, 200, (await wallet.create(user, body)) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/crypto/prepare') {
      sendJson(res, 200, (await wallet.prepare(user, body)) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/crypto/submit') {
      const move = await wallet.submit(user, body);
      sendJson(res, move.status === 'SUCCESS' ? 200 : 202, { move });
      return true;
    }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  } catch (error) {
    if (error instanceof SmartWalletError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    console.error('[smart-wallet] route failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'The crypto wallet is not working right now. Your coins have not moved.', code: 'WALLET_FAILED' });
    return true;
  }
}
