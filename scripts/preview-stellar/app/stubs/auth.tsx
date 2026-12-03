// Stand-in for lib/auth in the preview: always signed in, with the token the preview page was given.
const token = async () => window.localStorage.getItem('wheelers.local.accessToken');
const value = { getAccessToken: token, isReady: true, user: { authenticated: true as const }, logout: async () => {}, refreshAuthState: async () => {} };
export function useAuth() { return value; }
export function AuthProvider({ children }: { children: any }) { return children; }
