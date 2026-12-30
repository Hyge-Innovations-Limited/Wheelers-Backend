# Driver app: Feed, CNG Stations, 5-tab bar (plan, no code)

Asked by Timi, 14 Nov 2026. Mockups: scratchpad driver-redesign/screens.html.

## Rule: existing screens keep their UI
Only the tab bar changes and where screens are reached from.
- Home → becomes the **Drive** tab, same screen.
- Active → same screen, opened from an "Active · N ›" chip at the top of Drive (and the badge on the Drive tab).
- History → same screen, opened from "History ›" on Wallet.
- Wallet → same screen. (The Wallet mockup with tabs was only a suggestion; drop it.)
- Settings → becomes **Me**: same screen, with My posts, Quests, Interstate rows added at the top.
- Tab bar: Feed · Drive · Stations · Wallet · Me. New: Feed, New post, Stations.

## Feed: storage (built to keep posts for years)
Postgres (text is small: a million posts is well under 1 GB):
- FeedPost: id, authorUserId, driverId, kind (driver | road_alert | wheelers), text ≤ 280,
  status (PENDING | APPROVED | REJECTED | REMOVED), rejectionReason, reviewedBy, reviewedAt,
  pinned, likeCount, reportCount, areaLabel, createdAt, approvedAt, deletedAt.
  Index (status, approvedAt desc) for the feed; (driverId, createdAt) for My posts.
- FeedPostPhoto: postId, fileKey, width, height, position. Up to 4 per post.
- FeedLike: (postId, userId) unique, so a double tap never counts twice; likeCount updated in the same transaction.
- FeedReport: (postId, reporterUserId) unique, reason.
- FeedHide: (userId, hiddenAuthorUserId).
- Driver gets postingBlockedAt (admin can stop a driver posting).

Photos: R2, new prefix feed/, same S3 client as driver papers. Resized to 1080px JPEG plus a thumbnail,
**EXIF stripped** (phone photos carry the driver's home GPS). Private bucket, signed URLs cached ~6h.
Move to a CDN domain later only if feed traffic needs it.

Keeping: posts never auto-deleted. Feed shows the last 30 days; older ones stay in My posts and admin.
Road alerts leave the feed after 3 hours. Rejected or deleted posts: photos removed from R2 after 30 days.
Posts are in the nightly DB backup already.

Feed API: cursor pages of 20 by (approvedAt, id); pinned Wheelers posts first; hidden authors filtered.
Limits: only approved, active drivers post; 5 posts a day; 280 chars; 4 photos.

## Feed: admin approval
- Every driver post starts PENDING. The author sees it in the feed marked "Waiting for approval"; no one else does.
- New admin page **Posts** (beside driver papers): oldest first, photo + text + driver,
  Approve / Reject with reason (Not about driving, Rude, Personal info, Spam), bulk approve like papers.
- Driver gets a push: "Your post is live" or "Your post wasn't approved: <reason>".
- Wheelers posts: written in admin, live at once, can be pinned.
- Reports: 3 reports from different drivers hide an approved post and send it back to the queue.
  Admin can remove any post and block a driver from posting.

## Stations: Lagos only, "station radar" (decided 14 Nov)
First list: memory/plans/lagos-cng-candidates.csv (25 candidates from public sources; 5 exact pins
from plus codes, 19 area-level, 1 with no pin). OpenStreetMap has no CNG stations tagged in Lagos.
1. Seed: the 25 candidates as "unverified".
2. Google Places pass (one-off, a few dollars): for each candidate, a text search restricted to Lagos
   gives the exact pin, place_id, hours, permanently-closed flag; a grid sweep of Lagos for "CNG station"
   catches missing ones. Keep only place_id from Google long-term (their terms); our team-checked pin is our data.
3. Admin Stations page is a map: grey = unverified, green = live. Admin drags the pin to the exact
   pump, ticks "sells CNG to cars", sets hours, publishes. Driver suggestions land here too.
4. Drivers keep it true: when a driver's GPS stays 5+ min inside a station, the app asks once
   "Gas here?" (Yes / No gas / Long queue). Pins colour by the latest report; a station no driver
   has visited in 30 days is flagged to admin.
5. Geo search: Lagos only (outside the Lagos polygon the tab says "Stations is Lagos only").
   Server sorts by distance in memory (a few hundred rows); time = distance × 1.4 at Lagos speed,
   no paid API. Search box searches our own list by area (Ikeja, Lekki), no Google autocomplete.
   Directions opens Google/Apple Maps.

## Stations: CNG data (earlier notes)
CNG is new and few stations exist; Google Places labels them badly. Approach:
1. **Our own list** (Station table: name, brand, lat, lng, address, hours, pricePerKg?, active).
   First list compiled from public sources (the Presidential CNG Initiative station list, operator
   sites such as NIPCO and Greenville) and checked by the team. Admin page **Stations** to add, edit, close.
2. **Drivers report live state**: at a station (GPS within ~300 m) a driver taps Gas available /
   No gas / Long queue. Shown as "Gas · 20 min ago"; a report lasts 2 hours; one per driver per station per 30 min.
3. **Drivers suggest a missing station** (pin + name) → goes to admin, same approve/reject as posts.
- Nearest: server sorts by distance (a few hundred rows, cached in memory). Directions opens Google/Apple Maps (no API cost).

## Order (each step tested before the next)
1. Backend: feed tables + migration, photo upload, feed/like/report/hide API, admin queue API.
2. Admin Posts page.
3. App: 5-tab bar, Feed, New post, Me rows, Active chip. OTA after the backend is live.
4. Station table + admin Stations page + first list loaded.
5. App Stations tab + driver reports.

## Open
- Road alerts waiting for approval can be stale by the time they are approved. Decide: all wait, or trusted drivers' alerts go live at once.
- Feed is drivers only (riders do not see it) unless Timi says otherwise.
