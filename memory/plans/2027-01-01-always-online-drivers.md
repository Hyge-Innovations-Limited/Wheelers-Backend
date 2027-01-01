# Always-online drivers: onboarding gate, permissions, wake job, iPhone and Android (Timi, 1 Jan 2027)

Timi: "bring drivers online forcefully ... in onboarding ask permissions to always allow yes or no widget, if no we'll
force you to yes ... once uber did this ... add battery step ... iPhone too ... bring all verified drivers online without
them pressing Go Online ... send a notification to always be online ... drivers forget ... early stage, fewer drivers,
need more rides ... solid, works critically without issues ... judge judiciously." Plus earlier asks (dispatch rider
details, "unique requests") kept separate at the bottom.

**Decided 1 Jan 2027 (Timi):** no timed pause. If a driver taps Go Offline, leave them offline until **they** tap Go
Online themselves (record it on the server; the wake job and app-open auto-online both skip them). Accidental offline
(app crash, dead phone, OEM battery killer, lost network — not a Go Offline tap) is still auto-woken: that is the core
of the feature. The "not there" 2 h auto-pause (5 passed requests) is accepted and kept.

## Goal

An approved driver who said Yes to Always online is put online by us with no Go Online tap whenever their phone allows
it (app open, in the background, or woken by push), stays visible to riders while they really are there, and can go
offline himself (left offline until he taps Go Online) or turn Always online off. Riders see more drivers near them.
New drivers cannot finish onboarding, and old drivers cannot go online, until the phone is set up (location All the
time + Precise, notifications, battery, Always online Yes).

## The honest rule (what "force Yes" can and cannot mean)

No app can flip an OS permission itself, and no app keeps running after the user force-stops it or (on iPhone) swipes
it away from the switcher. Google Play also requires a prominent disclosure before asking for background location, and
both stores dislike coercing consent that is not needed for the core function. So "force Yes" becomes the strongest
compliant gate:

