/**
 * Mr James's in-app messages (Timi, 26 Dec 2026: "do mr james msg"), word for word but for two fixes shown on the
 * preview canvas: the app has no "Drive mode" (it says Go online), and the "[2]" marks are gone. The driver's
 * "You're approved" is not here: it goes the moment an admin approves (drivers/kyc-notify.ts).
 *
 * `open` is the screen a tap opens (lib/push-routing.ts in the app reads it).
 */
export type LifecycleOpen = 'driver_home' | 'driver_earnings' | 'rider_home' | 'rider_schedule' | 'rider_ride';

export type LifecycleText = { title: string; body: string; open: LifecycleOpen };

export const DRIVER_MESSAGES = {
  d_never_online_24h: {
    title: 'Ready for your first request?',
    body: "Your account is approved and ready. Go online when you're available so Wheelers can show you ride requests.",
    open: 'driver_home',
  },
  d_never_online_72h: {
    title: 'Your driver account is waiting',
    body: "You've completed the hard part. Open the app and go online when you're ready to see available ride requests and choose the trips that work for you.",
    open: 'driver_home',
  },
  d_short_session: {
    title: 'Got a little more driving time?',
    body: 'You can go online and offline whenever it suits you. If you have some time today, go online and stay available for ride requests.',
    open: 'driver_home',
  },
  d_no_trip_yet: {
    title: 'Your first trip can start with one request',
    body: "Stay online when you're available. You can review a rider's pickup, destination and offer before deciding whether to accept or make your own offer.",
    open: 'driver_home',
  },
  d_away_3d: {
    title: 'Drive when it works for you',
    body: "Haven't been online for a few days? Whenever you're ready, go online again and make yourself available for new ride requests.",
    open: 'driver_home',
  },
  d_away_7d: {
    title: 'Ready to get back on the road?',
    body: "Your Wheelers account is still there whenever you're ready to drive. Go online, review the requests you receive and choose what works for you.",
    open: 'driver_home',
  },
  d_away_14d: {
    title: 'Wheelers is ready when you are',
    body: 'Been away for a while? Come back when your schedule allows. Go online, see ride requests and decide which trips make sense for you.',
    open: 'driver_home',
  },
  d_away_30d: {
    title: 'Still driving? Wheelers is here',
    body: "If you're still driving, your Wheelers account is ready. Go online whenever you're available and review the ride requests that come your way.",
    open: 'driver_home',
  },
  d_first_trip: {
    title: 'First Wheelers trip done',
    body: "Nice one. You've completed your first trip on Wheelers. Your trip and earnings details are in the app, and you can go online again whenever you're ready.",
    open: 'driver_earnings',
  },
  d_routine: {
    title: 'Keep the momentum going',
    body: 'You already know how Wheelers works. When you have driving time, go online, review incoming requests and choose the trips and offers that work for you.',
    open: 'driver_home',
  },
  d_slowing: {
    title: 'Got some driving time this week?',
    body: "Whenever you're available, Wheelers lets you go online, review requests and decide which rides you want to take.",
    open: 'driver_home',
  },
} as const satisfies Record<string, LifecycleText>;

export const RIDER_MESSAGES = {
  r_welcome: {
    title: 'Welcome to Wheelers',
    body: "Ready to move? Enter where you're going, choose what you want to pay and see offers from drivers in the app.",
    open: 'rider_home',
  },
  r_first_booking: {
    title: 'Your first Wheelers booking is on',
    body: 'You can review the driver offers you receive and choose the one that works for you. Stay in the app to follow your booking.',
    open: 'rider_ride',
  },
  r_left_booking: {
    title: 'Still heading out?',
    body: "Your ride doesn't have to stop at the search screen. When you're ready, enter your trip details and continue your Wheelers booking.",
    open: 'rider_home',
  },
  r_first_ride: {
    title: 'First Wheelers ride complete',
    body: "That's your first Wheelers ride done. Next time you're heading out, open the app, enter your destination and request another ride.",
    open: 'rider_home',
  },
  r_second_ride: {
    title: 'Going somewhere again?',
    body: "When your next trip comes up, Wheelers is ready. Enter where you're going, make your offer and review the driver responses you receive.",
    open: 'rider_home',
  },
  r_regular: {
    title: 'Your next trip, whenever you need it',
    body: 'Heading somewhere? You can book in Wheelers, choose from driver offers, or schedule a ride for later when that works better.',
    open: 'rider_schedule',
  },
  r_away_14d: {
    title: 'Been a while?',
    body: 'Whenever you need your next ride, open Wheelers, enter your destination and see the options available for your trip.',
    open: 'rider_home',
  },
  r_away_30d: {
    title: 'Where to next?',
    body: "It's been a while since your last Wheelers ride. When you have somewhere to be, open the app and start a new booking in a few taps.",
    open: 'rider_home',
  },
} as const satisfies Record<string, LifecycleText>;

export type DriverMessageKey = keyof typeof DRIVER_MESSAGES;
export type RiderMessageKey = keyof typeof RIDER_MESSAGES;
export type LifecycleKey = DriverMessageKey | RiderMessageKey;

export const LIFECYCLE_MESSAGES: Record<LifecycleKey, LifecycleText> = { ...DRIVER_MESSAGES, ...RIDER_MESSAGES };

/** Mr James's approval message, sent by drivers/kyc-notify.ts the moment an admin approves. */
export const APPROVED_MESSAGE = {
  title: "You're approved",
  body: 'Your Wheelers driver account is ready. Go online whenever it works for you and start receiving ride requests nearby.',
} as const;
