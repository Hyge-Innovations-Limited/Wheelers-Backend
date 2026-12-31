// Singleton client — import this if you ever need raw Prisma access
export { stripControlChars, cleanFreeText } from './clean-text';
export { prisma, buildDatasourceUrl, CONNECTION_LIFETIME_SECONDS } from './prisma';

// Scoped clients — import only the one your service owns
export { userClient }           from './clients/user.client';
export { driverClient }         from './clients/driver.client';
export { pinnedPosition }       from './clients/driver-test-pin';
export { driverPresence, PRESENCE_FRESH_MS, DB_FLUSH_SECONDS } from './clients/driver-presence';
export type { RedisSend, PresenceRecord, NearbyDriver } from './clients/driver-presence';
export { rideClient, SEARCH_TIMED_OUT_REASON, PRICE_CHANGEABLE_STATUSES } from './clients/rider.client';
export { driverLocationClient, shouldRecordPoint } from './clients/driver-location.client';
export { driverShiftClient, SHIFT_STALE_AFTER_MS } from './clients/driver-shift.client';
export type { ShiftEndReason } from './clients/driver-shift.client';
export type { LocationSource, MapDriverRow, ActiveRide } from './clients/driver-location.client';
export { driverBidClient }      from './clients/driver-bid.client';
export { riderNoShowClient }    from './clients/rider-no-show.client';
export { scheduledRideClient }  from './clients/scheduled-ride.client';
export { outboxClient }         from './clients/outbox.client';
export { healthClient }         from './clients/health.client';
export { onPrismaQuery, onPrismaExecution } from './query-timing';
export type { QueryListener }   from './query-timing';
export { walletClient }         from './clients/wallet.client';
export type { CashRideFeesResult } from './clients/wallet.client';
export { studioCaptureClient } from './clients/studio-capture.client';
export { takeFromBalance }      from './clients/wallet-balance';
export { withdrawalClient, payoutAmountOf } from './clients/withdrawal.client';
export { virtualAccountClient, ACTIVE_PAYMENT_PROVIDER } from './clients/virtual-account.client';
export { PLATFORM_USER_ID, ensurePlatformWalletId } from './clients/platform-wallet';
export { walletSecurityClient } from './clients/wallet-security.client';
export { groupRideClient }      from './clients/group-ride.client';
export { complianceClient }     from './clients/compliance.client';
export { referralClient, REFERRAL_RULES, REFERRAL_REWARD_NGN,
  REFERRAL_TERMS_URLS, DRIVER_MONTHLY_REFERRAL_LIMIT, lagosMonthKey, phoneHashOf } from './clients/referral.client';
export type { GrantedReferralReward, ReferralRewardKindName } from './clients/referral.client';
export { campaignCodeClient } from './clients/campaign-code.client';
export type { CampaignCodeCount } from './clients/campaign-code.client';
export { creditBalanceOf, RIDE_CREDIT_DAYS } from './clients/referral-credit';
export { adminReferralsClient, REFERRAL_STATUSES } from './clients/admin-referrals.client';
export type { ReferralFilters, ReferralStatusName } from './clients/admin-referrals.client';
export { chatClient }           from './clients/chat.client';
export type { ChatMessageKind } from './clients/chat.client';
export { tripCallClient }       from './clients/trip-call.client';
export { tripCodeClient }       from './clients/trip-code.client';
export { waitingClient, waitingReference } from './clients/waiting.client';
export { feedClient, FEED_REPORTS_TO_HIDE, type FeedFilter, type FeedCursor, type FeedPostRow } from './clients/feed.client';
export { tripRecordingClient, TRIP_RECORDING_KEEP_DAYS } from './clients/trip-recording.client';
export { adminChatClient } from './clients/admin-chat.client';
export type { ChatItem, ChatWho, ChatSource } from './clients/admin-chat.client';
export { escrowClient, escrowTripKey, ESCROW_OPEN, type EscrowTripRow } from './clients/escrow.client';
export { stellarClient }        from './clients/stellar.client';
export { stellarMainnetClient, type StellarMoveKind, type StellarMoveStatus } from './clients/stellar-mainnet.client';
export { tripActivityClient }   from './clients/trip-activity.client';
export type { TripActivity }     from './clients/trip-activity.client';
export type { StellarTransferKind, StellarTransferStatus } from './clients/stellar.client';
export type { TripCallStatus } from './clients/trip-call.client';
export { riderKycClient }       from './clients/rider-kyc.client';
export { adminClient }          from './clients/admin.client';
export { blogClient, type BlogDraft, type BlogListName } from './clients/blog.client';
export { eventListingClient, type EventFacts, type EventStatus } from './clients/event-listing.client';
export { adminActivityClient }  from './clients/admin-activity.client';
export { pricingClient }        from './clients/pricing.client';
export type { WeatherReadingInput } from './clients/pricing.client';
export { driverPaperClient }    from './clients/driver-paper.client';
export type { AccountName }      from './clients/driver-paper.client';
export { vehicleChangeClient }  from './clients/vehicle-change.client';
export type { VehicleChangePaper, NewVehicleChange } from './clients/vehicle-change.client';
export { driverCheckClient }    from './clients/driver-check.client';
export { ridePageEventClient }  from './clients/ride-page-event.client';
export { excelInsightsClient }  from './clients/excel-insights.client';
export type { InsightFilters } from './clients/excel-insights.client';
export type { RidePageEventInput } from './clients/ride-page-event.client';
export type { DriverCheckInput } from './clients/driver-check.client';
export { supportClient }        from './clients/support.client';
export type { PricingQuoteInput } from './clients/pricing.client';
export type { AdminActivityInput } from './clients/admin-activity.client';
export { analyticsClient }      from './clients/analytics.client';
export { activityClient }       from './clients/activity.client';
export { memoryClient }         from './clients/memory.client';
export type { MemoryFactInput, MemoryRole } from './clients/memory.client';
export { adminMetricsClient }   from './clients/admin-metrics.client';
/** When a person who signed up to drive first signed in on the rider side (SQL over a User row `u`). */
export { WENT_TO_RIDE_AT }      from './clients/admin-metrics.client';
export { adminAnalyticsClient, hasRideFilters, shiftsComparable, isDay, lagosToday, periodDays, previousPeriod, RIDE_CHANNELS, CHANNEL_LABELS, FEE_KIND_LABELS } from './clients/admin-analytics.client';
export type { AnalyticsFilters, Bucket, BreakdownBy, Kpis, Snapshot, SummaryResponse, SeriesPoint, BreakdownRow, Page, TableQuery, TripStatusFilter, TripRow, DriverRow, RiderRow, FeeTotals, FeePoint, FeesSummary, FeeKind, FeeLedgerRow, DepositRow, WithdrawalRow, ReconcileCheck, RideChannelName, HourPoint, WeekdayPoint, HoursResponse } from './clients/admin-analytics.client';
export { interstateClient, InterstateError, refundFractionFor } from './clients/interstate.client';
export type { BookingMode, QuoteResult } from './clients/interstate.client';
export {
  minimumOfferNgn,
  isBidBelowFare,
  vehiclePriceNgn,
  seatPriceNgn,
  priceForBooking,
  vehicleClass,
  VEHICLE_CLASSES,
  RATE_PER_KM_NGN,
} from './clients/interstate-pricing';
export type { InterstateVehicleType, VehicleClass } from './clients/interstate-pricing';
export { safetyAlertClient, LIVE_ALERT_STATUSES } from './clients/safety-alert.client';
export type {
  SafetyAlertRole,
  SafetyAlertKind,
  SafetyAlertStatus,
  SafetyAlertWithPeople,
} from './clients/safety-alert.client';
export type { AdminUserListRow, AdminDriverPapers } from './clients/admin-metrics.client';
export type { ActivityEventInput } from './clients/activity.client';