- **New drivers (in onboarding):** a new last onboarding step, "Stay online", before the application is sent. Every row
  must be green and Always online must be tapped **Yes** before Next/Submit works:
  - **Always online — Yes/No.** Tap No: a short sheet says why ("Wheelers is new. We put approved drivers online when
    riders nearby are searching. Turn it off anytime in Settings.") with Yes / Not now. Not now leaves them on the step
    (they can sign out). No out is a dark pattern when it is the stated deal, but the reason is shown plainly.
  - **Location: Allow all the time (Precise).** The Play background-location disclosure first
    (`lib/location.tsx` already has this flow and `BACKGROUND_DISCLOSURE_DECLINED_KEY`), then the OS prompts. If
    `canAskAgain` is false (or Android 11+ never offered Always), the row turns into "Open settings" with the exact
    path. Approximate location only is not accepted: precise is required to match.
  - **Notifications.** Already asked in `lib/notifications.tsx`; this step reuses it and blocks if denied.
  - **Battery: Unrestricted** (Android) — the main onboarding step, not a Phase 2 add-on. See the table below.
  - **Background App Refresh** (iPhone) — instructions + confirm (cannot be asked by an app).
- **Existing approved drivers who already onboarded:** a one-time **blocking sheet** in the driver app on open (and
  behind Go Online) with the same rows and the same Yes required. They cannot go online until done; they can still
  sign out, view earnings or contact support. Once done, it never shows again. Drivers who went online before are
  the first group on day one (section below).
- **Old app versions** (builds before this JS) keep the old manual Go Online and ignore the new endpoints and pushes.
  Nothing breaks for them.
- **No OS bypass, ever.** Force-stopped Android apps and force-quit iPhones are not woken; the plan says so in the
  iPhone and Android tables and handles it with a visible "Tap to go online" fallback push.
- **Turning it off is allowed later:** Settings → Always online off, or tap Go Offline (left offline until he taps Go
  Online himself). Without the driver's Yes, or while he tapped Go Offline, or during the 2 h "not there" pause, the
  wake job sends nothing.

## Day-one cohort: drivers who went online before

Yes — they can be brought online, and they are the **first group once `AUTO_ONLINE=on`**. A "previously online"
driver is an **approved** driver (`kycStatus = APPROVED`) with any of these existing signals in the repo (no new
column or migration needed — all indexed):

- `DriverShift` rows exist (`packages/db/prisma/schema.prisma`, opened by `driverShiftClient.open` in
  `packages/db/src/clients/driver-shift.client.ts` when a driver goes ONLINE/ON_RIDE; index `(driverId, startedAt)`).
- `Driver.lastSeenAt` is not null (set by `driverClient.updateLocation` on socket `driver:online` and
  `POST /drivers/me/location`).
- A `Ride` with `driverId` set (incl. `COMPLETED`; index `(driverId, status)`; `Driver.totalRides > 0`).
- `DriverLocationPoint` rows with `source = 'online'` (`driverLocationClient.recordPoint`; index `(driverId, recordedAt)`).
  Standby points (`source = 'standby'`) do **not** count as going online.
- Also currently online (`Driver.status` ONLINE/ON_RIDE) is included.

`apps/api-gateway/src/lifecycle/job.ts` already uses the same idea (`beenOnline = shifts > 0 || completed trips > 0
|| lastSeenAt !== null`); this plan uses one shared helper (step 1) with that rule plus ride/online-point checks, so
"went online before" means the same thing in the wake job, reminders and the API.

What happens to them:

- **On day one** (when `AUTO_ONLINE` is turned `on`): they get priority in the wake job (fill the per-tick cap first)
  and in the reminders. They are not switched on silently, though — they still need **one Yes tap** on the one-time
  "Stay online" sheet (plus location All the time + Precise, notifications, battery; Background App Refresh on
  iPhone), because Play and Apple require background-location consent from the driver and because old app builds have
  no wake handler until the OTA / Phase 2 build.
- **Until they finish the sheet** nothing changes for them: manual Go Online as today, and the gate blocks Go Online
  (tapping Go Online opens the sheet). If rows are already green from before (e.g. location All the time already
  granted, notifications on), the sheet is quick — just confirm and tap Yes.
- **Their first notification:** approved, previously-online drivers without consent get the visible push
  **"Turn on Always online so riders can find you — tap Yes once."** (day one at the next 08:00 Lagos slot, then the
  step 6 daily cap). Tapping opens the sheet. Drivers with no `NotificationDevice` see the sheet on next open or when
  they tap Go Online.
- **Covered by existing pieces:** `GET /drivers/me/auto-online` returns `previouslyOnline` so the app can word and
  order the sheet for them; the one-time sheet is the only path that sets `autoOnlineAt`, for old and new drivers
  alike.

## How the chain works

1. Driver says **Yes** once (onboarding step or existing-driver sheet). App reports readiness (`PUT auto-online`,
   `POST readiness`) on every open.
2. **When the app opens** for a consented, approved driver who is not paused and has not tapped Go Offline, it goes
   online by itself (no tap), and the remembered online intent no longer expires after 12 h
   (`lib/driver-online-intent.ts` `ONLINE_INTENT_MAX_AGE_MS`). "Paused" = the 2 h "not there" auto-pause only.
3. **When the phone is asleep/backgrounded/swiped away**, a server job (leader-locked, every 5 minutes, wake hours
   `AUTO_ONLINE_HOURS=6-23` Lagos) sends a **silent data-only high-priority push** to approved + consented + not paused
   + **not off-by-driver** + not online/fresh drivers whose device reports support (`readiness.backgroundCapable`).
4. The app wakes (Android; iPhone best effort), reads its last known position, calls
   `POST /drivers/me/online { lat, lng, source: 'auto' }` over HTTP. That endpoint runs the **same function** as the
   socket's `driver:online` (approved check, driver from token, pinned position, `DriverOnlineEvent`), so a woken phone
   with no socket goes online.
5. The app starts the existing 30 s heartbeat (`lib/background-location.ts`, `DRIVER_LOCATION_TASK`, which shows the
   ongoing notification **"You're online on Wheelers"**; Android foreground service + iOS blue location pill). Matching
   needs a fix within 90 s (`PRESENCE_FRESH_MS = 90_000`).
6. **Go Offline means stay offline:** an optional confirm ("Riders are near you" with the count from
   `GET /drivers/me/offline-requests`, Go offline / Stay online) then normal Go Offline, recording
   `Driver.autoOnlineOffByDriverAt = now` on the server. No pause durations. The wake job skips them and app-open
   auto-online does not put them back. **Only tapping Go Online themselves** (or turning Always online off/on in
   Settings) clears it and resumes Always online. Pulling a driver back minutes after they tapped Go Offline would
   uninstall the app.
   **Accidental offline is different:** app crash, phone died, OEM battery killer, force-stop, lost network or an
   `app_closed`/`inactivity` socket drop never sets `autoOnlineOffByDriverAt`, so the wake job still wakes them (as far
   as the OS allows — see the tables).
7. **Online but not there (kept):** a driver who lets N requests in a row pass while auto-online (default N = 5, env
   `AUTO_ONLINE_PASS_PAUSE`, 0 = off) is paused 2 hours (`autoOnlinePausedUntil`, server-set only) and told why. Reset
   on bid/accept or manual Go online (manual Go online also clears the pause).
8. **Notifications about it:** the moment Yes is saved, a push + in-app notification says "Always online is on — we put
   you online when riders near you are searching. Turn it off anytime in Settings." Approved drivers who never said Yes
   get one push a day at 08:00 Lagos (max 3 days, then weekly), and new approvals get one at approval.
9. **Backoff:** silent wake at most once per driver per 15 min; after 6 unanswered, the job sends one visible
   **"Riders are searching — tap to go online"** push (max once a day) and an SMS (max once a day) through the existing
   `apps/api-gateway/src/sms/driver-sms.ts`. Tapping opens Home and goes online.

## Onboarding gate: what we can read back, Phase 1 vs Phase 2

| Row | Phase 1 (OTA, JS only, today's modules) | Phase 2 (store build) |
|---|---|---|
| Always online Yes | Server `autoOnlineAt`; app local mirror | same |
| Location All the time | Read: `expo-location` `getBackgroundPermissionsAsync().granted`; iOS `getForegroundPermissionsAsync().ios.scope === 'always'` | same |
| Precise | Android: `getForegroundPermissionsAsync().android.accuracy === 'fine'`. iOS: `expo-location` 19 does not expose `accuracyAuthorization`; check fresh fix radius or instruct Settings; tiny native read in Phase 2 if needed | Native precise check on iOS |
| Notifications | Read: `Notifications.getPermissionsAsync()` granted (same call `lib/notifications.tsx` already uses) | same |
| Battery Unrestricted (Android) | **Not readable.** Button opens battery optimization settings (`Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS')`, fallback `Linking.openSettings()`) + per-brand steps; driver confirms "Done" | Read the real optimisation state (add `expo-battery` if SDK 54 exposes it, else small Expo module in `modules/`); show real status |
| Background App Refresh / Low Power (iOS) | Not readable. Show instructions + confirm | Low Power Mode readable via `expo-battery` (not installed today); Background App Refresh has no public Expo API — still confirm or small module |
| OEM Autostart (Tecno/Infinix/itel/Xiaomi/Samsung lists) | **Never readable** by any public API. Instructions + confirm; measure with wake-answered rate | Same (no API), optionally detect not-answered |

## Battery step in the main onboarding flow (Android, per brand)

Brand comes from `Platform.constants` (RN core; `Brand`/`Manufacturer`, Android only). Show the matching card, a single
"Open battery settings" button, and a "Done — I set it" confirm that turns the row green in Phase 1. No
`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` permission (Play restricts it).

| Brand | Steps shown | Also |
|---|---|---|
| Tecno (HiOS) | Settings → Battery → Battery optimization → Wheelers → Don't optimize; Phone Master → Auto-start manager → allow Wheelers | Turn off "Power saving" kill for Wheelers |
| Infinix (XOS) | Same HiOS path; Phone Master → App freezer / Auto-start → allow Wheelers | Lock in recents |
| itel (itel OS) | Settings → Battery → App optimization → Wheelers → Unrestricted; Phone Master → Auto-start → allow Wheelers | Turn off "Smart power saving" |
| Samsung (One UI) | Settings → Battery → Background usage limits → remove Wheelers from "Sleeping apps"/"Deep sleeping apps"; add to Never sleeping apps; Battery → Unrestricted | Turn off "Put unused apps to sleep" if it keeps killing |
| Xiaomi / Redmi / POCO (MIUI/HyperOS) | Settings → Apps → Manage apps → Wheelers → Autostart on; Battery saver → No restrictions; Security → Permissions → Autostart | Lock in recents |
| Other | Generic: battery optimization → Unrestricted + allow background activity | — |

## iPhone (iOS): what works, honestly

Onboarding rows: Notifications allow; Location → When in Use first, then the "Change to Always Allow" prompt
(`requestBackgroundPermissionsAsync`); Precise Location on (Settings → Privacy → Location Services → Wheelers → Precise
Location); Background App Refresh on and Low Power Mode off (Settings → General → Background App Refresh → Wheelers);
Always online Yes. We cannot ask for Background App Refresh.

| State | Zero-tap online? | What happens |
|---|---|---|
| App open | Yes | Auto-online on open (no tap), no 12 h expiry for consented drivers — unless they tapped Go Offline or are in the 2 h not-there pause |
| Background (app alive, blue pill on) | Yes | Existing `DRIVER_LOCATION_TASK` keeps the 30 s heartbeat; visible ongoing indicator is the iOS blue location pill + ongoing notification where supported |
| Swiped away from the app switcher | **No, one tap** | iOS treats it as user-terminated: silent background pushes are not delivered. The visible "Riders are searching — tap to go online" push still arrives; tapping opens the app and auto-onlines. Geofence relaunch is best effort (test) |
| Force-quit (same swipe) | **No** | Apple never launches a force-quit app for push or location; opening the app or tapping the visible push brings it back online |
| Phone restarted | **No until opened/unlocked** | Notifications still arrive after first unlock; tapping the visible push or opening the app auto-onlines. Region monitoring may relaunch after unlock if not force-quit (test) |
| Low Power Mode / Background App Refresh off | Best effort | Silent wake is throttled or dropped; backend backs off to the visible fallback push |

- **Silent push (best effort):** data-only, `_contentAvailable: true`, high priority; delivered by APNs only when the
  app is not force-quit. Apple throttles; never rely on it alone.
- **Visible fallback push:** "Tap to go online" after unanswered silent wakes (once/day cap). Tap routes to Home
  (`lib/push-routing.ts`, new type `auto_online`) and goes online as a manual tap (clears any pause / Go Offline flag).
- **Geofence relaunch (Phase 2):** `Location.startGeofencingAsync` (already in installed `expo-location` 19) around the
  last known position (e.g. 500–800 m); entering/exiting relaunches the app when iOS allows, then auto-online. Must be
  tested for background, system-terminated and force-quit; state the result honestly.
- **Native config needed in the store build:** in `app.json` expo-notifications plugin add
  `"enableBackgroundRemoteNotifications": true` (option exists in the installed plugin); keep `UIBackgroundModes`
  `location` + `remote-notification` (already in `app.json`; `audio` is for calls); expo-location plugin already has
  `isIosBackgroundLocationEnabled: true`; update purpose strings (step 11); an APNs key must exist in EAS/Expo
  credentials (Timi — without it iOS pushes never deliver); bump `runtimeVersion` in `app.config.js` from `"1.0.0"` to
  `"1.1.0"`; background task registration must run at module load (`index.js`), not inside a screen.
- Notification permission is already requested by `lib/notifications.tsx` with the Apple 5.1.1-safe disclosure.

## Android versions and brand killers

| Android | App open | Background | Swiped away (not force-stopped) | Force-stopped (Settings or OEM killer) | Restarted |
|---|---|---|---|---|---|
| 8.0–8.1 (API 26–27) | Yes | Yes (FGS + 30 s heartbeat) | Usually yes: high-priority FCM starts the app/headless JS → HTTP online | No, until opened | Needs open (boot receiver is optional Phase 3) |
| 9 (28) | Yes | Yes | Yes | No | Needs open |
| 10 (29) | Yes | Yes, with "Allow all the time" | Yes | No | Needs open |
| 11 (30) | Yes | Yes; the OS dialog has no "Allow all the time" — driver must pick it in Settings (gate sends them there) | Yes | No | Needs open |
| 12 (31) | Yes | Yes; POST_NOTIFICATIONS runtime permission added; FGS start from background restricted except brief high-priority FCM exemption — test | Yes, usually | No | Needs open |
| 13 (33) | Yes | Yes; notifications prompt required | Yes; cached state usually wakes | No | Needs open |
| 14 (34) | Yes | Yes; starting background location / location FGS from background requires "Allow all the time" (matches our gate) and `FOREGROUND_SERVICE_LOCATION` (expo-location plugin adds it) | Yes with Always granted | No | Needs open |
| 15 (35) | Yes | Yes; stricter FGS/background starts, "Allow all the time" required; doze/standby buckets tighten | Usually; test | No, and pending work is dropped until opened | Needs open; test |
| 16 (36) | Yes | Yes; tighter background/job quotas for rarely used apps; high-priority FCM stays exempt | Mostly; test | No | Needs open; test |

Brand killers override the version (same table as the onboarding step): **Tecno HiOS, Infinix XOS, itel** (Phone Master
freezes without Auto-start + Unrestricted), **Samsung One UI** (sleeping apps), **Xiaomi MIUI/HyperOS** (Autostart +
No restrictions). FCM rules: Android may demote high-priority messages if the app shows nothing; ours shows the
"You're online on Wheelers" ongoing notification, so priority holds. iOS needs no version table; it is the iPhone
section above.

## Steps (one builder each; backend first — apps depend on it)

### Phase 1: server + OTA (no store build; every step ships on its own)

1. **backend: consent, readiness, off-by-driver.**
   Files: `packages/db/prisma/schema.prisma` + new migration under `packages/db/prisma/migrations/`,
   new `apps/api-gateway/src/drivers/driver-online-history.ts`, `apps/api-gateway/src/http/driver.route.ts`,
   `apps/api-gateway/src/index.ts`, `test/`.
   Additive migration: `Driver.autoOnlineAt`, `Driver.autoOnlineOffByDriverAt`, `Driver.autoOnlinePausedUntil`,
   `Driver.autoOnlineReadiness` (JSON), table `DriverWake`; indexes. Routes: `GET/PUT /drivers/me/auto-online`,
   `POST /drivers/me/offline`, `POST /drivers/me/readiness` (contract below; no public pause route). GET returns the
   server mode so the app can switch the gate and auto-online off with no OTA, `previouslyOnline` computed from the
   existing signals (helper `driver-online-history.ts`, no schema change; reuse the `lifecycle/job.ts` rule), and both
   states (`offByDriverAt`, `pausedUntil`). Done: tests for consent + timestamp, off clears, manual offline sets
   `autoOnlineOffByDriverAt`, Go Online/enable/disable clears it, readiness stored; `previouslyOnline` true for each
   signal (shift / lastSeenAt / ride / online point) and false for none or standby-only; old routes untouched.
2. **backend: go online over HTTP, and off-by-driver state.**
   Files: `apps/api-gateway/src/websocket/handlers/driver.handler.ts` (extract the `driver:online` / `driver:offline`
   bodies into shared functions), new `apps/api-gateway/src/drivers/driver-online.ts`,
   `apps/api-gateway/src/http/driver.route.ts`, `apps/api-gateway/src/index.ts`, `test/`.
   `POST /drivers/me/online { lat, lng, source: 'manual'|'auto' }` runs the same checks and publishes the same
   `DriverOnlineEvent` (driver from token, never payload; pinned position; profile plate/model). Socket
   `driver:online` and HTTP `source:'manual'` clear `autoOnlineOffByDriverAt` and `autoOnlinePausedUntil`; `source:'auto'`
   returns 409 `OFF_BY_DRIVER` while `autoOnlineOffByDriverAt` is set and 409 `PAUSED` while paused. Socket
   `driver:offline` with reason `manual` (and `POST /drivers/me/offline {reason:'manual'}`) sets
   `autoOnlineOffByDriverAt = now`; reasons `app_closed`/`inactivity`/`admin` and socket drops do **not** (accidental
   offline stays wake-able). Optional 10 s dedupe so open + wake racing publish once. Done: golden test the socket
   paths are unchanged; HTTP matches them; off-by-driver blocks auto, manual clears it, accidental reasons do not set
   it, unapproved/rate-limited cases tested.

3. **backend: silent push in the notification worker.**
   Files: `packages/kafka-schemas/src/` (optional `silent` field on `PushSendEvent`), `apps/notification-worker/src/expo-push.ts`,
   `apps/notification-worker/src/index.ts`, `test/`.
   Silent = no title/body, `priority: 'high'`, `_contentAvailable: true`, `data: { type: 'auto_online' }`, only sent to a
   device with `enabled` and a channel if it declared one. Visible pushes unchanged. Done: payload tests for both;
   receipts and `DeviceNotRegistered` handling unchanged.
4. **backend: the wake job.**
   Files: new `apps/api-gateway/src/drivers/auto-online-job.ts`, `apps/api-gateway/src/index.ts` (start with
   `createLeaderLock`, like `startLifecycleJob`), `apps/api-gateway/src/sms/driver-sms.ts` (reuse), `test/`.
   Env `AUTO_ONLINE=off|shadow|on` (default off), `AUTO_ONLINE_HOURS=6-23` (Lagos), `AUTO_ONLINE_MAX_WAKES` per tick
   (default 200). Every 5 min, batched (no N+1): approved (`kycStatus=APPROVED`) + `autoOnlineAt` set +
   `autoOnlineOffByDriverAt` null + not paused (`autoOnlinePausedUntil` null or past) + not online/fresh
   (`lastSeenAt`/presence older than 90 s) + has an enabled `NotificationDevice` whose latest readiness has
   `backgroundCapable=true` → silent push, **previously-online drivers first** (step 1 helper, batched like
   `lifecycle/job.ts`, fills the per-tick cap first), at most once per driver per 15 min, backoff; after 6 unanswered
   → one visible "Tap to go online" push + one SMS per day. Each attempt logged in `DriverWake` with `sent`,
   `answeredAt` (if a heartbeat/online follows within 2 min), platform/brand/osVersion for the success rate. Skip
   reason logged (`off_by_driver`, `paused`, `fresh`, …) so we can see who tapped Go Offline. `shadow`: records what
   would be sent, sends nothing. Done: tests for every eligibility rule (including off-by-driver skip and accidental
   offline still woken), hours, pause, limits, shadow sends nothing, off does nothing, leader lock respected.
5. **backend: "not there" auto-pause (kept).**
   Files: new `apps/api-gateway/src/drivers/auto-pause.ts`, `apps/api-gateway/src/websocket/handlers/ride.handler.ts`
   and the offer-expiry path, `test/`. Count shown-and-passed requests for auto-online drivers (Redis counter, reset on
   bid/accept/manual online); N in a row → `autoOnlinePausedUntil = now + 2h` (server-set only; no public pause
   endpoint) + visible push "We paused you. Tap to go online when you're ready." Disabled by
   `AUTO_ONLINE_PASS_PAUSE=0`. Done: 4 passes no pause, 5th pauses, job respects it, manual online clears it.
6. **backend: the Always online notifications.**
   Files: new `apps/api-gateway/src/drivers/auto-online-notify.ts`, `apps/api-gateway/src/http/driver.route.ts`,
   `apps/api-gateway/src/drivers/auto-online-job.ts` (daily reminder slot 08:00 Lagos), `apps/api-gateway/src/index.ts`,
   `test/`. On `PUT auto-online {enabled:true}` (first time): push + `IN_APP_SEND` "Always online is on — we put you
   online when riders near you are searching. Turn it off anytime in Settings." On approval without consent: one push
   "Turn on Always online so riders can find you." First notification to approved, previously-online drivers without
   consent (from the day `AUTO_ONLINE=on`): "Turn on Always online so riders can find you — tap Yes once." (opens the
   sheet). Daily reminder to approved, not consented, app-installed drivers: one push a day 08:00 Lagos, max 3 days
   then weekly, **previously-online drivers first**. Done: tests for each trigger, cohort priority, caps, flag off.
7. **driver-app: the onboarding gate, battery step, existing-driver sheet, readiness reporting.**
   Files: new `lib/always-online.ts`, new `components/stay-online-step.tsx`, new `app/driver/onboarding/stay-online.tsx`,
   `app/driver/onboarding/_layout.tsx`, `app/driver/onboarding/papers.tsx` (submit → stay-online → pending),
   `app/driver/(tabs)/home.tsx` (blocking sheet for approved drivers not ready), `lib/location.tsx` (reuse disclosure +
   settings intent; no duplicate flow), `lib/notifications.tsx`, `lib/api.ts`, `__tests__/`.
   Rows: Always online Yes/No (No = reason sheet, stay), Location Always + Precise (disclosure → OS prompt → Settings
   when `canAskAgain` false), Notifications, Battery with per-brand card (Android), Background App Refresh (iOS). All
   rows green + Yes → continues; otherwise blocked. On each open, if `mode !== 'off'`, post readiness. In `off` the
   step is hidden and nothing blocks. Done: JS tests for readiness logic and gate decision (mock permissions); real
   phones in tests below; old builds get the same JS via OTA only where it runs, and the server switch controls it.
8. **driver-app: auto-online on open, Go Offline, Settings.**
   Files: `lib/driver-session.tsx`, `lib/driver-online-intent.ts`, `app/driver/(tabs)/home.tsx`,
   `app/driver/(tabs)/settings.tsx`, `lib/push-routing.ts`, `lib/api.ts`, `__tests__/`.
   App-open auto-online calls `POST /drivers/me/online {source:'auto'}` and only runs when consented + approved + mode
   `on` + `offByDriverAt` null + `pausedUntil` null/past; no 12 h expiry for them. Not-paused state shows nothing new;
   auto-paused shows "Paused until HH:MM · Go online". **Go Offline (no durations):** optional confirm "Riders are
   near you" (count from `GET /drivers/me/offline-requests`; Go offline / Stay online), then normal goOffline (socket
   reason `manual`) + `POST /drivers/me/offline {reason:'manual'}` → server records `offByDriverAt`; clear local online
   intent (existing `stopDriverLivenessUpdates` / `forgetOnline`); Home stays Offline on open until the driver taps
   **Go Online** (manual socket `driver:online` / `POST {source:'manual'}` clears `offByDriverAt` + pause and resumes
   Always online). Accidental offline (crash, network, battery kill, restart) never sends manual offline, so it stays
   wake-able. Settings → Always online switch (off = `PUT auto-online {enabled:false}`, clears local consent; on clears
   off-by-driver/pause). KYC lock and sign-out still clear local state. Tap on the visible `auto_online` push → Home +
   manual Go online. Done: unit tests for off-by-driver (auto does not restore; manual clears), accidental offline
   path (no manual flag), pause state, mode off; manual flow unchanged for non-consented drivers.

### Phase 2: store build (native; one new build, runtimeVersion `1.1.0`)

9. **driver-app: background wake handler.**
   Files: new `lib/background-wake.ts` (Expo Notifications `registerTaskAsync` task registered at module load;
   lazy `require('expo-task-manager')` / notifications with the same guard pattern as
   `lib/background-location.ts`; on wake: check local consent + server state (not off-by-driver, not paused) →
   `Location.getLastKnownPositionAsync` (fallback `getCurrentPositionAsync` Balanced) →
   `POST /drivers/me/online {source:'auto'}` → start existing heartbeat; also handle notification response for visible
   `auto_online` tap as manual), `index.js`, `app.json`
   (`expo-notifications` plugin `enableBackgroundRemoteNotifications: true`), `app.config.js` (runtimeVersion `1.1.0`),
   `lib/always-online.ts` (report `backgroundCapable: true` and app version), `__tests__/`.
   Done: task never throws on old builds/receipts; tested on real Android + iPhone per the table; readiness reports
   capable only from this build onward so the job only sends silent pushes to phones that can handle them.
10. **driver-app: battery read-back + iOS geofence relaunch.**
    Files: `lib/always-online.ts`, new `lib/driver-geofence.ts` (uses `Location.startGeofencingAsync` already in
    expo-location 19; lazy require), `package.json` / `app.json` only if adding `expo-battery` or a small module in
    `modules/` after verifying SDK 54's API (not installed today), `app/driver/(tabs)/settings.tsx` (show real
    battery/Low Power status), `__tests__/`.
    Done: Android shows real battery optimisation state; iOS Low Power Mode read; geofence relaunch works in
    background, documented truthfully for swiped (best effort) and force-quit (no); no crash on old builds.
