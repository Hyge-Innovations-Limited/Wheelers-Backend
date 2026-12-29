import { z } from 'zod';

const BaseRideEvent = z.object({
  rideId:    z.string().uuid(),
  timestamp: z.string().datetime(),
});

const LatLng = z.object({
  lat:     z.number(),
  lng:     z.number(),
  address: z.string(),
});

const RouteCoordinate = z.object({
  lat: z.number(),
  lng: z.number(),
});

const RouteBounds = z.object({
  northEast: RouteCoordinate,
  southWest: RouteCoordinate,
});

const RouteGeometry = z.object({
  coordinates: z.array(RouteCoordinate).min(2),
  bounds: RouteBounds,
});

const RideStopSnapshot = LatLng.extend({
  stopId: z.string().uuid(),
  stopOrder: z.number().int().nonnegative(),
  type: z.enum(['intermediate', 'final']),
  status: z.enum(['pending', 'completed', 'skipped']),
  completedAt: z.string().datetime().optional(),
});

// What the rider told drivers about the trip (people, luggage, pet, a note). Absent: not asked.
const TripDetails = z.object({
  passengers: z.number().int().min(1).max(4),
  luggage:    z.boolean(),
  pet:        z.boolean(),
  note:       z.string().max(60).optional(),
});

// XLM: paid from the rider's Stellar (testnet) balance — no naira moves, the driver is paid in XLM.
const PaymentMethod = z.enum(['CASH', 'WALLET', 'XLM']);

// Fired by api-gateway when rider submits a ride request via WebSocket.
// Consumed by: ride-service (broadcast to nearby drivers for bidding).
export const RideRequestedEvent = BaseRideEvent.extend({
  eventType:        z.literal('RIDE_REQUESTED'),
  riderId:          z.string().uuid(),
  pickup:           LatLng,
  destination:      LatLng,
  stops:            z.array(LatLng).max(5).default([]),
  plannedDistanceKm: z.number().optional(),
  plannedDurationSeconds: z.number().int().optional(),
  fareEstimateNgn:  z.number(),
  paymentMethod:    PaymentMethod,
  riderOfferNgn:    z.number(),
  suggestedFareNgn: z.number(),
  minOfferNgn:      z.number(),
  ratePerKmNgn:     z.number(),
  fareBeforeCashbackNgn: z.number().optional(),
  referralCashbackAppliedNgn: z.number().optional(),
  route:            RouteGeometry.optional(),
  // Where the ride was booked; stored on the ride for analytics. Absent on older publishers.
  channel:          z.enum(['APP', 'WHATSAPP', 'MCP']).optional(),
  // Started by the scheduler for a ride booked for later, not by the rider
  // just now: the rider is not looking at the app and has to be told.
  scheduled:        z.boolean().optional(),
  // A ride for later (Timi, 23 Dec 2026): its pickup time. Drivers see "Scheduled ride · 9:30 AM", and one booked
  // well ahead waits as BOOKED until 15 min before. Absent: a ride for now.
  scheduledFor:     z.string().datetime().optional(),
  tripDetails:      TripDetails.optional(),
  // A group ride's TRIP (Timi, 17 Nov 2026): the ride the driver bids on and drives, owned by the Wheelers group
  // account; its stops in order with each seat's ride id. Absent: any other ride.
  groupTrip:        z.object({
    stops: z.array(LatLng.extend({ rideId: z.string().uuid(), kind: z.enum(['pickup', 'dropoff']) })).min(4).max(6),
  }).optional(),
});

export const RideRouteUpdateRequestedEvent = BaseRideEvent.extend({
  eventType:        z.literal('RIDE_ROUTE_UPDATE_REQUESTED'),
  riderId:          z.string().uuid(),
  driverId:         z.string().uuid().optional(),
  destination:      LatLng,
  stops:            z.array(LatLng).max(5).default([]),
  plannedDistanceKm: z.number().optional(),
  plannedDurationSeconds: z.number().int().optional(),
  fareEstimateNgn:  z.number().optional(),
  /** The fare the rider ACCEPTED for this route (server quote): becomes the ride's agreed fare. Absent: older app. */
  acceptedFareNgn:  z.number().optional(),
  /** With acceptedFareNgn (STOP_FIXED_PRICE_ENABLED): the km that fare was set for, stored as Ride.plannedDistanceKm. */
  plannedTotalKm:   z.number().optional(),
  /** What the price was set against: the change applies only if the ride still looks like this (a stale change is skipped). */
  baseAgreedFareNgn: z.number().optional(),
  basePlannedKm:    z.number().nullable().optional(),
  baseDoneStops:    z.number().int().optional(),
  route:            RouteGeometry.optional(),
  // True only when the rider accepted this route's quoted price; otherwise the change moves no money.
  priced:           z.boolean().optional(),
  updatedBy:        z.enum(['rider', 'driver', 'system']),
});

