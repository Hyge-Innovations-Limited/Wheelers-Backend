# Events (plan, 5 Dec 2026)

## What was built on 5 Dec (website only), and what Timi dropped

Timi, after the plan: "the event build based on marketer sketch, don't add admin, we are not selling tickets; once I want to get ticket, a pop up to follow all socials". So no admin page, no Event table, no import job, nothing in the backend, the bot or the ride page. Everything below this section about those is NOT built and was not asked for again.

Built in Wheelers-Frontend, branch `events` (from main), commit dc0c2a8, local only:
- `/event` (and `/events` leading to it): a table of Lagos parties, one row each, Get ticket and Book a ride, Christmas balls top right in December. Footer link "Events" in both footers, sitemap entry, Facebook added to the footer's socials.
- Get ticket: a sheet to follow TikTok, Instagram, X and Facebook, with Continue to tickets always there, then the organiser's ticket page. Once a phone has opened all four it goes straight to the ticket.
- Book a ride: our WhatsApp chat opens with "Hi Wheelers, I need a ride to <venue>, <area>." (the bot already reads a typed destination; nothing changed in it).
- The list is a file, `lib/events.ts`: 17 parties, 11 to 30 Dec, each read on its official ticket page (Nairabox, DOT TIX, Cene, Tivavo) on 5 Dec. No time or price is shown where that page gives none. A party leaves at 6 the morning after; the page is rebuilt every hour. To add or change a party: edit that file.
- Left out: Roadblock (19 Dec), every ticket type on its page read "Sold out"; tech, art and fashion events; anything outside Lagos.
- Not built: stage 2 (WhatsApp quick action) and stage 3 (rider app).

Second pass, same day (Timi: add the image and the price like other sites, add conferences in Lagos this December, make it nicer, error states, know when they tap Get ticket), commit b656b4b, local only:
- Poster cards: the organiser's own poster shown from their address (not copied), the day on it, the price large, three across on a computer and a small card on a phone. Under each poster a tile with the event's name, which shows while it loads and stays if it fails.
- Six conferences, each read on its own page on 5 Dec, in person with an address: Trade Shift by Kwikport (10 Dec, Watercress Hotels, Ikeja, free), The Unfinished by GoalPaddy (12 Dec, Cafe One, V.I., free), The Headstart 2027 (12 Dec, The Green Arena, Gbagada, free), Africa AI Digital Real Estate Summit (14 Dec, LCCI, Alausa, free), OncoExpo 2026 (18 Dec, College of Medicine, Idi-Araba, free), Optimized Existence (19 Dec, 17 Amara Olu St, Ikeja, no price read). All / Parties / Conferences pick between them.
- Left out, and why: Turning Business Data into Profit (address hidden until registered), The Muslim Entrepreneur (sales ended), Lagos Blockchain Summit (an investment pitch at a house in Okota), Zonta summit (online), AICM 2026 (venue not announced), faith gatherings, tech meet-ups.
- Still no price on their own pages: Voltage Rave (Tivavo), Rhythm Unplugged and Flytime Day 1 (Cene). Cene also lists Flytime Day 2 (23 Dec) and Day 3 (24 Dec), not added.
- Taps counted in Microsoft Clarity (already on the site): events_get_ticket, events_follow (tag social), events_ticket_opened, events_book_ride, each tagged with the event id. `lib/track.ts`.
- `app/event/error.tsx`: This didn't load / Try again.
- Following made compulsory (Timi), commit 0a5c2c3: the sheet's button reads Follow all to continue and stays shut until all four socials have been opened from it. A follow itself cannot be checked from a website; opening each is.
- Motion (Timi: not animated enough, balls not moving properly, Santa in the background), commit on `events` after 0a5c2c3: balls as pendulums (drop in, swing by string length, push on touch), snow and a pale Santa sleigh behind the page in December, cards pop up on scroll, date stamps in, ticks pop. Still page for reduced motion. What looked wrong with the balls on his screen was not reproduced on this computer.
- The worker Timi asked about: built the same day, see the next section.

## The events worker (Timi, 5 Dec: "go build the worker"). Built, committed locally, NOT deployed

