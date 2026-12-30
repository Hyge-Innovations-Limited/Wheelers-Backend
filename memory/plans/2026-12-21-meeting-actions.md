# Meeting actions, 21 Dec 2026

Timi asked for a plan of the tech items from the meeting, plus "add new vehicle" and driver SMS.

**Timi's answers (21 Dec, go to build):**
- Car photos: camera only. Licence and PDF uploads are left as they are.
- Boot photo: required for every car.
- Add new vehicle: for existing drivers, in Settings. The driver sends the new car's details, photos and papers; we see the request in the admin and approve it.
- SMS only: the verification emails stop, and an SMS goes instead.
- A and B not answered; built as recommended (A: new paper type `vehicleRegistration`; B: refused when over 6 months old).
- Short trips +35%: Timi's server command, no code.

Not ours (left out): Oke checking engine details on the dashboard (step 3 makes it possible), Arewa briefing agents on CNG tanks, Volts sharing the agenda.

---

## 1. Short trips +35%, long trips unchanged

**Already built and live.** The `short` pricing setting (39336e7) is on the server, so this is a settings change, not a code change.
- Short trips get the full raise up to 8 km. The raise fades to 0 by 14 km. Long trips are unchanged.
- From the sheet (15 Dec, before the +10%), average Wheelers price against inDrive:
  - very short (4.1 km): ₦3,006 vs ₦5,202
  - short (9 km): ₦6,724 vs ₦9,165
  - 13.7 km: ₦7,747 vs ₦10,069
  Even with +35% we stay under inDrive's bid price on short trips.
- A 9 km trip gets about +29% (it is inside the fade).
- To give 9 km the full 35%, the raise would have to run to 10 km. Then 10–14 km prices sit almost flat, and a longer trip can come out cheaper. Recommend keeping 8 → 14.

**Steps (Timi on the server):**
1. `npm run pricing short 35 8 14` shows prices before and after. Send me the numbers.
2. `npm run pricing short 35 8 14 save` turns it on.
3. To undo: `npm run pricing short 0 save`.

## 2. Car papers: vehicle registration required, roadworthiness optional

All in `packages/config/src/driver-papers.ts`. The app shows whatever this file lists.
- **Vehicle registration** becomes required. Roadworthiness (or VIO) becomes optional.
- Insurance stays required: the meeting did not change it.
- This only blocks new sign-ups (the papers step at sign-up). Drivers already approved are not blocked. They see it as "needed" on Your papers.
- **Decision A:** which paper is "vehicle registration"?
  - (a) Recommended: a new paper type `vehicleRegistration`.
  - (b) Reuse "Vehicle licence" and rename it.
  - (c) Allow either vehicle licence or proof of ownership.
- The admin side needs the new label and the AutoReg check listing.

## 3. Roadworthiness older than 6 months is refused

- Today we keep only the expiry date, not the date the paper was issued.
- Plan: for roadworthiness and VIO, the driver gives the **date issued** (the same date picker as expiry).
  - The server refuses it if it is more than 6 months old.
  - The app says why before upload: "This certificate is over 6 months old. Get a new one."
  - Needs one new column (`issuedOn`), so there is a migration.
- **Decision B:** do we refuse it, even though roadworthiness is now optional? The meeting said "rejected", so: refused.

## 4. Boot (trunk) photo, for the CNG engine type

- Car photos become front, back, side (optional) and **Boot (open, show the tank)**.
- **Decision C:** is the boot photo required for every car? Recommended: yes. That photo is how we see whether there is a CNG tank.
- **Bug to fix with it:** a photo the driver skipped is dropped before sending. So a boot photo sent with no side photo lands second-to-last, and the admin labels it "Side".
  - Fix: send each photo with its place (front/back/side/boot).
  - The admin labels by place, not by position.
- Admin (Wheelers-Frontend, driver page): show "Boot" big enough to read the tank label. That is what Oke checks.
- **Not asked, but would help:** a "Runs on: Petrol / CNG / Both" choice in Vehicle info. Only if Timi wants it.

## 5. Car photos from the camera only

