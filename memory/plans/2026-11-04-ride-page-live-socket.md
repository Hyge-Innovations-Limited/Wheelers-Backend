# Booking page (webview) live by socket, not 3s polling (2026-11-04)

Timi: riders on the WhatsApp booking page must refresh to see offers. Wants a socket.

## What is there now
- widget/ride/ride.js polls GET /ride-page/state every 3s (5s once booked).
  Each poll waits for the one before it.
- Every poll in the offers phase also asks Stellar Horizon for the XLM balance
  (xlmFor -> walletSummary -> network.account), uncached, plus a photo and rides-done
  lookup per offer. A slow Horizon slows every poll, so offers arrive late.
- The socket server (src/websocket/server.ts) already lets a page link in
  (the Trip chat page, scope 'trip').
- consumer.ts sends ride:counter_offer to the rider's socket only when they are
  NOT a WhatsApp rider (`if (!waRiderByPointer)`), so the page gets nothing pushed.

## Steps
1. backend: the socket accepts the booking page's link (scope 'ride'), listen-only:
   it can receive and cannot send ride actions. On every change to the rider's
   search or trip (new or withdrawn offer, search status, booked, cancelled,
   driver moved/arrived/started/ended), a WhatsApp rider's page sockets get one
   bare nudge `ride-page:changed`. No offer data goes over it.
2. backend: cache the XLM summary per rider for 30s, so a poll never waits on Horizon.
3. webview: ride.js opens the socket. A nudge -> GET /ride-page/state at once
   (the same state as today, so no new screen logic). It reconnects with backoff.
   The poll stays as a backup, every 15s while the socket is up and 3s when it is down.
4. Tests: an offer reaches an open page in under 1s; a dropped socket falls back to
   polling; a 'ride' link cannot act on another ride or send actions.
5. reviewer, ux (no screen change expected), adversary (new socket entry), regression.

## Risk
- An old page open in WhatsApp keeps polling at 3s: works as today.
- If the socket is down, the page behaves as today.