export const RideStopConfirmedEvent = BaseRideEvent.extend({
  eventType:   z.literal('RIDE_STOP_CONFIRMED'),
  riderId:     z.string().uuid(),
  driverId:    z.string().uuid(),
  confirmedBy: z.enum(['driver', 'rider']).default('driver'),
});

// Fired by ride-service after broadcasting ride to nearby drivers.
// Consumed by: api-gateway (push to driver via WebSocket as ride:offer).
export const RideOfferSentEvent = BaseRideEvent.extend({
  eventType:             z.literal('RIDE_OFFER_SENT'),
  riderId:               z.string().uuid(),
  driverId:              z.string().uuid(),
  driverUserId:          z.string().uuid(),
  pickup:                LatLng,
  destination:           LatLng,
  stops:                 z.array(LatLng).max(5).default([]),
  fareEstimateNgn:       z.number(),
  paymentMethod:         PaymentMethod,
  riderOfferNgn:         z.number(),
  suggestedFareNgn:      z.number(),
  // The lowest bid the server will accept on this trip. Without it the driver
  // app could only guess: a bid under the floor was typed, sent, and bounced.
  minOfferNgn:           z.number().optional(),
  ratePerKmNgn:          z.number(),
  plannedDistanceKm:     z.number().optional(),
  plannedDurationSeconds: z.number().int().optional(),
  // Driver→pickup at the moment of matching — a seed for the driver app's
  // live "to pickup" card (the app recomputes from its own GPS after that).
  pickupDistanceKm:      z.number().optional(),
  pickupEtaSeconds:      z.number().int().optional(),
  // This driver is still carrying a passenger and was matched because the
  // pickup is near their drop-off. Their app labels the card so nobody
  // abandons the rider they have; the distances above are from that drop-off.
  afterCurrentTrip:      z.boolean().optional(),
  // This driver owes Wheelers past the cash limit: they are shown the request and cannot take it until they top
  // up. The gateway leaves them out of the rider's "N drivers have your request" and of the declines it counts.
  watchOnly:             z.boolean().optional(),
  // The rider changed their price: this re-sends the offer to a driver who had it.
  // The gateway pushes "New price ₦X" to a driver whose app is not connected.
  repriced:              z.boolean().optional(),
  expiresAt:             z.string().datetime(),
  // One auction clock for every surface — apps render it, chat enforces it.
  bidsCloseAt:           z.string().datetime().optional(),
  // The person asking: drivers commit a car and half an hour to this request,
  // so it carries a name and a track record, not just coordinates.
  riderName:             z.string().optional(),
  riderRating:           z.number().optional(),
  riderTripCount:        z.number().int().optional(),
  route:                 RouteGeometry.optional(),
  // Group rides ride the same offer pipeline as solo ones. Without these the
  // driver cannot tell a 17km solo trip from a 17km three-pickup shared trip —
  // very different jobs at the same distance and fare.
  isGroupRide:           z.boolean().optional(),
  riderCount:            z.number().int().positive().optional(),
  // Parallel to `stops` — tells the driver which waypoints are pickups and
  // which are drop-offs, so a shared route reads as a plan rather than a
  // list of anonymous coordinates.
  stopKinds:             z.array(z.enum(['pickup', 'dropoff'])).max(5).optional(),
  // Group rides: each member's own leg and seat offer, so the driver can
  // accept or bid per rider instead of on a lump sum.
  groupMembers: z.array(z.object({
    rideId: z.string().uuid(),
    riderId: z.string().uuid(),
    pickup: LatLng,
    dropoff: LatLng,
    offerNgn: z.number().nonnegative(),
  })).max(5).optional(),
  // People, luggage, pet and the rider's note: seen before the driver bids.
  tripDetails:           TripDetails.optional(),
  // A ride for later (Timi, 23 Dec 2026): the card says "Scheduled ride · 9:30 AM" in red. Absent: a ride for now.
  scheduled:             z.boolean().optional(),
  scheduledFor:          z.string().datetime().optional(),
});

