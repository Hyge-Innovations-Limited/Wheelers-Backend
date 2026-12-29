// Env validators — each service imports and calls its own
export { loadWorkspaceEnv }         from './load-workspace-env';
export { startAlerts, sendAlert, sendTelegram, alertChats, alertMembers, addAlertMember, removeAlertMember, alertsMutedUntil, muteAlerts, recentAlerts, maskSecrets, fingerprint, ALERT_DIR } from './alerts';
export { validateSharedEnv }       from './env/shared.env';
export { validateGatewayEnv, resolvePublicBaseUrl, PUBLIC_BASE_URL_DEFAULT }      from './env/gateway.env';
export { validateRideEnv }         from './env/ride.env';
export { validatePaymentEnv }      from './env/payment.env';
export { validateNotificationEnv } from './env/notification.env';
export { validateGroupRideEnv }    from './env/group-ride.env';
export { validateWhatsappEnv }     from './env/whatsapp.env';
export { validateMcpEnv }          from './env/mcp.env';

// Env types
export type { SharedEnv }       from './env/shared.env';
export type { GatewayEnv }      from './env/gateway.env';
export type { RideEnv }         from './env/ride.env';
export type { PaymentEnv }      from './env/payment.env';
export type { NotificationEnv } from './env/notification.env';
export type { GroupRideEnv }    from './env/group-ride.env';
export type { WhatsappEnv }     from './env/whatsapp.env';
export type { McpEnv }          from './env/mcp.env';

// Rides for later: booked ahead, reminders (Timi, 23 Dec 2026)
export { scheduledBookAheadOn, SCHEDULED_GO_LIVE_MS, scheduledStartMs, SCHEDULED_BUSY_GIVE_UP_MS, SCHEDULED_REMINDER_STEPS, SCHEDULED_REMINDER_LAST_MIN, SCHEDULED_RIDER_REMINDER_FROM_MIN, driverOnlyReminder, SCHEDULED_CANCEL_REASONS, bookedDriverGone, bookAheadApplies, scheduledRetryAt, listedUntil, isListed, dueReminderStep, dueDayReminder, seenFromAnyDistance, SCHEDULED_ANY_DISTANCE_BEFORE_MS, SCHEDULED_ANY_DISTANCE_KM, SCHEDULED_ANY_DISTANCE_LIMIT, SCHEDULED_EVENING_HOUR, SCHEDULED_MORNING_HOUR, type DayReminder, lagosTime, lagosWhen } from './scheduled';

// Outer areas priced higher (pickup / drop-off factors in the pricing settings)
export { PRICING_AREAS, pricingAreaOf } from './pricing-areas';
export type { PricingArea, PricingAreaKey } from './pricing-areas';

// Where rides are taken: Lagos State
export { SERVICE_AREA_NAME, OUTSIDE_SERVICE_AREA_LINE, LAGOS_OUTLINE, isInLagos, isInServiceArea, firstOutsideServiceArea } from './service-area';

// Launch zones (analytics)
export { LAUNCH_ZONES, OUTSIDE_ZONES_LABEL, zoneFor } from './zones';
export { DRIVER_PAPERS, DRIVER_PAPER_NEEDS, DRIVER_PAPER_SOON_DAYS, driverPaper } from './driver-papers';
export type { DriverPaper, DriverPaperNeed, DriverPaperType } from './driver-papers';
export type { LaunchZone } from './zones';

