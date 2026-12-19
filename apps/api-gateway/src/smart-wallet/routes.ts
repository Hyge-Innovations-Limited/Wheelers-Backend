import type { IncomingMessage, ServerResponse } from 'http';
import { prisma } from '@wheleers/db';
import QRCode from 'qrcode';
import { verifyWalletPageToken } from '../auth/local';
import { authenticateHttpUser, extractBearerToken } from '../http/authenticate';
import { keepRegistration, registrationOptions } from '../http/passkey.route';
import { getSecuritySummary } from '../wallet-security/pin-flows';
import { setInitialPin, verifyPin, WalletSecurityError } from '../wallet-security/wallet-pin';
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
 *
 * The WhatsApp page (widget/wallet/crypto.html) signs in with its link (a
 * 'crypto' page token, 30 minutes) instead of the app's login. A link can be
 * forwarded, so on the page making a passkey and making the wallet also need
 * the wallet PIN (moves are signed by a passkey either way):
 *   GET  /wallet/crypto/page                 { hasPin, pinLockedUntil, firstName }
 *   GET  /wallet/crypto/page/qr              { qr }  the wallet address as a PNG data URL (the app draws its own)
 *   POST /wallet/crypto/page/pin             { pin }  first PIN, only when there is none
 *   POST /wallet/crypto/page/passkey/options { pin }  a challenge to make a passkey in this browser
 *   POST /wallet/crypto/page/passkey/verify  { response }  the new passkey, kept → { credentialId }
 *   POST /wallet/crypto/create               { credentialId, pin }
 */

type WalletUser = { id: string; phone?: string | null; role?: string | null; email?: string | null; name?: string | null };

/** The app's login, or a crypto page link. `page`: signed in by a link. */
async function whoIsAsking(req: IncomingMessage, jwtSecret: string): Promise<{ user: WalletUser; page: boolean }> {
  try {
    return { user: await authenticateHttpUser(req, jwtSecret), page: false };
  } catch (appError) {
    const token = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
    if (!token) throw appError;
    let session;
    try {
      session = verifyWalletPageToken(token, jwtSecret);
    } catch {
      throw appError;
    }
    // Only a crypto link opens the crypto wallet; a deposit, ride or trip link never does.
    if (session.scope !== 'crypto') throw appError;
    const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, phone: true, role: true, email: true, name: true } });
    if (!user) throw appError;
    return { user, page: true };
  }
}

/** What this browser is, for the list of phones. */
function browserName(req: IncomingMessage): string {
  const ua = String(req.headers['user-agent'] ?? '');
  if (/iPhone|iPad/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android phone';
  return 'Browser';
}

/** The wallet PIN, or a SmartWalletError with the PIN's own words (wrong, locked, not set). */
async function needPin(userId: string, pin: unknown): Promise<void> {
  try {
    await verifyPin(userId, pin);
  } catch (error) {
    if (error instanceof WalletSecurityError) throw new SmartWalletError(error.code ?? 'PIN', error.message, 403);
    throw error;
  }
}

export interface SmartWalletRouteDeps {
  jwtSecret: string;
  wallet: SmartWallet | null;
  redis?: RedisClient;
}

export async function handleSmartWalletRoute(req: IncomingMessage, res: ServerResponse, deps: SmartWalletRouteDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/wallet/crypto' && !path.startsWith('/wallet/crypto/')) return false;

  let user: WalletUser;
  let page: boolean;
  try {
    ({ user, page } = await whoIsAsking(req, deps.jwtSecret));
  } catch {
    sendJson(res, 401, { error: 'This link has expired. Go back to WhatsApp for a new one.', code: 'SIGN_IN_AGAIN' });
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
    if (path === '/wallet/crypto/page' && req.method === 'GET') {
      if (!page) {
        sendJson(res, 404, { error: 'Not found' });
        return true;
      }
      const security = await getSecuritySummary(user.id);
      sendJson(res, 200, { hasPin: security.hasPin, pinLockedUntil: security.pinLockedUntil, firstName: user.name?.trim().split(/\s+/)[0] ?? '' });
      return true;
    }
    if (path === '/wallet/crypto/page/qr' && req.method === 'GET') {
      if (!page) {
        sendJson(res, 404, { error: 'Not found' });
        return true;
      }
      // The app draws its own; the page gets the wallet's own address as a picture (never any other text).
      const address = await wallet.readyAddress(user);
      if (!address) throw new SmartWalletError('NOT_READY', 'Your wallet is still being made. Try again in a minute.', 409);
      sendJson(res, 200, { qr: await QRCode.toDataURL(address, { type: 'image/png', width: 480, margin: 1, errorCorrectionLevel: 'M' }) });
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
    const raw = await readJsonBody(req, 16 * 1024).catch(() => null);
    const body = isRecord(raw) ? raw : {};
    if (path === '/wallet/crypto/create') {
      if (page) await needPin(user.id, body['pin']);
      sendJson(res, 200, (await wallet.create(user, body)) as unknown as Record<string, unknown>);
      return true;
    }
    if (path.startsWith('/wallet/crypto/page/')) {
      if (!page) {
        sendJson(res, 404, { error: 'Not found' });
        return true;
      }
      if (path === '/wallet/crypto/page/pin') {
        // Only a first PIN: changing one is done where it is asked for today (the withdraw page, with the old PIN).
        if ((await getSecuritySummary(user.id)).hasPin) throw new SmartWalletError('PIN_SET', 'You already have a wallet PIN.', 409);
        try {
          await setInitialPin(user.id, body['pin']);
        } catch (error) {
          if (error instanceof WalletSecurityError) throw new SmartWalletError(error.code ?? 'PIN', error.message, 400);
          throw error;
        }
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (path === '/wallet/crypto/page/passkey/options') {
        await needPin(user.id, body['pin']);
        sendJson(res, 200, await registrationOptions(deps.redis!, user, true));
        return true;
      }
      if (path === '/wallet/crypto/page/passkey/verify') {
        const response = isRecord(body['response']) ? (body['response'] as Record<string, unknown>) : null;
        const kept = await keepRegistration(deps.redis!, user.id, response, browserName(req), true);
        if (!kept.ok) throw new SmartWalletError(kept.code, kept.message, kept.status);
        sendJson(res, 200, { credentialId: kept.credentialId });
        return true;
      }
      sendJson(res, 404, { error: 'Not found' });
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
