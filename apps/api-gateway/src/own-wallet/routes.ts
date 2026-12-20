import type { IncomingMessage, ServerResponse } from 'http';
import { prisma } from '@wheleers/db';
import QRCode from 'qrcode';
import { verifyWalletPageToken } from '../auth/local';
import { authenticateHttpUser, extractBearerToken } from '../http/authenticate';
import { readJsonBody, sendJson } from '../http/utils';
import type { RedisClient } from '../redis/client';
import { overLimit } from '../trip-chat/limits';
import { isRecord } from '../utils/object';
import { isChain } from './config';
import { OwnWalletError } from './chains';
import type { OwnWallet } from './service';
import type { CryptoKyc } from '../crypto-kyc/service';

/**
 * The own-key crypto wallet over HTTP (riders only; drivers get { enabled: false }).
 *
 *   GET  /wallet/own                the wallet: 3 addresses, coins per chain, one naira figure, the $3 rule, history
 *   GET  /wallet/own/rate           the half-hour rate ride prices are shown at in USDC (+ the partner's fee)
 *   POST /wallet/own/challenge      → { code }: the phone signs it with each chain's key
 *   POST /wallet/own/addresses      { code, addresses: [{ chain, address, signature }] × 3 }
 *   GET  /wallet/own/send-info      ?chain=&coin=&to=&toTokenAccount=  what the phone needs to build a send
 *   POST /wallet/own/send           { chain, signed, requestId, to? }  a send the phone signed → passed to the network
 *   GET  /wallet/own/swap-quote     ?chain=&from=&units=  a swap's price + what the phone needs to build it
 *   POST /wallet/own/swap           { chain, signed (Base USDC→ETH: [approve, swap]), requestId }
 *   GET  /wallet/own/moves/:id      where a send is: SUBMITTED, SUCCESS, FAILED
 *
 * The WhatsApp page (a 'crypto' page link, 30 minutes) only reads: GET /wallet/own
 * and GET /wallet/own/page/qr?chain= (the rider's own address as a PNG). It can
 * never add an address or send; those need the app's login.
 *
 * Off (CRYPTO_OWN_KEYS=off), every path answers as if there were no wallet: GET { enabled: false }, others 403.
 */

type WalletUser = { id: string; phone?: string | null; role?: string | null; name?: string | null };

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
    if (session.scope !== 'crypto') throw appError;
    const user = await prisma.user.findUnique({ where: { id: session.userId }, select: { id: true, phone: true, role: true, name: true } });
    if (!user) throw appError;
    return { user, page: true };
  }
}

export interface OwnWalletRouteDeps {
  jwtSecret: string;
  wallet: OwnWallet | null;
  redis?: RedisClient;
  /** The crypto identity check: when on, a rider is verified before making a wallet (Timi, 20 Dec 2026, D1). */
  kyc?: Pick<CryptoKyc, 'walletAllowed'> | null;
}

const notFound = (res: ServerResponse): true => {
  sendJson(res, 404, { error: 'Not found' });
  return true;
};

export async function handleOwnWalletRoute(req: IncomingMessage, res: ServerResponse, deps: OwnWalletRouteDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/wallet/own' && !path.startsWith('/wallet/own/')) return false;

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
    if (await overLimit(deps.redis, `own-wallet:${reads ? 'reads' : 'writes'}:${user.id}`, reads ? 60 : 20, 60)) {
      sendJson(res, 429, { error: 'Too many tries. Try again in a minute.', code: 'TOO_MANY' });
      return true;
    }
  }

  try {
    if (path === '/wallet/own' && req.method === 'GET') {
      const summary = (await wallet.summary(user)) as unknown as Record<string, unknown>;
      // No wallet yet and the identity check is on and not passed: the WhatsApp page says verify in the app
      // (the page's link cannot read /crypto-kyc, which needs the app's login).
      if (summary.enabled === true && !summary.wallet && deps.kyc && !(await deps.kyc.walletAllowed(user))) summary.verifyFirst = true;
      sendJson(res, 200, summary);
      return true;
    }
    if (path === '/wallet/own/page/qr' && req.method === 'GET') {
      if (!page) return notFound(res);
      const chain = url.searchParams.get('chain');
      if (!isChain(chain)) throw new OwnWalletError('BAD_CHAIN', 'Pick Stellar, Solana or Base.', 400);
      const addresses = await wallet.receiveAddresses(user);
      if (!addresses) throw new OwnWalletError('NO_WALLET', 'Make your crypto wallet in the Wheelers app first.', 409);
      // Only the rider's own address, never any other text.
      const address = addresses[chain];
      sendJson(res, 200, { chain, address, qr: await QRCode.toDataURL(address, { type: 'image/png', width: 480, margin: 1, errorCorrectionLevel: 'M' }) });
      return true;
    }
    if (path === '/wallet/own/rate' && req.method === 'GET') {
      sendJson(res, 200, (await wallet.usdcRate(user)) as unknown as Record<string, unknown>);
      return true;
    }
    // Everything below changes something or builds a send: the app only, never a link.
    if (page) return notFound(res);
    if (path === '/wallet/own/send-info' && req.method === 'GET') {
      const query: Record<string, string> = {};
      for (const k of ['chain', 'coin', 'to', 'toTokenAccount']) {
        const v = url.searchParams.get(k);
        if (v && v.length <= 100) query[k] = v;
      }
      sendJson(res, 200, (await wallet.sendInfo(user, query)) as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/own/swap-quote' && req.method === 'GET') {
      const query: Record<string, string> = {};
      for (const k of ['chain', 'from', 'units']) {
        const v = url.searchParams.get(k);
        if (v && v.length <= 40) query[k] = v;
      }
      sendJson(res, 200, (await wallet.swapQuote(user, query)) as unknown as Record<string, unknown>);
      return true;
    }
    const moveMatch = /^\/wallet\/own\/moves\/([0-9a-f-]{36})$/.exec(path);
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
    // A new wallet (made here or brought from another app) needs the identity check first, when it is on.
    // A rider who already has one keeps it; nothing they hold is touched.
    if ((path === '/wallet/own/challenge' || path === '/wallet/own/addresses') && deps.kyc && (await prisma.cryptoAddress.count({ where: { userId: user.id } })) === 0 && !(await deps.kyc.walletAllowed(user))) {
      sendJson(res, 403, { error: 'Verify your identity to create a crypto wallet.', code: 'VERIFY_FIRST' });
      return true;
    }
    if (path === '/wallet/own/challenge') {
      sendJson(res, 200, await wallet.challenge(user));
      return true;
    }
    if (path === '/wallet/own/addresses') {
      sendJson(res, 200, (await wallet.keepAddresses(user, body)) as unknown as Record<string, unknown>);
      return true;
    }
    if (path === '/wallet/own/send') {
      const move = await wallet.send(user, body);
      sendJson(res, move.status === 'SUCCESS' ? 200 : 202, { move });
      return true;
    }
    if (path === '/wallet/own/swap') {
      const move = await wallet.swap(user, body);
      sendJson(res, move.status === 'SUCCESS' ? 200 : 202, { move });
      return true;
    }
    return notFound(res);
  } catch (error) {
    if (error instanceof OwnWalletError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    console.error('[own-wallet] route failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'The crypto wallet is not working right now. Try again.', code: 'WALLET_FAILED' });
    return true;
  }
}
