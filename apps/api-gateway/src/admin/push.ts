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

export const adminPushOn = (): boolean => process.env['ADMIN_PUSH']?.trim().toLowerCase() === 'on';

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
  'geo-far': { label: 'Driver tapped far from pickup', sees: (r) => notSupport(r) },
  'server-down': { label: 'Server down / back', sees: (_r, a) => a['usage-health'] },
  'daily-summary': { label: '09:00 daily summary', sees: (_r, a) => a['usage-health'] },
  'event-found': { label: 'New event found', sees: (_r, a) => a.feed },
  'access-request': { label: 'Access requests', sees: (r) => r === 'OWNER' },
  'new-device-signin': { label: 'Sign-in on a new device', sees: () => true },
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

/** Sends to these admin tokens only: one Expo request per 100, never with any other app's tokens. Returns how many were accepted. */
export async function sendToAdminTokens(tokens: string[], note: { title: string; body: string; url: string }, deps: PushDeps = realDeps()): Promise<number> {
  let accepted = 0;
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const part = tokens.slice(i, i + CHUNK);
    const res = await post(deps, EXPO_SEND, part.map((to) => ({
      to, title: note.title, body: note.body, data: { url: note.url },
      channelId: ADMIN_PUSH_CHANNEL, sound: 'default', priority: 'high',
    })));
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
  }
  return accepted;
}

/**
 * Tell the admins who chose this kind and may see its area. Never throws. Returns how many phones it
 * went to (0 when off, nobody chose it, or anything failed).
 */
export async function notifyAdmins(kind: AdminPushKind, note: PushNote, deps?: PushDeps): Promise<number> {
  try {
    if (!adminPushOn()) return 0;
    if (!isAdminPushKind(kind)) { console.warn('[admin-push] unknown kind', { kind }); return 0; }
    if (!isAdminDashboardUrl(note.url)) { console.warn('[admin-push] refused: not a dashboard page', { kind }); return 0; }
    const title = lockScreenText(note.title, 80);
    const body = lockScreenText(note.body, 160);
    if (!title) return 0;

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
  const devices = await prisma.adminPushDevice.findMany({ where: { adminId, enabled: true }, select: { expoPushToken: true }, take: MAX_DEVICES_PER_ADMIN });
  if (devices.length === 0) return { sent: 0, devices: 0 };
  const sent = await sendToAdminTokens(devices.map((d) => d.expoPushToken), { title: 'Wheelers Admin', body: 'Test notification. It works.', url: '/admin/dashboard/account' }, deps);
  return { sent, devices: devices.length };
}

export { MAX_DEVICES_PER_ADMIN };