11. **driver-app + Timi: store paperwork and strings.**
    Files: `app.json` (purpose strings: location Always "so we can put you online and keep you visible to riders"
    truthfully; keep existing wording for the rider side intact), terms clause (where driver terms live — Timi to
    confirm). Console work (Timi): Play background-location declaration + video showing Always online, foreground
    service (location) declaration, no `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`; App Store review note explaining the
    onboarding gate and that Always online can be turned off in Settings. Done: declarations approved, strings in
    build, terms updated.
12. **optional Phase 3 (only if wake data shows restarts matter): Android boot receiver / iOS start-after-reboot.**
    A small config plugin (`plugins/`) adding `RECEIVE_BOOT_COMPLETED` + receiver; ships only when measured value is
    worth the native risk. Not in this build.

### Separate asks (not part of this build; do not bloat the core)

From the earlier draft, these came from separate asks and are kept, clearly apart:
- **Admin readiness on the Live map** (Wheelers-Frontend, optional): `GET /admin/live/drivers` gains `alwaysOnline`
  per driver (on/off, readiness flags, last wake + answered) and a "Ready 31 of 100 approved" count + Not ready filter.
  Can be done after core with the data already in `Driver`/`DriverWake`.
- **Dispatch card rider details:** `GET /admin/live/dispatch` adds rider `{ name, phone }` behind the existing
  user-details switch.