// Constants
export { FEES }                        from './constants/fees';
export { MIN_WITHDRAWAL_NGN, MIN_WITHDRAWAL_REQUEST_NGN, WITHDRAWAL_FEE_NGN, withdrawalBreakdown } from './constants/withdrawal';
export type { WithdrawalBreakdown } from './constants/withdrawal';
export {
  DEPOSIT_FEE_NGN,
  DEPOSIT_FEE_NOTICE,
  DEPOSIT_PROVIDER_FEE_PAID_BY,
  depositNeededFor,
  estimateDepositProviderFee,
  splitDeposit,
  type DepositSplit,
} from './constants/deposit';
export { GPS }                         from './constants/gps';
export { RIDE }                        from './constants/ride';
export {
  RATE_PER_KM_NGN,
  MAX_RATE_PER_KM_NGN,
  PLATFORM_FEE_NGN,
  MIN_OFFER_DISCOUNT,
  MIN_FARE_NGN, MIN_OFFER_CUT_PERCENT,
  FARE_ROUNDING_INCREMENT,
  PLATFORM_FEE_RATE,
  LAGOS_STATE_FEE_NGN,
  SERVICE_FEE_NGN,
  BOOKING_FEE_NGN,
  COMMISSION_RATE,
  VAT_RATE,
  calculateSuggestedFare,
  priceReasonOf,
  areaFactorOf,
  AREA_FACTOR_MAX,
  resolveMaxOfferNgn, RECOMMENDED_CUT_PERCENT,
  validateRiderOffer,
  validateDriverOffer,
  calculateRideFees, splitPlatformTotal, driverShareNgn, driverRatePerKmNgn,
  CURRENT_PRICING_VERSION, currentPricingVersion, RIDE_BONUS_NGN, pricingVersionOf, WHATSAPP_FEE_NGN, MIN_OFFER_SHARE, MAX_COUNTER_SHARE, MARKET_RATE_PER_KM_NGN,
  fareFromRatePerKmNgn, fareFromTripFareNgn, tripFareNgn, offerLimitsNgn, rateLimitsPerKmNgn, shortRaiseFactor, longRaiseFactor, longCutShare, longDropShare,
  recommendedRatePerKmNgn, trafficFactorOn, demandFactorOn,
  getPricingSettings, setPricingSettings, normalizePricingSettings, DEFAULT_PRICING_SETTINGS, LIVE_PRICING_BASELINE, CEILING_ABOVE_NGN,
  marketFareNgn, modelRatePerKmNgn, isRushHour, demandFactorForRatio,
  dayPeriodOf, premiumAt, premiumFor, DAY_PERIODS, PERIOD_PREMIUM_MAX_NGN,
  lagosClock, curveDay, curveValueAt, fitLincFigures, lincFareNgn, lincFullPriceNgn, underOuterCap, lincPeriodLifts, lincSlotOf, LINC_SLOTS, LINC_PERIOD_MIN_PRICES, LINC_SAMPLES_SEEN, lincZoneOf, lincZoneLifts, lincZoneListFrom, lincZoneUsed, lincSampleZone, LINC_ZONES, LINC_SHORT_KM, LINC_ZONE_MIN_PRICES, isNightHour, NIGHT_START, rainFactorOf, marketHighFrom, MARKET_HIGH_MAX, MARKET_HIGH_MIN_PRICES, RAIN_START, RAIN_LIFT_MAX, COMBINED_LIFT_MAX, quietMarketFareNgn, seedHourCurve, hourFactorAt, surgeFactorOf, HOUR_CURVE_MIN, HOUR_CURVE_MAX, WEEKEND_HOUR_CURVE_MAX, hourCurveMax, SURGE_MAX_LIMIT, SURGE_MIN_LIMIT,
  indriveBandTripNgn, indriveBandOnlyLifts, indriveBandTableOf, indriveBandTableFrom, INDRIVE_BAND_LEVELS, INDRIVE_BAND_TABLES,
} from './pricing';
export { easterSunday, holidaysFor, holidayOn, upcomingHolidays } from './calendar';
export type { Holiday } from './calendar';
export { fitHourCurve, MIN_PRICES_FOR_AN_HOUR, MIN_PRICES_FOR_A_WEEKEND_HOUR, MIN_PRICES_FOR_A_WEEKEND_LIFT, MIN_PRICES_FOR_A_LIFT } from './hour-curve';
export type { CurveEvidence, CurveEvidenceKind, HourCurveFit } from './hour-curve';
export { getPricingMlModel, setPricingMlModel, scoreForest, rideChance, chooseFare, candidateFares, steadyDraw } from './pricing-ml';
export type { PricingMlModel, MlTrip, FareChoice } from './pricing-ml';
export type { SuggestedFare, PriceReason, RidePriceBreakdown, RideFeeBreakdown, PricingVersion, RateFactors, PricingSettings, IndriveBandLevel, PricingModel, MarketFormula, AreaFactors, DayPeriod, PremiumRange, TripPremium, HourCurve, DayKind, LincSample, Rain } from './pricing';
export {
  GoogleMapsRoutePlanner,
  planRouteWithTomTom,
  tomtomMinutesFactor,
  TOMTOM_MINUTES_FIX,
  planRouteWithOwnRouter,
  routeProvider,
  RoutePlanningError,
  estimateRideFareNgn,
} from './routing';
export type {
  PlannedRouteGeometry,
  PlannedRouteMetrics,
  RouteBounds,
  RouteWaypoint,
} from './routing';
export { formatTripId, parseTripId, TRIP_ID_PREFIX } from './trip-id';
export { readTripDetails, cleanTripNote, tripDetailsColumns, tripDetailsFromRow, tripDetailsBoxOn, tripDetailsFromRequest, tripDetailsForOffer, TRIP_PASSENGERS_MAX, TRIP_NOTE_MAX } from './trip-details';
export type { TripDetails } from './trip-details';

// Fuel tank size of common cars (litres), from makers' specs
export { VEHICLE_TANKS, vehicleTankLitres } from './vehicle-tanks';
export type { VehicleTankEntry } from './vehicle-tanks';
export { createVitalsSampler, VITALS_KEY, VITALS_KEEP_MS, type VitalsSample } from './vitals';
// Waiting time: free minutes after Arrived, then a fee per minute until the trip starts
export { CASH_OWED_LIMIT_NGN, cashRidesEnabled, cashOwedNgn, owesPastLimit } from './cash';
export { faceCheckMode, FACE_MATCH_MAX_DISTANCE, FACE_CHECK_SECONDS, FACE_CHECK_TRIES, FACE_CHECK_MAX_SUBMITS, FACE_TURN_MIN_DELTA, FACE_FRAMES_KEEP_DAYS, FACE_BLOCK_MINUTES, type FaceCheckMode } from './face-check';
// Bid again on an ended search, and cash no-shows (30 Nov 2026)
export { lateBidsEnabled, LATE_BID_FRESH_MS, LATE_BID_MOVED_KM, CASH_NO_SHOW_LIMIT, NO_SHOW_NEAR_KM } from './late-bids';
export { waitingPriceOn, waitingCharge, waitingTerms, waitingDealTerms, isWaitingRate, WAITING_RATES_NGN, WAITING_MAX_OFFERS, WAITING_FREE_MINUTES, WAITING_NGN_PER_MINUTE, type WaitingCharge, type WaitingTerms } from './waiting';
export { LAGOS_CNG_STATIONS, nearestCngStations, straightKm, type CngStation, type NearbyCngStation } from './cng-stations';
export { SAFETY_TIPS, safetyTipsFor, TRIP_RECORDED_LINE, type SafetyMoment } from './safety-tips';
export { SAFETY_GROUPS, STAGE_TIP, safetyCard, safetyCardLine, safetyCardsFor, safetyStageFor, type SafetyCard, type SafetyStage, type SafetyTone, type SafetyTrip } from './safety-cards';
export { GROUP_RIDE_LIVE, groupRideLiveMode, groupRidesOpen, groupSeatFloorNgn, groupSeatPriceNgn, type GroupRideLiveMode } from './group-ride-live';