Backend: commit edac0ea on `rider-app`; the same change alone on top of main as local branch `events-worker` (9a031f6), because the server deploys from main and main does not have the 15 Stellar commits (parked). Website: commit 155a137 on `events`.

- Sites it may read (terms and robots.txt read on 5 Dec): Nairabox (its public list JSON, the one its own pages load; no robots.txt, terms silent) and Tivavo (sitemap + each page's schema.org block; robots allow all, search=yes). NOT read without written permission: DOT TIX, Cene, Eventbrite, membrs (terms forbid scripts/crawlers), Luma (forbids showing its content elsewhere). Events from those stay hand-listed in the website's `lib/events.ts`. To add a site: read its terms first, then add a reader in `apps/api-gateway/src/events/sources.ts`.
- Kept per event: name, start, venue, area, pin (only if inside Lagos), lowest price, sold out, poster address, ticket link. Never an organiser's details (Nairabox's event answer carries a name and email: not read, not in the fixture).
- Filter: in person, Lagos, a named venue, up to 3 sessions (a 27-day beach pass is not an event), still to come, within 60 days.
- Table `EventListing` (migration 20261208090000_event_listing): FOUND (waiting for a yes), LIVE, SKIPPED (a no), GONE (taken down or cancelled).
- Daily read: leader only, Lagos 9:00 to 21:00, once a day (Redis `events:worker:<date>`); a site that failed is tried again in 2 hours. Off unless `EVENTS_WORKER=on`.
- Already on the page (9 links in `ALREADY_LISTED`, worker.ts): live at once, never asked. Their date, time, price, sold-out follow the site. Missing from a whole read: off only after the event's own page says gone/cancelled; the team is told. A moved date and a return are told too.
- New find: Telegram message to every alert chat with Add / Leave out (at most 10 per read, soonest first). Telegram, not WhatsApp: WhatsApp cannot message a person first without a Meta-approved template, and the team's alerts and bot are already on Telegram. `scripts/watchdog.mjs` takes the tap (`scripts/event-buttons.mjs`) and calls POST /events/decide with x-admin-key (ADMIN_API_KEY). First tap decides.
- GET /events → `{ events, off }` for the website. Website (`lib/events-live.ts`, `withLive` in `lib/events.ts`): asks every 15 min; same ticket link keeps our words and poster and takes day/time/price/sold-out from the site; `off` links leave; a yes joins; API away → the list as written; only https links on nairabox.com / tivavo.com are shown.
- `npm run events -- check`: what the sites give today, read only (5 Dec: 21 Nairabox, 2 Tivavo in Lagos; 13 would be asked).
- Tests: `test/events-worker.test.js` (14). Website rules: scratchpad check script (merge, API checks) in three time zones. Looked at in a browser against the real route + worker over the local database.
- When rider-app is later merged into main: `packages/db/prisma/schema.prisma` will conflict where EventListing was added (main has it at the end; rider-app has it before EscrowTrip). Take rider-app's side there.
- Known limits: a duplicate listing is caught only when name and start time match exactly; an event on a forbidden site that is also on Nairabox will be asked about (say Leave out); Nairabox's list has no sold-out flag, so sold-out comes only from Tivavo.
- Open: whether the two tech-leaning conferences (Trade Shift, Africa AI Digital Real Estate Summit) stay. Stage 2 (WhatsApp quick action) and stage 3 (rider app) not started.


Asked by Timi, from the marketer's sketch: a page of December events at wheelersng.com/event, linked in the footer. Each event has two actions: Get ticket (a follow-our-socials step first, then the ticket link) and Book a ride (the ride page opens with the event's venue already set as the destination). Later the same list as a WhatsApp quick action and a page in the rider app. The website comes first. The relayer / server work for Stellar is parked.

## What it is for (Timi, 5 Dec)

A campaign tool for the marketer (UGC, growing our socials), not ticket selling. People come for the December parties, meet the follow step, and can book their ride with us. We sell nothing on it.

Which events: parties, concerts, festivals and nightlife in Lagos. No tech events, no conferences, no opportunities. The import reads only those kinds and Lagos; anything else is dropped before it becomes a draft.

No email to membrs from us: Timi is handling membrs himself. The membrs reader stays off until Timi says they agreed.

