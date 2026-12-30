# Plan 2026-11-04: admin chat history (per rider, with trips in it) + Live call instead of phone numbers

Built by the orchestrator directly (Timi: no coding agents). Waiting for Timi's "go".

## Findings
- Phone numbers that open the dialer, not a Live call:
  - "Driver accepted" message: `Call your driver: +234…` (whatsapp-notifier.ts ~564).
  - "Driver is here" card: `Can't find them? Call +234…` (whatsapp-notifier.ts ~595).
  - Old booking Flow, DRIVER_PROFILE screen: phoneNumber (flow-endpoint.ts ~746).
  WhatsApp turns any number in text into a tap-to-dial link; it cannot start our call.
- Live call already exists on the web: the trip page (trip-chat, tripPageUrl, 6 h link), "Chat or call" button,
  on when LIVE_CALL is enabled (deps.liveCallEnabled).
- Stored conversations:
  - WhatsappMessage (per user, durable): user + bot turns, but many bot turns are labels like
    "[sent the quick actions form]", not the words; messages sent from ride events (offers, driver found,
    arrived, receipt) are mostly NOT written there.
  - ChatMessage (per ride): rider ↔ driver trip chat, incl. "Missed call", "Call · 3:12".
  - TripCall (per ride): every Live call, who, status, length.
  - SupportConversation / SupportMessage: support chats.
  - UserActivityEvent: whatsapp_message_in (first 160 chars), page actions.

## Steps
1. Record the real words (backend, from deploy on): one place that writes every message the bot sends to a
   rider (text, buttons, forms, cards, reactions, ride-event messages) into WhatsappMessage as role
   "assistant" with its kind and rideId when known; inbound keeps the full text and the button/form tapped.
   Older history stays as it is (labels).
2. Admin API: GET /admin/users/:id/chat?before=… (one rider's whole history, newest page first) and
   GET /admin/rides/:id/chat (the same, cut to that trip: from its request to 30 min after it ended).
   Merges, by time: bot chat, rider ↔ driver chat, calls, support messages, trip milestones
   (requested, offer, accepted, arrived, started, ended). Owners + support; each view logged.
3. Admin page "Chats": a list of riders by last message (search name/phone); opening one shows it like
   WhatsApp: rider on the left, Wheelers on the right, driver messages in their own colour, calls as lines,
   a divider per trip ("WH-00268 · Yaba → Ikeja · ₦3,300 · completed") with Recording / Ride links.
   From a ride or a recording: "Chat" opens the same view at that trip.
4. Live call in place of phone numbers (backend, behind LIVE_CALL): the two messages say
   "Can't find them? Tap Chat or call" with the trip page button (no number); the old Flow's profile shows
   "Chat or call" opening the trip page. With Live call off, the number stays as today.

## Timi's answers (4 Nov)
- Per rider, with trips inside: yes.
- Privacy policy line: yes ("support may read your chats with Wheelers to help with a trip or complaint").
- Live call link in place of phone numbers: yes. Needs LIVE_CALL_ENABLED=true (+ TURN_HOST, TURN_SHARED_SECRET)
  on the server; with it off the number stays.
- Interactions too: every tap and click in the same timeline, not only messages.

## Added step: interactions in the timeline
5. Every tap, in the rider's timeline, in order with the messages:
   - WhatsApp: button and list taps (the title they tapped), forms opened, each form screen and what was
     submitted (Next, Get started, price chosen), links opened from our messages (Track, Chat or call, Pay).
   - Booking page: RidePageEvent already logs page_opened, price_changed, find_tapped, accept_tapped,
     cancel_confirmed… → shown as "Opened booking page", "Changed price to ₦3,500", "Accepted Ade ₦3,300".
   - Trip page: chat opened, call started/answered/ended (TripCall), messages.
   - Wallet pages: add money / withdraw opened, done.
   - Shown small and grey between messages; a "Messages only" switch hides them.
   - Rider app taps are not in this plan (app riders' screens log separately); can follow.

## Decisions for Timi
- Per rider with trips inside (recommended) — one view answers both "this person" and "this trip".
- Keep chat history how long? (suggest 12 months; today: for ever).
- Privacy policy: add one line that support may read chats with Wheelers to help with a trip or complaint.
