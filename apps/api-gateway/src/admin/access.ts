/**
 * Per-admin switches, set by owners on the Team page (Timi, 9 Dec 2026: Juwon
 * sees the Users list only; Marketplace sees user IDs and details but cannot
 * freeze or sign anyone out, and has no Feed, Blog or Stellar; trip recordings
 * only once an owner allows it).
 *
 * Each switch has a default from the admin's role, which is exactly what that
 * role could do before switches existed, so an admin no owner has touched
 * keeps today's access. An owner's choice is stored on AdminUser.access as
 * { switch: true|false } and wins over the default. Owners always have
 * everything. The Blog stays its own tick (AdminUser.canBlog).
 *
 * The server refuses a switched-off area at the door (index.ts), whatever
 * page or tool asks; the dashboard menu only follows what /admin/me says.
 */

export const ADMIN_SWITCHES = ['users', 'user-details', 'user-actions', 'trip-recordings', 'feed', 'stellar', 'usage-health', 'activity', 'alerts', 'studio', 'downloads', 'crypto-kyc', 'mail', 'campaigns'] as const;
export type AdminSwitch = (typeof ADMIN_SWITCHES)[number];
export type AdminAccess = Record<AdminSwitch, boolean>;

type Role = 'OWNER' | 'STAFF' | 'SUPPORT';

const ROLE_DEFAULTS: Record<Exclude<Role, 'OWNER'>, AdminAccess> = {
  // Staff: the whole dashboard but the owners' pages (trip recordings among them).
  // Usage and Health, Activity and Alerts: on, as before; the Studio and the Excel + Power BI
  // downloads: off, owners only as before (Timi, 10 Dec 2026: Marketplace gets the Studio and the
  // downloads, and not Usage, Health, Activity or Alerts; owners tick it per person).
  STAFF: { users: true, 'user-details': true, 'user-actions': true, 'trip-recordings': false, feed: true, stellar: true, 'usage-health': true, activity: true, alerts: true, studio: false, downloads: false, 'crypto-kyc': false, mail: true, campaigns: false },
  // Support: the support desk (admin/support-desk.ts), which has trip recordings and no Users page.
  // Activity is on the support desk; the rest is not.
  SUPPORT: { users: false, 'user-details': false, 'user-actions': false, 'trip-recordings': true, feed: false, stellar: false, 'usage-health': false, activity: true, alerts: false, studio: false, downloads: false, 'crypto-kyc': false, mail: true, campaigns: false },
};

const ALL_ON: AdminAccess = { users: true, 'user-details': true, 'user-actions': true, 'trip-recordings': true, feed: true, stellar: true, 'usage-health': true, activity: true, alerts: true, studio: true, downloads: true, 'crypto-kyc': true, mail: true, campaigns: true };

export function isAdminSwitch(value: unknown): value is AdminSwitch {
  return typeof value === 'string' && (ADMIN_SWITCHES as readonly string[]).includes(value);
}

/** Only the known switches with a true/false value; anything else stored or sent is dropped. */
export function cleanAccess(raw: unknown): Partial<AdminAccess> {
  const out: Partial<AdminAccess> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isAdminSwitch(key) && typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** What this admin may use: the role's defaults, then the owner's choices on top. */
export function effectiveAccess(role: Role, stored: unknown): AdminAccess {
  if (role === 'OWNER') return { ...ALL_ON };
  return { ...ROLE_DEFAULTS[role], ...cleanAccess(stored) };
}

/** The switch an /admin request needs, or null when no switch covers it. */
export function switchFor(method: string | undefined, path: string): AdminSwitch | null {
  const m = (method ?? 'GET').toUpperCase();
  if (path === '/admin/users') return 'users';
  if (/^\/admin\/users\/[^/]+\/(withdrawals\/(freeze|unfreeze)|sign-out)$/.test(path)) return 'user-actions';
  if (/^\/admin\/users\/[^/]+(\/|$)/.test(path)) return m === 'GET' ? 'user-details' : 'user-actions';
  // Listening needs the switch. The list of recorded trips (no audio, no links) does not:
  // an admin sees what was recorded and asks to listen (Timi, 10 Dec 2026).
  if (/^\/admin\/rides\/[^/]+\/recordings$/.test(path)) return 'trip-recordings';
  if (path === '/admin/feed' || path.startsWith('/admin/feed/')) return 'feed';
  if (path === '/admin/stellar' || path.startsWith('/admin/stellar/')) return 'stellar';
  if (path === '/admin/health' || path.startsWith('/admin/health/') || path === '/admin/usage/services') return 'usage-health';
  if (path === '/admin/analytics/app-activity') return 'activity';
  if (path === '/admin/alerts' || path.startsWith('/admin/alerts/')) return 'alerts';
  // The crypto identity checks (21 Dec 2026): owners, and whoever an owner ticks (Ike, D5).
  if (path === '/admin/crypto-kyc' || path.startsWith('/admin/crypto-kyc/')) return 'crypto-kyc';
  // The Mail page (26 Dec 2026): owners, and whoever an owner ticks; it reads and sends as support@ and hello@.
  if (path === '/admin/mail' || path.startsWith('/admin/mail/')) return 'mail';
  // Driver campaigns (Gen-Z Fest, 27 Dec 2026): owners, and staff an owner ticks.
  if (path === '/admin/campaigns' || path.startsWith('/admin/campaigns/')) return 'campaigns';
  // The Studio and the downloads are checked in their route (admin-insights), which flags a blocked download.
  return null;
}

/**
 * A short name for the device a login came from, read from its user agent:
 * "iPhone · Safari", "Mac · Chrome", "Windows · Edge". Unknown parts are left out.
 */
export function deviceLabel(userAgent: string | null | undefined): string | null {
  const ua = String(userAgent ?? '');
  if (!ua) return null;
  const device =
    /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows'
    : /CrOS/.test(ua) ? 'Chromebook'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  const browser =
    /Edg\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome'
    : /Safari/.test(ua) ? 'Safari'
    : null;
  const label = [device, browser].filter(Boolean).join(' · ');
  return label || 'Unknown device';
}