## What was found (facts, 5 Dec)

- Website (Wheelers-Frontend, Next 16, branch `escrow`): footer is `components/landing/LandingFooter.tsx`; its Help column already links Blog, Drivers, Privacy, Terms. Socials live in `lib/landing-links.ts` (`SOCIAL_LINKS`): TikTok, Instagram, X today. Facebook is not there yet.
- Bot: quick actions are built in `apps/api-gateway/src/http/quick-actions.ts` (sections Ride / Wallet / Help). A WhatsApp list holds 10 rows at most, a row title 24 characters, a description 72.
- Ride page (`apps/api-gateway/widget/ride/ride.js`): `openPlan({ destination: place })` already opens the plan with a destination set (used by recent and saved places), and the link already accepts `#go=destination`. The page is opened through a one-time code (`/ride-page/open/:code`).
- Rider app (Wheelersapp): `app/rider-home.tsx`, `app/destination-search.tsx`, `app/schedule-ride.tsx` exist.
- membrs.xyz: lists Lagos December concerts with date, price, venue and the organiser's ticket link (Nairabox, dot360, Vayral, Roadblock). It publishes a search address for programs (`/.well-known/search?q=`) that returns name, start time, city, price and ticket link as text. The venue's address and the poster are only on each listing page.
- membrs terms, 11.1(a): no scraping or automated access "without our written permission"; 6.3: no copying in bulk. So a scraper on membrs needs their written yes first. Contact: hello@membrs.xyz.
- No ready API was found that covers Lagos concerts with ticket links (Eventbrite and PredictHQ do not carry these shows with their ticket links). Nairabox and Tix have not been checked for an API or terms yet.

## One list, three places

One `Event` table in the backend. The website, the bot and the rider app all read the same list, so an event is added once.

Event: name, start, end, venue name, venue address, venue pin (lat/lng), price text ("from ₦35,000" / "Tickets soon"), ticket link, seller ("Nairabox"), poster, source, status (draft / live / hidden). Lagos only. An event leaves the list by itself once it has ended.

## Where events come from (so nobody types them by hand)

1. An import job, once a day, one small reader per source. Each reader is switched on only when that source allows it (membrs after their written yes; Nairabox / Tix after checking their terms or an API). What it brings in lands as a draft.
2. Paste a link: staff paste a ticket page link in the admin, the server reads that one page's public preview (name, poster, description) and fills the form. This works from day one, with no permission question, and is the fallback for an event no source has.
3. A person confirms each draft before it goes live: mainly the venue pin, because that pin becomes a rider's destination. A wrong automatic pin sends a rider to the wrong place.

## Stages

### Stage 1: website (the important one)
- backend: `Event` table (new migration, additive), `GET /events` (public: live, Lagos, not ended, soonest first), admin routes (list, paste-link fill, edit, publish, hide), behind an Events tick on Team like Blog.
- backend: the daily import job with the source readers off by default.
- website admin: an Events page (drafts to confirm, live, hidden).
- website: `/event` (and `/events` going to the same page). Rows as in the sketch: poster, name, day and time, venue, price, seller, and two buttons, Get ticket and Book a ride. Christmas decoration top right, December only. Footer link "Events".
- Get ticket: a small sheet with TikTok, Facebook and X to follow, and Continue to tickets. Then the organiser's ticket page in a new tab.
- Book a ride: opens WhatsApp with a short message carrying the event's code; the bot answers with the ride page link, destination set to the venue.
- bot (small): recognise that event message and send the ride page link with the destination set.
- ride page: accept a destination handed over by the server with the one-time code (not in the link), and open the plan with it.

### Stage 2: WhatsApp quick action
- An "Events" row in quick actions. It sends a list: up to 9 events, soonest first (title clipped to 24 characters; description: day · price · area), and a last row to see all on the website.
- Picking an event shows poster, name, day, venue, price and two buttons: Get ticket (our event page, the follow sheet, then the ticket) and Book a ride (ride page, destination set).

### Stage 3: rider app
- An Events page for riders, same rows as the website. Book a ride goes straight to the booking with the destination set. Get ticket opens the same sheet, then the ticket page in the browser. Where it sits on rider home is to be designed with Timi.