- Vehicle photos at sign-up (`app/driver/onboarding/vehicle-photos.tsx`): remove "From gallery". A tap opens the camera straight away.
- Licence and papers keep the gallery and PDF (the meeting said vehicle photos only).
- This is app-side only. A modified app could still send an old photo. The server can't prove a photo came from the camera.

## 6. Add a new vehicle

- Today a driver has one car, written at sign-up. Nothing lets them change it.
- **Decision D:** what does "add new vehicle" mean?
  - (a) Recommended: a verified driver changes or adds their car from Profile → Vehicle → "Add a new car". They enter the car details, take camera photos (with the boot), and add that car's papers. An admin approves it. They keep driving the old car until then.
  - (b) A second car kept on file to switch between.
  - (c) Something else, e.g. a new vehicle type to book.
- For (a): a small "car change" record (pending → approved / needs a fix) and an admin "New car" review card. On approval, the car details on the driver are replaced. Rides already booked keep the car shown at booking. One migration.

## 7. SMS for driver verification and any problem

- Drivers rarely read email. We already send SMS for codes (Termii or Twilio, `otp/channels.ts`), so no new provider.
- **When an SMS goes** (push and in-app stay as now):

  | When | SMS (short, plain) |
  |---|---|
  | Approved | Wheelers: You're approved. Open the Wheelers Driver app and go online to start taking rides. |
  | Sign-up needs a fix | Wheelers: Your sign-up needs a fix: {item}. Open the Wheelers Driver app to send it again. |
  | A paper refused | Wheelers: Your {paper} was not accepted: {reason}. Open the app to send a new one. |
  | A paper running out / expired | Wheelers: Your {paper} runs out on {date}. Open the app to send the new one. |

- Each SMS is under 160 characters, with no links (Nigerian networks block links from new sender names).
- If an item list is too long: "{n} items need a fix".
- **Decision E:** keep the email too, or SMS only? Recommended: SMS first and the email still sent. It is free and some drivers do read it. "Reroute" could also mean drop the email: say so.
- **Delivery:**
  - Termii's DND route, so it reaches numbers on Do-Not-Disturb. Plain promotional routes don't.
  - Needs `TERMII_CHANNEL=dnd` checked with Termii for non-code messages.
  - Twilio is the fallback.
  - One SMS per event at most, never repeated on retries.
  - Usage is counted on the admin Usage page.
- The phone comes from the driver's verified number. No number, no SMS.

---

## Order and who builds it

1. Pricing (item 1): Timi's server commands. No code.
2. Backend:
   - papers config (2)
   - issued date + 6-month rule + migration (3)
   - photo places + boot (4)
   - SMS on decisions (7)
   - car change (6, after Decision D)
3. Admin (Wheelers-Frontend):
   - Boot label by place
   - new paper label
   - issued date shown
   - New car card
4. Driver app: boot slot, camera only, issued date, Add a new car. One OTA.
5. Then the usual: reviewer → ux → adversary → regression. Server before OTA.

**Old apps after the server change:** older driver apps don't send a boot photo or an issued date. The server must still take their sign-ups until the OTA has spread. Same rule as the photo-by-photo fix.

## Decisions waiting on Timi

- A: what "vehicle registration" is
- B: refuse old roadworthiness even though it is optional
- C: boot photo required for all
- D: what "add new vehicle" means
- E: keep email or SMS only
- Short-trip numbers from the preview before saving

## Done (21 Dec 2026, not pushed)

- Timi's answers:
  - camera only for car photos (licence and PDF uploads left alone)
  - new car from Settings with admin review
  - boot photo for every car
  - SMS only
- A and B were built as recommended:
  - `vehicleRegistration` is needed
  - roadworthiness or VIO is refused over 6 months by issue date; roadworthiness is optional
- Commits:
  - backend e4668f1 (migration 20261222100000_vehicle_change)
  - admin 420f8f1
  - app 0ae4928
- Tests:
  - backend: 6/6 new-car tests, 17/17 papers tests; full suite 23 fails, all on the known old list
  - app: 781/782 (old hydrateBidRecords)
  - tsc: only the old app-input error
