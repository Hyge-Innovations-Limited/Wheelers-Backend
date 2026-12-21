import { createHmac } from 'node:crypto';
import { cleanFreeText, prisma } from '@wheleers/db';
import { cryptoKycConfigFromEnv, KYC_ATTEMPTS_PER_DAY, KYC_DAILY_LIMIT_NGN, kycAllowed, type CryptoKycConfig } from './config';
import { lookupKycSession, premblySignatureOk, startKycSession, webhookSessionId, type LookupAnswer } from './prembly-kyc';
import { cleanNin, ninHash, type NinLiveAnswer } from '../verification/rider-nin';

/**
 * The crypto identity check (plan: memory/plans/2026-12-20-linq-crypto-kyc.md, designs OK'd by Timi 21 Dec 2026).
 *
 * 1. The rider sends their details, BVN and NIN (POST /crypto-kyc/start). The NIN (Timi, 21 Dec 2026: taken once,
 *    here, so the Naira screen never asks) is checked with Prembly's NIN lookup against the legal name first, then,
 *    once the check has started, handed to our naira partner (Linq) once. Never kept: only the rider-NIN fields
 *    (last 4, status, keyed hash) the NIN lookup already writes. Builds before 21 Dec send no NIN and still work.
 *    We check the rest, refuse a BVN already verified on another account before paying Prembly, and start a Prembly session with the BVN set by us. The phone gets the
 *    session link and opens it: Prembly takes the live selfie and matches it to the BVN photo, then screens the name
 *    it holds against sanctions and PEP lists.
 * 2. Prembly's webhook (or the rider's "check now", or our job every few minutes) makes us look the session up with
 *    our secret key. Only that answer moves anything:
 *      verified → VERIFIED (tier 1, ₦75,000 a day), the rider told everywhere at once
 *      failed   → FAILED ("We couldn't verify you"), the rider may try again: 3 tries a day
 *      review   → REVIEW, Timi and Ike emailed; never approved by a clock running out
 *      expired  → back to NONE
 * 3. One BVN, one account: its keyed hash is kept only when verified, under a lock, so two accounts verifying the
 *    same BVN at the same moment never both get it.
 *
 * Kept: name and date of birth as typed, address, state, the BVN's last 4 and keyed hash, Prembly's session id and
 * score, who reviewed it. Never kept: the full BVN, the selfie, the BVN photo (Prembly holds those).
 */

export type KycStatus = 'NONE' | 'PENDING' | 'REVIEW' | 'VERIFIED' | 'FAILED' | 'REJECTED';

export class CryptoKycError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/** Nigeria's 36 states and the FCT, as the app lists them. */
export const NG_STATES = [
  'Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue', 'Borno', 'Cross River', 'Delta', 'Ebonyi', 'Edo',
  'Ekiti', 'Enugu', 'FCT', 'Gombe', 'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi', 'Kogi', 'Kwara', 'Lagos', 'Nasarawa',
  'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo', 'Plateau', 'Rivers', 'Sokoto', 'Taraba', 'Yobe', 'Zamfara',
] as const;

export const KYC_ERRORS = {
  NOT_AVAILABLE: 'Crypto is not available yet.',
  NAME: 'Enter your full legal name: first and last name.',
  DOB: 'Enter your date of birth.',
  AGE: 'You must be 18 or older.',
  ADDRESS: 'Enter your home address.',
  STATE: 'Pick your state.',
  BVN: 'Your BVN is 11 digits.',
  CONSENT: 'Tick the box to agree.',
  NEED_EMAIL: 'Add your email first.',
  IN_USE: 'This BVN is already verified on another Wheelers account.',
  TOO_MANY: 'No attempts left today. Try again tomorrow.',
  IN_REVIEW: "We're already checking your details.",
  ALREADY: "You're already verified.",
  UNAVAILABLE: "We couldn't start the check right now. Try again in a few minutes.",
  REFUSED: "We couldn't start the check with this BVN. Check it and try again.",
  NIN: 'Your NIN is 11 digits.',
  NIN_NOT_FOUND: "We couldn't find this NIN. Check the 11 digits.",
  NIN_OTHER_NAME: "This NIN isn't in the name above. Check your NIN or your name.",
  NIN_NOT_YOURS: "This isn't the NIN on your Wheelers account.",
  NIN_IN_USE: 'This NIN is already on another Wheelers account.',
  NIN_SUSPENDED: "We couldn't verify this NIN. Check it and try again.",
  NIN_TOO_MANY: 'Too many NIN tries today. Try again tomorrow.',
  NIN_UNCHECKED: "We couldn't check your NIN right now. Try again in a few minutes.",
} as const;

