import { prisma } from '@wheleers/db';
import { activeGrants } from './access-requests';
import { effectiveAccess, isAdminSwitch, type AdminAccess } from './access';

/**
 * Push notifications for the Wheelers Admin app (Timi, 11 Dec 2026). Off unless ADMIN_PUSH=on.
 *
 * notifyAdmins(kind, { title, body, url }) tells every active admin who switched that kind on and may
 * see its area. It never throws into its caller: a failed push is one warning line, nothing else.
 * Telegram alerts are separate and unchanged.
 *
 * Rules kept here, whatever a caller passes:
 *  - the url must be an /admin/dashboard page (the app opens those); anything else is not sent
 *  - the lock screen has no names, phones or amounts: callers send fixed words, and digit runs and
 *    money signs are taken out as a second guard
 *  - admin tokens go in their own Expo request (the admin app is a separate Expo project), never
 *    mixed with rider or driver tokens, on the Android channel "admin-alerts"
 *  - Expo's DeviceNotRegistered (answer or receipt) turns that device off
 */

export const ADMIN_PUSH_CHANNEL = 'admin-alerts';
const EXPO_SEND = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS = 'https://exp.host/--/api/v2/push/getReceipts';
const RECEIPT_DELAY_MS = 15_000;
const SEND_TIMEOUT_MS = 8_000;
const CHUNK = 100;
const MAX_DEVICES_PER_ADMIN = 10;

type RedisSend = (...args: string[]) => Promise<unknown>;
let redisSend: RedisSend | null = null;
/** The gateway's Redis, for the per-kind cooldown. Without it (scripts, tests) every push is sent. */
export function useAdminPushRedis(send: RedisSend | null): void { redisSend = send; }
/** These kinds can fire many times a minute (a driver failing face checks again and again); one push a minute is enough. */
export const COOLDOWN_KINDS: readonly string[] = ['face-flag'];
export const COOLDOWN_SECONDS = 60;

/** True when this kind may go out now. Redis down, slow or not given: true (a push is never lost to the cooldown). */
async function cooledDown(kind: string): Promise<boolean> {
  if (!redisSend || !COOLDOWN_KINDS.includes(kind)) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    const set = redisSend('SET', `admin-push:cooldown:${kind}`, '1', 'EX', String(COOLDOWN_SECONDS), 'NX');
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis too slow')), 500); });
    return (await Promise.race([set, late])) === 'OK';
  } catch {
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const adminPushOn = (): boolean => process.env['ADMIN_PUSH']?.trim().toLowerCase() === 'on';

/** Expo's access token is set (enhanced push security): without it nothing is sent, whoever asks. */
export const adminPushTokenSet = (): boolean => Boolean(process.env['ADMIN_EXPO_ACCESS_TOKEN']?.trim());

export type AdminRole = 'OWNER' | 'STAFF' | 'SUPPORT';
interface KindDef { label: string; sees: (role: AdminRole, access: AdminAccess) => boolean }

const notSupport = (role: AdminRole) => role !== 'SUPPORT';
/** Key: label and who may see it (the area it needs, from admin/access and the support desk). */
export const ADMIN_PUSH_KINDS = {
  'sos': { label: 'SOS / safety alert', sees: (_r, a) => a.alerts },
  'support-chat': { label: 'New support chat', sees: () => true },
  'driver-papers': { label: 'Driver papers to review', sees: (r) => notSupport(r) },
  'withdrawal-failed': { label: 'Withdrawal failed or stuck', sees: (r) => notSupport(r) },
  'face-flag': { label: 'Face check flagged', sees: (r) => notSupport(r) },
  'server-down': { label: 'Server down / back', sees: (_r, a) => a['usage-health'] },
  'daily-summary': { label: '09:00 daily summary', sees: (_r, a) => a['usage-health'] },
  'event-found': { label: 'New event found', sees: (_r, a) => a.feed },
  'access-request': { label: 'Access requests', sees: (r) => r === 'OWNER' },
  'new-device-signin': { label: 'Sign-in on a new device', sees: () => true },
  // A crypto identity check waiting for a person (21 Dec 2026): whoever has the Crypto checks tick.
  'crypto-kyc': { label: 'Crypto check to review', sees: (_r, a) => a['crypto-kyc'] },
  // A naira deposit that came up short (XLM fell past the buffer): someone sends the rider the rest.
  'linq': { label: 'Naira deposit to cover', sees: (_r, a) => a['crypto-kyc'] },
  // Rides for later (23 Dec 2026): one booked ahead, and one whose booked driver is not coming.
  'scheduled-ride': { label: 'Scheduled ride booked or dropped', sees: (r) => notSupport(r) },
} satisfies Record<string, KindDef>;
export type AdminPushKind = keyof typeof ADMIN_PUSH_KINDS;
export const ADMIN_PUSH_KIND_KEYS = Object.keys(ADMIN_PUSH_KINDS) as AdminPushKind[];

export function isAdminPushKind(value: unknown): value is AdminPushKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ADMIN_PUSH_KINDS, value);
}