- **Unique requests on admin Rides:** `GET /admin/rides?unique=1` grouping same rider/pickup area/destination within
  2 h, header count.
Do them as separate follow-up plan(s) unless Timi says to pull them in; the core below does not depend on them.

## API contract

All driver routes use the existing bearer auth (`authenticateHttpToken`, user → `Driver` as in
`handlePostDriverLocationRoute`). No existing field is renamed or removed.

**GET /drivers/me/auto-online** (app checks on open and after sign-in)
```json
{ "enabled": true, "consentedAt": "2027-01-01T10:00:00.000Z", "offByDriverAt": null, "pausedUntil": null,
  "mode": "off|shadow|on", "previouslyOnline": true, "readiness": { "platform": "android", "osVersion": "14",
  "brand": "Tecno", "appVersion": "1.0.9", "locationAlways": true, "locationPrecise": true, "notifications": true,
  "batteryUnrestricted": null, "backgroundCapable": false, "reportedAt": "..." } }
```
`mode` lets the app hide the gate and stop auto-online with no OTA (server `AUTO_ONLINE`). `previouslyOnline` is
computed (not stored) from the day-one cohort signals for sheet wording/order. `offByDriverAt` = the driver tapped Go
Offline (auto-online off until they tap Go Online); `pausedUntil` = the 2 h "not there" auto-pause (server-set).
Unknown route (old server) → app treats as `off`.

