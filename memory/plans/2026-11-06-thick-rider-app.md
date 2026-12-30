# Plan: make the rider app feel "thick" (solid in the hand, like Binance)

Date: 2026-11-06 · Owner: Timi · Status: waiting for "go"

## Why it feels light today (from the code)
- A press only fades the control (`pressed: { opacity: 0.72 }` in `components/rider/kit.tsx`): nothing moves, nothing answers.
- Cards are white on cream with a 1px hairline and no shadow (`RCard` tone `card`): no depth.
- No vibration on taps in the rider screens (only the tab bar has one).
- Lists (history, transactions, wallet, add money, withdraw) show a spinner on a blank screen while loading.

## What changes (rider side only, look and feel only; no flow, text or behaviour change)
All in the shared kit, so the 24 rider screens that use it change together.

1. **Press feel** (`RButton`, `RRow`, `RBack`, `RLink`): pressed control shrinks slightly (scale 0.97) and darkens instead of fading; a light vibration on press-in (expo-haptics, already in the app binary: OTA-safe, presence-checked like the tab bar).
2. **Solid buttons**: primary (orange) and dark buttons get a darker bottom edge (3px lip) that flattens on press, so they look pressable and heavy.
3. **Depth on cards**: `RCard` tone `card` loses the hairline and gets a soft real shadow (iOS shadow / Android elevation 3). `outline`, `ink` and `soft` tones unchanged.
4. **Loading**: history, transactions, wallet, add money and withdraw show grey placeholder rows (the existing `SkeletonLoader`) instead of a spinner on an empty screen.

## Not in this pass (ask first)
- Colours (cream/orange/ink) and fonts stay. A darker background is a brand decision.
- Driver screens (`constants/theme.ts`): same treatment as a second pass if wanted.
- Webview (WhatsApp booking page): to keep app-identical UI, the same press/shadow look can follow there after the app.

## Steps
1. rider-app builder: kit changes 1–3 (one file: `components/rider/kit.tsx`), then reviewer.
2. rider-app builder: loading placeholders (4), then reviewer.
3. ux: walk booking, offers, active trip, wallet, history on iOS and Android sizes; check reduced-motion (no scale animation when the phone asks for less motion) and that disabled buttons do not vibrate.
4. regression: app tests (`__tests__`), type check, no screen's flow changed; an old OTA-less build unaffected (JS only).
5. Ship by OTA (`ota:driver`, global). No store build.

## Risks
- Shadows on Android can look muddy on cream: elevation kept low (3).
- Vibration on every tap can feel noisy: light impact on press only, none on scroll rows that are not tappable, none when disabled.
