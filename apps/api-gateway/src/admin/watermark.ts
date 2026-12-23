/**
 * Who sees the visible watermark on the admin pages (Timi, 23 Dec 2026: "only me and Ike for now, before we make
 * it global"). ADMIN_WATERMARK in .env: unset or empty = nobody, "all" = every admin, else admin usernames
 * separated by commas (any case). The faint hidden mark (admin/activity.ts adminMarkCode) is on for everyone either way.
 */
export function watermarkFor(username: string | null | undefined, setting = process.env.ADMIN_WATERMARK): boolean {
  const value = (setting ?? '').trim().toLowerCase();
  if (!value) return false;
  if (value === 'all') return true;
  if (!username) return false;
  return value.split(',').map((name) => name.trim()).filter(Boolean).includes(username.trim().toLowerCase());
}