**PUT /drivers/me/auto-online** — body `{ "enabled": true|false }` → `200 { "enabled": true, "consentedAt": "ISO" }`.
Enabling sets `autoOnlineAt` if it is null and clears `offByDriverAt` + `pausedUntil`; disabling sets
`autoOnlineAt = null` and clears both. 400 on non-boolean.

**POST /drivers/me/offline** — body `{ "reason": "manual" }` (driver tapped Go Offline) → `200 { "offline": true,
"offByDriverAt": "ISO" }`; sets `Driver.autoOnlineOffByDriverAt = now` only for `reason: "manual"`.
`reason: "app_closed" | "inactivity" | "admin"` is accepted for parity with the socket and does **not** set the flag
(accidental offline stays wake-able). 400 unknown reason; 404 no driver. No pause durations; no public pause route.

**POST /drivers/me/readiness** — body as the readiness object above; `batteryUnrestricted` true/false/null (null =
unknown, Phase 1); `backgroundCapable` boolean (only true from the Phase 2 build). → `204`. Rate-limited per driver.

**POST /drivers/me/online** — body `{ "lat": 6.5244, "lng": 3.3792, "source": "manual"|"auto" }` →
`200 { "accepted": true, "driverId": "..." }`. Errors: 400 bad lat/lng; 403 `{ "code": "NOT_APPROVED", "error": "..." }`;
404 no driver; 409 `{ "code": "PAUSED", "error": "..." }` for `auto` while paused; 409 `{ "code": "OFF_BY_DRIVER",
"error": "..." }` for `auto` after the driver tapped Go Offline (`manual` clears both `offByDriverAt` and the pause and
proceeds); 429 rate limit. Runs the same shared function as socket `driver:online` (approved gate, driver from token,
pinned position, `DRIVER_ONLINE` event with profile plate/model; `groupTrips`/`faceChecks` default false). Socket
`driver:online` = manual (clears both); socket `driver:offline {reason:'manual'}` sets `offByDriverAt`.

