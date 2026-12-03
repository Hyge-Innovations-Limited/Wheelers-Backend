// Stand-in for expo-router in the preview: a tiny stack of { pathname, params } kept in the URL's hash.
import { useEffect, useSyncExternalStore } from 'react';
type Route = { pathname: string; params: Record<string, string> };
const parse = (hash: string): Route => { const [p, q = ''] = (hash.replace(/^#/, '') || '/driver/stellar').split('?'); return { pathname: p, params: Object.fromEntries(new URLSearchParams(q)) }; };
const listeners = new Set<() => void>();
let current: Route = parse(window.location.hash);
window.addEventListener('hashchange', () => { current = parse(window.location.hash); listeners.forEach((l) => l()); });
const go = (to: any) => { const r: Route = typeof to === 'string' ? parse(to) : { pathname: to.pathname, params: to.params ?? {} }; window.location.hash = `${r.pathname}${Object.keys(r.params).length ? `?${new URLSearchParams(r.params)}` : ''}`; };
export function useRouter() { return { push: go, replace: go, back: () => window.history.back(), navigate: go }; }
export function useRoute(): Route { return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => current); }
export function useLocalSearchParams<T = Record<string, string>>(): T { return useRoute().params as T; }
export function useFocusEffect(effect: () => void | (() => void)) { useEffect(effect, [effect]); }
export type Href = string;
