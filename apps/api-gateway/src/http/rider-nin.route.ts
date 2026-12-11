import type { IncomingMessage, ServerResponse } from 'http';
import { cleanFreeText, prisma } from '@wheleers/db';
import { authenticateHttpUser, HttpAuthError } from './authenticate';
import { readJsonBody, sendJson } from './utils';
import type { RedisClient } from '../redis/client';
import { checkRiderNin, checkRiderNinLive, type RiderNinDeps } from '../verification/rider-nin';
import { ninPromptFor, noteNinPrompt } from '../verification/nin-prompt';

/** The name typed with the NIN is kept to NIN_NAME_MAX characters, read from the first NIN_NAME_RAW of what was sent. */
const NIN_NAME_MAX = 80;
const NIN_NAME_RAW = NIN_NAME_MAX * 4;
/** The NIN box sends a NIN and a name: nothing near the global body limit. */
const NIN_BODY_MAX_BYTES = 16 * 1024;

/**
 * POST /auth/nin { nin, fullName?, prompt? } — the NIN typed at the app's Create account (Timi, 16 Nov 2026), checked
 * while the rider waits (up to about 7 seconds). 200 { ok, status }: go on (right, or Prembly slow or down: it
 * finishes behind). 422 { error, code }: wrong (not 11 digits, no such NIN, another person's name, too many
 * tries today), the words to show under the box. `fullName` is the name typed on the same screen (the account's
 * own name when absent). Never required: the app only sends it when one was typed.
 */
export async function handleRiderNinRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { jwtSecret: string; redisClient: RedisClient; check?: typeof checkRiderNin; waitMs?: number; nin?: Partial<RiderNinDeps> },
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    let body: unknown = null;
    try {
      body = await readJsonBody(req, NIN_BODY_MAX_BYTES);
    } catch (error) {
      // Over the cap the read stops early and the connection is closed; in-process this is the answer.
      if (error instanceof Error && /too large/i.test(error.message)) {
        sendJson(res, 413, { error: 'That is too long.' });
        return;
      }
    }
    const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    // Cut before cleaning: the body can be huge, and collapsing whitespace over all of it freezes the server.
    const typedName = typeof b.fullName === 'string' ? Array.from(cleanFreeText(b.fullName.slice(0, NIN_NAME_RAW)).replace(/\s+/g, ' ').trim()).slice(0, NIN_NAME_MAX).join('').trim() : '';
    const fullName = typedName || (await prisma.user.findUnique({ where: { id: user.id }, select: { name: true } }))?.name || '';
    // prompt: the NIN popup (not sign-up): only "verified" when it truly is (checkRiderNinLive mustCheck).
    const answer = await checkRiderNinLive(user.id, b.nin, fullName, { redis: deps.redisClient, check: deps.check, waitMs: deps.waitMs, mustCheck: b.prompt === true, ...deps.nin });
    if (!answer.ok) {
      sendJson(res, 422, { error: answer.error, code: answer.code });
      return;
    }
    sendJson(res, 200, { ok: true, status: answer.status, ...(answer.name ? { name: answer.name } : {}) });
  } catch (error) {
    if (error instanceof HttpAuthError) {
      sendJson(res, 401, { error: error.message });
      return;
    }
    sendJson(res, 500, { error: 'Could not check your NIN. Try again.' });
  }
}

/**
 * GET /nin/prompt → { ask, retry }: show the NIN popup now (verification/nin-prompt.ts); retry: their NIN did not
 * check out before. POST /nin/prompt { event: 'shown' | 'closed' }: the app showed it, or the rider closed it.
 */
export async function handleNinPromptRoute(req: IncomingMessage, res: ServerResponse, deps: { jwtSecret: string; redisClient: RedisClient }): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    if (req.method === 'GET') {
      sendJson(res, 200, { ...(await ninPromptFor(deps.redisClient, user.id)) });
      return;
    }
    const body = await readJsonBody(req).catch(() => null);
    const event = body && typeof body === 'object' ? (body as Record<string, unknown>).event : null;
    if (event !== 'shown' && event !== 'closed') {
      sendJson(res, 400, { error: 'event must be shown or closed' });
      return;
    }
    await noteNinPrompt(deps.redisClient, user.id, event);
    sendJson(res, 200, { ok: true });
  } catch (error) {
    if (error instanceof HttpAuthError) {
      sendJson(res, 401, { error: error.message });
      return;
    }
    sendJson(res, 500, { error: 'Try again.' });
  }
}