**PushSendEvent (Kafka)** — new optional `silent?: true`. Absent/false = today's visible push, unchanged. `silent` =
data-only `{ type: 'auto_online' }`, `priority: 'high'`, `_contentAvailable: true`, no title/body, channel only if the
device declared `androidChannelId`. Old apps receiving the data-only message do nothing (no handler, no UI).

## Data changes (expand then contract)

- Expand migration (step 1, additive only, fast on a live DB): `Driver.autoOnlineAt TIMESTAMP NULL`,
  `Driver.autoOnlineOffByDriverAt TIMESTAMP NULL` (driver tapped Go Offline; cleared by manual Go Online / toggle),
  `Driver.autoOnlinePausedUntil TIMESTAMP NULL` (server 2 h "not there" pause only), `Driver.autoOnlineReadiness JSONB
  NULL`; index on
  `Driver(autoOnlineAt)` (candidate lookup) alongside the existing `@@index([kycStatus])`; new table `DriverWake`
  (`id`, `driverId`, `userId`, `kind` silent/visible/sms/shadow, `sentAt`, `answeredAt`, `platform`, `brand`,
  `osVersion`, `appVersion`) with `@@index([driverId, sentAt])` and `@@index([sentAt])`. No backfill: null means not
  consented = today's behaviour.