// Fired by api-gateway when driver sends a counter-offer via WebSocket.
// Consumed by: ride-service (store bid), api-gateway (forward to rider).
export const RideCounterOfferEvent = BaseRideEvent.extend({
  eventType:        z.literal('RIDE_COUNTER_OFFER'),
  riderId:          z.string().uuid(),
  driverId:         z.string().uuid(),
  driverUserId:     z.string().uuid(),
  // Durable identity of this exact bid (DriverBid.id) — acceptance references
  // it so a stale price can never be the one that gets paid.
  bidId:            z.string().uuid().optional(),
  counterOfferNgn:  z.number(),
  driverName:       z.string(),
  driverRating:     z.number(),
  vehiclePlate:     z.string(),
  vehicleModel:     z.string(),
  etaSeconds:       z.number().int(),
  // Driver→pickup distance behind etaSeconds, so riders see "2.3 km · 6 min
  // away" instead of a bare minutes figure.
  distanceKm:       z.number().optional(),
});

// Fired by api-gateway when rider picks a driver's offer via WebSocket.
// Consumed by: ride-service (publish RIDE_DRIVER_ASSIGNED, clean up bids).
export const RideOfferAcceptedEvent = BaseRideEvent.extend({
  eventType:      z.literal('RIDE_OFFER_ACCEPTED'),
  riderId:        z.string().uuid(),
  driverId:       z.string().uuid(),
  driverUserId:   z.string().uuid(),
  bidId:          z.string().uuid().optional(),
  agreedFareNgn:  z.number(),
  paymentMethod:  PaymentMethod,
});

// Fired by ride-service after rider accepts a driver's bid.
// Consumed by: wallet-service (lock ride fare in rider wallet if WALLET),
// notification-worker (push to rider), api-gateway (push to rider WebSocket).
export const RideDriverAssignedEvent = BaseRideEvent.extend({
  eventType:      z.literal('RIDE_DRIVER_ASSIGNED'),
  riderId:        z.string().uuid(),
  driverId:       z.string().uuid(),
  driverUserId:   z.string().uuid(),
  driverName:     z.string(),
  driverRating:   z.number(),
  vehiclePlate:   z.string(),
  vehicleModel:   z.string(),
  etaSeconds:     z.number().int(),
  agreedFareNgn:  z.number(),
  lockedFareNgn:  z.number(),
  paymentMethod:  PaymentMethod,
  /** Every driver this request was offered to (users), so each can be told it is taken. */
  offeredDriverUserIds: z.array(z.string().uuid()).optional(),
  // A seat of a group trip (Timi, 17 Nov 2026): its rider is told; the driver drives the trip, not this ride.
  groupSeat:      z.boolean().optional(),
});

export const RideRouteUpdatedEvent = BaseRideEvent.extend({
  eventType:        z.literal('RIDE_ROUTE_UPDATED'),
  riderId:          z.string().uuid(),
  driverId:         z.string().uuid().optional(),
  destination:      LatLng,
  stops:            z.array(RideStopSnapshot),
  plannedDistanceKm: z.number().optional(),
  plannedDurationSeconds: z.number().int().optional(),
  fareEstimateNgn:  z.number().optional(),
  /** The trip's agreed fare after a priced change (the driver's new fare). Absent: the change was not priced. */
  agreedFareNgn:    z.number().optional(),
  change:           z.enum(['stop_added', 'stop_removed', 'destination_changed', 'route_changed']).optional(),
  /** A priced change was NOT made (the ride moved on): this is the route as it stands, so screens and the hold go back to it. */
  reverted:         z.boolean().optional(),
  route:            RouteGeometry.optional(),
  priced:           z.boolean().optional(),
  updatedBy:        z.enum(['rider', 'driver', 'system']),
});

// Fired when the driver reports arrival at the pickup point.
// Consumed by: ride-service (persist ARRIVED), api-gateway (tell the rider —
// this is the "your driver is outside" moment, previously never sent).
export const RideArrivedEvent = BaseRideEvent.extend({
  eventType: z.literal('RIDE_ARRIVED'),
  riderId:   z.string().uuid(),
  driverId:  z.string().uuid(),
});

export const RideStartedEvent = BaseRideEvent.extend({
  eventType:     z.literal('RIDE_STARTED'),
  riderId:       z.string().uuid(),
  driverId:      z.string().uuid(),
  lockedFareNgn: z.number(),
  paymentMethod: PaymentMethod,
  startedAt:     z.string().datetime(),
});

