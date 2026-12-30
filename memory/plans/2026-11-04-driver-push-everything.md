# Drivers get a push for everything (2026-11-04)

Timi: drivers get no push when the rider pays; "once you get one it dies".

## Cause (read in code)
- New requests: ride-service pushes every time, no presence check. That is the one push that works.
- Every other driver push (new price, declined, not chosen, rider accepted / paying, booked,
  rider cancelled, search ended) goes through pushDriverIfAway (consumer.ts:799):
  sent only when the driver has NO socket open, or when the app said it is in the background.
- The app never says so: there is no `app:state` anywhere in Wheelersapp.
- The driver app keeps its socket open in the background (iOS background location, Android
  service), so the server sees "here" and skips the push. The phone has the socket
  message but no banner.
- "Rider accepted · Paying now" is also behind DRIVER_STATUS_PUSHES_ENABLED (default false).

## Fix: the server always pushes, the phone decides whether to show it
1. backend: pushDriverIfAway -> pushDriver: no presence check, and no flag on "Rider accepted".
   Keep the dedupe (one banner per piece of news). Tests per event.
2. driver-app: the notification handler hides the banner and sound only when the app is
   open (AppState active) and the push is a driver ride event; in the background the
   OS shows it. Chat and call rules stay as they are. Tests.
3. Order: OTA the app first (so open apps do not get double banners), then deploy the backend.
4. reviewer, ux (banner wording unchanged), adversary, regression.

## Not doing
- New event types. Ask Timi if one is missing (e.g. "Rider paid" for cash).
