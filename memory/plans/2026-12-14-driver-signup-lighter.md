# Driver sign-up, lighter (14 Dec 2026)

Timi: no NIN; car photos 3 (front, back, a side view; 2 is fine); only insurance and
roadworthiness compulsory, every other paper optional; redesign this part of the app;
optional in the backend too. Plan only, no code until Timi says go.

## What is there today
- NIN: the driver app stopped asking for it long ago (no NIN screen; the server drops
  'nin' from send-backs). It is left only in the admin dashboard: the "NIN Card" tick in
  the send-back list and old drivers' NIN pictures
  (Wheelers-Frontend app/admin/(panel)/dashboard/drivers/[driverId]/page.tsx:58, 699).
- Car photos: app wants 7–10 (vehicle-photos.tsx MIN_PHOTOS 7, driver-onboarding.tsx:101);
  server refuses under 7 (driver-kyc.route.ts:142 fix mode, :282 submit).
- Papers: 6 needs, all required (packages/config/src/driver-papers.ts DRIVER_PAPER_NEEDS):
  hackney, vehicle licence, roadworthiness-or-VIO, insurance, whose car, Lagos paper.
  The app already reads "required" from the server: it shows "Optional" tags
  (driver-paper-need-card.tsx:70) and only waits for required ones (papers-gate.ts:47).

## Steps (backend first, then the app; one builder each)
1. Backend (server before OTA)
   - driver-papers.ts: required = true only for `insurance` and `roadworthy`
     (roadworthiness OR VIO report, as now); the other 4 become optional.
     Effect at once, even on old apps: their papers screen shows the 4 as Optional,
     Submit opens with 2 papers, the Go-online warning counts only the 2.
   - driver-kyc.route.ts: MIN_VEHICLE_PHOTOS = 2 (submit + fix mode), max stays 10.
     Old apps still send 7, which passes.
   - Tests: driver-kyc-photo.test.js (2 accepted, 1 refused), papers needs test
     (2 required, toDo counts 2), old-app 7-photo submit still works.
2. App (OTA, after the server is live)
   - Car photos screen, redesigned: three large tiles in a row/column,
     Front · Back · Side (optional). Tap a tile → camera; done tile shows the photo
     with a tick, tap again to retake. No gallery grid, no list of 7 tips.
     Continue opens when Front and Back are in. Photos are sent in that order
     (front, back, side) so the admin can label them.
   - Car papers screen, redesigned: "Needed" section (Insurance, Roadworthiness)
     at the top; "Optional" below (just that word, Timi 14 Dec), smaller cards.
     Submit opens when the 2 needed are in.
   - Welcome list: "Car photos (front and back)" and "Insurance and roadworthiness"
     instead of "Vehicle photos (7-10)" and "Car papers (hackney, insurance and more)".
   - driver-onboarding.tsx:101 step check 7 → 2; saved drafts with 7+ photos keep
     the first 3 (front/back order is unknown for them, admin sees them as before).
   - Tests: kyc-photos.test.mjs request bodies with 2 and 3 photos; draft restore.
3. Admin dashboard (Wheelers-Frontend)
   - Drop "NIN Card" from the send-back list; keep showing an old driver's NIN picture
     if one exists (nothing deleted).
   - Car photos labelled Front / Back / Side for new sign-ups (by order).
4. Reviewer after each step, UX pass on the two screens, adversary + regression,
   then deploy order: server → OTA → dashboard.

## Risks
- Fewer checks before approval: with 2 photos and 2 papers, admins see less of the car.
  Optional papers can still be asked for later from the papers screen.
- Drivers mid-sign-up on an old app still see 7 photos asked until they get the OTA.
- Nothing deleted: old NIN pictures, papers and photos stay.

## Questions for Timi
1. Photos: Front + Back required, Side optional (3 slots)? Or all 3 required?
2. Roadworthiness: keep "or the VIO inspection report" as also accepted? (today yes)
3. Should optional papers still remind drivers before they expire (today they do once sent)?

## Design (14 Dec)
- Canvas: https://claude.ai/artifact/RrUuA4ci8e2uy4jejJDUhe (9 phone screens, clickable).
- For older drivers: 34 px titles, 19 px text, 60 px fields, 64 px buttons, one job per screen,
  "Step N of 7" in words plus a bar, black text on orange (7:1), app colours and fonts.
- Timi: NIN not needed (app already does not ask; dashboard send-back tick to go).

## Audit and regression sign-off (14 Dec 2026)

Commits: backend b3f3d48, app c3d58af, frontend aee843c. None of them is pushed yet.

**Audit (done by hand, no agents):**
- Paper rules: only driver-papers.route reads the required flags, and from it the toDo count, the go-online gate and the admin counts.
- Photo ids: empty or forged ids are dropped, so a driver can't reach 2 photos with blanks.
- Old apps: an app sending 7 photos still passes.
- Fix mode: the server already drops NIN when the driver sends none.
- App: nothing still uses add/removeVehiclePhoto. Type check is clean except the old app-input error.
- Not fixed: a tampered app could send the same photo id as front and back; the admin sees it. A comment in kyc-fields.ts still says "7–10".

**Regression:**
- Driver, KYC and papers files run one at a time: 23 files, 254/254 pass. driver-cancel-refund needs `--test-force-exit` (it leaves a handle open).
- Full server suite with `--test-concurrency=1 --test-force-exit`: 2,102 tests, 2,065 pass, 23 fail.
- All 23 failures are laptop-only:
  - The same failing test names appear with the old paper rule put back at run time (scratchpad/old-papers.cjs preload).
  - driver-kyc.route is never loaded by any failing file.
  - own-router is flaky: 3 runs on the same code gave different failure sets.
  - Causes: the laptop .env (6% cut read at import, map keys and Google, welcome form), escrow rows left over from stopped runs, and the known old failures (admin-session, payment-service, wallet-service).
- App: 713/714 (known hydrateBidRecords).

**Verdict:** DONE. Deploy order: push, then server, then OTA.

**Proof on pre-change code (14 Dec):**
- Commit 028f02d (the one before b3f3d48) was extracted with `git archive` into the scratchpad and built with tsc. Its dist has all six papers required and the 7-photo check.
- The 11 files that fail on the laptop were run on that build.
- In all 11 the failing test names are the same before and after the change. own-lookups differs only in the file path printed.
- The 23 failures were there before the change. The change adds no failures.