## UX flaws, and the decision I recommend

1. A follow cannot be checked. TikTok, Facebook and X give no way to know a visitor followed. So the follow step is a nudge, not a lock: the three buttons, and Continue to tickets always there. A forced wait loses ticket clicks. Shown once per device, not on every event.
2. We do not sell the ticket. Each row says who sells it ("Sold by Nairabox") so a ticket problem does not come to our support.
3. Prices and dates change, shows get cancelled. Price is shown as the source gives it ("from ₦35,000", "Tickets soon"), refreshed by the daily job; ended events drop off.
4. The venue pin must be right. A person confirms it before an event goes live (see above).
5. A website visitor is not signed in, so the site cannot open their ride page directly. It opens WhatsApp with the event's message and the bot sends the ride page. One extra tap, no login.
6. Book a ride means a ride now. For an event days away the rider comes back on the day; scheduling to an event is left out of this plan.
7. WhatsApp list limits (10 rows, 24-character titles) cut long event names; the full name shows on the next message.
8. Quick actions already use most of the 10 rows. Events takes one; the count has to be checked for a rider with a current trip, a last trip and support all showing.
9. Posters belong to the organisers. We show the poster from the ticket page as a link preview does and keep the seller's name beside it.

## Open, for Timi

- membrs: Timi is speaking to them (no email from me). Until he says they agreed, events come in by paste-a-link.
- Facebook is given by the marketer but the footer has Instagram. Follow sheet: TikTok, Facebook, X as given. Footer: add Facebook beside the three there now?
- The sketch photo is low resolution; what I read: decoration "Christmas balls" top right, one row per event with "get your tickets" and "book your ride on WhatsApp". Anything else on it?

## Order to ship
Backend first (migration is additive), then the website. Stage 2 is a server deploy. Stage 3 is an OTA. Timi deploys.

## Tests
- backend: list hides drafts, hidden, ended and non-Lagos; the import drops tech events, conferences and anything outside Lagos; paste-link fill on saved sample pages; import job brings drafts only and never overwrites a confirmed pin; the bot's event message returns a link whose page opens with that destination; quick actions row count stays within 10.
- ride page: on the page's real script, a handed-over destination opens the plan with it.
- website: type-check, and the page looked at in a browser, phone width first.

## Stages 2 and 3: events in the bot and the rider app (design, 5 Dec 2026). NOT built: waiting for Timi's go

Timi: "let's do for bot and app; in bot, list events in quick action, see images and event lists; design for both, no code".

Found in the code first:
- Quick actions exist twice: the WhatsApp list message (`http/quick-actions.ts`, 7 rows at most today, 10 allowed) and the Flow form MENU (`scripts/gen-quick-actions-flow.mjs`, Flow 6.0, already uses `open_url`). A list row cannot open a link; a `cta_url` message can.
- Webview pages: `widget/ride`, `trip`, `wallet`. Ride page link is `/widget/ride/ride.html#t=<token>&go=plan|edit|pickup|destination`; it cannot yet take a destination in the link.
- Rider app (Wheelersapp, branch rider-app): tabs Ride, Trips, Wallet, You. Ride home sheet: "Where are you going?", search + Later, saved places. `destination-search` already takes a `destination` text. Outside links open with expo-web-browser. The app counts no taps today.
- The 23 hand-checked events live only in the website's file; the API has only what the worker follows (Nairabox, Tivavo).

Design:
1. One list. The hand-checked events move to the backend; GET /events gives all of them (hand-checked + worker), with act and kind. Website, bot page and app read the same list. The website's own file stays only as what it shows when the API is away.
2. Bot. A row "Events" (description "Parties and conferences in Lagos") in Quick Actions, list and form; hidden mid-ride and when there is no event. Typing "events" or "parties" does the same. The tap sends one message, "Lagos this December", with one button, See events, which opens the events page in the webview. No posters as chat messages, no list of events in chat.
3. Events page in the webview (`widget/events`), opened with the rider's token: the same card as the app. Poster left, day on it, name, act, time and place, price or Sold out, Get ticket, Book a ride. All / Parties / Conferences. Poster shown from the organiser's address with the name tile under it. Book a ride goes to the ride page's Plan your trip with the venue already in To (a new `to=` in the link); nothing is sent to the chat. Get ticket: the follow sheet as on the website, then the organiser's page. Empty: "No events right now." Failed: "This didn't load" / Try again.
4. Rider app. On the Ride home sheet, under saved places: one small card, "Events" with the next three posters as thumbnails; hidden when there is no event. It opens an Events screen: the same cards and filter as the webview page. Book a ride opens destination-search with the venue in To. Get ticket: follow sheet, then the organiser's page in the in-app browser. No snow or sleigh in the webview or the app (that is the website's).
5. Order: server first (list + bot + page), then the website's switch to the one list, then the app by OTA. An older app is untouched (a new screen only).

