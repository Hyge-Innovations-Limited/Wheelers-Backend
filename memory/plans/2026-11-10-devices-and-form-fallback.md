# Plan: know each person's devices (shown on their admin profile) + a link when a WhatsApp form will not open

Date: 2026-11-10 · Owner: Timi · Status: plan, waiting for "go"
Scope: collect and show only. Nothing in the product changes with it yet.

## Part 1 — devices, tied to the person, shown in admin
### What we collect
| From | What | How |
|---|---|---|
| Web pages (ride, wallet, trip chat) | phone or computer; Android / iOS / Windows / Mac and version; browser; Android model (e.g. SM-A155F); iPhone size class; RAM (GB), CPU cores; network (4G/3G/slow), data saver; opened from WhatsApp (Android); language, time zone | the page sends one small report per visit (browser info and Chrome's device hints); the server also reads the browser's own description |
| App | Android / iOS and version; app version and build; Android maker and model | sent at sign-in and when the app opens (core and installed modules only: OTA-safe); iPhone model later with a store build |
| WhatsApp bot | network from the number prefix (MTN / Airtel / Glo / 9mobile, approximate); whether forms open (Part 2) | worked out on the server |
Not collected: the phone's own name, advertising or tracking ids, fingerprinting (graphics chip, canvas, fonts, battery).

### Storage
New table UserDevice (migration: new table only): one row per person per device (source app / web / whatsapp + system + model): first seen, last seen, times seen, and the details above (latest values). The profile keeps "forms open: yes / no / not known" and the network.

### Admin dashboard
Users → a person → new "Devices" card: each device (icon for phone or computer, "Samsung SM-A155F · Android 14 · Chrome 130", app version for the app, RAM, network type, data saver), first and last seen, how often; "WhatsApp forms open: yes / no"; network. The Users list gets a filter by system (Android / iOS / computer) and a Devices column.

### Rules
Personal data: owners and support see it (as the rest of the profile). One line for the privacy policy: we keep the device type, system and app version to fix problems and improve the service.

## Part 2 — a link when a WhatsApp form will not open
1. Read WhatsApp's "read" signal (today only failures are read).
2. Form read but not opened within 40 s (read receipts off: delivered, nothing back in 90 s) → one follow-up: "Can't open it here? Continue on your phone, or tap below. [ Open in browser ]" → the same step on our web page.
3. Once per form; never if they opened it, typed, or moved on.
4. Twice for one person → profile "WhatsApp forms open: no" (shown in the Devices card), and from then on the web link instead of a form.
5. All 8 forms. Counted: follow-ups sent and tapped.

## Order
Backend (table, device reports from web pages and app, read signal, follow-up, admin API) → web pages (the report) → admin (Devices card, filter) → app (report, by OTA after the server). Tests, full suite, commit. About 1.5–2 days.
