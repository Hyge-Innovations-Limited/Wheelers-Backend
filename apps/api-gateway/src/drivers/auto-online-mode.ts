/**
 * AUTO_ONLINE: off (default), shadow or on. off and shadow both leave the app's Always online gate and
 * app-open auto-online off; shadow is for the wake job (step 4) to record what it would send.
 * Any unknown value reads as off so a typo never switches the feature on.
 */
export type AutoOnlineMode = 'off' | 'shadow' | 'on';

export function autoOnlineMode(env: Record<string, string | undefined> = process.env): AutoOnlineMode {
  const raw = (env['AUTO_ONLINE'] ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'shadow' ? raw : 'off';
}