Open decisions for Timi: (a) the follow step before the ticket in the bot page and the app as on the website, kept on the phone (recommended) or no follow step there; (b) the app's way in: card on Ride home (recommended) or a row under You; (c) counting taps in the bot page and app needs a small counter of our own (the website uses Clarity): now or later.

Rider app design (5 Dec, Timi: "for rider app design the page and drop link, no code"): a private design canvas, https://claude.ai/artifact/Mrs13JRezsv5FjKHDfrcpd , three screens in the rider app's own look (cream, ink, orange; Bricolage Grotesque and Hanken Grotesk): Ride home with the Events card, the Events screen (filter, cards, Conference tag, Sold out), and the follow sheet before the ticket. Posters are stand-in colour tiles (the organisers' posters are never copied). Not built; waiting for his word.

## Rider app Events: BUILT 5 Dec 2026, committed locally, NOT deployed (Timi: "remove the follow by force on the app and code up")

Decided by Timi: no follow step in the app. Get ticket opens the organiser's page directly. The way in is the card on Ride home (as designed).

Built:
- Backend 27a41a9 (rider-app): `GET /events` also gives `all`, the one list: the 23 hand-checked events (`apps/api-gateway/src/events/listed.ts`, a copy of the website's `lib/events.ts`) merged with the worker's rows (`events/list.ts`, `shownEvents`), the soonest first, until 06:00 Lagos the next morning. `events` and `off` unchanged, so the website is untouched. No migration, no setting.
- App 9c3e98e (Wheelersapp, rider-app): `lib/events.ts` (reads and checks the list), `lib/use-events.ts` (kept on the phone, 15 min), `components/rider/events-card.tsx` (Ride home, under saved places, hidden with no events), `app/events.tsx` (the screen), `fetchEvents` in `lib/api.ts`. No new native module.
- Tests: backend events-worker 15, app events 9. Seen in a browser from the real screen code over the server's list (list, filter, sold out, no poster, empty, not loaded + Try again, both buttons).

Order: server first (pull, build, restart; nothing else), then `ota:driver`. An app that meets an older server shows no card.

Not built, not decided:
- Bot quick action + webview events page + ride page `to=` (stage 2). Whether the bot page keeps the follow step is Timi's to say.
- Counting taps in the app (the website uses Clarity; the app counts nothing).
- The website still reads its own file plus `events`/`off`; it could switch to `all` so there is one copy. Until then a hand-listed event must be added in both `Wheelers-Frontend/lib/events.ts` and `apps/api-gateway/src/events/listed.ts`.
- `/events` is not in the app's reopen-where-you-were list (`lib/resume-place.ts`).
- The design canvas still shows the follow sheet, now dropped for the app.

Not tested on a phone: that each venue's words ("<venue>, <area>") find the right pin in the booking's To field; the Ride home sheet's height with the extra card on a small phone.

Found, not mine, left alone: app test `driver-session.test.mjs:526` (hydrateBidRecords, "withdrawn stays gone") fails on the committed code since the Bid again change bc3d012 (30 Nov): 551 of 552 pass.

## Events on WhatsApp (stage 2): BUILT 6 Dec 2026, committed locally, NOT deployed (Timi: "Do the needy", after I asked whether the bot part was next)

My reading, told to Timi: build the bot part; no follow step on its page, the same as the app (his ruling for the app, and the webview follows the app).

Built, backend 452531a (rider-app):
- Quick Actions, list (`http/quick-actions.ts`, `qa_events`) and form (`whatsapp-flows/quick-actions-flow.ts`, `events`): an Events row, only while there is an event and never mid-ride. Typing "events" or "parties" does the same (`asksForEvents`). The form's rows are data from the server: no Flow push.
- The tap sends one message: a line ("Lagos this December") and the button See events (`whatsapp/menu.ts` `sendEventsButton`, `whatsapp/trip.ts` `eventsPageUrl`). Nothing on: "No events right now." A form over a day old: the button goes out on the form's answer (`OpenPageMessage.page = 'events'`).
- `widget/events/` (events.html, events.css, events.js): the app's Events screen for the web, reading GET /events `all`. Get ticket: the organiser's page, same tab. Book a ride: `../ride/ride.html#t=<token>&go=plan&to=<venue, area>`. The link's token is a ride-scope one (6 hours).
- Ride page: `to=` with `go=plan` types the words into the To box (`typeTo` in ride.js); over a trip at the price step it opens that trip's boxes with the words typed over its destination.
- `events/page-csp.ts`: on `/widget/events/` only, img-src allows any https (posters are shown from the organisers' addresses).

Tests: booking-conversation EVENTS (7), events-webview (7), ride-page-go-step-webview (9), events-worker (15); the other ride page webview files, referral, audit, welcome, waiting, page-quiet files as before. Seen in a browser from the repo's files with the page rule.

Deploy: server only. Pull, build, restart. No migration, no Flow push, no setting. It goes with 27a41a9 if that is not on the server yet.

Not built: the website's switch to `all`; device report on the events page. (Counting taps: built 6 Dec, below.)
Not tested on a phone: the page inside WhatsApp's own browser (Get ticket then Back; Book a ride into the ride page); that each venue's words find the right place in the To box.

On this laptop: two privacy tests in booking-conversation fail unless the run has `WHATSAPP_WELCOME_FORM=off` (the laptop's own setting turns the privacy question into the Welcome form). `node scripts/run-with-env.cjs env WHATSAPP_WELCOME_FORM=off node --test --test-force-exit test/booking-conversation.test.js` gives 133 of 133.

## Tap counting: BUILT 6 Dec 2026, committed locally, NOT deployed (Timi: "add the tap counting")

Built, backend 479d3bc and app e845714 (both rider-app):
- `POST /events/tap { id, tap }` in `http/events.route.ts`. tap is `get_ticket` or `book_ride`. Takes the app's sign-in (source `app`) or the events page's ride-scope link (source `events_page`); wallet and trip links, and no token, get 401. Kept as one `UserActivityEvent` row: eventType `events_get_ticket` / `events_book_ride` (the website's Clarity names), metadata `{ eventId, name, kind }` taken from the list, never from the request. Only an event on the list now (`eventsNow()`) is kept. 30 a minute per person (Redis `events:tap:<user>`), then answered but not kept. Always 202 `{ ok, kept }`.
- Page (`widget/events/events.js` `countTap`): a keepalive fetch on the click of each of the two links, signed with the link's token. Nothing waits, nothing is shown on failure.
- App (`lib/api.ts` `sendEventTap`, `app/events.tsx` `count`): fire and forget before the ticket page or booking opens. An old server answers 404 and nothing changes, so the order of OTA and server does not matter.
- Reading it: `npm run events -- taps` (30 days) or `taps 7`: per event, Get ticket and Book a ride, app and WhatsApp, as taps (different people). `activityClient.eventTaps(since)` is the query. The rows also show on the admin Activity page as any activity does. `npm run events` now runs through run-with-env (it needs the database).
- No new table, no migration, no setting, no admin page.

My choices, told to Timi: the two taps only (opening the page is not counted); kept per person in the activity log, not a new table.

Tests: events-worker (16), events-webview (8); booking-conversation (133 with the Welcome form off), ride-page-go-step-webview (9), admin-insights (14), user-outcomes (8) as before. The app screen seen in a browser from its own code: one request per tap with the sign-in. App suite 551 of 552 (the old driver-session failure).

Not tested on a phone: that the count leaves WhatsApp's own browser as the page goes to the ticket site (keepalive is what makes it survive; the test only proves it is asked for).