- Contract: none in this plan. Old columns untouched; `DriverWake` stays small and is pruned after 30 days (same job).
- Admin optional extras need no schema change (`readiness` and `DriverWake` already carry the facts).
- Day-one cohort: no schema change — derived from existing `DriverShift`, `Driver.lastSeenAt`, `Ride.driverId` and
  `DriverLocationPoint(source='online')`, all already indexed.

## Scale check (answers for every SCALE_CHECKLIST line)

- API servers keep no user state in memory: **yes** — new endpoints are stateless; the wake job runs on one leader via
  `createLeaderLock`.
- Bot conversation state shared: **yes** — not touched.
- Slow work on a queue with workers: **yes** — pushes go through Kafka `NOTIFICATION_EVENTS` → `notification-worker`;
  the wake job is a periodic batch, never in a request; SMS uses the existing helper inside the job.
- Two drivers accept the same ride: **yes** — matching untouched.
- Double tap / retry can't duplicate rides or charges: **yes** — new endpoints are idempotent (repeated PUT/readiness/
  manual offline no-ops state-wise; repeated online publishes the same event as the existing socket, plus a 10 s
  dedupe); no money moved.
- Duplicate WhatsApp/payment webhooks ignored: **yes** — not touched.
- Driver locations in a fast geo store: **yes** — auto-online still feeds the existing presence/Redis path via
  `POST /drivers/me/location`; no DB row per ping.
- Location updates capped: **yes** — 30 s heartbeat unchanged; wake job wakes at most once/15 min.
- Finding nearby drivers is indexed geo query: **yes** — untouched; new queries hit `Driver(autoOnlineAt)` and
  `NotificationDevice(userId, enabled, updatedAt)`.
- Live tracking uses sockets/push/fallback: **yes** — unchanged; wake uses push + HTTP.
- Every new query indexed (EXPLAIN on realistic data): **yes** — candidate query on `autoOnlineAt` + `kycStatus`;
  `DriverWake` by `(driverId, sentAt)` and `sentAt`; batched device lookup by `userId IN (...)`. Verify with EXPLAIN in
  step 1/4.
- No N+1; lists paginated: **yes** — job batches drivers and fetches devices in one `IN` query per batch; the optional
  admin list reuses the paginated Live map endpoint.
- Migrations run live without long locks (expand, contract): **yes** — nullable columns + new table only, no backfill.
- Heavy reports on a read replica: **yes** — no new heavy report; wake metrics are small `DriverWake` reads/logs (the
  optional admin counts are over the drivers list already loaded).
- Provider calls have timeout, retry/backoff, user fallback: **yes** — Expo receipts/backoff existing in
  `expo-push.ts`; job continues per driver on error; SMS failures recorded, retried next slot; visible fallback push.
- Stay under provider rate limits at peak: **yes** — max 1 wake per driver/15 min, capped wakes per tick
  (`AUTO_ONLINE_MAX_WAKES`), visible + SMS capped once/day; Expo/FCM/APNs pushes are free.
- Cost per ride checked: **yes** — pushes free, SMS capped once/day only after failures, no maps/WhatsApp growth.
- Rate limits on booking/OTP/bot: **yes** — untouched; the new driver routes get a modest per-driver limit (like
  `/drivers/me/location`).
- Feature flag can switch off without deploy: **yes** — `AUTO_ONLINE=off` stops the job, and `GET auto-online.mode`
  makes the app hide the gate and stop auto-online on next open; `AUTO_ONLINE_PASS_PAUSE=0` disables auto-pause.
- Old driver/rider app versions keep working: **yes** — additive routes/fields; unknown push `auto_online` and silent
  data-only pushes are ignored by old builds; no removed/renamed fields.
- Rollback steps written and tested on staging: **yes (written below; to be exercised on staging as each phase ships)**
  — flag-off rollback needs no deploy.
- Logs, metrics, alerts for the new feature: **yes** — wake job logs candidates/woken/skipped reasons per run;
  `DriverWake` gives answered rate per OS/brand; alert on job errors and push send failures (existing `startAlerts`).
- Load test on staging at target peak: **not sure** — `memory/ARCHITECTURE.md` target numbers are still placeholders
  (`<number>`). The job is a small 5-minute batch and endpoints are light, but no load test can be sized until Timi
  fills peak riders, drivers online, rides/hour. Goes into Risks; no invented numbers.

## Rollout

- Flags: `AUTO_ONLINE` (`off` default → `shadow` → `on`), `AUTO_ONLINE_HOURS=6-23`, `AUTO_ONLINE_PASS_PAUSE=5` (0
  off), `AUTO_ONLINE_MAX_WAKES=200`.
- Order: backend steps 1–6 with `AUTO_ONLINE=off` → deploy gateway + notification-worker → driver-app OTA (steps 7–8; gate hidden while `off`) →
  `AUTO_ONLINE=shadow` 2 days on staging + a handful of test drivers (read would-wake list, readiness counts, no pushes
  sent) → team/test drivers with `on` for a short shepherded window → all. Store build (steps 9–11) when ready; only
  phones that report `backgroundCapable` get silent wakes; old builds keep working.
- Who first: staging and Timi's test drivers; then **approved drivers who went online before** (the day-one cohort,
  once they tap Yes on the one-time sheet — they get the "tap Yes once" push, priority wakes and reminders); then
  approved drivers who said Yes during onboarding; then the daily reminders to the rest.
- Kill switch: set `AUTO_ONLINE=off` (no deploy; takes effect on the app's next open and on the job's next tick). For
  the app only, `eas update --rollback` on `production-driver` (or re-publish the previous OTA) restores the old JS.

## Rollback

1. `AUTO_ONLINE=off` → job stops, app hides the gate and stops auto-online at next open (drivers remain online until
   they go offline normally; nothing is force-offlined). No deploy.
2. Auto-pause too aggressive → `AUTO_ONLINE_PASS_PAUSE=0`; clear pauses: one SQL update `autoOnlinePausedUntil = NULL`;
   drivers can also tap Go online. If a bug leaves drivers skipped as off-by-driver, one SQL update
   `autoOnlineOffByDriverAt = NULL`; they can also tap Go Online.