// Re-export Prisma types so services don't need to install @prisma/client directly
export type {
  User,
  Driver,
  Ride,
  RideStop,
  ScheduledRide,
  Wallet,
  VirtualAccount,
  RideHold,
  Transaction,
  GpsLog,
  Dispute,
  Feedback,
  UserConsent,
  Notification,
  NotificationDevice,
  WalletReservation,
  WithdrawalRequest,
  GroupRideMatchRequest,
  GroupRideFaceVerification,
  ReferralCode,
  Referral,
  ReferralCashback,
  ReferralCashbackUsage,
  ReferralCashbackUnlock,
  ChatMessage,
  RiderKycAttempt,
  Prisma,
} from '@prisma/client';

export {
  UserRole,
  KycStatus,
  DriverStatus,
  RideStatus,
  CancelStage,
  TransactionDirection,
  TransactionType,
  DisputeStatus,
  DisputeResolution,
  ConsentType,
  NotificationCategory,
  WalletReservationKind,
  WalletReservationStatus,
  WithdrawalRequestStatus,
  GroupRideMatchRequestStatus,
  GroupRideFaceVerificationStatus,
  GroupRideGenderPreference,
  RideHoldStatus,
  RideStopStatus,
  RideStopType,
  ScheduledRideStatus,
  ScheduledRidePaymentMethod,
  ReferralStatus,
  ReferralCashbackType,
  ReferralCashbackStatus,
  ReferralCashbackUsageStatus,
  ChatSenderRole,
  RidePaymentMethod,
  RiderKycStatus,
} from '@prisma/client';
export { userDeviceClient, deviceKey, type DeviceReport } from './clients/user-device.client';
export { groupTripClient, NOT_GROUP_TRIP, type SeatToBook, type BookSeatsResult } from './clients/group-trip.client';
export { mailBulkClient } from './clients/mail-bulk.client';
export type { MailPeopleFilter, MailPerson } from './clients/mail-bulk.client';
export { campaignClient, GEN_Z_FEST_CAMPAIGN, ONLINE_QUEST_CAMPAIGN, CROSSOVER_NIGHT_CAMPAIGN, CAMPAIGN_PRESETS, reminderSlot, normalizeNgPhone, defaultCampaignWindow } from './clients/campaign.client';
export type { CampaignStatusName, CampaignChannelStatusName, CampaignAudience, CampaignInput, CampaignRewardKind } from './clients/campaign.client';
export { computeQuestProgress, campaignDays, lagosDayKey, lagosDayStart, lagosDayEnd, mergeIntervals, dailyOnlineSeconds } from './clients/campaign-progress';
export type { ShiftInterval, QuestDayProgress, QuestProgress } from './clients/campaign-progress';
