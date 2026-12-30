# Admin mobile app (Timi, 11 Dec 2026)

Ask: the admin dashboard as a phone app, same UI as wheelersng.com/admin, mainly for notifications he can
choose. Play Store (APK/AAB) and TestFlight. Plan only; no code until Timi says go.

## Decision: a new repo, the app shows the live admin website

**New repo `Wheelers-Admin` (Expo, same SDK 54 as Wheelersapp).** The app is a thin shell: it opens
wheelersng.com/admin inside the app (WebView) and adds what a website cannot do well: push notifications,
tapping one opens the right page, and choosing which ones you get.

Why not inside Wheelersapp:
- Wheelersapp is the public rider + driver app. Admin code there ships to every rider's phone and grows the
  attack surface.
- Every admin change would ride the rider/driver OTA. One mistake reaches riders and drivers (no regressions).
- A separate app has its own bundle id, store listing, OTA channel and crashes. Nothing it does can break
  rides.

Why the live website inside the app instead of rebuilding 31 pages (15,700 lines) in React Native:
- Same UI exactly, nothing copied, nothing to keep in step. A web change is in the app the minute Vercel deploys.
- A rebuild is months of work and two copies of every screen forever.

Stores:
- TestFlight **internal testing** (up to 100 people on the Apple team): no App Review wait.
- Play **internal testing** track (up to 100 testers): no review wait.
- A public App Store listing of a website-in-an-app can be refused (Apple rule 4.2). An internal staff app
  does not need one.

## Steps (each: builder → reviewer → ux if screens → adversary + regression → memory)

### 1. Backend: admin push (backend builder). Off by default: `ADMIN_PUSH=off|on`.
- Tables (one migration): `AdminPushDevice` (adminId, expoPushToken unique, platform, enabled, lastSeenAt)
  and `AdminNotificationSetting` (adminId, kind, on).
  Separate from the riders' `NotificationDevice`: admins are not users.
- Routes (behind the admin session door, so the authenticator and admin switches apply):
  - `POST /admin/me/push-device`: register this phone
  - `DELETE /admin/me/push-device`: sign out removes it
  - `GET`/`PUT /admin/me/notifications`: the list of kinds, each on or off
- `notifyAdmins(kind, title, body, page)`:
  - who gets it: every active admin with that kind on, who can see that page (admin switches); a locked
    area still needs the code to open
  - sends through Expo push (reuse apps/notification-worker/src/expo-push.ts)
  - no names, phones or amounts on the lock screen ("New SOS alert", not who)
  - a dead token is turned off, as for riders
- Kinds, hooked where the Telegram alerts already fire (packages/config alerts.ts callers). Timi picks the
  list:
  - SOS / safety alert
  - new support chat
  - driver papers to review
  - withdrawal failed or stuck
  - face check flagged
  - server down / back
  - daily 09:00 summary
  - new event found
  - access requests
  - sign-in from a new device
- Telegram stays as it is.

### 2. Website: phone-friendly admin + the settings card (website builder)
- Admin layout on a phone:
  - the sidebar becomes a menu button
  - tables scroll sideways or stack as cards
  - 15 phone rules exist today, not enough
  - page by page; ux checks each at 390 px
- Account → **Notifications** card: one switch per kind (only kinds this admin can see), plus "Test
  notification".
- Shown only inside the app (the page knows it is in the app). On the web it says "Get the Wheelers Admin
  app".
- Bridge: inside the app, after sign-in the page tells the app "signed in" so it registers the phone, and
  "signed out" so it removes it.

### 3. The app (new repo `Wheelers-Admin`, app builder)
- Expo 54, `react-native-webview`, `expo-notifications`; bundle/package `com.timmy133.wheelers.admin`; its
  own EAS project and OTA channel `production-admin`; Android channel "Admin alerts".
- Opens wheelersng.com/admin.
- Asks for notification permission after the first sign-in (not on open).
- Tapping a notification opens its page.
- Pull to refresh.
- No offline text: if there is no connection, one line plus Try again.
- Only wheelersng.com pages open inside the app; any other link opens the phone's browser.
- Native presence-checked before use (the OTA crash rule).

### 4. Ship (Timi runs every command)
- `eas build` Android (AAB for Play internal, APK to sideload) and iOS (TestFlight).
- Store listing, privacy note (no user data collected by the app itself), icons.
- Server: migration, `ADMIN_PUSH=on` after the app is on Timi's phone and "Test notification" works.

