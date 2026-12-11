import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { prisma } from '@wheleers/db';

/**
 * The authenticator app for admin logins (Timi, 11 Dec 2026: password, then the code from Google
 * Authenticator or any authenticator app, at every sign-in; the locked pages ask for the code).
 *
 * TOTP (RFC 6238), what every authenticator app speaks: a random secret is shared once, by the QR
 * code; every 30 seconds both sides take HMAC-SHA1(secret, the number of 30-second steps since
 * 1970) and keep 6 digits of it. Same secret and same clock give the same code, with no network
 * between them. The code for the step before and after is taken too (a phone's clock a little
 * off), and a step once used is never taken again (a code seen over a shoulder cannot be replayed).
 *
 * The secret is kept encrypted (AES-256-GCM) with ADMIN_TOTP_KEY, which is only in the server's
 * .env: a copy of the database alone cannot make codes. Without the key nobody can set the app up
 * (and admins who have it cannot sign in, so set the key before anyone sets it up and never change it).
 *
 * Five wrong codes in a row and codes are refused for 15 minutes (kept on the admin's row, so every
 * process agrees). Ten one-time backup codes are given at setup, kept hashed.
 */

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_TRIES = 5;
export const TOTP_BLOCK_MINUTES = 15;
export const BACKUP_CODE_COUNT = 10;
const ISSUER = 'Wheelers';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code for one 30-second step (RFC 4226's dynamic truncation). */
export function totpCode(secret: Buffer, step: number, digits = TOTP_DIGITS, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 0x1_0000_0000), 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const mac = createHmac(algorithm, secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);

/** The step a code belongs to (now, one before or one after), or null. */
export function matchStep(secret: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = currentStep(now);
  for (const s of [step, step - 1, step + 1]) {
    const expected = Buffer.from(totpCode(secret, s));
    if (timingSafeEqual(expected, Buffer.from(code))) return s;
  }
  return null;
}

/* ── The key ─────────────────────────────────────────────────────────────── */

/** ADMIN_TOTP_KEY: 32 bytes, as 64 hex characters or base64. Null when missing or not 32 bytes. */
function totpKey(): Buffer | null {
  const raw = (process.env.ADMIN_TOTP_KEY ?? '').trim();
  if (!raw) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

export const authenticatorReady = () => totpKey() !== null;

export function encryptSecret(secret: Buffer): string {
  const key = totpKey();
  if (!key) throw new Error('ADMIN_TOTP_KEY is not set (32 bytes, hex or base64).');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}

export function decryptSecret(stored: string): Buffer | null {
  const key = totpKey();
  const [version, iv, tag, body] = stored.split('.');
  if (!key || version !== 'v1' || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]);
  } catch {
    return null;
  }
}

/* ── Setup ───────────────────────────────────────────────────────────────── */

export function newSecret(): Buffer {
  return randomBytes(20);
}

/** What the QR code holds: the app shows "Wheelers (username)" and makes the codes. */
export function otpauthUrl(username: string, secret: Buffer): string {
  const label = encodeURIComponent(`${ISSUER}:${username}`);
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${ISSUER}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
}

/* ── Backup codes ────────────────────────────────────────────────────────── */

const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Ten codes like "k7mq-3xtd", shown once. */
export function newBackupCodes(): string[] {
  return Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const chars = [...randomBytes(8)].map((b) => BACKUP_ALPHABET[b % BACKUP_ALPHABET.length]).join('');
    return `${chars.slice(0, 4)}-${chars.slice(4)}`;
  });
}

const normalBackup = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');
/**
 * HMAC with ADMIN_TOTP_KEY, not a plain hash (adversary audit: 31^8 codes, a plain SHA-256 of a
 * database copy is cracked on one GPU in minutes). Null without the key.
 */
export function hashBackupCode(adminId: string, code: string): string | null {
  const key = totpKey();
  if (!key) return null;
  return createHmac('sha256', key).update(`backup:${adminId}:${normalBackup(code)}`).digest('hex');
}
export const looksLikeBackupCode = (code: string) => normalBackup(code).length === 8 && !/^\d+$/.test(normalBackup(code));

/* ── Required ────────────────────────────────────────────────────────────── */

/** ADMIN_AUTHENTICATOR_REQUIRED: off (default: the deploy changes nothing), owners, all. */
export function authenticatorRequired(role: string): boolean {
  // Without a usable key nobody could set the app up: required would shut everyone out (adversary audit).
  if (!authenticatorReady()) return false;
  const mode = (process.env.ADMIN_AUTHENTICATOR_REQUIRED ?? 'off').trim().toLowerCase();
  if (mode === 'all') return true;
  if (mode === 'owners') return role === 'OWNER';
  return false;
}

/* ── Checking a code ─────────────────────────────────────────────────────── */

interface CodeAdmin {
  id: string;
  totpSecret: string | null;
  totpEnabledAt: Date | null;
}

export type CodeCheck =
  | { ok: true; via: 'app' | 'backup' }
  | { ok: false; status: number; error: string; code: string; triesLeft?: number };

const BLOCKED: CodeCheck = { ok: false, status: 429, error: `Too many wrong codes. Try again in ${TOTP_BLOCK_MINUTES} minutes.`, code: 'TOO_MANY_TRIES' };

