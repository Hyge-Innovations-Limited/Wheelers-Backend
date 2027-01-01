/**
 * AUTO_ONLINE: off (default), shadow or on. off: the app shows nothing and nothing runs. shadow: the app shows
 * the Stay online step and sheet (with "Not now", blocking nothing) and reports readiness; the wake job records
 * what it would send and sends nothing; no auto-online on open. on: the step blocks Submit/Go Online until set up
 * once, app-open auto-online, wakes, the 2 h pause and the notifications all run.
 * Any unknown value reads as off so a typo never switches the feature on.
 */
export type AutoOnlineMode = 'off' | 'shadow' | 'on';

export function autoOnlineMode(env: Record<string, string | undefined> = process.env): AutoOnlineMode {
  const raw = (env['AUTO_ONLINE'] ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'shadow' ? raw : 'off';
}
