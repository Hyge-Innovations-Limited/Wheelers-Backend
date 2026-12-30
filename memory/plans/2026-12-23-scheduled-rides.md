# Scheduled rides work like normal rides (23 Dec 2026)

## Today (before this work)
- Booked in app (10 min to 7 days ahead) or on the WhatsApp ride page.
- 5 min before pickup a normal search starts. Only ONLINE drivers get it.
- Rider gets "search started", picks a bid. Search is wallet only, but accept screen can still show Pay cash.
- Driver card does not say scheduled. No reminders.

## Timi's decisions (23 Dec)
- Search opens RIGHT AWAY at booking. Same bid/accept logic; only difference is it's marked scheduled.
- ALL approved offline drivers get a phone push (anywhere, no cap). Online ones get it as normal.
- Driver card: "Scheduled ride · 9:30 AM" blinking red. OK'd.
- Wallet only, no cash.
- Deal sealed at booking (rider accepts a bid, wallet held). Driver stays free for other rides.
- Trip goes LIVE for the driver 15 min before pickup (Timi changed 30→15, 23 Dec) (like a normal match then).
- If at go-live the booked driver cancelled / is offline: CANCEL and REFUND, tell rider.
- Rider cancel of a sealed scheduled ride: ALWAYS FREE (full refund) before it goes live.
- Reminders to both: from 1 h out every 10 min (60, 50, 40, 30, 20, 10), then 5 and 2 min. Missed ones collapse into one sent now if 2+ min left. Nothing inside 2 min.
- Notifications to both parties + admins.

## Why a "booked" phase
DRIVER_ASSIGNED = live trip in 28 files (driver ON_RIDE, app opens nav, rider blocked from booking). So a sealed scheduled ride waits outside the live states until 15 min before (Timi changed 30 → 15).

Order: server first, then OTA.

## Built 23 Dec (not pushed)
- Backend 401ef01 + follow-up commit (Upcoming lists searching/BOOKED rides, scheduledFor on /rides/active, reminder pushes carry live).
- App e22465c: blinking red label, no Cash on later rides, ride:booked → Upcoming, booked driver on the ride screen, driver Home booked card + cancel, push routes.
- WhatsApp page rides book ahead too: 304153e.
