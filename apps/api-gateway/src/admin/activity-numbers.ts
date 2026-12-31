/**
 * Who sees all of the admin Activity page (Timi, 31 Dec 2026: "only me and Ike ... they don't see all the things that
 * failed and users that it failed"). ADMIN_ACTIVITY_FULL in .env: admin usernames separated by commas (any case), or
 * "all". Unset or empty: owners only. The admin API key (bootstrap, owner powers) always sees it all.
 *
 * Everyone else gets only the problems and how many people hit each: no count of failures, no "our fault" count,
 * no "times", no failed rows (so no names or numbers of the people they failed for), no bots probing the server.
 */
export function activityFullFor(
  auth: { adminId: string | null; role: string; username?: string | null },
  setting = process.env.ADMIN_ACTIVITY_FULL,
): boolean {
  if (auth.adminId === null) return true; // the API key
  const value = (setting ?? '').trim().toLowerCase();
  if (!value) return auth.role === 'OWNER';
  if (value === 'all') return true;
  const username = (auth.username ?? '').trim().toLowerCase();
  if (!username) return false;
  return value.split(',').map((name) => name.trim()).filter(Boolean).includes(username);
}
