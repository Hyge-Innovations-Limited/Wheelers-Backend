import type { IncomingMessage, ServerResponse } from 'http';
import { noteShownError } from '../analytics/user-outcomes';
import { publicMessage } from './public-error';

const MAX_BODY_SIZE_BYTES = 50_000_000;

/**
 * `maxBytes` lets one route ask for less than the global limit; with none given the limit is unchanged.
 * Over the limit the read stops at once: the request is refused and the connection closed (a client sees a reset).
 */
export async function readRawBody(req: IncomingMessage, maxBytes: number = MAX_BODY_SIZE_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;

    if (size > maxBytes) {
      throw new Error('Request body too large');
    }

    chunks.push(buffer);
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

export function parseJsonBuffer(buffer: Buffer): unknown {
  if (buffer.length === 0) {
    return {};
  }

  const body = buffer.toString('utf8');
  if (!body.trim()) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  return parseJsonBuffer(await readRawBody(req, maxBytes));
}

export function sendJson(res: ServerResponse, statusCode: number, payload: Record<string, unknown>): void {
  if (statusCode >= 400) {
    // Every refusal is said in our words: an engineer's message (a database
    // error, a crash, JSON) never reaches a person. The original goes to the log.
    for (const key of ['error', 'message'] as const) {
      const said = payload[key];
      if (said === undefined) continue;
      const shown = publicMessage(said, statusCode);
      if (shown !== said) {
        console.warn('[reply] replaced a technical message', { status: statusCode, original: typeof said === 'string' ? said.slice(0, 500) : said });
        payload = { ...payload, [key]: shown };
      }
    }
    // The sentence a refusal shows the person, kept for the admin Activity page.
    noteShownError(res, payload.error ?? payload.message);
  }
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(body);
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: Set<string>,
): void {
  const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : null;

  if (requestOrigin && allowedOrigins.has(requestOrigin)) {
    res.setHeader('access-control-allow-origin', requestOrigin);
  } else if (allowedOrigins.size > 0) {
    const first = allowedOrigins.values().next().value;
    if (typeof first === 'string') {
      res.setHeader('access-control-allow-origin', first);
    }
  }

  res.setHeader('vary', 'origin');
  res.setHeader('access-control-allow-methods', 'POST,GET,PUT,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,x-admin-key,ngrok-skip-browser-warning');
}

/**
 * The digits of a typed number (spaces and dashes taken out). A text longer than `maxLength` is not one: it gives ''
 * (as any text with no digits does), without being scanned. Undefined stays undefined.
 */
export function digitsOf(raw: string | undefined, maxLength: number): string | undefined {
  if (raw === undefined) return undefined;
  return raw.length > maxLength ? '' : raw.replace(/\D/g, '');
}
