# Plan 2026-11-02: Raw data in the Excel + WhatsApp Welcome form + tank size + KYC page + papers gate

Independent parts (A insights + Excel, B welcome form, C tank size, D KYC page, E papers gate). Any can ship without the others.
Suggested order: E first (smallest, by OTA), then A, C, D, B.
Only hard ordering between them: A1 and B1 both edit `packages/db/prisma/schema.prisma`, so they never run at the same time.

---

# PART A: Admin Insights ("why", not totals)

> **CHANGED 2026-11-02 (Timi): no "why" findings anywhere, not on a page, not in the Excel.** The "why" is the unsummarized data itself: Timi finds the correlations from the raw rows. Part A is now only **A1** (record what is missing) and **A5** (raw sheets in the Excel). A2a, A2b, A3, A4, the `/admin/insights/why` route, the sentence templates and the `ADMIN_WHY_INSIGHTS` flag are **dropped**. Below, A.3 stays only as the list of what data exists; the rest of A.4/A.5/A.6 for A2–A4 is kept for the record, not to build.

## A.1 Goal
An owner opens Admin > Insights and reads short sentences built from real numbers, for example "38% of requests got no driver offer, up from 29%. Worst at 07:00-09:00 in Ikeja". Each sentence comes with the chart or table that proves it.

## A.2 Parts touched
backend (packages/db, api-gateway admin route) + admin web (Wheelers-Frontend). No bot, webview, driver app or rider app.

Admin web has no builder agent in CLAUDE.md. Proposal: the orchestrator builds step A4 itself (one page, one nav item, API helpers), then `reviewer` and `ux` check it. The other option is adding an `admin-web` agent file first. Timi picks.