3. Push misbehaving → `AUTO_ONLINE=shadow` or disable the offending `NotificationDevice` rows (existing `enabled`).
4. Code problem in gateway/worker → redeploy the previous build; new routes vanish → app treats 404 as `mode: off`.
5. App JS problem → OTA rollback/re-publish previous update; old native builds unaffected (Phase 1 is JS only).
6. Phase 2 build problem → halt staged rollout in Play/App Store; flag `off` makes the native wake handler inert; the
   server keeps accepting the previous build's `backgroundCapable:false` reports. Runtime `1.0.0` users keep updates.
7. Database: migrations are additive; leave columns/table in place (no destructive rollback needed).

## Tests on real phones (not emulators)

Tecno (Android 13/14), Infinix (14/15), itel if available, Samsung (15/16), Pixel (16), iPhone (iOS 17/18). For each:
onboarding Yes/No paths (No stops; later Yes), location denied / approximate-only / "while using" only, battery
restricted vs unrestricted read-back (Phase 1 confirm vs Phase 2 true state), notifications denied, app open /
background / swiped / force-stopped / restarted; silent wake + visible fallback tap; geofence relaunch (iPhone); Go
Offline tapped → job does not wake and app-open auto-online stays off until manual Go Online clears it; accidental
offline (kill app, airplane mode / no network, force-stop, battery killer, restart) is still woken when the OS allows;
not-there 2 h pause → job respects it and manual Go Online clears it; no network; KYC lock; cash driver over cap; old
build (pre-OTA and pre-store-build) keeps manual Go online and ignores new pushes. Day-one cohort: a previously-online
driver gets "tap Yes once" push, sheet opens with pre-green rows, wins the wake cap over a newer driver, and a
standby-only driver is not counted as previously online.

## Risks and open questions

- **Target load unknown:** `memory/ARCHITECTURE.md` placeholders — load test blocked; keep `AUTO_ONLINE_MAX_WAKES` low
  and watch job duration until Timi fills the numbers.
- **Policy risk (stores):** Apple/Google may question an onboarding gate on Always online consent. Mitigation kept:
  disclosure first for background location, plain reason, turn-off later in Settings, app still usable for account /
  earnings / support, and arrival via Play's background-location declaration + video. Not a guarantee until approved.
- **Push reach today is thin (KNOWN_ISSUES 2026-10-29):** zero Android driver push devices, 10 approved drivers had
  none, 4 iOS drivers with 7 devices; stale tokens. Nobody without a `NotificationDevice` can be woken — reminders and
  the server count will show it; FCM/APNs credentials and channel work remain Timi's (DECISIONS #1).
- **OEM battery killers cannot be verified/read**; drivers who skip the battery card will look "ready" but get killed.
  Measure by wake-answered rate per brand in `DriverWake`; that data decides whether Phase 3 (boot receiver) is worth it.
- **iPhone limits:** swiped/force-quit = one tap from a visible push, restarted = open app; Apple throttles silent
  pushes. Honest in product copy; if too many iPhone drivers are affected, decide whether to nudge "keep Wheelers open".
- **Auto-pause false positives (accepted):** a driver away from the phone for 5 requests gets 2 h pause and may be
  annoyed; tuned by `AUTO_ONLINE_PASS_PAUSE` (0 = off), message explains and manual Go online clears it.
- **Drivers who tap Go Offline stay off** until they tap Go Online themselves (by design, 1 Jan 2027); skipped with
  reason `off_by_driver` in logs so we can see how many choose it.
- **Battery drain:** 30 s heartbeat while auto-online is existing behaviour; putting more drivers online increases
  drain perception; do not change cadence in this plan without data.
- **Race:** open + wake push at once; deduped in step 2; test.
- **iOS precise location read:** expo-location 19 lacks `accuracyAuthorization`; Phase 1 uses fix accuracy/instructions,
  Phase 2 native read only if needed.
- Open questions for Timi (answer or accept defaults):
  1. Onboarding gate: hard block on submitting the application (default) or block only at first Go Online? (We default
     to both: onboarding step before submit + blocking sheet for existing approved drivers.)
  2. Wake hours 06:00–23:00 Lagos?
  3. SMS fallback after 6 unanswered wakes: once a day? (default yes)
  4. Old app builds that never update: stay manual until they update (default), never blocked?
  5. Pull the "separate asks" (admin readiness UI, dispatch rider details, unique requests) into this build or a
     follow-up?
  (Not-there pause 5 → 2 h: accepted by Timi 1 Jan 2027. Go Offline = off until manual Go Online: decided.)

## HANDOFF: planner
Task: Final plan for always-online drivers: onboarding gate, permissions/battery step, wake job, iPhone and Android
Status: DONE
Files changed: memory/plans/2027-01-01-always-online-drivers.md
Tests: none (plan only; no code written)
Risks: Store policy review of the hard onboarding gate; thin push device coverage (few drivers have tokens); OEM
  battery killers unreadable; iPhone swiped/force-quit needs one tap; ARCHITECTURE.md target load is blank so no load
  test sizing yet.
Questions: onboarding hard block before submit vs first Go Online (default both); wake hours 06:00–23:00 Lagos; SMS
  fallback once/day after 6 unanswered; old builds stay manual; do the separate admin asks now or later.
  (Not-there 5-pass/2 h pause accepted; Go Offline = off until manual Go Online decided.)
Next agent: wait for Timi's "go", then backend builder for step 1 (consent, readiness, off-by-driver), then reviewer
  after each step.
Memory note: Plan updated 1 Jan 2027: no timed pause; Go Offline (manual tap) leaves a driver off until they tap Go
Online (`Driver.autoOnlineOffByDriverAt`), accidental offline is still auto-woken, 2 h not-there pause kept;
approved drivers who went online before are the day-one cohort; admin asks kept separate.