export const EXPO_TOKEN_PATTERN = /^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]{8,120}\]$/;

/** Only the dashboard pages the app opens. */
export function isAdminDashboardUrl(url: unknown): url is string {
  return typeof url === 'string' && url.length <= 200 && /^\/admin\/dashboard(\/[A-Za-z0-9._~\-/]*)?(\?[A-Za-z0-9._~\-=&%]*)?$/.test(url) && !url.includes('..');
}

/** What the admin may see: the role's switches, plus any whole-area grant an owner allowed for now. */
export async function pushAccess(admin: { id: string; role: AdminRole; access: unknown }): Promise<AdminAccess> {
  const access = effectiveAccess(admin.role, admin.access);
  if (admin.role === 'OWNER' || Object.values(access).every(Boolean)) return access;
  for (const grant of await activeGrants(admin.id).catch(() => [])) {
    if (grant.userId === null && isAdminSwitch(grant.area)) access[grant.area] = true;
  }
  return access;
}

export async function kindsFor(admin: { id: string; role: AdminRole; access: unknown }): Promise<AdminPushKind[]> {
  const access = await pushAccess(admin);
  return ADMIN_PUSH_KIND_KEYS.filter((kind) => (ADMIN_PUSH_KINDS[kind] as KindDef).sees(admin.role, access));
}