export const RideCompletionRequestedEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_COMPLETION_REQUESTED'),
  riderId:      z.string().uuid(),
  driverId:     z.string().uuid(),
  fareNgn:      z.number().optional(),
  endedBy:      z.enum(['both_confirmed', 'auto_gps', 'admin']),
  completedAt:  z.string().datetime().optional(),
});

// Fired by ride-service when both parties end the trip (or auto-end triggers).
// Consumed by: wallet-service (unlock rider funds, debit final fare, credit driver),
// notification-worker (completion push to both).
export const RideCompletedEvent = BaseRideEvent.extend({
  eventType:       z.literal('RIDE_COMPLETED'),
  riderId:         z.string().uuid(),
  driverId:        z.string().uuid(),
  driverUserId:    z.string().uuid(),
  fareNgn:         z.number(),
  distanceKm:      z.number(),
  durationSeconds: z.number().int(),
  endedBy:         z.enum(['both_confirmed', 'auto_gps', 'admin']),
  completedAt:     z.string().datetime(),
  paymentMethod:   PaymentMethod,
});

// Fired by api-gateway when rider cancels.
// Consumed by: wallet-service (unlock fare hold), ride-service (free driver),
// notification-worker (push to driver).
export const RideCancelledEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_CANCELLED'),
  riderId:      z.string().uuid(),
  driverId:     z.string().uuid().optional(),
  reason:       z.string().optional(),
  // Who pressed cancel. riderId/driverId say who is ON the ride, never who
  // ended it, so without this the gateway cannot tell which side still needs
  // telling — and it used to notify whoever cancelled instead of the other party.
  cancelledBy:  z.enum(['rider', 'driver', 'system']).optional(),
  /** Set when a driver cancels after accepting, so the ride can be re-matched. */
  driverUserId: z.string().uuid().optional(),
});

// Fired by ride-service when it offers a ride to a specific driver.
// Consumed by: api-gateway (relay to driver via WebSocket as ride:offer).
export const RideDriverRejectedEvent = BaseRideEvent.extend({
  eventType:  z.literal('RIDE_DRIVER_REJECTED'),
  riderId:    z.string().uuid(),
  driverId:   z.string().uuid(),
  reason:     z.enum(['timeout', 'manual_reject']),
});

// Fired by api-gateway when rider sends a counter-offer.
// driverId is optional — if omitted, ride-service broadcasts to ALL candidate drivers.
// Consumed by: ride-service (update pending match, re-broadcast to driver(s)).
export const RideRiderCounterOfferEvent = BaseRideEvent.extend({
  eventType:        z.literal('RIDE_RIDER_COUNTER_OFFER'),
  riderId:          z.string().uuid(),
  driverId:         z.string().uuid().optional(),
  counterOfferNgn:  z.number(),
});

// Fired by api-gateway when an operator nudges a driver about one ride (admin
// live map). That driver gets the ride's offer however far they are: now if
// online, the moment they go online if not.
// Consumed by: ride-service.
export const RideDispatchDirectedEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_DISPATCH_DIRECTED'),
  driverId:     z.string().uuid(),
  driverUserId: z.string().uuid(),
});

// Fired by api-gateway when the rider declines one offer or every offer on the table.
// The search goes on. Consumed by: api-gateway (tell each driver: ride:bid_declined).
export const RideBidsDeclinedEvent = BaseRideEvent.extend({
  eventType:     z.literal('RIDE_BIDS_DECLINED'),
  riderId:       z.string().uuid(),
  driverUserIds: z.array(z.string().uuid()),
  // Declining one offer leaves the others: the count on the rider's chat message. Absent: none left.
  remainingOffers: z.number().int().nonnegative().optional(),
});

// Fired by api-gateway when the rider chose a driver but must add money first.
// Consumed by: api-gateway (tell that driver: ride:rider_paying).
export const RideRiderPayingEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_RIDER_PAYING'),
  riderId:      z.string().uuid(),
  driverUserId: z.string().uuid(),
  // DRIVER_PAYING_STATUS_ENABLED: when the payment began and when the driver's card stops waiting on it.
  payingSince:  z.string().datetime().optional(),
  payingUntil:  z.string().datetime().optional(),
});

// The rider is no longer paying for this driver (closed the sheet, declined, chose another,
// cancelled, the search ended). Consumed by: api-gateway (tell that driver: ride:rider_paying_ended).
export const RideRiderPayingEndedEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_RIDER_PAYING_ENDED'),
  driverUserId: z.string().uuid(),
  reason:       z.enum(['closed', 'declined', 'other_chosen', 'switched', 'cancelled', 'search_ended', 'failed']),
});

