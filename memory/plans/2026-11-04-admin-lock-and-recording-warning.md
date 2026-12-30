# Admin page lock + recording-off warning (2026-11-04)

From Ikeoluwa (11/4 2:25, 2:48), Timi: "lets do this thing app and admin".

## 1. Admin: password to open Chats, Trip recordings, money pages; lock after 5 min idle

Locked areas:
- Chats (people, trips, every timeline)
- Trip recordings (list + listen)
- Money pages: Fees, Stellar, Usage (to confirm with Timi)

How it works:
- Opening a locked area shows a lock card: "Enter your password". It's the admin's own login password.
- A right password unlocks the locked areas for this login.
- No mouse, key, scroll or touch for 5 minutes on a locked page: the page locks again and its content is cleared from the screen.
- The lock is enforced by the server, not only the page. The locked APIs (/admin/chats/*, /admin/trip-recordings, the recording listen link, and the money APIs) refuse with 423 "Locked" unless this login is unlocked.
- Server keeps `admin:unlock:<adminId>` in Redis for 5 min. Every locked-area call and a "still here" ping from the page (at most once a minute, only while the admin is active) restart the 5 min.
- Idle lock on the page also tells the server to drop the unlock.
- 5 wrong passwords: no more tries for 15 min. Every unlock, failed try and lock shows on Team → Activity.
- Listen links already last only 5 min (trip-recording-storage listenUrl).

Steps (backend first):
1. backend: POST /admin/unlock {password}, POST /admin/unlock/ping, POST /admin/lock. `requireUnlocked(admin)` on the chats, recordings and money routes (423 when locked). Tries counter. Activity kinds unlock / unlock-failed / locked. Tests: locked → 423, wrong password, 5-try limit, 5-min expiry, ping restarts it, other admin pages unaffected.
2. frontend (Wheelers-Frontend): `<LockedArea>` around the pages above. Lock card, 5-min idle timer, content cleared on lock, 423 from any call shows the lock card.

## 2. App: warning when a driver turns trip recording off

- Settings → Record trips → switching OFF asks first:
  - Title: "Turn off recording?"
  - Body: "Recordings protect you if a rider complains or there is a dispute. With it off, there is nothing to check."
  - Buttons: "Keep it on" (default) / "Turn off"
- Switching ON: no question, as now.
- Step 3: driver app, app/driver/(tabs)/settings.tsx TripRecordingSetting. Test the words and that Keep it on leaves it on. OTA.

## Open for Timi
- Unlock with the login password (recommended) or a separate PIN?
- Money pages = Fees, Stellar, Usage? Anything else (Overview's money tiles)?
