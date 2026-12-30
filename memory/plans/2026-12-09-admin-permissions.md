# Admin permissions: Juwon, Marketplace, login devices (9 Dec 2026, plan 4)

Status: BUILT 10 Dec 2026 (Timi: "Trip recording has to get permission, then plan and code"). Not deployed.
Repos: Wheelers-Backend first, then Wheelers-Frontend admin.

## What Timi wants (9 Dec, final words)
- Juwon: the Users list only. He cannot open a user's page or see user IDs. He keeps Feed and Blog.
- Marketplace: Juwon's access, minus Feed, Blog and Stellar. Can see user IDs and details. Cannot freeze, block or sign anyone out.
- Owners see when Juwon and Marketplace log in, and on which device.
- "Just permissions": owners switch these on and off per person on the Team page.

## Permissions (switches per admin, owners set them on Team)
| Switch | Juwon | Marketplace |
|---|---|---|
| Users list | on | on |
| User details and IDs | off | on |
| Trip recordings | off until an owner ticks it | off until an owner ticks it |
| Feed | on | off |
| Blog | on | off |
| Stellar | on | off |

- Freeze, unfreeze and sign-out: owners only. Nobody else gets the buttons.
- Owners always have everything.
- An admin with no switches set keeps exactly today's access, so nobody else changes.
- The server checks every route, not just the menu. With details off, /admin/users/:id answers 403, and the list comes back without IDs.

## Login and device
- Each login records the device (user agent, read as "iPhone · Safari"), IP and time, plus a device id in a long-lived cookie.
- Team page: each admin's logins and devices. A new device is flagged on the existing badge.

## Steps
1. Backend migration: a permissions list on AdminUser (empty = as today); device fields on AdminActivity. Columns added only, no data change.
2. Backend: the switch checks on the Users, user details, trip recordings, Feed and Stellar routes, and on Blog (canBlog); the list without IDs when details is off; /admin/me returns the switches; device saved at login and the new-device flag.
3. Frontend: the menu follows the switches; the Users list (no IDs, rows do not open, when details is off); freeze and sign-out hidden for non-owners; switches and logins on the Team page.
4. Tests:
   - Each switch, allowed and refused on the server.
   - Juwon's setup gets 403 on details.
   - Marketplace's setup gets details but is refused freeze and sign-out.
   - Owner, staff and support with no switches set work as today.
   - The device is saved and a new device is flagged.
5. Regression run, self-audit, then deploy commands: server first, then Frontend.
6. After deploy: `npm run admin:add` for Marketplace (same role as Juwon), then set the switches on Team.

## Asked of Timi
- Juwon's role. Probably Staff: Feed, Blog and Stellar are not on the support menu. Check on Team at step 6.
- Dropped from plan 1: the request-to-act flow (Timi: "just permissions").

## Built (10 Dec)
- Switches: users, user-details, user-actions (freeze, unfreeze, sign-out), trip-recordings, feed, stellar. Blog stays canBlog. Stored in AdminUser.access (JSON); null keeps the role's defaults, which are exactly the old access.
- Staff without user-details are also refused /admin/desk/people/:id, which was another way into a person's details.
- Gaps left open: a person's name, phone and IDs still show on other pages (rides, live map, drivers). Only the Users pages and the desk look-up are switched.
- Order: server first, migration 20261210090000_admin_access. The Frontend works against the old server too (role defaults).

## Plan 5: ask for access (10 Dec, after deploy). PLAN ONLY, waiting for "go"
Timi: "They should see the stuff but ask for permission, they send a request to us."
- A switched-off area is not hidden any more. It shows with a lock: the menu item, the user row, the Freeze or Sign out button.
- Tapping it opens "Ask for access": a one-line reason, then Send. It is built on the wallet-balance request we already have (a new `kind`).
- Owners see it in Team → Requests (the sidebar badge counts it) and tap Allow or Refuse.
- **Allow:**
  - Areas (Users list, Feed, Stellar, Trip recordings): open to that person for 1 hour.
  - User details: that one person's page, for 1 hour.
  - Freeze, unfreeze, sign-out: that one action on that one person, once, within 1 hour.
- The server checks the grant on every request; when it expires, the lock is back. Every request, decision and use is logged.
- The switches on Team stay: ticked means always allowed, with no asking.
- Tests: each kind asked → allowed → used → expired → refused again; refused stays locked; one-use actions cannot be used twice; owners and ticked switches work as now.