// Fired by ride-service when a driver the rider chose cannot be given the
// ride: already on another trip (driver_busy: the search goes on, the rider
// picks again), or the ride ended while the assignment was on its way
// (ride_closed). Consumed by: api-gateway (release the hold, tell the driver,
// put the rider back to choosing).
export const RideAssignmentFailedEvent = BaseRideEvent.extend({
  eventType:    z.literal('RIDE_ASSIGNMENT_FAILED'),
  riderId:      z.string().uuid(),
  driverId:     z.string().uuid(),
  driverUserId: z.string().uuid(),
  reason:       z.enum(['driver_busy', 'ride_closed']),
});

// Fired by ride-service after 3 minutes with no counter-offers.
// Consumed by: api-gateway (relay to rider as ride:bid_timeout).
export const RideBidTimeoutEvent = BaseRideEvent.extend({
  eventType: z.literal('RIDE_BID_TIMEOUT'),
  riderId:   z.string().uuid(),
});

// Fired by ride-service's scheduler when a ride for later booked on WhatsApp is due
// while the rider is busy (searching, being confirmed, on a trip): it waits and
// starts when they are free. rideId is the ScheduledRide's id (no ride exists yet).
// Consumed by: api-gateway (one short WhatsApp message, held while on the ride page).
export const ScheduledRideHeldEvent = BaseRideEvent.extend({
  eventType:     z.literal('SCHEDULED_RIDE_HELD'),
  riderId:       z.string().uuid(),
  scheduledFor:  z.string().datetime(),
  pickupAddress: z.string(),
});

// Fired by ride-service's scheduler when it gives up on a ride for later booked on
// WhatsApp: its start could not reach the rider (their 24 h window closed, no
// template), or it waited for a busy rider until an hour past its time. It is
// cancelled; rideId is the ScheduledRide's id. Consumed by: api-gateway (the
// rider is told once: in the chat when it can reach them, else on the ride page's Home and the app).
export const ScheduledRideGaveUpEvent = BaseRideEvent.extend({
  eventType:     z.literal('SCHEDULED_RIDE_GAVE_UP'),
  riderId:       z.string().uuid(),
  scheduledFor:  z.string().datetime(),
  pickupAddress: z.string(),
  reason:        z.enum(['window_closed', 'waited_too_long']),
});

// Fired by ride-service when the rider accepts a driver for a ride for later whose pickup is more than 15 min
// away (Timi, 23 Dec 2026): the deal is sealed and the money held, but the trip is not live yet. The ride waits
// as BOOKED, the driver stays free for other rides, and 15 min before pickup it becomes a normal match
// (RIDE_DRIVER_ASSIGNED). Consumed by: api-gateway (both told, the other drivers told it is taken, admins).
export const RideBookedEvent = BaseRideEvent.extend({
  eventType:      z.literal('RIDE_BOOKED'),
  riderId:        z.string().uuid(),
  driverId:       z.string().uuid(),
  driverUserId:   z.string().uuid(),
  driverName:     z.string(),
  driverRating:   z.number(),
  vehiclePlate:   z.string(),
  vehicleModel:   z.string(),
  agreedFareNgn:  z.number(),
  paymentMethod:  PaymentMethod,
  scheduledFor:   z.string().datetime(),
  offeredDriverUserIds: z.array(z.string().uuid()).optional(),
});

// Fired by ride-service's scheduler before a ride for later that has its driver (Timi, 23 Dec 2026): from an
// hour out every 10 min, then 5 and 2 min before. One reminder a step; a step missed (booked late) is said once,
// never inside the last 2 min. Consumed by: api-gateway (both parties: push, the app, the chat).
export const ScheduledRideReminderEvent = BaseRideEvent.extend({
  eventType:     z.literal('SCHEDULED_RIDE_REMINDER'),
  riderId:       z.string().uuid(),
  driverId:      z.string().uuid(),
  driverUserId:  z.string().uuid(),
  scheduledFor:  z.string().datetime(),
  minutesLeft:   z.number().int().nonnegative(),
  /** The trip is live for the driver (15 min before): heading to pickup. False: still booked. */
  live:          z.boolean(),
  /** Booked and the driver is offline: they must go online before it goes live, or it is cancelled. */
  driverOffline: z.boolean().optional(),
  /** A day reminder for a ride booked ahead (25 Dec 2026): 8 PM the evening before, 7 AM on the day. Unset: the hour's steps. */
  kind:          z.enum(['evening', 'morning']).optional(),
  /** Two hours and 90 min out (29 Dec 2026): the driver is told to come online; the rider hears nothing yet. */
  driverOnly:    z.boolean().optional(),
});

