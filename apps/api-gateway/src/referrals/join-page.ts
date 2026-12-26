import type { IncomingMessage, ServerResponse } from "http";
import { createHash, randomBytes } from "crypto";
import { campaignCodeClient, referralClient } from "@wheleers/db";
import { clientIp } from "../utils/client-ip";

/**
 * The rider app's invite link (Timi, 14 Dec 2026): app.wheelersng.com/join/CODE
 * opens the Wheelers app with the code, not WhatsApp. The bot's own referral
 * link (wa.me … REF-CODE) and the /r/CODE links already shared are unchanged.
 *
 * The store app is the one that used to be Wheelers Driver (riders and drivers
 * both), so its link scheme and store pages are the driver build's.
 *
 * Counted with nothing typed (Timi, 14 Dec 2026): the page moves on by itself.
 * Android: the app, or Google Play carrying the code (the install referrer the
 * new app reads). iPhone: the App Store, and the tap is kept an hour under a
 * hash of the address it came from, which the new app asks for once
 * (GET /referrals/invite-match): Apple passes nothing through the store.
 */
export const APP_SCHEME = "wheelersdriver";
export const ANDROID_PACKAGE = "com.timmy133.wheelers.driver";
export const PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE}`;
export const APP_STORE_URL = "https://apps.apple.com/ng/app/wheelers-driver/id6802810113";
/** The App Store app itself: the only store link an iPhone page may open without a tap (as wheelersng.com/download). */
export const APP_STORE_APP_URL = "itms-apps://apps.apple.com/app/id6802810113";
/** What the Play referrer carries: wheelers_ref=CODE (the app reads it after install). */
export const PLAY_REFERRER_KEY = "wheelers_ref";
/** How long an iPhone tap waits for the new app. */
export const INVITE_TAP_TTL_SECONDS = 60 * 60;
/** Two different codes tapped from one address within the hour: nobody gets one. */
const CLASH = "!";

/** Google Play for this app, carrying the code for the install referrer. */
export function playStoreUrl(code: string): string {
  return code ? `${PLAY_STORE_URL}&referrer=${encodeURIComponent(`${PLAY_REFERRER_KEY}=${code}`)}` : PLAY_STORE_URL;
}

export type Phone = "android" | "ios" | "other";
export function phoneOf(userAgent: string): Phone {
  if (/android/i.test(userAgent)) return "android";
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  return "other";
}

/** The key an iPhone tap is kept under: a hash of where it came from, never the address itself. */
export function inviteTapKey(ip: string, secret: string): string {
  return `invite:tap:ios:${createHash("sha256").update(`${secret}:${ip}`).digest("hex")}`;
}

type TapStore = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
};

export interface JoinRouteDeps {
  redisClient?: TapStore;
  /** Mixed into the hash (JWT_SECRET), so a key cannot be worked back to an address. */
  secret?: string;
}

/** Keeps an iPhone tap an hour; a second, different code from the same address cancels both. */
export async function keepInviteTap(store: TapStore, key: string, code: string): Promise<void> {
  const before = await store.get(key);
  await store.set(key, before && before !== code ? CLASH : code, INVITE_TAP_TTL_SECONDS);
}

/** The code tapped from this address in the last hour, once (it is forgotten as it is taken), or null. */
export async function takeInviteTap(store: TapStore, key: string): Promise<string | null> {
  const kept = await store.get(key);
  if (!kept) return null;
  await store.del(key);
  return kept !== CLASH && CODE.test(kept) ? kept : null;
}

const CODE = /^[A-Z0-9]{4,12}$/;

/** A code from a link, tidied; "" when it is not one. */
export function joinCodeOf(raw: string): string {
  let code = "";
  try {
    code = referralClient.normalizeCode(decodeURIComponent(raw)).slice(0, 12);
  } catch {
    // A broken escape: no code.
  }
  return CODE.test(code) ? code : "";
}

/** The invite link the rider app shares: https://app.wheelersng.com/join/TIMI. */
export function referralAppLink(code: string, appBaseUrl: string): string {
  return `${new URL(appBaseUrl).origin}/join/${encodeURIComponent(code.toUpperCase().replace(/[^A-Z0-9]/g, ""))}`;
}

/** What "Open Wheelers" opens: on Android an intent that falls back to Google Play, elsewhere the app's own link. */
export function openAppHref(code: string, android: boolean): string {
  const path = code ? `join/${code}` : "";
  if (!android) return `${APP_SCHEME}://${path}`;
  return `intent://${path}#Intent;scheme=${APP_SCHEME};package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(playStoreUrl(code))};end`;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/**
 * The page a friend sees: the code, Open Wheelers, and the two stores. On a
 * phone it moves on by itself (Android: the app or Google Play; iPhone: the
 * App Store app); the buttons stay for when it cannot. A code Wheelers owns
 * (GENZFEST, on a poster) is "Your code": no friend gave it (Timi, 26 Dec 2026).
 */
