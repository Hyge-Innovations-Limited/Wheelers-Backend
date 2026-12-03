// Stand-in for lib/access-token in the preview: a browser has no secure store, so the token is in localStorage.
export type AccessTokenGetter = () => Promise<string | null | undefined>;
const KEY = 'wheelers.local.accessToken';
export async function storeLocalAccessToken(accessToken: string): Promise<void> { window.localStorage.setItem(KEY, accessToken); }
export async function getStoredLocalAccessToken(): Promise<string | null> { try { return window.localStorage.getItem(KEY); } catch { return null; } }
export async function clearStoredLocalAccessToken(): Promise<void> { window.localStorage.removeItem(KEY); }
export async function getAccessTokenWithRetry(getAccessToken: AccessTokenGetter): Promise<string | null> { return (await getAccessToken()) ?? (await getStoredLocalAccessToken()); }
export function clearCachedAccessToken(): void {}