/** No long digit runs (phones), no money signs with their number, short. */
export function lockScreenText(text: string, max: number): string {
  return String(text ?? '')
    .replace(/[₦$€£]\s?[\d,.]+/g, '')
    .replace(/\+?\d[\d\s-]{5,}\d/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export interface PushNote { title: string; body: string; url: string; /** Only this admin (their own account). */ adminId?: string }
export interface PushDeps {
  fetch: typeof fetch;
  later: (fn: () => Promise<void>, ms: number) => void;
}
const realDeps = (): PushDeps => ({
  fetch: (input, init) => fetch(input, init),
  later: (fn, ms) => { setTimeout(() => { void fn().catch(() => undefined); }, ms).unref?.(); },
});

function expoHeaders(): Record<string, string> {
  const token = process.env['ADMIN_EXPO_ACCESS_TOKEN']?.trim();
  return { accept: 'application/json', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function post(deps: PushDeps, url: string, body: unknown): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await deps.fetch(url, { method: 'POST', headers: expoHeaders(), body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (res.status < 500) return res;
      last = new Error(`Expo answered ${res.status}`);
    } catch (error) {
      last = error;
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw last instanceof Error ? last : new Error('Expo push failed');
}

async function turnOff(token: string): Promise<void> {
  await prisma.adminPushDevice.updateMany({ where: { expoPushToken: token }, data: { enabled: false } }).catch(() => undefined);
}

/** From Expo's PUSH_TOO_MANY_EXPERIENCE_IDS answer: the token groups, one per Expo project. Null when it is not that answer. */
export function experienceGroups(body: unknown): Array<{ experience: string; tokens: string[] }> | null {
  const errors = (body as { errors?: Array<{ code?: string; details?: unknown }> } | null)?.errors;
  const err = errors?.find((e) => e?.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS');
  if (!err || typeof err.details !== 'object' || err.details === null) return null;
  const groups = Object.entries(err.details as Record<string, unknown>)
    .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]))
    .map(([experience, tokens]) => ({ experience, tokens: tokens.filter((t): t is string => typeof t === 'string') }));
  return groups.length >= 2 ? groups : null;
}

/**
 * The tokens to turn off after PUSH_TOO_MANY_EXPERIENCE_IDS: those outside the group whose experience id is
 * ADMIN_EXPO_EXPERIENCE_ID ('@owner/slug'). Only when that id is set and one group matches it. Otherwise none: a
 * foreign or dev-build token registered by any admin must never silence the real admin phones (the groups are then
 * each sent in their own request).
 */
export function oddTokens(body: unknown): string[] {
  const groups = experienceGroups(body);
  const wanted = process.env['ADMIN_EXPO_EXPERIENCE_ID']?.trim();
  if (!groups || !wanted) return [];
  const keep = groups.find((g) => g.experience === wanted);
  return keep ? groups.filter((g) => g !== keep).flatMap((g) => g.tokens) : [];
}

/** Sends to these admin tokens only: one Expo request per 100, never with any other app's tokens. Returns how many were accepted. */
export async function sendToAdminTokens(tokens: string[], note: { title: string; body: string; url: string }, deps: PushDeps = realDeps()): Promise<number> {
  let accepted = 0;
  const send = (tokensToSend: string[]) => post(deps, EXPO_SEND, tokensToSend.map((to) => ({
    to, title: note.title, body: note.body, data: { url: note.url },
    channelId: ADMIN_PUSH_CHANNEL, sound: 'default', priority: 'high',
  })));
  /** Reads Expo's tickets for one request's tokens. */
  const settle = async (part: string[], res: Response): Promise<void> => {
    const payload = (await res.json().catch(() => null)) as { data?: Array<{ status?: string; id?: string; details?: { error?: string } }> } | null;
    if (!res.ok) throw new Error(`Expo push send failed with status ${res.status}`);
    const waiting = new Map<string, string>();
    await Promise.all(part.map(async (token, index) => {
      const ticket = payload?.data?.[index];
      if (!ticket) return;
      if (ticket.status === 'ok') { accepted += 1; if (ticket.id) waiting.set(ticket.id, token); return; }
      if (ticket.details?.error === 'DeviceNotRegistered') await turnOff(token);
    }));
    if (waiting.size > 0) {
      deps.later(async () => {
        const r = await post(deps, EXPO_RECEIPTS, { ids: [...waiting.keys()] });
        const receipts = ((await r.json().catch(() => null)) as { data?: Record<string, { status?: string; details?: { error?: string } }> } | null)?.data ?? {};
        for (const [id, token] of waiting) {
          if (receipts[id]?.status === 'error' && receipts[id]?.details?.error === 'DeviceNotRegistered') await turnOff(token);
        }
      }, RECEIPT_DELAY_MS);
    }
  };
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const part = tokens.slice(i, i + CHUNK);
    const res = await send(part);
    // Expo refuses a request mixing tokens of different projects (PUSH_TOO_MANY_EXPERIENCE_IDS). With the admin app's
    // project named (ADMIN_EXPO_EXPERIENCE_ID) the other projects' tokens go off and the rest are sent again, once.
    // Without it nothing is turned off: each project's tokens are sent in a request of their own.
    const errBody = res.status === 400 ? await res.clone().json().catch(() => null) : null;
    const groups = errBody ? experienceGroups(errBody) : null;
    if (!groups) { await settle(part, res); continue; }
    const odd = oddTokens(errBody);
    if (odd.length > 0) {
      for (const token of odd) await turnOff(token);
      const rest = part.filter((token) => !odd.includes(token));
      if (rest.length > 0) {
        try { await settle(rest, await send(rest)); } catch (error) {
          console.warn('[admin-push] resend after turning devices off failed', { error: error instanceof Error ? error.message : String(error) });
        }
      }
      continue;
    }
    const seen = new Set(groups.flatMap((g) => g.tokens));
    const parts = [...groups.map((g) => g.tokens.filter((t) => part.includes(t))), part.filter((t) => !seen.has(t))].filter((g) => g.length > 0);
    for (const group of parts) {
      try { await settle(group, await send(group)); } catch (error) {
        console.warn('[admin-push] one project\'s tokens not sent', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return accepted;
}

let warnedNoToken = false;
/** For tests: lets the once-per-process warning be seen again. */
export const resetNoTokenWarning = (): void => { warnedNoToken = false; };

/**
 * Tell the admins who chose this kind and may see its area. Never throws. Returns how many phones it
 * went to (0 when off, nobody chose it, or anything failed).
 */
export async function notifyAdmins(kind: AdminPushKind, note: PushNote, deps?: PushDeps): Promise<number> {
  try {
    if (!adminPushOn()) return 0;
    // Expo's enhanced push security needs this token; without it a leaked device token lets anyone send fake admin alerts.
    if (!process.env['ADMIN_EXPO_ACCESS_TOKEN']?.trim()) {
      if (!warnedNoToken) { warnedNoToken = true; console.warn('[admin-push] ADMIN_PUSH is on but ADMIN_EXPO_ACCESS_TOKEN is not set: nothing is sent'); }
      return 0;
    }
    if (!isAdminPushKind(kind)) { console.warn('[admin-push] unknown kind', { kind }); return 0; }
    if (!isAdminDashboardUrl(note.url)) { console.warn('[admin-push] refused: not a dashboard page', { kind }); return 0; }
    const title = lockScreenText(note.title, 80);
    const body = lockScreenText(note.body, 160);
    if (!title) return 0;
    if (!(await cooledDown(kind))) return 0;

    const chosen = await prisma.adminNotificationSetting.findMany({
      where: { kind, on: true, ...(note.adminId ? { adminId: note.adminId } : {}) },
      select: { adminId: true },
      take: 500,
    });
    if (chosen.length === 0) return 0;
    const admins = await prisma.adminUser.findMany({
      where: { id: { in: chosen.map((c) => c.adminId) }, active: true },
      select: { id: true, role: true, access: true },
    });
    const def = ADMIN_PUSH_KINDS[kind] as KindDef;
    const who: string[] = [];
    for (const admin of admins) {
      if (def.sees(admin.role, await pushAccess(admin))) who.push(admin.id);
    }
    if (who.length === 0) return 0;
    const devices = await prisma.adminPushDevice.findMany({ where: { adminId: { in: who }, enabled: true }, select: { expoPushToken: true }, take: 2000 });
    if (devices.length === 0) return 0;
    return await sendToAdminTokens(devices.map((d) => d.expoPushToken), { title, body, url: note.url }, deps);
  } catch (error) {
    console.warn('[admin-push] not sent', { kind, error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
}

/** Fire and forget for hooks: the caller's work never waits on it or fails because of it. */
export function notifyAdminsLater(kind: AdminPushKind, note: PushNote): void {
  if (!adminPushOn()) return;
  void notifyAdmins(kind, note);
}

/** One admin's own phones, whatever they chose (the "Test notification"). */
export async function testPush(adminId: string, deps?: PushDeps): Promise<{ sent: number; devices: number }> {
  // The same refusal as notifyAdmins: without Expo's access token a leaked device token could send fake alerts.
  if (adminPushOn() && !process.env['ADMIN_EXPO_ACCESS_TOKEN']?.trim()) {
    console.warn('[admin-push] test not sent: ADMIN_EXPO_ACCESS_TOKEN is not set');
    return { sent: 0, devices: 0 };
  }
  const devices = await prisma.adminPushDevice.findMany({ where: { adminId, enabled: true }, select: { expoPushToken: true }, take: MAX_DEVICES_PER_ADMIN });
  if (devices.length === 0) return { sent: 0, devices: 0 };
  const sent = await sendToAdminTokens(devices.map((d) => d.expoPushToken), { title: 'Wheelers Admin', body: 'Test notification. It works.', url: '/admin/dashboard/account' }, deps);
  return { sent, devices: devices.length };
}

export { MAX_DEVICES_PER_ADMIN };
