# Safety tips, "trip recorded", verified-driver checks (plan + design, no code)

Asked by Timi, 14 Nov 2026. Mockups: scratchpad safety/safety-mock.html (O1 O2 W1 B1 R1 A1 .png).

## 1. "This trip is recorded for your safety" (Timi 14 Nov: at the start only)
Truth first: a trip is recorded only when the driver's phone actually started recording
(POST /drivers/me/trip-recordings/start; TRIP_RECORDING_ENABLED, pilot driver list, mic allowed).
- Server: when `start` marks a ride as recorded, note it once on the ride (e.g. Ride.recordedAt).
- WhatsApp: the line is in the "Trip started" message (mock W1). If the phone starts recording a
  few seconds after the message went, one short follow-up with the line instead. Never when not recorded.
- Ride page (webview) and rider app: shown ONCE when the trip starts, not during it: a sheet
  "Trip started" with red dot + "This trip is recorded for your safety." and OK (mock R1).
  Remembered per ride, so a refresh does not show it again.

## 2. Safety tips: 30, three at a time
- One list in packages/config (safety-tips.ts): 10 before, 10 during, 10 after. Picked by ride id
  (same 3 for one trip everywhere, different trip to trip), tips naming the plate fill it in.
- Before (driver accepted / on the way, BEFORE the trip starts): ride page + rider app, a bottom sheet "Before you get in",
  3 tips, "Got it" (mock B1). Once per trip (remembered per ride), never while paying.
- During: WhatsApp "Trip started" ends with "Stay safe" + 3 short tips (mock W1).
  Timi: keep 3 (long is fine).
- After (trip completed): ride page + rider app, sheet "Before you go" over the receipt, 3 tips,
  "Done" (mock A1). Once per trip.
- Webview riders who never open the page: WhatsApp only (the trip-started message).

Before you get in
1. Check the plate matches before you get in.
2. Check the driver's face matches their photo.
3. Give your trip code only once you're in the car.
4. Sit in the back if you're riding alone.
5. Share your trip with someone you trust.
6. Wait inside until your driver has arrived.
7. Don't get into a car that came without a request.
8. Check the car's colour and model too.
9. Ask the driver your name; don't say it first.
10. Keep your phone charged before a long trip.

During the trip
11. Keep your seatbelt on.
12. Follow the route on your map.
13. Keep your bag on your lap or beside you.
14. Use SOS in the app if you feel unsafe.
15. Keep windows up in slow traffic.
16. Don't share personal details with the driver.
17. Ask to stop somewhere busy if something feels wrong.
18. Your driver should not pick up anyone else.
19. Avoid calls about money or bank details on the trip.
20. Trust your instinct: you can end the trip at a safe spot.

After the trip
21. Check you have your phone, bag and keys.
22. Pay only the agreed fare. Never extra to a personal account.
23. Rate your driver: it keeps riders safe.
24. Something wrong? Tell us within 24 hours.
25. Don't share your trip code after the trip.
26. Get out on the pavement side.
27. Watch for bikes when you open the door.
28. Lost something? Message us; we'll reach the driver.
29. Check the receipt matches what you paid.
30. Let someone know you've arrived.

## 3. Driver offer card: what was checked
Show only checks that passed and are still in date; a failed or expired check is never shown.
- NIN (Timi 14 Nov): shown as "NIN verified" for a driver whose KYC (with the NIN) the team approved.
- Licence (Prembly), face matches licence (Prembly), plate (AutoReg), insurance (NIID / approved paper with expiry).
- Offer card (ride page + rider app, mock O1): one row of small green chips under the driver:
  ✓ NIN · ✓ Licence · ✓ Face · ✓ Insurance · ✓ Plate.
- Tap the chips: sheet "Checked by Wheelers" (mock O2): each check in words with its month, and
  insurance with its end date.
- Server: offers carry `checks: ['nin','licence','face','insurance','plate']` computed once per driver
  (cached; the driver's latest outcome per kind, verified, not expired).
- Driver side (later): Profile shows the same chips so drivers see what riders see.

## Order
1. Server: tips list + picker, Ride.recordedAt + trip-started line, offers carry checks. Tests.
2. Ride page: before/after sheets, recorded line, chips + sheet.
3. Rider app: the same. Server before OTA.

## Decided (14 Nov)
- Recording notice at the start only (WhatsApp message, one sheet on webview and app).
- Tips: 3 in the WhatsApp trip-started message; popups before and after on webview and app.
- Failed or expired checks are not shown. NIN shown as verified (KYC approved by the team).