## Order and safety
Backend first (flag off, changes nothing live) → website (the settings card shows only inside the app) →
app → stores. Each part deploys alone; with the flag off nothing changes for anyone.

## Open (Timi)
1. Which notification kinds (list above): all, or some?
2. Who gets the app: owners only, or all staff (each only their own areas)?
3. Repo name `Wheelers-Admin` OK? Create it on GitHub yourself (I never push).
4. Sessions on the phone: keep 2 hours + authenticator code each sign-in, or a longer phone session unlocked
   with Face ID / fingerprint (a separate change, needs its own audit)?

---

# GO (Timi, 11 Dec 2026): "code up the Wheelers admin as a separate app, custom notifications on my iPhone or Android"
Defaults taken (Timi can change any):
- every active admin can use the app and gets only the kinds for areas they can see
- all kinds offered, each admin chooses
- repo `/Users/olowutimilehin/Documents/Wheelers-Admin` (git init locally; Timi creates it on GitHub)
- sign-in unchanged (2 h + authenticator)

## Kinds (key: label, area it needs)
- `sos`: SOS / safety alert (Alerts)
- `support-chat`: New support chat (Support)
- `driver-papers`: Driver papers to review (Drivers)
- `withdrawal-failed`: Withdrawal failed or stuck (Fees/money)
- `face-flag`: Face check flagged (Drivers)
- `geo-far`: Driver tapped far from pickup (Rides); from the geo-check plan
- `server-down`: Server down / back (Health)
- `daily-summary`: 09:00 daily summary (Health)
- `event-found`: New event found (Feed/owners)
- `access-request`: Access requests (Team, owners)
- `new-device-signin`: Sign-in on a new device (own account)

## Contract (website ⇄ app ⇄ server)
- **App → page:** before content loads the app sets `window.WheelersAdminApp = { platform, deviceName, pushToken|null }`.
  When a token arrives later, it updates that and dispatches `window` event `wheelers-app-push`.
- **Page → app:** `window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ask-push' }))`.
  The app asks the OS permission, then injects the token.
- **The page registers the token itself** with its own admin session: the token never leaves the web page.
  - after sign-in: `POST /admin/me/push-device { expoPushToken, platform, deviceName }`
  - on sign out: `DELETE /admin/me/push-device { expoPushToken }`
- **Settings:**
  - `GET /admin/me/notifications` → `{ kinds: [{ kind, label, on }], devices }` (only kinds this admin can see)
  - `PUT /admin/me/notifications { kind, on }`
  - `POST /admin/me/notifications/test`
- **Push data:** `{ url: '/admin/dashboard/...' }`. A tap opens that page in the app's WebView.
- **Lock screen text:** no names, phones or amounts.
- **Server switch** `ADMIN_PUSH=on|off`, default off until Timi's phone works.

## Build order
1. Website (now):
   - admin phone layout (desktop unchanged)
   - Account → Notifications card, shown only inside the app; on the web, one line "Get the Wheelers Admin app"
   - the bridge
   - calls the routes above (they 404 until the backend is in; the card says "Not available yet")
2. App (now, new repo).
3. Backend admin push: after the geo-check backend lands (one migration at a time in packages/db).
4. Website: geo-check display on ride/driver pages, after (1).

## Status 11 Dec end
All parts passed builder, reviewer, ux, adversary, regression. Nothing pushed, deployed or OTA'd.
- Wheelers-Admin (main, no remote, up to bdc6d38): WebView shell plus Face ID lock. Two clocks; page boxes gated on __wheelersPageState === "open"; downloads dropped while locked. 120/120 tests. Needs a NEW store build (expo-local-authentication). The `.ts` import in lock.ts must be bundle-checked once with a dev client before any OTA.
- Wheelers-Frontend (main, 14 commits unpushed, up to 0bbd4a5): admin phone layout, push bridge, Notifications card (app only, none on web), 409 line "Another admin's alerts still come to this phone. Ask them to sign in here, then sign out."
- Backend admin push (in the backend commits 3650d87..6a9a5f8): register refused after a reset; inactive holder takeover; reset turns devices off for all modes. Migration 20261211150000_admin_push (additive).
- Decisions (Timi): Face ID yes; no notifications card on the web; "do all A-E".
- Left on purpose (LOW): sleep plus clock set-back (needs a native clock); frame boxes; modal <dialog> past inert; file pick across the lock; L3b (Android box while away with an app dialog open); late DELETE lost on a full page reload; sign-out not ended on the server.