// Fired by api-gateway when a rider or driver sends a chat message during a ride.
// Consumed by: api-gateway (relay to both rider and driver via WebSocket as chat:message).
export const ChatMessageSentEvent = BaseRideEvent.extend({
  eventType:  z.literal('CHAT_MESSAGE_SENT'),
  messageId:  z.string().uuid(),
  senderId:   z.string().uuid(),
  senderRole: z.enum(['RIDER', 'DRIVER']),
  content:    z.string().min(1).max(1000),
  // 'call': a line the call service wrote ("Missed call"). Absent = typed text.
  kind:       z.enum(['text', 'call']).optional(),
});

export const RideEvent = z.discriminatedUnion('eventType', [
  RideRequestedEvent,
  RideRouteUpdateRequestedEvent,
  RideStopConfirmedEvent,
  RideOfferSentEvent,
  RideCounterOfferEvent,
  RideRiderCounterOfferEvent,
  RideDispatchDirectedEvent,
  RideBidsDeclinedEvent,
  RideRiderPayingEvent,
  RideRiderPayingEndedEvent,
  RideAssignmentFailedEvent,
  RideOfferAcceptedEvent,
  RideDriverAssignedEvent,
  RideRouteUpdatedEvent,
  RideArrivedEvent,
  RideStartedEvent,
  RideCompletionRequestedEvent,
  RideCompletedEvent,
  RideCancelledEvent,
  RideDriverRejectedEvent,
  RideBidTimeoutEvent,
  ChatMessageSentEvent,
  ScheduledRideHeldEvent,
  ScheduledRideGaveUpEvent,
  RideBookedEvent,
  ScheduledRideReminderEvent,
]);

export type RideRequestedEvent       = z.infer<typeof RideRequestedEvent>;
export type RideRouteUpdateRequestedEvent = z.infer<typeof RideRouteUpdateRequestedEvent>;
export type RideStopConfirmedEvent   = z.infer<typeof RideStopConfirmedEvent>;
export type RideOfferSentEvent       = z.infer<typeof RideOfferSentEvent>;
export type RideCounterOfferEvent    = z.infer<typeof RideCounterOfferEvent>;
export type RideOfferAcceptedEvent   = z.infer<typeof RideOfferAcceptedEvent>;
export type RideDriverAssignedEvent  = z.infer<typeof RideDriverAssignedEvent>;
export type RideRouteUpdatedEvent    = z.infer<typeof RideRouteUpdatedEvent>;
export type RideArrivedEvent       = z.infer<typeof RideArrivedEvent>;
export type RideStartedEvent         = z.infer<typeof RideStartedEvent>;
export type RideCompletionRequestedEvent = z.infer<typeof RideCompletionRequestedEvent>;
export type RideCompletedEvent       = z.infer<typeof RideCompletedEvent>;
export type RideCancelledEvent       = z.infer<typeof RideCancelledEvent>;
export type RideDriverRejectedEvent  = z.infer<typeof RideDriverRejectedEvent>;
export type RideRiderCounterOfferEvent = z.infer<typeof RideRiderCounterOfferEvent>;
export type RideDispatchDirectedEvent = z.infer<typeof RideDispatchDirectedEvent>;
export type RideBidsDeclinedEvent = z.infer<typeof RideBidsDeclinedEvent>;
export type RideRiderPayingEvent = z.infer<typeof RideRiderPayingEvent>;
export type RideRiderPayingEndedEvent = z.infer<typeof RideRiderPayingEndedEvent>;
export type RideAssignmentFailedEvent = z.infer<typeof RideAssignmentFailedEvent>;
export type RideBidTimeoutEvent      = z.infer<typeof RideBidTimeoutEvent>;
export type ScheduledRideHeldEvent   = z.infer<typeof ScheduledRideHeldEvent>;
export type ScheduledRideGaveUpEvent = z.infer<typeof ScheduledRideGaveUpEvent>;
export type RideBookedEvent          = z.infer<typeof RideBookedEvent>;
export type ScheduledRideReminderEvent = z.infer<typeof ScheduledRideReminderEvent>;
export type ChatMessageSentEvent     = z.infer<typeof ChatMessageSentEvent>;
export type RideEvent                = z.infer<typeof RideEvent>;
