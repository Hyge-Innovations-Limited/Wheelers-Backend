# Invite link: referral counted automatically (plan, 14 Dec 2026)

Timi: "People just click link and it takes them to install, then they don't need to do anything. Referral is counted without them seeing a place to prefill if it's with referral link."

Builds on 0c1a417 (backend) + d7807d4 (app), which are not deployed yet.

## Flow
1. The friend taps app.wheelersng.com/join/TIMI.
2. The page moves on by itself, with no button needed (the buttons stay as a fallback):
   - Android: intent → app if installed, else Google Play with `referrer=wheelers_ref%3DTIMI`.
   - iPhone: try wheelersdriver://join/TIMI, and after about 1.5 s open the App Store app (itms-apps, as wheelersng.com/download does).
3. Install, then open the app. The code is picked up with no typing:
   - Android: the Play install referrer (expo-application getInstallReferrerAsync, already in the build; presence-checked before use).
   - iPhone: the page saved {code, iOS, time} under a hash of the IP in Redis for 1 hour; the new app asks GET /referrals/invite-match once on first open.
   - App already installed: the link opens it with the code (already built).
4. Sign-up has no referral box when a link code is there. The code is added to the account once it is made, from any sign-up path (number, Google, Apple), then forgotten. A refused code (not found, own code) is dropped silently.
5. With no link code, sign-up shows the optional box as today.

## Guards
- Only new accounts made after the tap get it automatically. A signed-in rider who taps a link gets the box filled on Invite friends, as now: the server lets any rider with no code add one, so silent adding to old accounts would let anyone attach friends.
- iPhone match: same IP hash + iOS + within 1 hour. If two different codes were tapped from that IP in the hour, match none. Answered once per install. Only the IP hash is stored, and it expires after the hour.
- Old apps: no change. The new endpoint and fields are only additions.

## Steps
1. Backend: auto-moving join page, Play referrer in the store link, Redis tap record, GET /referrals/invite-match, tests.
2. App: read the install referrer / match on first open, keep the code, hide the box when one is kept, add after the account is made, tests.
3. Server deploy, then OTA. Test on a real Android (fresh install from WhatsApp) and a real iPhone (same Wi-Fi).

## Open
- iPhone matching is a best guess (shared IPs on Nigerian networks). Timi to confirm.