/**
 * A code from the app (6 digits) or a backup code, for an admin who has the app on.
 *
 * A try is taken BEFORE the code is looked at, in one statement (adversary audit, 11 Dec 2026: with
 * the count after the check, a burst of requests read the row before the fifth wrong one was
 * written, so every guess in the burst was checked). No try left, or blocked: 429, the code is
 * never checked. Right: the count starts again; the step (or the backup code) is spent in the same
 * write, so two requests with one code cannot both pass. Wrong: the try stays taken; the fifth
 * blocks for 15 minutes.
 *
 * count false: the caller limits tries itself (forgot password: per username and IP in Redis, so a
 * stranger cannot use it to lock an admin out of sign-in).
 */
export async function checkAdminCode(admin: CodeAdmin, rawCode: unknown, now = Date.now(), opts: { count?: boolean } = {}): Promise<CodeCheck> {
  const count = opts.count !== false;
  if (!admin.totpEnabledAt || !admin.totpSecret) return { ok: false, status: 409, error: 'The authenticator is not set up.', code: 'NO_AUTHENTICATOR' };
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!code) return { ok: false, status: 400, error: 'Enter the code from your authenticator app.', code: 'CODE_NEEDED' };

  let used = 0;
  if (count) {
    const at = new Date(now);
    const rows = await prisma.$queryRaw<Array<{ totpFails: number }>>`
      UPDATE "AdminUser" SET "totpFails" = "totpFails" + 1
      WHERE id = ${admin.id} AND ("totpBlockedUntil" IS NULL OR "totpBlockedUntil" <= ${at}) AND "totpFails" < ${TOTP_TRIES}
      RETURNING "totpFails"`;
    if (rows.length === 0) return BLOCKED;
    used = rows[0]!.totpFails;
  }

  if (looksLikeBackupCode(code)) {
    const hash = hashBackupCode(admin.id, code);
    if (!hash) return unavailable(admin.id, count);
    // Spent in the same statement it is checked in.
    const spent = await prisma.$executeRaw`
      UPDATE "AdminUser" SET "totpBackupCodes" = array_remove("totpBackupCodes", ${hash}), "totpFails" = 0, "totpBlockedUntil" = NULL
      WHERE id = ${admin.id} AND ${hash} = ANY("totpBackupCodes")`;
    if (spent === 1) return { ok: true, via: 'backup' };
    return count ? wrong(admin.id, used, now) : WRONG;
  }

  const secret = decryptSecret(admin.totpSecret);
  if (!secret) return unavailable(admin.id, count);
  const step = matchStep(secret, code.replace(/\s/g, ''), now);
  if (step === null) return count ? wrong(admin.id, used, now) : WRONG;
  const taken = await prisma.adminUser.updateMany({
    where: { id: admin.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
    data: { totpLastStep: step, totpFails: 0, totpBlockedUntil: null },
  });
  if (taken.count === 1) return { ok: true, via: 'app' };
  // A right code already used is not a guess: the try is given back.
  if (count) await prisma.$executeRaw`UPDATE "AdminUser" SET "totpFails" = GREATEST("totpFails" - 1, 0) WHERE id = ${admin.id}`;
  return { ok: false, status: 403, error: 'That code was just used. Wait for the next one.', code: 'CODE_USED' };
}

/**
 * The code could not be checked (no key, or a secret it cannot read): not a guess, so the try is
 * given back (adversary re-audit: kept, the fifth would leave the row at five with no wait set,
 * refused for good).
 */
async function unavailable(adminId: string, counted: boolean): Promise<CodeCheck> {
  if (counted) await prisma.$executeRaw`UPDATE "AdminUser" SET "totpFails" = GREATEST("totpFails" - 1, 0) WHERE id = ${adminId}`;
  return { ok: false, status: 503, error: 'The authenticator cannot be checked right now.', code: 'AUTHENTICATOR_UNAVAILABLE' };
}

const WRONG: Extract<CodeCheck, { ok: false }> = { ok: false, status: 403, error: 'Wrong code.', code: 'WRONG_CODE' };

async function wrong(adminId: string, used: number, now: number): Promise<CodeCheck> {
  if (used >= TOTP_TRIES) {
    await prisma.adminUser.update({ where: { id: adminId }, data: { totpFails: 0, totpBlockedUntil: new Date(now + TOTP_BLOCK_MINUTES * 60_000) } });
    return BLOCKED;
  }
  return { ...WRONG, triesLeft: TOTP_TRIES - used };
}

/* ── The sign-in ticket ──────────────────────────────────────────────────── */

const TICKET_TYPE = 'wheelers.admin.code-ticket';
export const TICKET_SECONDS = 5 * 60;

/** After the right password, for an admin with the app: good for 5 minutes, only for the code step. */
export function signTicket(adminId: string, jwtSecret: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ sub: adminId, typ: TICKET_TYPE, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + TICKET_SECONDS })).toString('base64url');
  const mac = createHmac('sha256', `${jwtSecret}:${TICKET_TYPE}`).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function readTicket(ticket: unknown, jwtSecret: string, now = Date.now()): { adminId: string; iat: number } | null {
  if (typeof ticket !== 'string') return null;
  const [body, mac] = ticket.split('.');
  if (!body || !mac) return null;
  const expected = createHmac('sha256', `${jwtSecret}:${TICKET_TYPE}`).update(body).digest('base64url');
  if (expected.length !== mac.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { sub?: unknown; typ?: unknown; iat?: unknown; exp?: unknown };
    if (p.typ !== TICKET_TYPE || typeof p.sub !== 'string' || typeof p.exp !== 'number' || typeof p.iat !== 'number') return null;
    if (p.exp <= Math.floor(now / 1000)) return null;
    return { adminId: p.sub, iat: p.iat };
  } catch {
    return null;
  }
}