## A.3 What can be answered (checked against schema.prisma)
| Question | Source | Kept? |
|---|---|---|
| Funnel request > offer > accepted > arrived > started > completed, where it leaks by zone, Lagos hour and channel, and why (cancelReason / no_driver at each stage) | Ride (createdAt, matchedAt, arrivedAt, startedAt, completedAt, cancelStage, cancelReason), DriverBid | yes |
| Requests with no offer vs drivers on shift, by hour | ride_facts + DriverShift (same maths as `hours()`) | yes, **by hour platform-wide only**. DriverShift has no zone, so "by zone" is dropped. It is hidden under zone/channel/rideType filters, as Home already does |
| Time to first offer, time to pickup, cancel rate by how long the first offer took | DriverBid.createdAt, Ride.matchedAt/arrivedAt | yes |
| Price: offer vs our suggestion, driver counter vs rider offer, agreed vs suggested (bargainRate), match rate by price per km (quintiles of the period's own prices, not fixed buckets), agreed fare vs inDrive (matched PricingQuote.marketFareNgn, tripKey pattern from `pricingClient.curveEvidence`) and vs Linc (`lincFareNgn`) | Ride, DriverBid, PricingQuote, config | yes |
| How often riders raise their price | `Ride.riderOfferNgn` is overwritten with the latest price (ride-requested.consumer.ts:429) | **only from A1 onward** (new columns). Older rides show "not recorded" |
| Who cancels | `cancelledBy` exists only on the Kafka event and is not stored | **only from A1 onward** (new column). When: cancelStage + minutes since request/accept. Why: cancelReason. Driver drop after accept: DriverBid ACCEPTED -> CANCELLED |
| Rider retention: first-completed-ride week cohorts, repeat within 7/30 days, median days to second ride, by first-ride channel | Ride | yes |
| Drivers: bid win rate, bids per online hour, idle share (shift time minus trip time), earnings per online hour (same payout formula as Home's `driverPayoutsNgn`), churn (on shift last period, none this period) | DriverBid, DriverShift, Ride | yes. **"Acceptance rate of offers shown" is dropped**: offers sent to drivers are not stored |
| Wallet: first deposit > completed ride within 7 days, time from deposit to ride, failed/expired withdrawals | Transaction (DEPOSIT), WithdrawalRequest | yes. **"Failed ride payments / wallet short at accept" is dropped**: not stored |

Finding rules (in one file, no hand-written conclusions):
- The sentence is a template filled with the period's numbers. The data decides which finding is shown: the biggest leak, the biggest change against the previous period of the same length (`previousPeriod`), and the worst zone or hour.
- Fewer than `MIN_SAMPLE = 20` items: "Too few X to tell." Never a percentage.
- Each finding carries `n`, `now`, `before`, `change`, so the UI never works anything out itself.

## A.4 Steps
**A1, backend: record what is missing (expand only, unflagged, passive)**
- Files: `packages/db/prisma/schema.prisma`, a new migration, `packages/db/src/clients/ride.client.ts` (create, updateRiderOffer, the cancel writers), the ride-service consumers/handlers that cancel a ride, tests in `test/`.
- Adds `Ride.cancelledBy String?` ('rider'|'driver'|'system'), written in the same UPDATE that sets CANCELLED. Adds `Ride.firstRiderOfferNgn Decimal?`, set once at creation. Adds `Ride.riderOfferChanges Int @default(0)`, incremented inside `updateRiderOffer`.
- Same migration: `CREATE OR REPLACE VIEW ride_facts` with new columns **appended at the end only**: arrived_at, booking_suggested_fare_ngn, planned_distance_km, bargain_rate, cancelled_by, first_rider_offer_ngn, rider_offer_changes.
- Done when: tests show a rider cancel writes 'rider', a driver bail writes nothing on the ride (it goes back to matching) and the bid becomes CANCELLED, a system timeout writes 'system', two counter offers give riderOfferChanges=2 while firstRiderOfferNgn is unchanged, and every existing Home number is identical before and after the view change (admin-insights.test.js passes unchanged).

**A2a, backend: insight maths, part 1**
- Files: new `packages/db/src/clients/admin-why.client.ts`, new `packages/db/src/clients/admin-why-text.ts` (sentence templates), export from packages/db index, new `test/admin-why.test.js`.
- Topics: `funnel`, `supply`, `speed`, `cancels`. Read-only. Each topic runs inside a `$transaction` with `SET LOCAL statement_timeout = '20s'`. Evidence tables are capped at the top 10 rows.
- Done when, on seeded data: the funnel's request and completed counts equal `summary()` for the same filters (no second truth), each sentence matches its numbers, the <20 rule holds, and the filters (from/to, zone, channel, rideType) narrow every topic except supply (which says `supplyShown:false`, like `hours()`). EXPLAIN on the local ~19k-ride copy shows each topic under 2 s. Any sequential scan over 1 s gets an index in its own migration file (`CREATE INDEX CONCURRENTLY`).

**A2b, backend: insight maths, part 2** (same files as A2a, so it runs after A2a)
- Topics: `price`, `retention`, `drivers`, `wallet`.
- Done when: driver earnings totals equal Home's `driverPayoutsNgn`; quote-to-ride matching reuses the `curveEvidence` key rule; rides with no matched quote are counted as "not compared" (coverage n shown); the share of agreed fares under inDrive is reported as a number, never hidden; wallet says `rideFiltersApplied:false` under ride filters; EXPLAIN rule as in A2a.

**A3, backend: the route, behind the flag**
- Files: `apps/api-gateway/src/http/admin-insights.route.ts`, `packages/config/src/env/gateway.env.ts` (flag), `test/admin-why.route.test.js`.
- `GET /admin/insights/why?topic=...`, through `kept60s(dashboardKey(url))`.
- Every read records `recordAdminActivity({kind:'view', page:'/admin/insights/why', detail:{topic, from, to, zone, channel, rideType}})`.
- Done when tests show: flag off gives 404 for everyone; `owners` mode gives 404 to STAFF with the body `{error:'Not found'}` (no role word anywhere); SUPPORT gets the desk refusal (path not in the support-desk allow-list); a bad topic or filter gives 400; there is no export path; a second identical call within 60 s runs no queries; 10 parallel calls run at most 3 at once.

**A4, admin web (orchestrator, or a new admin-web builder)**
- Files (Wheelers-Frontend): new `app/admin/(panel)/dashboard/insights/page.tsx`, `app/admin/(panel)/layout.tsx` (one nav item "Insights", shown only when the endpoint answers 200), `lib/admin-api.ts` (8 fetchers + types).
- Same filter bar as Home. One card per topic: the finding sentences on top, one small chart or table under them, loaded per card. No export button, no help paragraphs.
- Done when: it builds; every card renders on empty, small (<20) and normal data; staff in `owners` mode do not see the nav item; `ux` passes.

## A.5 API contract
New, additive only:
```
GET /admin/insights/why?topic=funnel|supply|speed|price|cancels|retention|drivers|wallet
    &from=YYYY-MM-DD&to=YYYY-MM-DD&zone=&channel=&rideType=     (same parsing as parseFilters)
200 {
  topic, filters, previous: {from, to},
  findings: [{ key, text, n, now, before, change, unit: 'share'|'ngn'|'seconds'|'count' }],
  evidence: { ...topic-specific tables, each at most 10 rows },
  notes: { supplyShown?, rideFiltersApplied?, recordedFrom?: { cancelledBy?, riderOfferChanges? } }
}
400 {error}   401 {error:'Unauthorized'}   404 {error:'Not found'} (flag off, or not allowed in owners mode)
```
No existing endpoint changes. The admin web is the only caller. No app or bot impact.

## A.6 Data changes (expand only; no contract step planned)
1. Migration `2026110210xxxx_ride_why_columns`: 3 nullable/defaulted Ride columns + the view replaced with appended columns. Run **before** the code (Prisma selects every column).
2. Only if EXPLAIN demands it: one `CREATE INDEX CONCURRENTLY` per migration file.

---

# PART B: WhatsApp Welcome form

## B.1 Goal
A new WhatsApp user who says "hi" gets one "Welcome to Wheelers" message with a **Get started** button. It opens a two-screen form: email, then the Privacy Policy and Terms as links with an "I agree" tick. Then the chat says "You're all set." and carries on exactly as today.

## B.2 Parts touched
backend (db client, migration, env) + bot (form, consent). No webview or apps.

## B.3 Key decisions inside the plan
- **The typed email is NOT written to `User.email`.** `social-auth.route.ts:297-304` signs a Google/Apple user into whichever account has their verified email (`userClient.findByEmail`). An unverified email typed on WhatsApp in `User.email` would let anyone pre-claim someone else's future app login (account takeover). So it goes to a new `User.contactEmail` (unverified, never used to sign in or for PIN recovery). No uniqueness check, no "already used" message (that would leak who has an account), and no account linking.
- Name: internal flow "Welcome", CTA **Get started**. Never "Quick Actions".
- Switch is separate from the flow ID. `npm run flow:push:welcome` writes `WHATSAPP_WELCOME_FLOW_ID` into .env, so the ID cannot be the on/off switch. The switch is `WHATSAPP_WELCOME_FORM=off|test|on` (default off) plus `WHATSAPP_WELCOME_FORM_PHONES` (comma list, used in `test`).
- Agreeing happens once, atomically: a new `userClient.agreePrivacyOnce(userId, {contactEmail})` is `UPDATE ... WHERE id=$1 AND privacyConsent <> 'AGREED'`, returning whether this call did it. Only that caller logs, opens the deposit account and talks in the chat. Both the form and the text path use it.
- The form's last button calls our endpoint. The endpoint saves, starts the chat follow-up in the background (it must answer Meta within 10 s), and closes the form with `screen:'SUCCESS'` + `extension_message_response`. The `nfm_reply` that follows is ignored, as all completions are today (`whatsapp.route.ts:187`).

## B.4 Screens (Flow JSON 6.0, data_api_version 3.0, as Quick Actions)
- Chat message: "*Welcome to Wheelers*\nBook and pay for rides right here in WhatsApp." (returning DECLINED: "*Welcome back to Wheelers*"). Button: **Get started**.
- EMAIL (entry): TextInput "Email" (input-type email, required, prefilled from contactEmail ?? email), error line. Footer **Next** (data_exchange).
- TERMS (terminal): "Please read these before you ride." EmbeddedLink **Privacy Policy** (open_url `${data.privacy_url}`), EmbeddedLink **Terms and Conditions** (open_url `${data.terms_url}`), OptIn "I agree" (required). Footer **Get started** (data_exchange).
- URLs come from env: `PRIVACY_POLICY_URL` (default https://wheelersng.com/privacy) and a new `TERMS_URL` (default https://wheelersng.com/terms; the page exists at Wheelers-Frontend/app/terms).

## B.5 Behaviour and edge cases
| Case | What happens |
|---|---|
| Consent AGREED | Never asked (unchanged `return false`). An old form submitted later closes with no change and no message |
| PENDING/DECLINED, switch on for this phone | Message stashed (as today), Welcome form sent instead of the text prompt |
| Form send fails | Today's text prompt; Redis `whatsapp:user:{id}:consent_prompt=text` (24 h) |
| Sent the form twice and never opened it (no INIT seen; old WhatsApp, desktop) | 3rd prompt is the text prompt (`consent_prompt=text`) |
| Typed "continue/yes/agree" | Agrees as today **only if** the last prompt was the text one. Otherwise the form is sent again |
| Typed "no/not now" | DECLINED as today, same reply |
| Any other text, pin, image while pending | As today: stash (not images) + prompt again |
| Bad email | Same screen, "Enter a valid email." Rule: trimmed, lowercased, <=254 chars, one @, a dot in the domain, no spaces |
| Double submit / two devices / form + typed Continue at once | `agreePrivacyOnce`: one winner, so one "You're all set." and one replay |
| Token for another user / tampered | HMAC token `welcome:<userId>`; the userId comes only from the token; a bad token gives the existing "Invalid session" close |
| Old stash | Stash stored as `{at, msg}` (old raw format still read). Replayed only if under 2 h old, otherwise the menu |
| Existing app user, same email | Saved as contactEmail only; nothing linked, nothing said |
| Live trip, FREEZE | Still bypass consent (unchanged) |
| Abandoned form | Stays PENDING; the next message offers it again |
| Spam submits | 10 form submits/min per user (Redis counter); over it, the same screen shows "Try again in a minute." |
| Switch turned off while forms are open | The endpoint still handles `welcome:` tokens whatever the switch says |

Event logged: `privacy_consent_agreed` with `{via:'welcome_form'|'text', policyUrl, termsUrl}`. Also `welcome_form_sent`, `welcome_form_fallback_text`.

## B.6 Steps
**B1, backend: storage, atomic agree, env**
- Files: `packages/db/prisma/schema.prisma` + new migration, `packages/db/src/clients/user.client.ts`, `packages/config/src/env/gateway.env.ts`, `apps/api-gateway/src/index.ts` (pass the new env into both MetaWhatsappRouteDeps builders and the flow endpoint deps), tests in `test/`.
- Adds `User.contactEmail String?`, `User.contactEmailAt DateTime?` (no index; nothing looks it up) and `agreePrivacyOnce`. Env: `WHATSAPP_WELCOME_FLOW_ID`, `WHATSAPP_WELCOME_FORM`, `WHATSAPP_WELCOME_FORM_PHONES`, `TERMS_URL`.
- Done when: 20 parallel `agreePrivacyOnce` calls give exactly one `true`; it never downgrades AGREED; contactEmail never reaches `findByEmail`; the env defaults to off.

**B2, bot: the form**
- Files: new `apps/api-gateway/src/whatsapp-flows/welcome-flow-definition.json`, new `welcome-flow.ts`, `flow-endpoint.ts` (route `welcome` tokens, add the `onWelcomeAgreed` dep type), new `test/welcome-flow.test.js`. **Lane exception, granted for this step only:** `scripts/whatsapp-form-push.mjs` (one `welcome` entry, envKey `WHATSAPP_WELCOME_FLOW_ID`) and `package.json` (one `flow:push:welcome` line).
- Done when, through `handleFlowAction` (no encryption): INIT gives EMAIL; a bad email gives EMAIL with an error; a good one gives TERMS with both URLs; agree without the tick gives TERMS with an error; agree gives SUCCESS + `onWelcomeAgreed` called once; a second agree gives SUCCESS with no hook call; an AGREED user gives SUCCESS with nothing saved; a tampered token is refused; the rate limit works. The JSON passes Meta validation in a **test** flow (Timi runs the push; the builder never does).

**B3, bot: consent wiring**
- Files: `apps/api-gateway/src/whatsapp/consent.ts`, `apps/api-gateway/src/whatsapp/menu.ts` (`onWelcomeAgreed` in `createQuickActionsChatHooks`, so index.ts picks it up through the existing spread), `apps/api-gateway/src/whatsapp/deps.ts`, `apps/api-gateway/src/http/whatsapp.route.ts` (only if needed), `test/privacy-consent.test.js` + new `test/welcome-consent.test.js`.
- One shared `finishConsent(deps, user, phone, via)`: log, provision the deposit account (non-blocking, as today), "You're all set.", then the stash replay or `sendQuickActions`. Used by the text path and by the hook.
- Done when conversation tests (message in, replies out) cover every row of B.5. With the switch off, `test/privacy-consent.test.js` passes **unchanged** (byte-identical prompts).

## B.7 API contract
- No HTTP API change for apps. `/auth/privacy-consent` is unchanged and still reads the same `privacyConsent`, so an agreement on WhatsApp counts in the app and the reverse.
- Flow endpoint `/webhooks/whatsapp-flow`: a new token prefix `welcome:`. Existing prefixes are untouched.
- Old WhatsApp messages: old text-prompt "Continue" buttons still work (they set `consent_prompt=text` when sent; for prompts sent before deploy, see Risks).

## B.8 Data changes (expand only)
1. Migration `2026110211xxxx_user_contact_email`: two nullable User columns. Run before the code.
No contract step.

---

# PART A, added 2026-11-02 (Timi): the Excel gets the raw lists

**A5, backend: raw sheets in the Excel workbook** (after A1; `apps/api-gateway/src/analytics/workbook.ts`, `test/`)
- The workbook is where the insight data lives, not just the page. New sheets, one row per item, with names (phones only with `contacts=1`, owners only, as today):
  - Drivers: name, phone, car, tank size (Part C), hours online, offers, rides won, cancels, earnings, earnings per online hour, last active.
  - Riders: name, phone, rides, cancels, spent, first ride, last ride, came back (yes/no).
  - Lost requests: rider, pickup zone, Lagos time, drivers on shift that hour, price asked, how it ended (no offer / cancelled / timed out).
  - Cancels: who (from A1 onward), stage (before/after accept), minutes since request, reason.
  - Prices: first rider price (from A1 onward), counter offers, agreed price, our suggestion, inDrive and Linc where matched.
  - No "Why" sheet and no findings page (Timi): the Excel is raw rows only, with every column needed to cross one thing against another (zone, Lagos hour, weekday, channel, price, km, driver, rider on every row).
- Same filters as the page. Same 3-at-once guard. Staff still cannot export (unchanged).
- Done when: every sheet's totals equal Home for the same filters; an empty period gives headers only; a 30-day export on the local copy finishes under 30 s.

---

# PART C: Fuel tank size per driver

**C1, backend**: `packages/config` table of common Lagos cars (make, model, year range → litres, from makers' specs, each with its source), plus `VehicleTankSize` (make, model, litres, setBy) for admin-entered sizes. Expand-only migration. A driver's tank = admin entry for their make+model, else the table, else "Unknown". Never a guess.
**C2, admin web**: tank size on the driver page, with "Set tank size" when Unknown (fills every driver with that car). Excel column via A5.
- Done when: Corolla/Camry/Sienna etc. resolve; unknown shows "Unknown"; an admin entry wins over the table and applies to all drivers with that car.

---

# PART D: Admin KYC check page, cleaner (admin web only)

Page: `app/admin/(panel)/dashboard/drivers/[driverId]/page.tsx` + `components/admin/driver-checks-panel.tsx`, `driver-papers-panel.tsx`.
- Top: name, car, plate, tank size, one status line (what is approved, what is waiting).
- One card per item (licence, selfie, each car paper): photo, what the driver typed, the Prembly result if run, Approve / Send back with quick reasons. Today these are three separate sections.
- "Approve driver" at the bottom (not above the photos), on only when every item is decided; then "Next driver →".
- No manual AutoReg/DVIS/ownership work (dropped by Timi). Same endpoints; no backend change.
- Done when: builds; every state (new, resubmitted, rejected, approved) renders; `ux` passes.

---

# PART E: Papers gate in the driver app (client side only)

Timi: keep it simple. If papers are not in, the driver cannot go online. Admin keeps approving and sending back papers as today.
**E1, driver-app**: on "Go online" (`app/driver/dashboard.tsx` → `lib/driver-session.tsx` goOnline), read the existing papers view (the Your papers screen's call). `toDo > 0` (a required paper missing, sent back or expired, or name details missing) → stay offline, alert "Send your papers first" with "Open Your papers" → `/driver/docs`. A paper sent and waiting counts as done.
- No server change, no `DRIVER_PAPERS_REQUIRED_FROM` date. Ships by OTA (`npm run ota:driver -- --clear-cache`).
- If the papers call fails (no network), go online as today (the gate never strands a driver on a network blip).
- A driver already online is not kicked off; the gate applies on the next "Go online".
- Test accounts are blocked too until they send papers (Timi accepts this).
- Done when tests show: toDo 0 → online; toDo > 0 → offline + alert + opens Your papers; a paper sent back by admin → blocked on next go-online; papers call fails → online.

---

# 6. Scale check (both parts)
| Line | Answer |
|---|---|
| API servers hold no user state | yes. B: stash/markers in Redis, consent in DB. A: the 60 s cache is per process but holds no user state (N processes = N computes a minute) |
| Bot state in a shared store | yes. Redis keys with TTL |
| Slow work on a queue | **no**. Deposit-account opening after consent stays fire-and-forget in process (unchanged from today). Insight maths runs in the request, bounded by cache + 3-at-once + statement_timeout |
| Two drivers accept, only one wins | yes. Not touched |
| Double tap can't double-create | yes. `agreePrivacyOnce` (B); A is read-only |
| Duplicate webhooks ignored | yes. wamid dedup unchanged; form double-submit covered by agreeOnce |
| Driver locations in a geo store | yes. Not touched |
| Location update caps | yes. Not touched |
| Nearby drivers by indexed geo query | yes. Not touched |
| Live tracking ws + fallback | yes. Not touched |
| Every new query uses an index | **not sure**. Period scans on ride_facts (its group subquery), Transaction by type+time (no (type, createdAt) index), cohort reads. EXPLAIN gate in A2a/A2b |
| No N+1, lists paginated | yes. Aggregate SQL, evidence capped at 10 rows |
| Migrations without long locks | yes. Nullable/defaulted columns (metadata-only on PG11+), view replace, any index CONCURRENTLY in its own file |
| Heavy reports on a read replica | **no**. No replica exists. Mitigated by cache, 3 at once, 20 s statement_timeout |
| Outside calls: timeout, retry, fallback | **not sure**. `sendInteractive` uses fetch with no explicit timeout; the fallback is the text prompt |
| Under provider rate limits | yes. One form message replaces one button message |
| Cost per ride | yes. Same message count as today, inside the 24 h window |
| Rate limits per phone/IP | yes for the new form (10/min/user); existing bot limits unchanged |
| Flag off without a deploy | yes. Env + `pm2 restart ecosystem.config.cjs --update-env` (a restart, not a deploy) |
| Old app versions keep working | yes. No app API change |
| Rollback written and tested on staging | **not sure**. Is there a staging Meta number and server? |
| Logs, metrics, alerts | **partial**. Events + durations logged; no alerts |
| Load test at target peak | **no**. ARCHITECTURE.md has no targets |

# 7. Rollout
- A: no flag. A1 is passive (migration then code). A5 only adds sheets to the existing owner-only export.
- B: `WHATSAPP_WELCOME_FORM=off|test|on` (default off). Order: migration > code (off) > Timi runs `npm run flow:push:welcome` > `test` with Timi's test numbers in `WHATSAPP_WELCOME_FORM_PHONES` > `on`. Off = set `off` + restart; "hi" shows the text prompt again.

# 8. Rollback
A:
1. Set `ADMIN_WHY_INSIGHTS=off`, restart: the page disappears (404).
2. If the code must go, revert the A2/A3/A4 commits. Leave the A1 columns and view columns (harmless; dropping columns from a view needs DROP + CREATE, not worth it).
3. Check that Home numbers are unchanged (the admin-insights tests).

B:
1. Set `WHATSAPP_WELCOME_FORM=off`, restart.
2. From a test number, "hi" shows the text prompt with Continue / Not now.
3. Keep the `welcome:` endpoint handler deployed until open forms die out. Only after that revert B2/B3.
4. contactEmail columns stay (expand only).

# 9. Risks and open questions
Risks:
- No read replica: a slow insight query competes with riders. Mitigation: 3 at once, 60 s cache, statement_timeout, EXPLAIN gate.
- "Who cancels" and "price raises" exist only from the A1 deploy onward; the page must say "recorded from <date>".
- inDrive/Linc comparison covers only rides with a matched quote; coverage is shown, not hidden.
- Text prompts sent before B3 deploys have no `consent_prompt=text` marker, so a tap on their old Continue would get the form instead. Fix: B3 treats a `way_out_0` "Continue" reply as a text-prompt tap.
- Meta's SUCCESS-close posts a small "response" bubble in the chat. If Timi dislikes it, the alternative is a final note screen (form stays open, like Quick Actions).
- Admin reads logged per call: about 8 AdminActivity rows per Insights page view.
- No staging confirmed; no load targets; no alerts.

Open questions for Timi:
1. Is email required, or can they skip it? (Plan: required, as you said.)
2. What is the email for: receipts, news, nothing yet? (Plan: stored only, nothing sent, never used to sign in.)
3. Same email as an app account: link the two? (Plan: no. An unverified email would let anyone take over an account.)
4. "Not now": typed only (as today), or also a "Not now" link on the Terms screen? (Plan: typed only.)
5. Replay their first message only if under 2 hours old?
6. CTA "Get started", OK?
7. Confirm https://wheelersng.com/terms is live.
8. Insights: can staff see money findings (driver earnings per hour, price vs Linc/inDrive)? (Plan: owners first, then the same as Home.)
9. Admin page: orchestrator builds it, or add an admin-web builder agent?
10. Load targets for ARCHITECTURE.md: peak riders online, drivers online, rides per hour, WhatsApp messages per minute.
11. Is there a staging server + test WhatsApp number to try the form and the rollback before production?
