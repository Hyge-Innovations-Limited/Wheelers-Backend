# Gen-Z Fest driver campaign — deploy and launch

The campaign lives in the existing Backend, Driver App and Admin Dashboard.
It is additive: no existing quest, notification, online-shift, dispatch or
wallet flow was replaced.

## Server deploy (Backend)

Run on the server, from the repo root. The branch is `rider-app`.

```bash
cd ~/Wheelers-Backend
git pull origin rider-app
npm ci --include=dev
npm run db:generate
npm run build
npm run db:migrate:deploy
npm run pm2:restart
pm2 status
curl -s localhost:3000/health
```

The migration is `20261227120000_driver_campaign_quest` (adds campaign tables
and the `CAMPAIGN_REWARD` transaction type). It is additive and does not touch
existing rows. Confirm it applied:

```bash
npx prisma@5.22.0 migrate status --schema packages/db/prisma/schema.prisma
```

Check the new admin route is mounted (401 means it is there and needs auth):

```bash
curl -s -o /dev/null -w 'admin campaigns %{http_code}\n' localhost:3000/admin/campaigns
```

## SMS provider check

Campaign SMS uses the same Termii/Twilio stack as sign-in codes.

```bash
cd ~/Wheelers-Backend
npm run sms                         # shows whether Termii/Twilio are ready
npm run sms test 08031234567        # one real test text (costs one SMS)
```

If Termii balance is low, top it up in the Termii dashboard before launching.

## Create, preview and launch

`launch` is explicit and one-shot. It queues SMS + push + in-app rows; the
leader `api-gateway` process delivers batches every ~2 seconds. A second launch
is refused with `ALREADY_LAUNCHED` and nothing is sent twice.

```bash
cd ~/Wheelers-Backend

npm run campaign -- create --activate   # create Gen-Z Fest draft + make popup/quest live
npm run campaign -- preview gen-z-fest  # exact SMS/push/in-app/popup copy, sends nothing
npm run campaign -- launch gen-z-fest   # dry run: audience count, sends nothing
npm run campaign -- launch gen-z-fest --confirm   # THE REAL LAUNCH (SMS + push + in-app)
npm run campaign -- status gen-z-fest   # delivery, failures, quest qualifications, rewards
```

You can also do the same from the Admin Dashboard:
`Admin → Campaigns` (`/admin/dashboard/campaigns`) — create the Gen-Z Fest
draft, activate, preview, then confirm the one-shot launch.

Pause popup/quest visibility without launching:

```bash
npm run campaign -- deactivate gen-z-fest
npm run campaign -- activate gen-z-fest
```

## What happens after launch

- **SMS**: through Termii (DND route first when `SMS_PROVIDER=termii`) with
  Twilio behind it, prefixed `Wheelers: `. One text per driver number.
- **Push + in-app**: published as existing `PUSH_SEND` / `IN_APP_SEND` Kafka
  events; tapped campaign pushes open the Quests screen.
- **Driver popup**: active campaign, once per driver, only on a focused Home
  screen with no active ride, offer or bid; dismissal is saved locally and on
  the server; `VIEW MY QUEST` opens the real Quests screen.
- **Quest**: read from `DriverShift` server-side (Lagos days, overlaps merged,
  daily target capped). 6 online hours per day for 7 days pays ₦3,000 once,
  through paired wallet ledger rows under `quest:<campaignId>:<driverId>`.
  Quest progress never gates dispatch, matching or ride acceptance.

## The online quest (29 Dec 2026)

6 hours online a day on any 7 of 14 days pays **₦3,000 fee credit** (not wallet
cash: it pays the driver's Wheelers fees, and clears what they owe from cash
trips first). The popup comes back every time the driver opens the app until
the credit is paid. A reminder push goes every 3 hours (Lagos 08:00, 11:00,
14:00, 17:00, 20:00) to drivers short of today's hours who can still make today
and the quest, never during a trip and never twice in a slot.

```bash
npm run campaign -- create online-quest --activate   # 14 days from today, popup + reminders live
npm run campaign -- preview online-quest
npm run campaign -- launch online-quest              # dry run
npm run campaign -- launch online-quest --confirm    # SMS + push + in-app once
npm run campaign -- deactivate online-quest          # stops popup and reminders
```

## Crossover Night (30 Dec 2026)

Pushes the Crossover Night ₦3,000 bonus message to **verified/approved
drivers** (SMS + push + in-app) and runs the same quest terms as the online
quest (6 hours online on any 7 of 14 days, ₦3,000 fee credit, popup every open,
reminder pushes every 3 hours). It is one-shot: launching twice sends nothing.

```bash
cd ~/Wheelers-Backend
git pull origin rider-app
npm ci --include=dev
npm run db:generate
npm run build
npm run pm2:restart

npm run campaign -- list                      # check what is already live first
npm run campaign -- create crossover-night --activate
npm run campaign -- preview crossover-night   # exact copy + audience size, sends nothing
npm run campaign -- launch crossover-night    # dry run, sends nothing
npm run campaign -- launch crossover-night --confirm   # sends SMS + push + in-app once
npm run campaign -- status crossover-night
```

Pause popup/quest and reminders without deleting anything:

```bash
npm run campaign -- deactivate crossover-night
```

Note: the online quest already pays ₦3,000 for the same 6h/day rule. Use one
active reward campaign at a time if you do not want drivers to earn both.

## Troubleshooting

```bash
pm2 logs api-gateway --lines 100 --nostream   # campaign job logs
pm2 logs notification-worker --lines 100 --nostream
```

Per-driver delivery errors and reward status are in the admin Campaigns page
under Driver tracking, and in:

```bash
# after signing in as an admin, or through the admin page
GET /admin/campaigns/:id/drivers?filter=failed
```

Common recorded failure reasons:

- `No valid phone number` — driver has no usable Nigerian number.
- `No push device registered` — driver did not grant push permission / no device.
- `SMS provider not configured` — `.env` has no ready Termii/Twilio keys.
- `Notification publisher not configured` / broker error — Kafka/publisher issue.
- Reward `FAILED` — check wallet/platform ledger error in the admin table logs.
