# Scale checklist
Answer every line in each plan: yes / no / not sure + one line why.
Any "no" or "not sure" goes into the plan's Risks.

## Servers
- [ ] API servers keep no user state in memory, so we can add
      more servers behind a load balancer
- [ ] Bot conversation state lives in a shared store, not in
      one server's memory
- [ ] Slow work (receipts, notifications, payouts) runs on a
      queue with workers, not inside the request

## Two people at once
- [ ] Two drivers accept the same ride: only one wins
      (one atomic update with a status check)
- [ ] A double tap or retried request can't create two rides
      or two charges (idempotency keys)
- [ ] Duplicate WhatsApp or payment webhooks are ignored
      (event IDs stored and checked)

## Live location and matching
- [ ] Driver locations live in a fast geo store, not a
      database row per ping
- [ ] Location updates are capped: more often on a trip,
      less when idle
- [ ] Finding nearby drivers is an indexed geo query, not a
      scan of every driver
- [ ] Live tracking uses websockets or push with a polling
      fallback, and we know how many connections one server holds

## Database
- [ ] Every new query uses an index (checked with EXPLAIN on
      realistic data)
- [ ] No N+1 queries; every list is paginated
- [ ] Migrations run on a live database without long locks
      (expand, then contract)
- [ ] Heavy reports run on a read replica, not the main database

## Outside services
- [ ] WhatsApp, payments, maps, SMS: every call has a timeout,
      retry with backoff, and a fallback message for the user
- [ ] We stay under each provider's rate limits at peak
- [ ] Cost per ride checked: maps calls, WhatsApp template
      messages and OTP SMS don't grow faster than rides

## Protection
- [ ] Rate limits per phone number and per IP on booking,
      OTP and bot messages
- [ ] A feature flag can switch the feature off without a deploy

## Releases
- [ ] Old driver and rider app versions keep working
      (no removed or renamed API fields)
- [ ] Rollback steps are written and tested on staging

## Watching it
- [ ] Logs, metrics and alerts for the new feature (errors,
      slow responses, queue length)
- [ ] Load test on staging at the target peak in
      ARCHITECTURE.md before full rollout