/** Why a check did not pass, in the rider's words (the Try again screen). */
export const FAIL_REASONS: Record<string, string> = {
  NO_MATCH: "Your selfie didn't match the photo on your BVN.",
  IN_USE: KYC_ERRORS.IN_USE,
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** A session nobody finished is let go after this (the rider starts again). */
const SESSION_LIFE_MS = DAY_MS;
/** A review over this long is emailed again (Timi, 20 Dec: approve in under 5 minutes). */
const REVIEW_NUDGE_MS = 5 * 60 * 1000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The BVN as kept: keyed hash (as ninHash). Without the secret, 11 digits could be tried one by one. */
export function bvnHash(bvn: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.NIN_HASH_SECRET?.trim() || env.JWT_SECRET?.trim();
  return secret ? createHmac('sha256', secret).update(`bvn:${bvn}`).digest('hex') : null;
}

export function cleanBvn(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw);
  if (text.length > 40) return null;
  const digits = text.replace(/[\s-]/g, '');
  return /^\d{11}$/.test(digits) ? digits : null;
}

/** A legal name: letters (any language), spaces, ' - and . only; at least two words. Null when it is not one. */
export function cleanLegalName(raw: unknown): { full: string; first: string; last: string } | null {
  if (typeof raw !== 'string') return null;
  const text = Array.from(cleanFreeText(raw.slice(0, 400)).replace(/\s+/g, ' ').trim()).slice(0, 80).join('').trim();
  if (!/^[\p{L}][\p{L}\p{M}' .-]*$/u.test(text)) return null;
  const parts = text.split(' ').filter((w) => /\p{L}/u.test(w));
  if (parts.length < 2) return null;
  return { full: parts.join(' '), first: parts[0]!, last: parts[parts.length - 1]! };
}

/** YYYY-MM-DD (or DD/MM/YYYY, as the design shows it), a real day; with the age in whole years. */
export function cleanDob(raw: unknown, now = new Date()): { dob: string; age: number } | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  let y: number, m: number, d: number;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else {
    match = /^(\d{1,2})\s*\/\s*(\d{1,2})\s*\/\s*(\d{4})$/.exec(text);
    if (!match) return null;
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() < m - 1 || (now.getUTCMonth() === m - 1 && now.getUTCDate() < d)) age -= 1;
  if (age < 0 || age > 120) return null;
  return { dob: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, age };
}

export function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = Array.from(cleanFreeText(raw.slice(0, 800)).replace(/\s+/g, ' ').trim()).slice(0, 200).join('').trim();
  return text.length >= 5 && /\p{L}/u.test(text) ? text : null;
}

export function cleanState(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const want = raw.trim().toLowerCase().replace(/\s+state$/, '').replace(/^abuja$|^federal capital territory$/, 'fct');
  return NG_STATES.find((s) => s.toLowerCase() === want) ?? null;
}

type User = { id: string; phone?: string | null; role?: string | null; name?: string | null; email?: string | null };

export interface KycNotify {
  /** The rider: verified (push, in-app, email, WhatsApp) or not passed (push, in-app). Never throws. */
  rider(userId: string, outcome: 'VERIFIED' | 'FAILED' | 'REJECTED', reason?: string | null): Promise<void>;
  /** Timi and Ike: a check needs a person. Never throws. */
  reviewers(userId: string, why: string, second?: boolean): Promise<void>;
}

