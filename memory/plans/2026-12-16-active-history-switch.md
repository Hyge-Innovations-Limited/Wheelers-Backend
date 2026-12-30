# Active | History switch on the driver Active tab (Timi, 16 Dec 2026)

Timi: "History, put it in that Active side… Active | History… make it big stuff that's clickable."

## Today
- Driver Active tab (`app/driver/(tabs)/active.tsx`): the title "Active", the trip card, a Live | Ended switch
  (only when the Ended list is on), the request feed, and a big "History ›" button at the foot. That button opens
  a separate History page on Bids.
- History page (`app/driver/(tabs)/history.tsx`): a back button, the title "History", then Rides | Bids | Transactions,
  pull to refresh. It is also opened from Wallet, Me and the Home bids card.

## After
```
 ┌───────────────────────────────────┐
 │ ┌───────────────┐                 │
 │ │   Active 2    │     History     │   one big switch at the top, 56pt tall,
 │ └───────────────┘                 │   the chosen half black with white text
 ├───────────────────────────────────┤
 │ Active side: exactly as today     │   trip card, Live | Ended, request feed
 │  (trip card, Live | Ended, feed)  │
 ├───────────────────────────────────┤
 │ History side: the History page    │   Rides | Bids | Transactions, filters,
 │  inside the tab, no back button   │   pull to refresh; opens on Bids, like the
 │                                   │   old button did
 └───────────────────────────────────┘
```
- The number on "Active" is the same as the tab-bar badge: requests, open bids and the trip. A new request while
  the driver is on History shows up there, and the side does not switch by itself.
- Coming back to the Active tab from another tab always opens on Active, so live work comes first.
- The bottom "History ›" button goes, because the switch replaces it (Timi to confirm).
- The switch replaces the "Active" title, so the page has no word printed twice.

## Steps (driver app only, no backend, no bot or webview)
1. driver-app: move the History page body into `components/driver-history-body.tsx` (the three lists, filters,
   cached queries, pull to refresh, its own scroll). `history.tsx` becomes its back button and title plus that body,
   so Wallet, Me and Home open it as now.
2. driver-app: `active.tsx` gets the top switch. The Active side is unchanged; the History side is the body opened on
   Bids. Remove the bottom History button. Reset to Active when the tab regains focus. Dark mode: the switch uses the
   theme surface, not the fixed `#F1EADB`.
3. Tests: the existing `__tests__/driver-active-bids`, `feed`, `late-bids` and `push-routing` still pass. Add one test:
   the switch shows the History lists, and returning to the tab opens on Active.

## Ships
Rides on the OTA (`npm run ota:driver`). There is no server change.

## Risks
- The Active side keeps its screen-height layout with the list scrolling inside; the History side needs its own
  ScrollView. Check that the feed is not nested inside the History scroll.
- Old cached History data shows at once, as today, through the same cache keys.