export function joinPageHtml(code: string, phone: Phone, nonce: string, wheelersCode = false): string {
  const android = phone === "android";
  const shown = escapeHtml(code);
  const open = escapeHtml(openAppHref(code, android));
  const next = android ? openAppHref(code, true) : phone === "ios" ? APP_STORE_APP_URL : "";
  const codeBlock = code
    ? `<div class="box"><small>${wheelersCode ? "Your code" : "Your friend's code"}</small><b id="code">${shown}</b><button id="copy" type="button">Copy code</button></div>`
    : "";
  const after = code ? `<p class="sm">After you install, enter ${shown} when you sign up.</p>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>You're invited to Wheelers</title>
<meta name="robots" content="noindex">
<style nonce="${nonce}">
*{box-sizing:border-box}
body{margin:0;background:#FEFAEF;color:#0D0D0D;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px}
main{width:100%;max-width:380px;display:flex;flex-direction:column;gap:16px}
.logo{font-weight:800;font-size:24px;text-align:center;letter-spacing:-.02em}
.logo span{color:#FF7700}
h1{font-size:28px;line-height:1.1;margin:0;text-align:center;letter-spacing:-.02em}
.box{border:2px dashed #FF7700;border-radius:16px;padding:14px;text-align:center;display:flex;flex-direction:column;gap:6px;align-items:center}
.box small{font-size:13px;color:#5C534B}
.box b{font-size:34px;letter-spacing:2px;color:#B04A00;line-height:1}
.box button{border:0;background:none;color:#B04A00;font-family:inherit;font-weight:600;font-size:14px;text-decoration:underline;padding:6px;cursor:pointer}
.open{display:block;text-align:center;background:#FF7700;color:#111;font-weight:700;border-radius:14px;padding:15px;text-decoration:none}
.sm{font-size:14px;color:#5C534B;text-align:center;margin:0}
.stores{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.stores a{display:block;text-align:center;border:1px solid #E6DFD2;background:#fff;color:#0D0D0D;border-radius:14px;padding:12px 8px;font-weight:700;text-decoration:none}
</style></head>
<body><main>
<div class="logo">Wheelers<span>.</span></div>
<h1>You're invited to Wheelers</h1>
${codeBlock}
<a class="open" href="${open}">Open Wheelers</a>
<p class="sm">No app yet?</p>
<div class="stores"><a href="${escapeHtml(playStoreUrl(code))}">Google Play</a><a href="${APP_STORE_URL}">App Store</a></div>
${after}
</main>
<script nonce="${nonce}">
${next ? `setTimeout(function(){location.href=${JSON.stringify(next)}},400);` : ""}
(function(){var b=document.getElementById("copy");if(!b)return;b.addEventListener("click",function(){var c=document.getElementById("code").textContent;function done(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy code"},1600)}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(c).then(done,function(){})}});})();
</script>
</body></html>`;
}

/** GET /join/:code, no sign-in: the invite page. An iPhone's tap is kept an hour for the new app. */
export async function handleReferralJoinRoute(
  req: IncomingMessage,
  res: ServerResponse,
  rawCode: string,
  deps: JoinRouteDeps = {},
): Promise<void> {
  const code = joinCodeOf(rawCode);
  const phone = phoneOf(String(req.headers["user-agent"] ?? ""));
  const ip = clientIp(req);
  if (phone === "ios" && code && ip && deps.redisClient && deps.secret) {
    // Not kept: they can still be counted by typing the code.
    await keepInviteTap(deps.redisClient, inviteTapKey(ip, deps.secret), code).catch(() => undefined);
  }
  // One of Wheelers' own codes? Only the label differs; a lookup that fails leaves the page as it was.
  const wheelersCode = code ? await campaignCodeClient.isOne(code).catch(() => false) : false;
  const nonce = randomBytes(16).toString("base64");
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  res.end(joinPageHtml(code, phone, nonce, wheelersCode));
}

/**
 * GET /referrals/invite-match?os=ios, no sign-in: a new iPhone install asks once
 * whether an invite was tapped from its address in the last hour. Answers the
 * code, once, or null. Android reads its own from the Play install referrer.
 */
export async function handleInviteMatchRoute(req: IncomingMessage, res: ServerResponse, deps: JoinRouteDeps): Promise<void> {
  const os = new URL(req.url ?? "/", "http://local").searchParams.get("os");
  const ip = clientIp(req);
  let code: string | null = null;
  if (os === "ios" && ip && deps.redisClient && deps.secret) {
    code = await takeInviteTap(deps.redisClient, inviteTapKey(ip, deps.secret)).catch(() => null);
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify({ code }));
}