export interface CryptoKycDeps {
  config?: CryptoKycConfig | null;
  fetchImpl?: typeof fetch;
  notify?: KycNotify;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /** Prembly's NIN lookup against the name, waited for (checkRiderNinLive with mustCheck). */
  ninCheck?: (userId: string, nin: string, fullName: string) => Promise<NinLiveAnswer>;
  /** Gives the checked NIN to Linq once (linq.handOverNin). Never throws. */
  handOverNin?: (user: User, nin: string) => Promise<boolean>;
}

export function createCryptoKyc(deps: CryptoKycDeps = {}) {
  const config = deps.config === undefined ? cryptoKycConfigFromEnv() : deps.config;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const notify = deps.notify;

  const allowed = (user: User) => kycAllowed(config, user);

  /** Tries in the last 24 hours that reached Prembly (one of ours failing is not the rider's try). */
  async function triesToday(userId: string): Promise<number> {
    return prisma.cryptoKycAttempt.count({ where: { userId, createdAt: { gte: new Date(now().getTime() - DAY_MS) }, NOT: { status: 'ERROR' } } });
  }

  async function status(user: User) {
    if (!allowed(user)) return { enabled: false as const };
    const [kyc, used, profile] = await Promise.all([
      prisma.cryptoKyc.findUnique({ where: { userId: user.id } }),
      triesToday(user.id),
      prisma.user.findUnique({ where: { id: user.id }, select: { name: true, email: true } }),
    ]);
    const state = (kyc?.status ?? 'NONE') as KycStatus;
    return {
      enabled: true as const,
      status: state,
      tier: kyc?.tier ?? 0,
      dailyLimitNgn: state === 'VERIFIED' ? KYC_DAILY_LIMIT_NGN : 0,
      attemptsLeft: Math.max(0, KYC_ATTEMPTS_PER_DAY - used),
      reason: state === 'FAILED' ? FAIL_REASONS[kyc?.rejectReason ?? ''] ?? FAIL_REASONS.NO_MATCH : state === 'REJECTED' ? kyc?.rejectReason ?? null : null,
      // Failed: why, as a code the app puts in its own words (NO_MATCH, IN_USE).
      reasonCode: state === 'FAILED' ? (kyc?.rejectReason && kyc.rejectReason in FAIL_REASONS ? kyc.rejectReason : 'NO_MATCH') : null,
      verifiedAt: kyc?.verifiedAt?.toISOString() ?? null,
      // The Details screen: the name from the profile, editable; the email is never asked again (Timi, 21 Dec).
      prefill: { legalName: kyc?.legalName ?? profile?.name ?? '' },
      needsEmail: !profile?.email,
    };
  }

  /** Whether this rider may hold a crypto wallet: verified, or the check is off. */
  async function walletAllowed(user: User): Promise<boolean> {
    if (!config) return true;
    if (!allowed(user)) return config.mode === 'testers';
    const kyc = await prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { status: true } });
    return kyc?.status === 'VERIFIED';
  }

  async function start(user: User, body: unknown, meta: { ip?: string | null; device?: string | null } = {}) {
    if (!config || !allowed(user)) throw new CryptoKycError('NOT_AVAILABLE', KYC_ERRORS.NOT_AVAILABLE, 403);
    const b = isObject(body) ? body : {};
    const name = cleanLegalName(b.legalName);
    if (!name) throw new CryptoKycError('NAME', KYC_ERRORS.NAME);
    const dob = cleanDob(b.dob, now());
    if (!dob) throw new CryptoKycError('DOB', KYC_ERRORS.DOB);
    if (dob.age < 18) throw new CryptoKycError('AGE', KYC_ERRORS.AGE);
    const address = cleanAddress(b.address);
    if (!address) throw new CryptoKycError('ADDRESS', KYC_ERRORS.ADDRESS);
    const state = cleanState(b.state);
    if (!state) throw new CryptoKycError('STATE', KYC_ERRORS.STATE);
    const bvn = cleanBvn(b.bvn);
    if (!bvn) throw new CryptoKycError('BVN', KYC_ERRORS.BVN);
    // The NIN: required from builds that send it (every build from 21 Dec); older builds send none.
    const ninSent = b.nin !== undefined && b.nin !== null && b.nin !== '';
    const nin = ninSent ? cleanNin(b.nin) : null;
    if (ninSent && !nin) throw new CryptoKycError('NIN', KYC_ERRORS.NIN);
    if (b.consent !== true) throw new CryptoKycError('CONSENT', KYC_ERRORS.CONSENT);
    const hash = bvnHash(bvn, env);
    if (!hash) throw new CryptoKycError('UNAVAILABLE', KYC_ERRORS.UNAVAILABLE, 503);

    const profile = await prisma.user.findUnique({ where: { id: user.id }, select: { email: true, ninStatus: true, ninHash: true } });
    const email = profile?.email?.trim();
    if (!email) throw new CryptoKycError('NEED_EMAIL', KYC_ERRORS.NEED_EMAIL, 409);

    if (nin) {
      // Verified at sign-up already: it must be that same NIN (the lookup would not run again to tell).
      const mine = ninHash(nin, env);
      if (profile?.ninStatus === 'VERIFIED' && profile.ninHash && mine && profile.ninHash !== mine) {
        throw new CryptoKycError('NIN_NOT_YOURS', KYC_ERRORS.NIN_NOT_YOURS, 422);
      }
      if (profile?.ninStatus !== 'VERIFIED') {
        if (!deps.ninCheck) throw new CryptoKycError('NIN_UNCHECKED', KYC_ERRORS.NIN_UNCHECKED, 503);
        const answer = await deps.ninCheck(user.id, nin, name.full);
        if (!answer.ok) {
          const code = answer.code === 'NIN_INVALID' ? 'NIN' : answer.code;
          throw new CryptoKycError(code, KYC_ERRORS[code], code === 'NIN_UNCHECKED' ? 503 : code === 'NIN_TOO_MANY' ? 429 : 422);
        }
      }
    }

    // Under a lock on the rider: two taps at once never both get past the limit (each try costs money).
    const attempt = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crypto-kyc:${user.id}`}))`;
      const kyc = await tx.cryptoKyc.findUnique({ where: { userId: user.id }, select: { status: true } });
      if (kyc?.status === 'VERIFIED') throw new CryptoKycError('ALREADY', KYC_ERRORS.ALREADY, 409);
      if (kyc?.status === 'REVIEW') throw new CryptoKycError('IN_REVIEW', KYC_ERRORS.IN_REVIEW, 409);
      const used = await tx.cryptoKycAttempt.count({ where: { userId: user.id, createdAt: { gte: new Date(now().getTime() - DAY_MS) }, NOT: { status: 'ERROR' } } });
      if (used >= KYC_ATTEMPTS_PER_DAY) throw new CryptoKycError('TOO_MANY', KYC_ERRORS.TOO_MANY, 429);
      // Verified on another account: refused before Prembly is asked (and paid). It uses up a try, so the
      // refusal cannot be used to test which BVNs are on Wheelers.
      const taken = await tx.cryptoKyc.findFirst({ where: { bvnHash: hash, status: 'VERIFIED', NOT: { userId: user.id } }, select: { id: true } });
      if (taken) {
        await tx.cryptoKycAttempt.create({
          data: { userId: user.id, bvnLast4: bvn.slice(-4), bvnHash: hash, status: 'FAILED', reason: 'IN_USE', settledAt: now(), ip: meta.ip?.slice(0, 64) ?? null },
        });
        return null;
      }
      return tx.cryptoKycAttempt.create({
        data: {
          userId: user.id,
          bvnLast4: bvn.slice(-4),
          bvnHash: hash,
          ip: meta.ip?.slice(0, 64) ?? null,
          device: meta.device ? cleanFreeText(meta.device.slice(0, 400)).slice(0, 120) : null,
        },
      });
    });

    if (!attempt) throw new CryptoKycError('IN_USE', KYC_ERRORS.IN_USE, 409);

    const answer = await startKycSession(config, { firstName: name.first, lastName: name.last, email, bvn }, fetchImpl);
    if (answer.kind !== 'ok') {
      await prisma.cryptoKycAttempt.update({ where: { id: attempt.id }, data: { status: 'ERROR', reason: answer.detail.slice(0, 300), settledAt: now() } });
      console.warn('[crypto-kyc] Prembly did not start a session', { userId: user.id, kind: answer.kind, detail: answer.detail });
      if (answer.kind === 'refused') throw new CryptoKycError('REFUSED', KYC_ERRORS.REFUSED, 422);
      throw new CryptoKycError('UNAVAILABLE', KYC_ERRORS.UNAVAILABLE, 503);
    }
    const details = { legalName: name.full, dob: dob.dob, address, state, bvnLast4: bvn.slice(-4), consentAt: now(), sessionId: answer.sessionId };
    await prisma.$transaction([
      prisma.cryptoKycAttempt.update({ where: { id: attempt.id }, data: { sessionId: answer.sessionId } }),
      prisma.cryptoKyc.upsert({
        where: { userId: user.id },
        create: { userId: user.id, status: 'PENDING', ...details },
        update: { status: 'PENDING', ...details, rejectReason: null, confidence: null },
      }),
    ]);
    // To Linq once, behind the rider's back: the Naira screen asks only if this did not go through.
    if (nin && deps.handOverNin) void deps.handOverNin(user, nin).catch(() => false);
    return { sessionUrl: answer.sessionUrl, doneUrl: config.doneUrl, status: 'PENDING' as const };
  }

  type Settled = 'VERIFIED' | 'FAILED' | 'REVIEW' | 'EXPIRED' | 'PENDING' | 'UNKNOWN' | 'ERROR';

  /** Look one session up and move the rider on. Safe to run any number of times, from anywhere. */
  async function settle(sessionId: string): Promise<Settled> {
    if (!config) return 'UNKNOWN';
    const attempt = await prisma.cryptoKycAttempt.findUnique({ where: { sessionId } });
    if (!attempt) return 'UNKNOWN';
    if (attempt.status === 'VERIFIED' || attempt.status === 'FAILED' || attempt.status === 'EXPIRED') return attempt.status;
    const answer: LookupAnswer = await lookupKycSession(config, sessionId, fetchImpl);
    const old = now().getTime() - attempt.createdAt.getTime() > SESSION_LIFE_MS;
    if (answer.kind === 'error') {
      console.warn('[crypto-kyc] session lookup failed', { sessionId, detail: answer.detail });
      return 'ERROR';
    }
    let next: 'VERIFIED' | 'FAILED' | 'REVIEW' | 'EXPIRED';
    if (answer.kind === 'not_found' || answer.kind === 'pending') {
      if (!old || attempt.status === 'REVIEW') return 'PENDING';
      next = 'EXPIRED';
    } else if (answer.kind === 'verified') {
      next = config.reviewBelow !== null && answer.confidence !== null && answer.confidence < config.reviewBelow ? 'REVIEW' : 'VERIFIED';
    } else if (answer.kind === 'failed') next = 'FAILED';
    else if (answer.kind === 'review') next = 'REVIEW';
    else next = 'EXPIRED';
    if (next === 'REVIEW' && attempt.status === 'REVIEW') return 'REVIEW';
    const result = 'result' in answer ? answer.result.slice(0, 60) : 'NOT_FOUND';
    const confidence = 'confidence' in answer ? answer.confidence : null;

    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crypto-kyc:${attempt.userId}`}))`;
      if (next === 'VERIFIED') await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${attempt.bvnHash}))`;
      const fresh = await tx.cryptoKycAttempt.findUnique({ where: { id: attempt.id } });
      if (!fresh || fresh.status === 'VERIFIED' || fresh.status === 'FAILED' || fresh.status === 'EXPIRED') return null;
      let final: typeof next = next;
      let reason: string | null = next === 'FAILED' ? 'NO_MATCH' : null;
      if (next === 'VERIFIED') {
        const taken = await tx.cryptoKyc.findFirst({ where: { bvnHash: attempt.bvnHash, status: 'VERIFIED', NOT: { userId: attempt.userId } }, select: { id: true } });
        if (taken) {
          final = 'FAILED';
          reason = 'IN_USE';
        }
      }
      await tx.cryptoKycAttempt.update({
        where: { id: attempt.id },
        data: { status: final, result, confidence, reason, settledAt: final === 'REVIEW' ? null : now() },
      });
      const kyc = await tx.cryptoKyc.findUnique({ where: { userId: attempt.userId } });
      // Only the rider's latest session moves them; a verified rider is never moved back by an old one.
      if (!kyc || kyc.sessionId !== sessionId || kyc.status === 'VERIFIED' || kyc.status === 'REJECTED') return { final, moved: false, reason };
      if (final === 'VERIFIED') {
        await tx.cryptoKyc.update({ where: { id: kyc.id }, data: { status: 'VERIFIED', tier: 1, bvnHash: attempt.bvnHash, confidence, verifiedAt: now(), reviewSince: null, rejectReason: null } });
      } else if (final === 'FAILED') {
        await tx.cryptoKyc.update({ where: { id: kyc.id }, data: { status: 'FAILED', confidence, rejectReason: reason } });
      } else if (final === 'REVIEW') {
        await tx.cryptoKyc.update({ where: { id: kyc.id }, data: { status: 'REVIEW', confidence, reviewSince: kyc.reviewSince ?? now() } });
      } else {
        await tx.cryptoKyc.update({ where: { id: kyc.id }, data: { status: 'NONE' } });
      }
      return { final, moved: true, reason };
    });
    if (!outcome) return (await prisma.cryptoKycAttempt.findUnique({ where: { id: attempt.id }, select: { status: true } }))?.status as Settled ?? 'UNKNOWN';
    if (outcome.moved && notify) {
      if (outcome.final === 'VERIFIED') await notify.rider(attempt.userId, 'VERIFIED');
      else if (outcome.final === 'FAILED') await notify.rider(attempt.userId, 'FAILED', FAIL_REASONS[outcome.reason ?? 'NO_MATCH']);
      else if (outcome.final === 'REVIEW') {
        await notify.reviewers(attempt.userId, reviewWhy(result, confidence));
      }
    }
    return outcome.final;
  }

  /**
   * Prembly's webhook. The signature only proves the body was not changed (public key), so the body is never
   * believed: we take the session id from it and look the session up ourselves. Replies at once; the look-up runs
   * after (Prembly waits 10 seconds and wants exactly 200).
   */
  function webhook(rawBody: Buffer, signature: string | string[] | undefined): { status: number; sessionId: string | null; done: Promise<unknown> } {
    if (!config) return { status: 404, sessionId: null, done: Promise.resolve() };
    if (!premblySignatureOk(rawBody, signature, config.publicKeys)) return { status: 401, sessionId: null, done: Promise.resolve() };
    let body: unknown = null;
    try { body = JSON.parse(rawBody.toString('utf8')); } catch { body = null; }
    const sessionId = webhookSessionId(body);
    if (!sessionId) return { status: 200, sessionId: null, done: Promise.resolve() };
    const done = settle(sessionId).catch((error) => console.warn('[crypto-kyc] webhook settle failed', { sessionId, error: error instanceof Error ? error.message : String(error) }));
    return { status: 200, sessionId, done };
  }

  /** The rider's "check now" (the app, back from Prembly's page): their own latest session only. */
  async function refresh(user: User) {
    if (!allowed(user)) throw new CryptoKycError('NOT_AVAILABLE', KYC_ERRORS.NOT_AVAILABLE, 403);
    const kyc = await prisma.cryptoKyc.findUnique({ where: { userId: user.id }, select: { sessionId: true, status: true } });
    if (kyc?.sessionId && (kyc.status === 'PENDING' || kyc.status === 'REVIEW')) await settle(kyc.sessionId);
    return status(user);
  }

  const lastLooked = new Map<string, number>();
  const nudged = new Set<string>();

  /** Every few minutes, on one process: sessions no webhook settled, and reviews waiting too long. */
  async function runJobs(): Promise<void> {
    if (!config) return;
    const t = now().getTime();
    const open = await prisma.cryptoKycAttempt.findMany({
      where: {
        sessionId: { not: null },
        OR: [
          { status: 'STARTED', createdAt: { gte: new Date(t - SESSION_LIFE_MS - 2 * 60 * 60 * 1000), lte: new Date(t - 2 * 60 * 1000) } },
          { status: 'REVIEW', createdAt: { gte: new Date(t - 30 * DAY_MS) } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: { sessionId: true, status: true },
    });
    let looked = 0;
    for (const a of open) {
      if (looked >= 40) break;
      const id = a.sessionId!;
      // A review is looked at every 10 minutes (Prembly's analyst may decide it); a started one every 3.
      const gap = a.status === 'REVIEW' ? 10 * 60 * 1000 : 3 * 60 * 1000;
      if (t - (lastLooked.get(id) ?? 0) < gap) continue;
      lastLooked.set(id, t);
      looked += 1;
      await settle(id).catch((error) => console.warn('[crypto-kyc] job settle failed', { sessionId: id, error: error instanceof Error ? error.message : String(error) }));
    }
    // Stale STARTED rows older than a day and two hours: nothing more will happen to them.
    await prisma.cryptoKycAttempt.updateMany({ where: { status: 'STARTED', createdAt: { lt: new Date(t - SESSION_LIFE_MS - 2 * 60 * 60 * 1000) } }, data: { status: 'EXPIRED', settledAt: now() } });
    // A review waiting over 5 minutes: emailed again, once.
    if (notify) {
      const waiting = await prisma.cryptoKyc.findMany({ where: { status: 'REVIEW', reviewSince: { lt: new Date(t - REVIEW_NUDGE_MS) } }, select: { userId: true, reviewSince: true }, take: 50 });
      for (const w of waiting) {
        const key = `${w.userId}:${w.reviewSince?.getTime()}`;
        if (nudged.has(key)) continue;
        nudged.add(key);
        await notify.reviewers(w.userId, `Waiting ${Math.round((t - (w.reviewSince?.getTime() ?? t)) / 60000)} minutes.`, true);
      }
    }
    if (lastLooked.size > 5000) lastLooked.clear();
    if (nudged.size > 5000) nudged.clear();
  }

  /* ── Admin (Timi and Ike, D5): the review queue ── */

  /** Why a check waits for a person, in one line (the reviewers' email and the admin queue say the same). */
  function reviewWhy(result: string, confidence: number | null): string {
    const passed = ['VERIFIED', 'PASSED', 'APPROVED'].includes(result.toUpperCase());
    const below = config?.reviewBelow ?? null;
    return passed && below !== null && confidence !== null && confidence < below
      ? `Prembly passed it, but the face score is ${confidence} (under ${below}).`
      : `Prembly sent it for review (${result}): a possible sanctions or PEP match, or a borderline face.`;
  }

  async function adminList(filter: { status?: string | null; limit?: number; offset?: number }) {
    const wanted = filter.status && ['REVIEW', 'PENDING', 'VERIFIED', 'FAILED', 'REJECTED'].includes(filter.status) ? filter.status : 'REVIEW';
    const rows = await prisma.cryptoKyc.findMany({
      where: { status: wanted },
      orderBy: wanted === 'REVIEW' ? { reviewSince: 'asc' } : { updatedAt: 'desc' },
      take: Math.min(Math.max(filter.limit ?? 50, 1), 200),
      skip: Math.max(filter.offset ?? 0, 0),
    });
    const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, name: true, phone: true } });
    const sessionIds = rows.map((r) => r.sessionId).filter((id): id is string => !!id);
    const attempts = sessionIds.length ? await prisma.cryptoKycAttempt.findMany({ where: { sessionId: { in: sessionIds } }, select: { sessionId: true, result: true, confidence: true } }) : [];
    const attemptBy = new Map(attempts.map((a) => [a.sessionId, a]));
    const byId = new Map(users.map((u) => [u.id, u]));
    const counts = await prisma.cryptoKyc.groupBy({ by: ['status'], _count: { _all: true } });
    const t = now().getTime();
    return {
      status: wanted,
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      people: rows.map((r) => ({
        userId: r.userId,
        name: byId.get(r.userId)?.name ?? null,
        phone: byId.get(r.userId)?.phone ?? null,
        legalName: r.legalName,
        dob: r.dob,
        address: r.address,
        state: r.state,
        bvnLast4: r.bvnLast4,
        confidence: r.confidence,
        status: r.status,
        sessionId: r.sessionId,
        why: r.status === 'REVIEW' && r.sessionId && attemptBy.get(r.sessionId) ? reviewWhy(attemptBy.get(r.sessionId)!.result ?? 'UNKNOWN', attemptBy.get(r.sessionId)!.confidence) : null,
        reviewSince: r.reviewSince?.toISOString() ?? null,
        waitingMinutes: r.reviewSince ? Math.floor((t - r.reviewSince.getTime()) / 60000) : null,
        verifiedAt: r.verifiedAt?.toISOString() ?? null,
        reviewedBy: r.reviewedBy,
        reviewedAt: r.reviewedAt?.toISOString() ?? null,
        rejectReason: r.rejectReason,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }

  /** Approve or reject a check waiting for a person. Approving still keeps one BVN to one account. */
  async function adminDecide(adminName: string, userId: string, decision: 'approve' | 'reject', reasonRaw: unknown) {
    const reason = typeof reasonRaw === 'string' ? cleanFreeText(reasonRaw.slice(0, 1000)).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    if (decision === 'reject' && reason.length < 3) throw new CryptoKycError('REASON', 'Give a short reason the rider will see.');
    const kyc = await prisma.cryptoKyc.findUnique({ where: { userId } });
    if (!kyc) throw new CryptoKycError('NOT_FOUND', 'No crypto check for this person.', 404);
    if (kyc.status !== 'REVIEW') throw new CryptoKycError('NOT_WAITING', 'This check is not waiting for a review.', 409);
    const attempt = kyc.sessionId ? await prisma.cryptoKycAttempt.findUnique({ where: { sessionId: kyc.sessionId } }) : null;
    if (!attempt) throw new CryptoKycError('NOT_FOUND', 'No Prembly session for this check.', 404);
    const final = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crypto-kyc:${userId}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${attempt.bvnHash}))`;
      const fresh = await tx.cryptoKyc.findUnique({ where: { userId } });
      if (fresh?.status !== 'REVIEW' || fresh.sessionId !== kyc.sessionId) throw new CryptoKycError('NOT_WAITING', 'This check is not waiting for a review.', 409);
      const at = now();
      if (decision === 'approve') {
        const taken = await tx.cryptoKyc.findFirst({ where: { bvnHash: attempt.bvnHash, status: 'VERIFIED', NOT: { userId } }, select: { id: true } });
        if (taken) throw new CryptoKycError('IN_USE', 'This BVN is already verified on another account.', 409);
        await tx.cryptoKyc.update({ where: { userId }, data: { status: 'VERIFIED', tier: 1, bvnHash: attempt.bvnHash, verifiedAt: at, reviewedBy: adminName, reviewedAt: at, reviewSince: null, rejectReason: null } });
        await tx.cryptoKycAttempt.update({ where: { id: attempt.id }, data: { status: 'VERIFIED', reason: `approved by ${adminName}`.slice(0, 300), settledAt: at } });
        return 'VERIFIED' as const;
      }
      await tx.cryptoKyc.update({ where: { userId }, data: { status: 'REJECTED', reviewedBy: adminName, reviewedAt: at, reviewSince: null, rejectReason: reason } });
      await tx.cryptoKycAttempt.update({ where: { id: attempt.id }, data: { status: 'FAILED', reason: `rejected by ${adminName}: ${reason}`.slice(0, 300), settledAt: at } });
      return 'REJECTED' as const;
    });
    if (notify) await notify.rider(userId, final, final === 'REJECTED' ? reason : null);
    return { status: final };
  }

  return { config, allowed, status, walletAllowed, start, settle, webhook, refresh, runJobs, adminList, adminDecide };
}

export type CryptoKyc = ReturnType<typeof createCryptoKyc>;
