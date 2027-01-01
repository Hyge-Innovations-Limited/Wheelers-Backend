import { formInMessage, noteFormSent, sendFormLink, sweepFormChecks } from "./whatsapp/form-fallback";
import { handleDeviceRoute } from "./http/device.route";
import { consumerLag } from "@wheleers/kafka-client";
import { setLocationSink } from "./health/location-meter";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { readFile } from "node:fs/promises";
import { join, extname, resolve } from "node:path";
import {
  buildTopicList,
  createConsumer,
  createProducer,
  ensureTopics,
  onShutdown,
  registerShutdownHandlers,
  TOPIC_PRESETS,
} from "@wheleers/kafka-client";
import {
  GoogleMapsRoutePlanner,
  loadWorkspaceEnv,
  startAlerts,
  validateGatewayEnv,
  validateSharedEnv,
} from "@wheleers/config";
import { TOPICS } from "@wheleers/kafka-schemas";
import { Queue } from "bullmq";
import IORedis from "ioredis";

import {
  handleUsernamePasswordSigninRoute,
  handleUsernamePasswordSignupRoute,
} from "./http/auth.route";
import {
  handleAppleAuthRoute,
  handleGoogleAuthRoute,
} from "./http/social-auth.route";
import {
  handleLogoutRoute,
  handleRefreshRoute,
  handleSessionCheckRoute,
  handlePrivacyConsentRoute,
  handleDeleteAccountRoute,
} from "./http/account.route";
import {
  handleForgotPasswordRoute,
  handleVerifyResetCodeRoute,
  handleResetPasswordRoute,
} from "./http/password-reset.route";
import {
  handleGetCurrentProfileRoute,
  handleUpdateCurrentProfileRoute,
} from "./http/profile.route";
import {
  handleListNotificationsRoute,
  handleMarkNotificationsReadRoute,
  handleRegisterPushTokenRoute,
} from "./http/notification.route";
import {
  handleCancelScheduledRideRoute,
  handleCreateScheduledRideRoute,
  handleListScheduledRidesRoute,
  handleRideEstimateRoute,
  handleRiderRideHistoryRoute,
  handleGetRideRoute,
  handleActiveRideRoute,
  handleWaitingDealRoute,
  handleGroupAnswerRoute,
  handleGroupCounterRoute,
} from "./http/ride.route";
import {
  handleGetDriverStatsRoute,
  handleGetDriverEarningsRoute,
  handleGetDriverRideHistoryRoute,
  handleGetDriverActiveRideRoute,
  handleGetDriverBookedRidesRoute,
  handlePostDriverLocationRoute,
  handleDriverStandbyRoute,
  handlePostDriverStandbyLocationRoute,
  handleGetDriverBidsRoute,
  handleGetScheduledRequestsRoute,
  handlePostOfflineRequestsRoute,
  handleDriverAutoOnlineRoute,
  handlePostDriverOnlineRoute,
  handlePostDriverOfflineRoute,
  handlePostDriverReadinessRoute,
} from "./http/driver.route";
import {
  handleDriverKycPhotoRoute,
  handleDriverKycSubmitRoute,
  handleDriverKycResubmitRoute,
  handleDriverKycStatusRoute,
} from "./http/driver-kyc.route";
import { handleDriverPapersRoute, lagosToday } from "./http/driver-papers.route";
import { handleAdminDriverPapersRoute } from "./http/admin-driver-papers.route";
import { handleAdminVehicleChangeRoute, handleDriverVehicleChangeRoute } from "./http/driver-vehicle-change.route";
import { handleFeedRoute } from "./http/feed.route";
import { handleAdminFeedRoute } from "./http/admin-feed.route";
import { handleAdminBlogRoute } from "./http/admin-blog.route";
import { handleAdminMailRoute } from "./http/admin-mail.route";
import { startMailBulkJob } from "./mail/bulk";
import { JmapMailbox, mailBoxes } from "./mail/jmap";
import { OwnSender } from "./mail/own-send";
import { handleMailTrackRoute } from "./http/mail-track.route";
import { handleBlogRoute } from "./http/blog.route";
import { handleEventsRoute } from "./http/events.route";
import { handlePlacesRoute } from "./http/places.route";
import { useGoogleCounter } from "./places/google-search";
import { notifyAdminsLater, useAdminPushRedis } from "./admin/push";
import { createBlogImageStore } from "./blog/blog-images";
import { createBlogVideoStore } from "./blog/blog-videos";
import { handleAdminDriverChecksRoute } from "./http/admin-driver-checks.route";
import { premblyConfigFromEnv } from "./verification/prembly";
import { handleDriverPhoneRoute } from "./http/driver-phone.route";
import { handleSupportChatRoute } from "./http/support-chat.route";
import { startPaperReminderJob } from "./drivers/paper-notify";
import { startLifecycleJob } from "./lifecycle/job";
import { startAutoOnlineJob } from "./drivers/auto-online-job";
import { handleDriverCampaignRoute } from "./http/driver-campaign.route";
import { handleAdminCampaignRoute } from "./http/admin-campaign.route";
import { startCampaignJob } from "./campaign/job";
import { ridePageCsp } from "./http/ride-page-csp";
import { eventsPageCsp } from "./events/page-csp";
import { createDriverPhotoResolver, setDriverPhotoResolver } from "./drivers/driver-photo";
import {
  handleAdminListDriversRoute,
  handleAdminGetDriverRoute,
  handleAdminApproveDriverRoute,
  handleAdminRejectDriverRoute,
  handleAdminFieldReviewRoute,
} from "./http/admin.route";
import {
  handleAdminLoginRoute,
  handleCreateAdminRoute,
  supportDeskRefuses,
  adminAccessRefuses,
  adminSessionRefuses,
  extractAdminId,
} from "./http/admin-auth.route";
import { handleAdminAuthenticatorRoute } from "./http/admin-authenticator.route";
import { handleAdminPushRoute } from "./http/admin-push.route";
import { authenticatorReady } from "./admin/authenticator";
import {
  handleAdminPlatformStatsRoute,
  handleAdminDriverAnalyticsRoute,
  handleAdminRiderAnalyticsRoute,
  handleAdminRecentRidesRoute,
  handleAdminUserActivityRoute,
  handleAdminActivityFeedRoute,
  handleAdminAppActivityRoute,
} from "./http/admin-analytics.route";
import {
  handleCancelGroupRideMatchRequestRoute,
  handleCompleteGroupRideFaceUploadRoute,
  handleGroupRideFaceCheckRoute,
  handleGroupLiveSelfieRoute,
  takeGroupSelfie,
  handleCreateGroupRideFaceUploadUrlRoute,
  handleCreateGroupRideMatchRequestRoute,
  handleGetGroupRideMatchRequestRoute,
  handleListGroupRideMatchRequestsRoute,
} from "./http/group-ride.route";
import { handlePaystackWebhookRoute } from "./http/paystack.route";
import { handleWalletPageRoute } from "./http/wallet-page.route";
import { handleWalletSecurityRoute } from "./http/wallet-security.route";
import { attachRequestLog } from "./http/request-log";
import { recordRequestOutcome } from "./analytics/user-outcomes";
import { buildRidePageState, handleRidePageRoute, type RidePageRouteDeps } from "./http/ride-page.route";
import { handleNinPromptRoute, handleRiderNinRoute } from "./http/rider-nin.route";
import { handleDriverFaceCheckRoute } from "./http/driver-face-check.route";
import { sweepFaceChecks, type FaceCheckDeps } from "./face/face-check";
import { startWalletLive } from "./wallet/live";
import { pullBidsOfOwingDriver } from "./rides/cash-owed";
import { withdrawDriverFromMarket } from "./websocket/driver-offline-grace";
import { setRidePageStateBuilder } from "./rides/ride-page-live";
import { ADMIN_LOCKED_BODY, adminAreaLocked, handleAdminAreaLockRoute, isLockedAdminPath } from "./admin/area-lock";
import { createTripChatService } from "./trip-chat/service";
import { handleTripChatPageRoute } from "./trip-chat/page.route";
import { handleAdminTripRoute } from "./http/admin-trip.route";
import { handleAdminGeoChecksRoute } from "./http/admin-geo-checks.route";
import { stellarConfigFromEnv } from "./stellar/config";
import { onPrismaExecution, onPrismaQuery } from "@wheleers/db";
import { addDbTime, countsForApiHealth, currentTiming, routeKey, runWithTiming } from "./health/request-timing";
import { createStatsRecorder } from "./health/stats";
import { startHealthJobs } from "./health/jobs";
import { handlePublicStatusRoute } from "./http/public-status.route";
import { configureMapsCache } from "./maps/shared-cache";
import { CachedRoutePlanner } from "./maps/cached-route-planner";
import { handleAdminHealthRoute, handleAdminHealthSqlRoute } from "./http/admin-health.route";
import { handleAdminTeamRoute } from "./http/admin-team.route";
import { startBusynessJob } from "./pricing/busyness";
import { startSurgeJob } from "./pricing/surge";
import { handleAdminDeskRoute } from "./http/admin-desk.route";
import { startHourCurveJob } from "./pricing/hour-curve-job";
import { startEventsJob } from "./events/worker";
import { startWeatherJob } from "./pricing/weather";
import { recordAdminRequest } from "./admin/activity";
import { createHorizonNetwork } from "./stellar/network";
import { createStellarService, startStellarJob } from "./stellar/service";
import { startHoldSweeper } from "./payments/hold-sweeper";
import { createRateProvider } from "./stellar/rates";
import { buildEscrow, startEscrowJob } from "./stellar/escrow/service";
import { handleStellarRoute } from "./stellar/routes";
import { mainnetConfigFromEnv } from "./stellar-mainnet/config";
import { createMainnetHorizon } from "./stellar-mainnet/network";
import { createMainnetPrices } from "./stellar-mainnet/prices";
import { createApprovals } from "./stellar-mainnet/approvals";
import { createMainnetWallet, startMainnetJob } from "./stellar-mainnet/service";
import { handleMainnetRoute } from "./stellar-mainnet/routes";
import { createFx } from "./own-wallet/fx";
import { setDriverSms } from "./sms/driver-sms";
import { ownWalletConfigFromEnv } from "./own-wallet/config";
import { createCryptoKyc } from "./crypto-kyc/service";
import { checkRiderNinLive } from "./verification/rider-nin";
import { cryptoKycConfigFromEnv } from "./crypto-kyc/config";
import { createKycNotify } from "./crypto-kyc/notify";
import { handleCryptoKycRoute } from "./crypto-kyc/routes";
import { createLinq } from "./linq/service";
import { handleLinqRoute } from "./linq/routes";
import { arrivalTeller, createBalanceReader } from "./own-wallet/arrivals";
import { chainClients } from "./own-wallet/chains";
import { swapClients } from "./own-wallet/swaps";
import { createCoinPrices } from "./own-wallet/prices";
import { createOwnWallet } from "./own-wallet/service";
import { handleOwnWalletRoute } from "./own-wallet/routes";
import { setMainnetWallet } from "./stellar-mainnet/registry";
import { createTripWhatsapp, tripPageUrl } from "./trip-chat/whatsapp";
import { createLlm, describeLlm } from "./LLM/llm";
import {
  handleLiveDriversRoute,
  handleLiveDriverDetailRoute,
  handleLiveDriverTrailRoute,
  handleLiveDispatchRoute,
  handleLiveNudgeRoute,
  handleLiveContactRoute,
  startLocationHistoryCleanup,
} from "./http/live-map.route";
import { sendMetaWhatsappMessage, setBidsOnChain } from "./whatsapp-flows/whatsapp-notifier";
import { isRidePageOpen, lookupPhoneByUserId, lookupUserIdByPhone } from "./whatsapp-flows/bid-state";
import { ridePageUrl } from "./whatsapp/trip";
import { handleLateBidsRoute } from "./http/late-bids.route";
import { sendFreshRideLink } from "./whatsapp/form-fallback";
import { sendWaitingAgreed } from "./whatsapp/waiting-deal-chat";
import {
  handleCreateWalletWithdrawalRoute,
  handleGetWalletWithdrawalRoute,
  handleListWithdrawalBankNetworksRoute,
  handleListWalletWithdrawalsRoute,
  handleProvisionVirtualAccountRoute,
  handleVerifyWithdrawalBankAccountRoute,
  handleWalletOverviewRoute,
  handleWalletTransactionsRoute,
  handleWalletDepositInfoRoute,
  handleWalletDepositPreviewRoute,
} from "./http/wallet.route";
import { PaymentsClient } from "@wheleers/payments";
import {
  handleListInterstateRoutesRoute,
  handleInterstateCitiesRoute,
  handleInterstateQuoteRoute,
  handleInterstateDeparturesRoute,
  handleCreateInterstateBookingRoute,
  handleCreateInterstateCharterRoute,
  handleListInterstateBookingsRoute,
  handleGetInterstateBookingRoute,
  handleCancelInterstateBookingRoute,
  handleListClaimableDeparturesRoute,
  handleListDriverDeparturesRoute,
  handleClaimDepartureRoute,
  handleStartDepartureRoute,
  handleCompleteDepartureRoute,
  handleDepartureManifestRoute,
  handleInterstateVehiclesRoute,
  handleCreateTravelRequestRoute,
  handleListInterstateOffersRoute,
  handleAcceptInterstateOfferRoute,
  handleDeclineInterstateOfferRoute,
} from "./http/interstate.route";
import {
  handleRaiseSafetyAlertRoute,
  handleActiveSafetyAlertRoute,
  handleListSafetyAlertsRoute,
  handleCancelSafetyAlertRoute,
} from "./http/safety.route";
import {
  handleAdminListUsersRoute,
  handleAdminGetUserRoute,
  handleAdminWithdrawalFreezeRoute,
  handleAdminSignOutUserRoute,
  handleAdminOverviewRoute,
  handleAdminServiceUsageRoute,
  handleAdminTimeseriesRoute,
  handleAdminCancellationsRoute,
  handleAdminGroupRideMetricsRoute,
  handleAdminListRidesRoute,
  handleAdminListAlertsRoute,
  handleAdminAlertCountRoute,
  handleAdminAcknowledgeAlertRoute,
  handleAdminResolveAlertRoute,
} from "./http/admin-metrics.route";
import {
  handleSendPhoneOtpRoute,
  handleVerifyPhoneOtpRoute,
} from "./http/phone.route";
import {
  handlePhoneLoginSendOtpRoute,
  handlePhoneLoginVerifyOtpRoute,
} from "./http/phone-login.route";
import { getSafePathForLog } from "./http/log-path";
import { handleMetaWhatsappWebhookRoute, handleMetaWhatsappVerify, createRidePageChatNotifier, sayRidePageEventInChat, createWhatsappDepositFinisher, createQuickActionsChatHooks } from "./http/whatsapp.route";
import {
  handleApplyReferralCodeRoute,
  handleGetReferralSummaryRoute,
  handleListReferralCashbackRoute,
  handleReferralCreditHistoryRoute,
  handleReferralCreditUsedRoute,
  handleListReferralReferralsRoute,
  handleReferralLinkRoute,
  handleSetReferralCodeRoute,
} from "./http/referral.route";
import {
  handleGetKycStatusRoute,
  handleVerifyKycRoute,
} from "./http/kyc.route";
import { handleGetRideChatMessagesRoute } from "./http/chat.route";
import { applyCorsHeaders, sendJson } from "./http/utils";
import { driverPresence, mailBulkClient, pricingClient, prisma, userClient } from "@wheleers/db";
import { createLeaderLock } from "./cluster/leader";
import { handleAdminInsightsRoute } from "./http/admin-insights.route";
import { handleAdminDataRoute } from "./http/admin-data.route";
import { handleAdminReferralsRoute } from "./http/admin-referrals.route";
import { handleAdminSecurityRoute } from "./http/admin-security.route";
import { dropBidFromWhatsappRide, startGatewayKafkaConsumer } from "./kafka/consumer";
import { startGroupRideWaitNudgeSweep } from "./group-ride/wait-nudge";
// WhatsApp Flows (meta-flows branch): tappable booking forms riding on the
// same guarded handlers as the chat bot. main keeps these unmounted.
import { handleWhatsappFlowEndpoint } from "./whatsapp-flows/flow-endpoint";
import { meterOutboundCalls } from "./usage/service-usage";
import { recordOutboundWhatsapp } from "./whatsapp/transcript";
import { handleRideSearchFlowEndpoint } from "./whatsapp-flows/ride-search-flow-endpoint";
import { RedisClient } from "./redis/client";
import { startLearnedNames } from "./auth/learned-names";
import { asRawProducer, startOutboxPublisher } from "./outbox/outbox-publisher";
import { GatewayPublisher } from "./websocket/publisher";
import { SocketRegistry } from "./websocket/registry";
import { setPayingStatusEnabled } from "./rides/paying-status";
import { setStopFixedPriceEnabled } from "./rides/trip-route-quote";
import { createGatewayWebSocketServer } from "./websocket/server";
import { GroupRideFaceStorage } from "./storage/group-ride-face-storage";
import { RiderKycFaceStorage } from "./storage/rider-kyc-face-storage";
import { DriverKycStorage } from "./storage/driver-kyc-storage";
import { TripRecordingStorage } from "./storage/trip-recording-storage";
import { handleTripRecordingRoute, sweepTripRecordings } from "./http/trip-recording.route";
import { handleAdminChatRoute } from "./http/admin-chat.route";
import { startReferralJobs } from "./referrals/jobs";
import { configureReferralNotices } from "./referrals/rewards";
import { handleInviteMatchRoute, handleReferralJoinRoute } from "./referrals/join-page";
import { clientIp } from "./utils/client-ip";
import { handlePasskeyRoute } from "./http/passkey.route";

const SCHEDULED_RIDE_QUEUE = "wheleers-scheduled-rides";

function parseAllowedOrigins(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  );
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function sendMethodNotAllowed(res: ServerResponse): void {
  sendJson(res, 405, { error: "Method not allowed" });
}

const WIDGET_DIR = join(__dirname, "..", "widget");
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  // The bidding page wears the mobile app's typeface, served from here.
  ".ttf": "font/ttf",
  // Bank logos on the Withdraw page (widget/shared/banks/<code>.png).
  ".png": "image/png",
};

// The live-trip map draws its pictures from a tile server; that host — and only
// that host — may be loaded as images. Derived from the same MAP_TILE_URL the
// page is told to use, so changing map provider is one setting, not two.
const MAP_TILE_ORIGIN = (() => {
  const template = (process.env.MAP_TILE_URL ?? "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png").trim();
  try {
    const url = new URL(template.replace("{s}", "a").replace(/\{[^}]+\}/g, "0"));
    return `${url.protocol}//${template.includes("{s}") ? url.host.replace(/^a\./, "*.") : url.host}`;
  } catch {
    return "https://*.tile.openstreetmap.org";
  }
})();
// The Trip chat page keeps a socket to us. 'self' covers wss:// to our own
// host in current browsers; older WebViews want it spelled out.
const WIDGET_SOCKET_ORIGIN = (() => {
  try {
    const base = new URL((process.env.APP_BASE_URL ?? "https://app.wheelersng.com").trim());
    return `${base.protocol === "http:" ? "ws:" : "wss:"}//${base.host}`;
  } catch {
    return "wss://app.wheelersng.com";
  }
})();
const WIDGET_CSP =
  // Nothing is loaded from anywhere but us and the map tiles: the pages use the
  // system font stack, so Google Fonts is no longer allowed either.
  `default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: ${MAP_TILE_ORIGIN}; connect-src 'self' ${WIDGET_SOCKET_ORIGIN}; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

// The events page shows each organiser's poster from the organiser's own address: there, an image may be any https one.
const EVENTS_PAGE_CSP = eventsPageCsp(WIDGET_CSP);

// The ride page draws its maps with Google Maps (as the app does): Google's own
// list of hosts for its script, tiles and data. Its <style> tags need inline styles.

async function serveWidgetFile(pathname: string, res: ServerResponse): Promise<void> {
  // Only allow known extensions to prevent path traversal / serving unexpected files
  const ext = extname(pathname);
  const contentType = MIME_TYPES[ext];
  if (!contentType) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  // Strip leading /widget/ and resolve against widget dir
  const relative = pathname.replace(/^\/widget\//, "");
  if (relative.includes("..") || relative.includes("\0")) {
    sendJson(res, 400, { error: "Invalid path" });
    return;
  }

  const filePath = resolve(WIDGET_DIR, relative);
  // Canonical path must stay inside WIDGET_DIR
  if (!filePath.startsWith(resolve(WIDGET_DIR) + "/")) {
    sendJson(res, 400, { error: "Invalid path" });
    return;
  }

  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      // These pages handle money: never framed by another site, never leak
      // their address (the link token rides in the #fragment, which is not
      // sent anyway), and only ever load their own scripts.
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      // The ride page's map is Google's, and its key is locked to our address:
      // that page sends its origin (the link token is in the #fragment, never sent).
      "Referrer-Policy": relative.startsWith("ride/") ? "origin" : "no-referrer",
      "Content-Security-Policy": relative.startsWith("ride/") ? ridePageCsp(process.env.R2_ACCOUNT_ID) : relative.startsWith("events/") ? EVENTS_PAGE_CSP : WIDGET_CSP,
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

function getHeaderValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name.toLowerCase()];
  return typeof value === "string" ? value : null;
}



async function bootstrap(): Promise<void> {
  loadWorkspaceEnv();
  startAlerts();

  process.env["NODE_ENV"] ??= "development";
  process.env["KAFKA_CLIENT_ID"] ??= "api-gateway";
  process.env["KAFKA_BROKERS"] ??= "localhost:29092";
  process.env["DATABASE_URL"] ??=
    "postgresql://postgres:postgres@localhost:5432/wheelers";
  process.env["REDIS_URL"] ??= "redis://localhost:6379";

  const sharedEnv = validateSharedEnv();
  const gatewayEnv = validateGatewayEnv();

  // BullMQ dispatcher queue.
  // Gateway only enqueues scheduled rides.
  // Ride-service owns the worker that dispatches them.
  const dispatcherRedis = new IORedis(sharedEnv.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });

  const dispatcherQueue = new Queue(SCHEDULED_RIDE_QUEUE, {
    connection: dispatcherRedis,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5_000,
      },
      removeOnComplete: {
        count: 200,
      },
      removeOnFail: {
        count: 500,
      },
    },
  });

  const leadTimeMs = gatewayEnv.SCHEDULED_RIDE_DISPATCH_LEAD_TIME_S * 1_000;

  registerShutdownHandlers("api-gateway");

  await ensureTopics(
    buildTopicList([
      [TOPICS.USER_EVENTS, TOPIC_PRESETS.STANDARD],
      [TOPICS.DRIVER_EVENTS, TOPIC_PRESETS.STANDARD],
      [TOPICS.RIDE_EVENTS, TOPIC_PRESETS.STANDARD],
      [TOPICS.PAYMENT_EVENTS, TOPIC_PRESETS.STANDARD],
      [TOPICS.WALLET_EVENTS, TOPIC_PRESETS.STANDARD],
      [TOPICS.NOTIFICATION_EVENTS, TOPIC_PRESETS.LOW_VOLUME],
      [TOPICS.COMPLIANCE_EVENTS, TOPIC_PRESETS.LOW_VOLUME],
      [TOPICS.CRYPTO_WALLET_EVENTS, TOPIC_PRESETS.LOW_VOLUME],
      [TOPICS.GPS_STREAM, TOPIC_PRESETS.GPS],
      [TOPICS.GPS_PROCESSED, TOPIC_PRESETS.GPS],
    ]),
  );

  const producer = await createProducer({
    serviceId: sharedEnv.KAFKA_CLIENT_ID,
  });

  const consumer = await createConsumer({
    groupId: sharedEnv.KAFKA_CLIENT_ID,
  });

  // A set but unusable ADMIN_TOTP_KEY: admins with the app on cannot sign in (their codes cannot be read). Say so at boot.
  if ((process.env.ADMIN_TOTP_KEY ?? "").trim() && !authenticatorReady()) {
    console.error("[admin] ADMIN_TOTP_KEY is set but is not 32 bytes (64 hex or base64): the authenticator app is off; admins who use it cannot sign in.");
  }

  const redisCommandClient = new RedisClient(sharedEnv.REDIS_URL);
  const redisSubscriberClient = new RedisClient(sharedEnv.REDIS_URL);

  await redisCommandClient.connect();
  // Names learned from our own riders and drivers, every hour; email-made names fixed once a night.
  startLearnedNames(redisCommandClient);
  // Driver heartbeats and "who is near this pickup" live in Redis (see driver-presence).
  driverPresence.configure((...args) => redisCommandClient.send(...args));
  // Google's place calls (the last search asked, GOOGLE_PLACES_FALLBACK) counted once a day across every process.
  useGoogleCounter((...args) => redisCommandClient.send(...args), () => redisCommandClient.isConnected);
  useAdminPushRedis((...args) => redisCommandClient.send(...args));
  // Every outbound call to Google, Gemini, Groq, Paystack, Meta… is counted for /admin/usage/services.
  // Every outgoing call is counted; every WhatsApp message the bot sends is also written to the rider's transcript.
  meterOutboundCalls(redisCommandClient, {
    onWhatsappSent: (body) => {
      void recordOutboundWhatsapp(body);
      // A form (Flow) went out: noted, so a link follows if it is never opened (whatsapp/form-fallback.ts).
      const form = formInMessage(body, gatewayEnv.JWT_SECRET);
      if (form) void noteFormSent(redisCommandClient, form).catch(() => undefined);
    },
  });
  // Unopened forms (WhatsApp Desktop, a second device): the link, every 10 s, each check claimed by one process.
  setInterval(() => {
    void sweepFormChecks(redisCommandClient, (userId, phone) => sendFormLink({
      metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
      metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
      appBaseUrl: gatewayEnv.APP_BASE_URL,
      jwtSecret: gatewayEnv.JWT_SECRET,
    }, userId, phone)).catch(() => undefined);
  }, 10_000).unref();
  await redisSubscriberClient.connect();

  const publisher = new GatewayPublisher(producer);

  const paymentsClient = new PaymentsClient({
    secretKey: gatewayEnv.PAYSTACK_SECRET_KEY,
    baseUrl: gatewayEnv.PAYSTACK_BASE_URL,
    dvaBank: gatewayEnv.PAYSTACK_DVA_BANK,
    emailDomain: gatewayEnv.PAYSTACK_CUSTOMER_EMAIL_DOMAIN,
  });
  // "Your PIN was changed" goes to the rider's WhatsApp, whichever surface did it.
  const notifyUserOnWhatsapp =
    gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
      ? (phone: string, message: string) =>
          sendMetaWhatsappMessage(
            { metaAccessToken: gatewayEnv.META_ACCESS_TOKEN!, metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID! },
            phone,
            message,
          )
      : undefined;

  console.log("[api-gateway] payments: Paystack", {
    mode: paymentsClient.isTestMode ? "TEST" : "LIVE",
  });
  // Who answers the bot's questions — so "why is the bot slow/dumb today?" is
  // one glance at the boot log, not a guess.
  console.log("[api-gateway] language model:", describeLlm({
    groqApiKey: gatewayEnv.GROQ_API_KEY,
    groqModel: gatewayEnv.GROQ_MODEL,
    timeoutMs: gatewayEnv.GROQ_TIMEOUT_MS,
  }));

  // The pricing settings owners save in the admin, reloaded every minute.
  const stopPricingSync = await pricingClient.startSync();

  // Google's routes and places, remembered in Redis for a few hours and shared by every process.
  configureMapsCache(redisCommandClient);
  const routePlanner = new CachedRoutePlanner(
    gatewayEnv.GOOGLE_MAPS_BASE_URL,
    gatewayEnv.GOOGLE_MAPS_API_KEY,
  );

  const r2Configured = !!(gatewayEnv.R2_ACCOUNT_ID && gatewayEnv.R2_ACCESS_KEY_ID && gatewayEnv.R2_SECRET_ACCESS_KEY && gatewayEnv.R2_BUCKET);

  // Trip voice recording: its own bucket, never the documents one. Phones record only with
  // TRIP_RECORDING_ENABLED; the bucket alone keeps the 30-day sweep running, so switching
  // recording off never stops what was recorded from being deleted.
  const tripRecordingBucket = gatewayEnv.TRIP_RECORDING_R2_BUCKET;
  // The account the recordings bucket is in: the main one's keys, or (TRIP_RECORDING_R2_ACCOUNT=backup)
  // the backup account's, the ones the database backups use.
  const recordingAccount = gatewayEnv.TRIP_RECORDING_R2_ACCOUNT === 'backup'
    ? (gatewayEnv.BACKUP_R2_ACCOUNT_ID && gatewayEnv.BACKUP_R2_ACCESS_KEY_ID && gatewayEnv.BACKUP_R2_SECRET_ACCESS_KEY
      ? { accountId: gatewayEnv.BACKUP_R2_ACCOUNT_ID, accessKeyId: gatewayEnv.BACKUP_R2_ACCESS_KEY_ID, secretAccessKey: gatewayEnv.BACKUP_R2_SECRET_ACCESS_KEY, jurisdiction: gatewayEnv.BACKUP_R2_JURISDICTION }
      : null)
    : (r2Configured
      ? { accountId: gatewayEnv.R2_ACCOUNT_ID!, accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!, secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY! }
      : null);
  const tripRecordingStorage =
    recordingAccount && tripRecordingBucket && tripRecordingBucket !== gatewayEnv.R2_BUCKET && tripRecordingBucket !== gatewayEnv.BACKUP_R2_BUCKET
      ? new TripRecordingStorage({ ...recordingAccount, bucket: tripRecordingBucket })
      : null;
  if (gatewayEnv.TRIP_RECORDING_ENABLED && !tripRecordingStorage) {
    console.warn('[trip-recording] TRIP_RECORDING_ENABLED is on but nothing records: TRIP_RECORDING_R2_BUCKET is missing or is the documents or backups bucket, or that account\'s keys are not set', { account: gatewayEnv.TRIP_RECORDING_R2_ACCOUNT });
  }
  const tripRecordingDeps = {
    jwtSecret: gatewayEnv.JWT_SECRET,
    adminApiKey: process.env.ADMIN_API_KEY ?? '',
    enabled: gatewayEnv.TRIP_RECORDING_ENABLED,
    driverIds: gatewayEnv.TRIP_RECORDING_DRIVER_IDS,
    storage: tripRecordingStorage,
  };
  if (tripRecordingStorage) {
    // The 30-day sweep, every 6 hours, one gateway process at a time.
    const sweep = async () => {
      const mine = await redisCommandClient.setIfNotExists('trip-recording:sweep', '1', 5 * 60 * 60).catch(() => false);
      if (!mine) return;
      const removed = await sweepTripRecordings(tripRecordingStorage).catch((error) => {
        console.warn('[trip-recording] sweep failed', error instanceof Error ? error.message : String(error));
        return 0;
      });
      if (removed) console.log(`[trip-recording] removed ${removed} segment(s) older than 30 days`);
    };
    setTimeout(() => void sweep(), 60_000).unref();
    setInterval(() => void sweep(), 6 * 60 * 60 * 1000).unref();
  }

  const groupRideFaceStorage = r2Configured
    ? new GroupRideFaceStorage({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
        prefix: gatewayEnv.GROUP_RIDE_FACE_S3_PREFIX,
        uploadUrlTtlSeconds: gatewayEnv.GROUP_RIDE_FACE_UPLOAD_URL_TTL_S,
      })
    : undefined;

  const riderKycFaceStorage = r2Configured
    ? new RiderKycFaceStorage({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
        prefix: gatewayEnv.RIDER_KYC_S3_PREFIX,
      })
    : null;

  const driverKycStorage = r2Configured
    ? new DriverKycStorage({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
        prefix: 'drivers/kyc',
      })
    : null;
  // The drivers' Feed: photos in the same bucket, apart from papers.
  const feedStorage = r2Configured
    ? new DriverKycStorage({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
        prefix: 'drivers/feed',
      })
    : null;
  // The blog's photos.
  const blogImages = r2Configured
    ? createBlogImageStore({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
      })
    : null;
  // The blog's videos (2 a post, 100 MB each), sent in pieces.
  const blogVideos = r2Configured
    ? createBlogVideoStore({
        accountId: gatewayEnv.R2_ACCOUNT_ID!,
        accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
        secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
        bucket: gatewayEnv.R2_BUCKET!,
      })
    : null;
  // DRIVER_PHOTO_ENABLED: the driver's face for the rider's avatar. Undefined (flag off) keeps every payload as it was.
  const driverPhoto = gatewayEnv.DRIVER_PHOTO_ENABLED
    ? createDriverPhotoResolver({
      // Signed with a read-only R2 token when one is set (R2_READ_ACCESS_KEY_ID / _SECRET), else with the usual key.
      storage: driverKycStorage && gatewayEnv.R2_READ_ACCESS_KEY_ID && gatewayEnv.R2_READ_SECRET_ACCESS_KEY
        ? new DriverKycStorage({
            accountId: gatewayEnv.R2_ACCOUNT_ID!,
            accessKeyId: gatewayEnv.R2_READ_ACCESS_KEY_ID,
            secretAccessKey: gatewayEnv.R2_READ_SECRET_ACCESS_KEY,
            bucket: gatewayEnv.R2_BUCKET!,
            prefix: 'drivers/kyc',
          })
        : driverKycStorage,
      redis: redisCommandClient,
    })
    : undefined;
  setDriverPhotoResolver(driverPhoto);
  // Reads the driver's licence photo for the admin's licence check (Gemini, Groq as backup).
  const licenceReader = createLlm({ groqApiKey: gatewayEnv.GROQ_API_KEY, groqModel: gatewayEnv.GROQ_MODEL, timeoutMs: Math.max(gatewayEnv.GROQ_TIMEOUT_MS, 30_000) });

  const registry = new SocketRegistry({
    instanceId: `${sharedEnv.KAFKA_CLIENT_ID}-${process.pid}-${Math.random()
      .toString(16)
      .slice(2, 8)}`,
    commandRedis: redisCommandClient,
    subscriberRedis: redisSubscriberClient,
  });

  await registry.start();

  // The live wallet (wallet/live.ts): every balance, hold and money-history change, from the database, to the person's
  // open app on this process. No app polls for it.
  // A driver whose new balance is past the cash limit (rides/cash-owed.ts): the bids they have out are taken back at
  // once. Set further down, when the market's own withdrawal can be built; news before that changes no bid.
  let onDriverOwing: ((userId: string) => void) | null = null;
  const walletLive = process.env["DATABASE_URL"]
    ? startWalletLive({
        databaseUrl: process.env["DATABASE_URL"],
        deliver: (userId, type, payload) => {
          registry.sendToOwnSockets(userId, type, payload);
          if (payload["driverPaused"] === true) onDriverOwing?.(userId);
        },
      })
    : null;

  // The driver's face check before every ride (face/face-check.ts; FACE_CHECK off | shadow | on). Frames apart from papers.
  const faceChecks: FaceCheckDeps = {
    redis: redisCommandClient,
    publisher,
    kycStorage: driverKycStorage,
    frameStorage: r2Configured
      ? new DriverKycStorage({
          accountId: gatewayEnv.R2_ACCOUNT_ID!,
          accessKeyId: gatewayEnv.R2_ACCESS_KEY_ID!,
          secretAccessKey: gatewayEnv.R2_SECRET_ACCESS_KEY!,
          bucket: gatewayEnv.R2_BUCKET!,
          prefix: 'drivers/face-checks',
        })
      : null,
    notifyDriver: (userId, type, payload) => registry.sendToUser(userId, type, payload),
  };

  const allowedOrigins = parseAllowedOrigins(gatewayEnv.CORS_ORIGINS);

  // Trip chat and Live call: between a trip's rider and driver, on the app and
  // on the WhatsApp rider's Trip chat page. Calls stay off until the TURN
  // server is configured and LIVE_CALL_ENABLED says so.
  setPayingStatusEnabled(gatewayEnv.DRIVER_PAYING_STATUS_ENABLED);
  setStopFixedPriceEnabled(gatewayEnv.STOP_FIXED_PRICE_ENABLED);
  if (gatewayEnv.LIVE_CALL_ENABLED && !(gatewayEnv.TURN_HOST && gatewayEnv.TURN_SHARED_SECRET)) {
    console.warn("[live-call] LIVE_CALL_ENABLED is on but TURN_HOST or TURN_SHARED_SECRET is missing: calls on mobile data will often fail to connect.");
  }
  const tripChat = createTripChatService({
    redis: redisCommandClient,
    sockets: registry,
    publisher,
    whatsapp:
      gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
        ? createTripWhatsapp(
            {
              metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
              metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
              flowTokenSecret: gatewayEnv.JWT_SECRET,
              quickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
              riderIdFor: (phone: string) => lookupUserIdByPhone(redisCommandClient, phone),
            },
            gatewayEnv.APP_BASE_URL,
            gatewayEnv.JWT_SECRET,
            redisCommandClient,
          )
        : undefined,
    calls: {
      enabled: gatewayEnv.LIVE_CALL_ENABLED,
      turn: {
        host: gatewayEnv.TURN_HOST,
        secret: gatewayEnv.TURN_SHARED_SECRET,
        tlsPort: gatewayEnv.TURN_TLS_PORT,
        ttlSeconds: gatewayEnv.TURN_CREDENTIAL_TTL_SECONDS,
      },
    },
  });
  tripChat.start();

  // Stellar Testnet (grant deliverable 3): off unless STELLAR_ENABLED=true. Testnet only.
  const stellarConfig = stellarConfigFromEnv();
  const stellar = stellarConfig
    ? createStellarService({
        config: stellarConfig,
        network: createHorizonNetwork(stellarConfig),
        rates: createRateProvider({ redis: redisCommandClient, fallbackNgnPerXlm: stellarConfig.fallbackNgnPerXlm }),
      })
    : null;
  // The trip escrow (grant deliverable 1): its settings wrong, it is off and says so; nothing else waits on it.
  const escrow = buildEscrow(stellarConfig, (publicKey) => createHorizonNetwork(stellarConfig!).fund(publicKey));
  // The Stellar wallet on the public network (15 Dec 2026): off unless STELLAR_MAINNET=testers|on. Apart from the testnet code above.
  const mainnetConfig = mainnetConfigFromEnv();
  const mainnetNetwork = mainnetConfig ? createMainnetHorizon(mainnetConfig.horizonUrl) : null;
  const mainnetPrices = mainnetConfig && mainnetNetwork ? createMainnetPrices(mainnetNetwork) : null;
  // Every gateway process keeps its own prices: a reading a minute, so a ride's price is never one reading.
  const stopMainnetPrices = mainnetPrices ? mainnetPrices.keepWarm() : () => undefined;
  const mainnetWallet = mainnetConfig && mainnetNetwork && mainnetPrices
    ? createMainnetWallet({
        config: mainnetConfig,
        network: mainnetNetwork,
        prices: mainnetPrices,
        approvals: createApprovals({ redis: redisCommandClient }),
        redis: redisCommandClient,
      })
    : null;
  if (mainnetConfig) console.info("[stellar-mainnet] on", { mode: mainnetConfig.mode, testers: mainnetConfig.testers.size, horizon: mainnetConfig.horizonUrl });
  // Rides paid on Stellar (the accept, the trip's end, a cancel) reach it here; off, they do nothing new.
  // Wheelers' fee account takes each ride's fee: send it 3 XLM and the job adds its USDC and NGNC trustlines.
  setMainnetWallet(mainnetWallet);
  // Texts to drivers about their verification (21 Dec 2026: SMS in place of email), on the sign-in code providers.
  setDriverSms({
    twilioAccountSid: gatewayEnv.TWILIO_ACCOUNT_SID,
    twilioAuthToken: gatewayEnv.TWILIO_AUTH_TOKEN,
    twilioFromNumber: gatewayEnv.TWILIO_FROM_NUMBER,
    termiiApiKey: gatewayEnv.TERMII_API_KEY,
    termiiSenderId: gatewayEnv.TERMII_SENDER_ID,
    termiiBaseUrl: gatewayEnv.TERMII_BASE_URL,
    termiiChannel: gatewayEnv.TERMII_CHANNEL,
    smsProvider: gatewayEnv.SMS_PROVIDER,
  });
  if (mainnetWallet) console.info("[stellar-mainnet] fee account", { publicKey: mainnetWallet.feeAccountPublicKey() });
  // The own-key crypto wallet (19 Dec 2026, riders only): off unless CRYPTO_OWN_KEYS=testers|on. The phone holds the keys; we hold none and pay no fee.
  const ownWalletConfig = ownWalletConfigFromEnv();
  // Naira → crypto through Linq (21 Dec 2026): needs the crypto wallet on mainnet (Linq has no testnet). USDC or XLM on
  // Stellar; the chain's own answer says whether the rider's Stellar account is started and takes USDC.
  const linq = (() => {
    const stellarChain = ownWalletConfig ? chainClients(ownWalletConfig).stellar : null;
    const xlmPrices = createCoinPrices();
    const service = createLinq({
      walletNetwork: ownWalletConfig?.network ?? null,
      stellarAccount: stellarChain
        ? async (address) => {
            const b = await stellarChain.balance(address);
            return { started: b.exists, usdcOn: Boolean(b.usdcReady) };
          }
        : undefined,
      xlmUsd: async () => (await xlmPrices.usd()).XLM ?? null,
      // v2 (21 Dec 2026): what the rider's wallet holds now, the XLM the exchange wants for some USDC, the held prices.
      stellarBalances: stellarChain
        ? async (address) => {
            const b = await stellarChain.balance(address);
            return {
              started: b.exists,
              usdcOn: Boolean(b.usdcReady),
              spendableXlm: Number(b.spendableNative) / 1e7,
              usdc: Number(b.coins.USDC ?? 0n) / 1e7,
            };
          }
        : undefined,
      xlmForUsdc: ownWalletConfig
        ? async (usdc) => {
            const q = new URLSearchParams({
              source_assets: "native",
              destination_asset_type: "credit_alphanum4",
              destination_asset_code: "USDC",
              destination_asset_issuer: ownWalletConfig.usdc.stellarIssuer,
              destination_amount: usdc.toFixed(7),
            });
            const r = await fetch(`${ownWalletConfig.horizonUrl}/paths/strict-receive?${q}`, { signal: AbortSignal.timeout(8_000) });
            if (!r.ok) return null;
            const body = (await r.json()) as { _embedded?: { records?: Array<{ source_amount?: string }> } };
            const asks = (body._embedded?.records ?? []).map((p) => Number(p.source_amount)).filter((n) => Number.isFinite(n) && n > 0);
            return asks.length ? Math.min(...asks) : null;
          }
        : undefined,
      quotes: {
        get: async (key) => {
          const v = await redisCommandClient.send("GET", key);
          return typeof v === "string" && v ? v : null;
        },
        set: async (key, value, ttl) => {
          await redisCommandClient.send("SET", key, value, "EX", String(ttl));
        },
      },
      alert: (note) => notifyAdminsLater("linq", { ...note, url: "/admin/dashboard" }),
    });
    if (!service.config) return null;
    if (ownWalletConfig?.network !== "main") {
      console.error("[linq] off: the crypto wallet is not on mainnet (Linq has no testnet)");
      return null;
    }
    console.info("[linq] on", { mode: service.config.mode, testers: service.config.testers.size, webhook: Boolean(service.config.webhookSecret), cashout: service.config.cashout ?? "off" });
    return service;
  })();
  const ownWallet = ownWalletConfig
    ? (() => {
        const chains = chainClients(ownWalletConfig);
        const swaps = swapClients(ownWalletConfig, chains);
        // Coins arriving: one WhatsApp line to a rider who uses the chat, never while on the ride page (as a naira top-up).
        const metaToken = gatewayEnv.META_ACCESS_TOKEN;
        const metaPhoneId = gatewayEnv.META_PHONE_NUMBER_ID;
        const tellRider = metaToken && metaPhoneId
          ? arrivalTeller({
              onRidePage: (userId) => isRidePageOpen(redisCommandClient, userId),
              chatPhone: (userId) => lookupPhoneByUserId(redisCommandClient, userId),
              send: (phone, text) => sendMetaWhatsappMessage({ metaAccessToken: metaToken, metaPhoneNumberId: metaPhoneId }, phone, text),
            })
          : undefined;
        const reader = createBalanceReader({ config: ownWalletConfig, chains });
        // A naira deposit still finishing may swap and pay the fee wallet before the first $3 deposit counts.
        const feeRaw = (process.env.LINQ_FEE_STELLAR ?? "").trim();
        const nairaFinish = {
          feeAddress: feeRaw || null,
          finishing: async (userId: string) =>
            Boolean(await prisma.linqOrder.findFirst({ where: { userId, finishState: { in: ["NEEDED", "SWAPPED", "SHORT_SWAP"] } }, select: { id: true } })),
        };
        // Naira per $1 (Timi, 21 Dec 2026: "use Linq, we can't use Quidax"): Linq's rate for wallet worth and ride
        // prices in USDC. Quidax only where Linq is not set up at all (testnet, a laptop).
        // The half-hour rate is kept under Linq's own name, so a market rate kept before never shows once Linq is on.
        const fx = linq ? { source: "linq", ngnPerUsd: () => linq.rate() } : createFx();
        // A cash out (Linq offramp) may send before the first $3 deposit counts: only to its own deposit address.
        const cashoutTo = linq ? (userId: string, to: string) => linq.cashout.isOpenDeposit(userId, to) : undefined;
        return createOwnWallet({ config: ownWalletConfig, chains, swaps, fx, prices: createCoinPrices(), redis: redisCommandClient, reader, tellRider, nairaFinish, cashoutTo,
          walletRate: async () => (linq ? linq.rate() : null),
        });
      })()
    : null;
  if (ownWalletConfig && ownWallet) {
    console.info("[own-wallet] on", { mode: ownWalletConfig.mode, network: ownWalletConfig.network, testers: ownWalletConfig.testers.size });
    setInterval(() => {
      ownWallet.runJobs().catch((error) => console.warn("[own-wallet] jobs", { error: error instanceof Error ? error.message : String(error) }));
    }, 60_000).unref();
  }
  // The crypto identity check (21 Dec 2026, riders only): off unless CRYPTO_KYC=testers|on. Prembly checks; only its
  // answer, fetched with our secret key, moves anyone. On, a rider must be verified before making a crypto wallet.
  const cryptoKyc = (() => {
    const config = cryptoKycConfigFromEnv();
    if (!config) return null;
    const metaToken = gatewayEnv.META_ACCESS_TOKEN;
    const metaPhoneId = gatewayEnv.META_PHONE_NUMBER_ID;
    const notify = createKycNotify({
      publisher,
      resendApiKey: gatewayEnv.RESEND_API_KEY,
      reviewEmails: config.reviewEmails,
      adminUrl: `${(process.env.ADMIN_SITE_URL ?? "https://wheelersng.com").trim().replace(/\/+$/, "")}/admin/dashboard/crypto-kyc`,
      whatsapp: metaToken && metaPhoneId
        ? async (userId, text) => {
            const phone = await lookupPhoneByUserId(redisCommandClient, userId);
            if (phone) await sendMetaWhatsappMessage({ metaAccessToken: metaToken, metaPhoneNumberId: metaPhoneId }, phone, text);
          }
        : null,
      adminPush: (note) => notifyAdminsLater("crypto-kyc", note),
    });
    return createCryptoKyc({
      config,
      notify,
      // The NIN is taken once, in the identity check: Prembly looks it up against the name, then Linq gets it once.
      ninCheck: (userId, nin, fullName) => checkRiderNinLive(userId, nin, fullName, { redis: redisCommandClient, mustCheck: true }),
      handOverNin: (user, nin) => (linq ? linq.handOverNin(user, nin) : Promise.resolve(false)),
    });
  })();
  if (cryptoKyc?.config) console.info("[crypto-kyc] on", { mode: cryptoKyc.config.mode, testers: cryptoKyc.config.testers.size, reviewers: cryptoKyc.config.reviewEmails.length });
  // A listed tester's bids in the chat carry the driver's rating and trips from the rating contract; without the escrow, nothing changes.
  setBidsOnChain(escrow ? (riderId, driverIds) => escrow.reputationForRider(riderId, driverIds) : null);
  // Our own pages' address: the Trip chat page's socket comes from there.
  const pageOrigins = new Set<string>();
  try {
    pageOrigins.add(new URL(gatewayEnv.APP_BASE_URL).origin);
  } catch {
    /* no public address configured: page sockets need CORS_ORIGINS */
  }

  const scheduledRideDeps = {
    jwtSecret: gatewayEnv.JWT_SECRET,
    routePlanner,
    dispatcherQueue,
    leadTimeMs,
    redisClient: redisCommandClient,
    publisher,
    driverPhoto,
  };

  const groupRideDeps = {
    jwtSecret: gatewayEnv.JWT_SECRET,
    routePlanner,
    publisher,
    redisClient: redisCommandClient,
    faceStorage: groupRideFaceStorage,
    // The app's selfie goes through the same vision check as the WhatsApp one.
    groqApiKey: gatewayEnv.GROQ_API_KEY,
    groqModel: gatewayEnv.GROQ_MODEL,
    groqTimeoutMs: gatewayEnv.GROQ_TIMEOUT_MS,
  };

  const walletDeps = {
    jwtSecret: gatewayEnv.JWT_SECRET,
    publisher,
    paymentsClient,
    redisClient: redisCommandClient,
    pinPolicy: gatewayEnv.APP_WITHDRAWAL_PIN_POLICY,
    onDriverOwing: (userId: string) => onDriverOwing?.(userId),
  };

  const kycDeps = {
    jwtSecret: gatewayEnv.JWT_SECRET,
    publisher,
    faceStorage: riderKycFaceStorage,
  };

  // The bidding page, the WhatsApp webhook and the deposit hook all talk to the
  // same chat, so they are built from the same settings.
  const buildMetaWhatsappDeps = () => ({
    jwtSecret: gatewayEnv.JWT_SECRET,
    publisher,
    paymentsClient,
    redisClient: redisCommandClient,
    routePlanner,
    googleMapsApiKey: gatewayEnv.GOOGLE_MAPS_API_KEY,
    metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
    metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
    metaAppSecret: gatewayEnv.META_APP_SECRET,
    metaWebhookVerifyToken: gatewayEnv.META_WEBHOOK_VERIFY_TOKEN,
    groqApiKey: gatewayEnv.GROQ_API_KEY,
    groqModel: gatewayEnv.GROQ_MODEL,
    groqTimeoutMs: gatewayEnv.GROQ_TIMEOUT_MS,
    appBaseUrl: gatewayEnv.APP_BASE_URL,
    liveCallEnabled: gatewayEnv.LIVE_CALL_ENABLED,
    driverKycStorage: driverKycStorage ?? undefined,
    groupRideFaceStorage: groupRideFaceStorage ?? undefined,
    whatsappFlowId: gatewayEnv.WHATSAPP_FLOW_ID,
    whatsappOffersFlowId: gatewayEnv.WHATSAPP_OFFERS_FLOW_ID,
    whatsappEditTripFlowId: gatewayEnv.WHATSAPP_EDIT_TRIP_FLOW_ID,
    whatsappOffersFormFlowId: gatewayEnv.WHATSAPP_OFFERS_FORM_FLOW_ID,
    whatsappQuickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
    legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
  });

  // The WhatsApp booking page's deps: its routes, and the state its open socket is sent.
  const ridePageDeps = (): RidePageRouteDeps => ({
    tellDriver: (userId, type, payload) => registry.sendToUser(userId, type, payload),
    sendFreshLink: async (userId: string) => {
      const phone = (await userClient.findById(userId).catch(() => null))?.phone;
      return phone ? sendFreshRideLink(buildMetaWhatsappDeps(), userId, phone) : false;
    },
    jwtSecret: gatewayEnv.JWT_SECRET,
    liveCallEnabled: gatewayEnv.LIVE_CALL_ENABLED,
    redisClient: redisCommandClient,
    publisher,
    paymentsClient,
    driverPhoto,
    notifyChat: createRidePageChatNotifier(buildMetaWhatsappDeps()),
    // Changing the trip on the page: the chat's place lookup and route planner.
    googleMapsApiKey: gatewayEnv.GOOGLE_MAPS_API_KEY,
    // The page's own map: a key locked to our web address, never the server's key.
    googleMapsBrowserKey: process.env.GOOGLE_MAPS_BROWSER_KEY?.trim() || undefined,
    routePlanner,
    // Rides for later ("Later" on the page's home): the same queue and lead time as the app's.
    scheduling: { dispatcherQueue, leadTimeMs },
    // Paying with XLM (testnet): only when Stellar is on.
    stellar: stellar ?? null,
    // The trip escrow (testnet, listed testers only): off unless ESCROW_ENABLED=true.
    escrow,
    // The group ride selfie from the page: the same check and store as the app's.
    groupSelfie: (userId, imageBase64, mimeType) => takeGroupSelfie(groupRideDeps, userId, imageBase64, mimeType),
  });
  setRidePageStateBuilder((riderId) => buildRidePageState(ridePageDeps(), riderId));

  // Every API request and database query, counted per minute for the admin Health page.
  const healthStats = createStatsRecorder();
  // Driver location pings (socket and background HTTP) are counted and timed with the rest.
  setLocationSink(healthStats.loc);
  onPrismaQuery((name, ms, failed) => {
    healthStats.db(name, ms, failed);
    addDbTime(ms);
  });
  // Postgres's own time per query: the rest of a query's time was the wait for a free connection.
  onPrismaExecution(healthStats.dbExec);

  // Each request runs inside its own timing: the database and outside services add to it (health/request-timing.ts).
  const server = createServer((req, res) => runWithTiming(async () => {
    const startedAt = Date.now();
    const timing = currentTiming();
    res.once("finish", () => {
      // Riders' and drivers' requests only (not the admin dashboard): what the slow-API alert watches.
      if (countsForApiHealth(req.method, url.pathname)) healthStats.http(Date.now() - startedAt, res.statusCode);
      healthStats.route(routeKey(req.method, url.pathname, res.statusCode), Date.now() - startedAt, res.statusCode, timing);
      // What people tried in the app and how it went, for the admin Activity page.
      recordRequestOutcome(req, res, url.pathname, gatewayEnv.JWT_SECRET);
      // Admins' searches, records opened and changes, for the owners' Team activity page.
      if (url.pathname.startsWith("/admin/")) {
        const adminId = extractAdminId(req, gatewayEnv.JWT_SECRET);
        if (adminId) void recordAdminRequest(adminId, req.method ?? "GET", url, res.statusCode, clientIp(req)).catch(() => undefined);
      }
    });
    const url = new URL(req.url ?? "/", "http://localhost");
    attachRequestLog(req, res, getSafePathForLog(url), url.pathname, clientIp(req), startedAt);

    try {
      applyCorsHeaders(req, res, allowedOrigins);

      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }

      // A login from before a password change (401), or an admin who must set up the authenticator
      // or change a reset password (403, Account only): refused here first (admin-authenticator.route).
      if (url.pathname.startsWith("/admin/") && url.pathname !== "/admin/login") {
        const session = await adminSessionRefuses(req, gatewayEnv.JWT_SECRET);
        if (session) {
          sendJson(res, session.status, session.body);
          return;
        }
      }
      // The support desk sees only its own pages: anything else is refused here, before any route runs.
      if (url.pathname.startsWith("/admin/") && url.pathname !== "/admin/login" && await supportDeskRefuses(req, gatewayEnv.JWT_SECRET)) {
        sendJson(res, 403, { error: "This is not part of the support desk." });
        return;
      }
      // An area an owner switched off for this staff login (admin/access): refused here too.
      if (url.pathname.startsWith("/admin/") && url.pathname !== "/admin/login" && await adminAccessRefuses(req, gatewayEnv.JWT_SECRET)) {
        sendJson(res, 403, { error: "You don't have access to this." });
        return;
      }

      // Chats, Trip recordings and the money pages: the password again, five minutes at a time (admin/area-lock).
      if (url.pathname.startsWith("/admin/")) {
        if (await handleAdminAreaLockRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redis: redisCommandClient }, url)) return;
        if (isLockedAdminPath(url) && await adminAreaLocked(req, gatewayEnv.JWT_SECRET, redisCommandClient)) {
          sendJson(res, 423, ADMIN_LOCKED_BODY);
          return;
        }
      }

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "api-gateway",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Opens and button taps of a tracked email to many people (admin Mail): no sign-in.
      if (url.pathname.startsWith("/m/") && await handleMailTrackRoute(req, res, url)) return;

      // The public status page's data (wheelersng.com/status): five parts, no sign-in.
      if (url.pathname === "/status" && await handlePublicStatusRoute(req, res, { redis: redisCommandClient }, url)) return;

    if (url.pathname === "/auth/signup") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleUsernamePasswordSignupRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        publisher,
        paymentsClient,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
      });

      return;
    }

    if (url.pathname === "/auth/signin") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleUsernamePasswordSigninRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });

      return;
    }

    if (url.pathname === "/auth/forgot-password") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleForgotPasswordRoute(req, res, {
        redisClient: redisCommandClient,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
      });

      return;
    }

    if (url.pathname === "/auth/verify-reset-code") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleVerifyResetCodeRoute(req, res, {
        redisClient: redisCommandClient,
      });

      return;
    }

    if (url.pathname === "/auth/reset-password") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleResetPasswordRoute(req, res, {
        redisClient: redisCommandClient,
      });

      return;
    }

    if (url.pathname === "/auth/apple") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAppleAuthRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        appleBundleId: gatewayEnv.APPLE_BUNDLE_ID,
        googleClientId: gatewayEnv.GOOGLE_CLIENT_ID,
        paymentsClient,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
      });

      return;
    }

    if (url.pathname === "/auth/google") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGoogleAuthRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        appleBundleId: gatewayEnv.APPLE_BUNDLE_ID,
        googleClientId: gatewayEnv.GOOGLE_CLIENT_ID,
        paymentsClient,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
      });

      return;
    }

    // Passkeys: Face ID or a fingerprint instead of an SMS code.
    if (await handlePasskeyRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient }, url)) {
      return;
    }

    // The devices a person uses (collected for their admin profile): web pages and the app report here.
    if (url.pathname === "/device/web" || url.pathname === "/device/app") {
      await handleDeviceRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET }, url);
      return;
    }

    if (url.pathname === "/auth/me") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetCurrentProfileRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/auth/profile") {
      if (req.method !== "PUT") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleUpdateCurrentProfileRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        paymentsClient,
      });
      return;
    }

    // POST /auth/nin — the NIN from the app's Create account (checked by Prembly in the background)
    if (url.pathname === "/auth/nin") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleRiderNinRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient });
      return;
    }

    // GET / POST /nin/prompt — the NIN popup: ask now?, and shown / closed (verification/nin-prompt.ts)
    if (url.pathname === "/nin/prompt") {
      if (req.method !== "GET" && req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleNinPromptRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient });
      return;
    }

    if (url.pathname === "/auth/logout") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleLogoutRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      });
      return;
    }

    if (url.pathname === "/auth/privacy-consent") {
      if (req.method !== "GET" && req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handlePrivacyConsentRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        paymentsClient,
      });
      return;
    }

    if (url.pathname === "/auth/session") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleSessionCheckRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      });
      return;
    }

    if (url.pathname === "/auth/refresh") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleRefreshRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      });
      return;
    }

    if (url.pathname === "/auth/delete-account") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleDeleteAccountRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      });
      return;
    }

    if (url.pathname === "/referrals/me") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetReferralSummaryRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        appBaseUrl: gatewayEnv.APP_BASE_URL,
      });
      return;
    }

    // A referral link, tapped or scanned: on to the store or the chat.
    if (url.pathname.startsWith("/r/") && req.method === "GET") {
      handleReferralLinkRoute(req, res, url.pathname.slice("/r/".length));
      return;
    }

    // The rider app's invite link: a page that opens the app with the code, or the store.
    if (url.pathname.startsWith("/join/") && req.method === "GET") {
      await handleReferralJoinRoute(req, res, url.pathname.slice("/join/".length), {
        redisClient: redisCommandClient,
        secret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    // A new iPhone install: was an invite tapped from here in the last hour?
    if (url.pathname === "/referrals/invite-match" && req.method === "GET") {
      await handleInviteMatchRoute(req, res, { redisClient: redisCommandClient, secret: gatewayEnv.JWT_SECRET });
      return;
    }

    if (url.pathname === "/referrals/me/code") {
      if (req.method !== "PUT") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleSetReferralCodeRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        appBaseUrl: gatewayEnv.APP_BASE_URL,
      });
      return;
    }

    if (url.pathname === "/referrals/apply") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleApplyReferralCodeRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/referrals/me/referrals") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleListReferralReferralsRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        appBaseUrl: gatewayEnv.APP_BASE_URL,
      });
      return;
    }

    if (url.pathname === "/referrals/me/credit-used") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleReferralCreditUsedRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET });
      return;
    }

    if (url.pathname === "/referrals/me/credit-history") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleReferralCreditHistoryRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET });
      return;
    }

    if (url.pathname === "/referrals/me/cashback") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleListReferralCashbackRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/notifications") {
      if (req.method === "GET") {
        await handleListNotificationsRoute(req, res, {
          jwtSecret: gatewayEnv.JWT_SECRET,
        }, url);
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    if (url.pathname === "/notifications/read") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleMarkNotificationsReadRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/notifications/device") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleRegisterPushTokenRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    // Passwordless sign-in by phone (WhatsApp riders' identity) — unauthenticated.
    if (url.pathname === "/auth/phone/login/send-otp" || url.pathname === "/auth/phone/login/verify-otp") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      const phoneDeps = {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
        metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
        metaOtpTemplateName: gatewayEnv.META_OTP_TEMPLATE_NAME,
        metaOtpTemplateLanguage: gatewayEnv.META_OTP_TEMPLATE_LANGUAGE,
        twilioAccountSid: gatewayEnv.TWILIO_ACCOUNT_SID,
        twilioAuthToken: gatewayEnv.TWILIO_AUTH_TOKEN,
        twilioFromNumber: gatewayEnv.TWILIO_FROM_NUMBER,
        termiiApiKey: gatewayEnv.TERMII_API_KEY,
        termiiSenderId: gatewayEnv.TERMII_SENDER_ID,
        termiiBaseUrl: gatewayEnv.TERMII_BASE_URL,
        termiiChannel: gatewayEnv.TERMII_CHANNEL,
        smsProvider: gatewayEnv.SMS_PROVIDER,
        twilioWhatsappNumber: gatewayEnv.TWILIO_WHATSAPP_NUMBER,
        twilioVerifyServiceSid: gatewayEnv.TWILIO_VERIFY_SERVICE_SID,
        otpChannelOrder: gatewayEnv.OTP_CHANNEL_ORDER,
        phoneOtpTtlSeconds: gatewayEnv.WHATSAPP_OTP_TTL_SECONDS,
      };
      if (url.pathname === "/auth/phone/login/send-otp") {
        await handlePhoneLoginSendOtpRoute(req, res, phoneDeps);
      } else {
        await handlePhoneLoginVerifyOtpRoute(req, res, {
          ...phoneDeps,
          onboarding: {
            jwtSecret: gatewayEnv.JWT_SECRET,
            publisher,
            paymentsClient,
          },
        });
      }
      return;
    }

    if (url.pathname === "/auth/phone/send-otp") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleSendPhoneOtpRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
        metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
        metaOtpTemplateName: gatewayEnv.META_OTP_TEMPLATE_NAME,
        metaOtpTemplateLanguage: gatewayEnv.META_OTP_TEMPLATE_LANGUAGE,
        twilioAccountSid: gatewayEnv.TWILIO_ACCOUNT_SID,
        twilioAuthToken: gatewayEnv.TWILIO_AUTH_TOKEN,
        twilioFromNumber: gatewayEnv.TWILIO_FROM_NUMBER,
        termiiApiKey: gatewayEnv.TERMII_API_KEY,
        termiiSenderId: gatewayEnv.TERMII_SENDER_ID,
        termiiBaseUrl: gatewayEnv.TERMII_BASE_URL,
        termiiChannel: gatewayEnv.TERMII_CHANNEL,
        smsProvider: gatewayEnv.SMS_PROVIDER,
        twilioWhatsappNumber: gatewayEnv.TWILIO_WHATSAPP_NUMBER,
        twilioVerifyServiceSid: gatewayEnv.TWILIO_VERIFY_SERVICE_SID,
        otpChannelOrder: gatewayEnv.OTP_CHANNEL_ORDER,
        phoneOtpTtlSeconds: gatewayEnv.WHATSAPP_OTP_TTL_SECONDS,
      });

      return;
    }

    if (url.pathname === "/drivers/me/trip-recording" || url.pathname.startsWith("/drivers/me/trip-recordings/") || url.pathname === "/admin/trip-recordings" || /^\/admin\/rides\/[^/]+\/recordings$/.test(url.pathname)) {
      const handled = await handleTripRecordingRoute(req, res, tripRecordingDeps, url);
      if (handled) return;
    }

    // Admin chat history: a rider's whole chat with Wheelers, and a trip's.
    if (url.pathname.startsWith("/admin/chats/")) {
      const handled = await handleAdminChatRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, adminApiKey: process.env.ADMIN_API_KEY ?? "" }, url);
      if (handled) return;
    }

    if (url.pathname.startsWith("/stellar/") || url.pathname === "/admin/stellar" || url.pathname.startsWith("/admin/stellar/")) {
      const handled = await handleStellarRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, adminApiKey: process.env.ADMIN_API_KEY ?? '', stellar, escrow }, url);
      if (handled) return;
    }

    if (url.pathname === "/crypto-kyc" || url.pathname.startsWith("/crypto-kyc/") || url.pathname.startsWith("/kyc/prembly/") || url.pathname === "/admin/crypto-kyc" || url.pathname.startsWith("/admin/crypto-kyc/")) {
      const handled = await handleCryptoKycRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, adminApiKey: process.env.ADMIN_API_KEY ?? "", kyc: cryptoKyc, redis: redisCommandClient }, url);
      if (handled) return;
    }

    if (url.pathname === "/linq/webhook" || url.pathname === "/wallet/own/naira" || url.pathname.startsWith("/wallet/own/naira/") || url.pathname === "/wallet/own/cashout" || url.pathname.startsWith("/wallet/own/cashout/")) {
      const handled = await handleLinqRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, linq, redis: redisCommandClient }, url);
      if (handled) return;
    }

    if (url.pathname === "/wallet/own" || url.pathname.startsWith("/wallet/own/")) {
      const handled = await handleOwnWalletRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, wallet: ownWallet, redis: redisCommandClient, kyc: cryptoKyc }, url);
      if (handled) return;
    }

    if (url.pathname.startsWith("/stellar-wallet/")) {
      const handled = await handleMainnetRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, wallet: mainnetWallet, redis: redisCommandClient }, url);
      if (handled) return;
    }

    if (url.pathname.startsWith("/trip-chat/")) {
      const handled = await handleTripChatPageRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, tripChat }, url);
      if (handled) return;
    }

    if (url.pathname.startsWith("/ride-page/")) {
      const handled = await handleRidePageRoute(req, res, ridePageDeps(), url);
      if (handled) return;
    }

    if (url.pathname === "/webhooks/whatsapp") {
      const metaWhatsappDeps = {
        jwtSecret: gatewayEnv.JWT_SECRET,
        publisher,
        paymentsClient,
        redisClient: redisCommandClient,
        routePlanner,
        googleMapsApiKey: gatewayEnv.GOOGLE_MAPS_API_KEY,
        metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
        metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
        metaAppSecret: gatewayEnv.META_APP_SECRET,
        metaWebhookVerifyToken: gatewayEnv.META_WEBHOOK_VERIFY_TOKEN,
        groqApiKey: gatewayEnv.GROQ_API_KEY,
        groqModel: gatewayEnv.GROQ_MODEL,
        groqTimeoutMs: gatewayEnv.GROQ_TIMEOUT_MS,
        appBaseUrl: gatewayEnv.APP_BASE_URL,
        liveCallEnabled: gatewayEnv.LIVE_CALL_ENABLED,
        driverKycStorage: driverKycStorage ?? undefined,
        groupRideFaceStorage: groupRideFaceStorage ?? undefined,
        whatsappFlowId: gatewayEnv.WHATSAPP_FLOW_ID,
        whatsappOffersFlowId: gatewayEnv.WHATSAPP_OFFERS_FLOW_ID,
        whatsappEditTripFlowId: gatewayEnv.WHATSAPP_EDIT_TRIP_FLOW_ID,
        whatsappOffersFormFlowId: gatewayEnv.WHATSAPP_OFFERS_FORM_FLOW_ID,
    whatsappQuickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
    legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
      };

      if (req.method === "GET") {
        handleMetaWhatsappVerify(req, res, metaWhatsappDeps);
        return;
      }

      if (req.method === "POST") {
        await handleMetaWhatsappWebhookRoute(req, res, metaWhatsappDeps);
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    if (url.pathname === "/webhooks/whatsapp-flow") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      if (!gatewayEnv.WHATSAPP_FLOW_PRIVATE_KEY) {
        sendJson(res, 404, { error: "WhatsApp Flows are not configured." });
        return;
      }
      await handleWhatsappFlowEndpoint(req, res, {
        redisClient: redisCommandClient,
        publisher,
        privateKeyPem: gatewayEnv.WHATSAPP_FLOW_PRIVATE_KEY,
        tokenSecret: gatewayEnv.JWT_SECRET,
        googleMapsApiKey: gatewayEnv.GOOGLE_MAPS_API_KEY,
        routePlanner,
        kycStorage: driverKycStorage ?? undefined,
        legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
        ...createQuickActionsChatHooks(buildMetaWhatsappDeps()),
        onWaitingAgreed: async (userId: string, ngn: number) => {
          const meta = buildMetaWhatsappDeps();
          const phone = (await userClient.findById(userId).catch(() => null))?.phone;
          if (phone) await sendWaitingAgreed({ ...meta, ridePageUrl: (riderId: string) => ridePageUrl(meta, riderId) }, phone, userId, ngn);
        },
        notifier:
          gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
            ? {
                metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
                metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
                offersFlowId: gatewayEnv.WHATSAPP_OFFERS_FLOW_ID,
                legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
                flowTokenSecret: gatewayEnv.JWT_SECRET,
                quickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
                riderIdFor: (phone: string) => lookupUserIdByPhone(redisCommandClient, phone),
              }
            : undefined,
      });
      return;
    }

    if (url.pathname === "/webhooks/whatsapp-ride-search-flow") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      const rideSearchKey =
        gatewayEnv.WHATSAPP_RIDE_SEARCH_FLOW_PRIVATE_KEY ?? gatewayEnv.WHATSAPP_FLOW_PRIVATE_KEY;
      if (!rideSearchKey) {
        sendJson(res, 404, { error: "WhatsApp Flows are not configured." });
        return;
      }
      await handleRideSearchFlowEndpoint(req, res, {
        redisClient: redisCommandClient,
        publisher,
        privateKeyPem: rideSearchKey,
        tokenSecret: gatewayEnv.JWT_SECRET,
        googleMapsApiKey: gatewayEnv.GOOGLE_MAPS_API_KEY,
        routePlanner,
      });
      return;
    }




    if (url.pathname === "/auth/phone/verify-otp") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleVerifyPhoneOtpRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        paymentsClient,
        metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
        metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
        metaOtpTemplateName: gatewayEnv.META_OTP_TEMPLATE_NAME,
        metaOtpTemplateLanguage: gatewayEnv.META_OTP_TEMPLATE_LANGUAGE,
        twilioAccountSid: gatewayEnv.TWILIO_ACCOUNT_SID,
        twilioAuthToken: gatewayEnv.TWILIO_AUTH_TOKEN,
        twilioFromNumber: gatewayEnv.TWILIO_FROM_NUMBER,
        termiiApiKey: gatewayEnv.TERMII_API_KEY,
        termiiSenderId: gatewayEnv.TERMII_SENDER_ID,
        termiiBaseUrl: gatewayEnv.TERMII_BASE_URL,
        termiiChannel: gatewayEnv.TERMII_CHANNEL,
        smsProvider: gatewayEnv.SMS_PROVIDER,
        twilioWhatsappNumber: gatewayEnv.TWILIO_WHATSAPP_NUMBER,
        twilioVerifyServiceSid: gatewayEnv.TWILIO_VERIFY_SERVICE_SID,
        otpChannelOrder: gatewayEnv.OTP_CHANNEL_ORDER,
        phoneOtpTtlSeconds: gatewayEnv.WHATSAPP_OTP_TTL_SECONDS,
      });

      return;
    }

    // POST /drivers/face-check — the driver's face scan before a ride (face/face-check.ts)
    if (url.pathname === "/drivers/face-check") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleDriverFaceCheckRoute(req, res, { ...faceChecks, jwtSecret: gatewayEnv.JWT_SECRET });
      return;
    }

    if (await handleDriverCampaignRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET }, url)) {
      return;
    }

    if (url.pathname === "/drivers/me/stats") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverStatsRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/drivers/me/earnings") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverEarningsRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      }, url);
      return;
    }

    if (url.pathname === "/drivers/me/location") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostDriverLocationRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        publisher,
      });
      return;
    }

    if (url.pathname === "/drivers/me/standby") {
      if (req.method !== "GET" && req.method !== "PUT") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleDriverStandbyRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/drivers/me/standby-location") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostDriverStandbyLocationRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/drivers/me/auto-online") {
      if (req.method !== "GET" && req.method !== "PUT") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleDriverAutoOnlineRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        notifier: publisher,
      });
      return;
    }

    if (url.pathname === "/drivers/me/online") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostDriverOnlineRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        publisher,
      });
      return;
    }

    if (url.pathname === "/drivers/me/offline") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostDriverOfflineRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        publisher,
      });
      return;
    }

    if (url.pathname === "/drivers/me/readiness") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostDriverReadinessRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      });
      return;
    }

    if (url.pathname === "/drivers/me/offline-requests") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handlePostOfflineRequestsRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET });
      return;
    }

    if (url.pathname === "/drivers/me/scheduled-requests") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleGetScheduledRequestsRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET }, url);
      return;
    }

    if (url.pathname === "/drivers/me/bids") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverBidsRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      }, url);
      return;
    }

    if (url.pathname === "/drivers/me/rides/active") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverActiveRideRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/drivers/me/rides/booked") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverBookedRidesRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/drivers/me/rides/history") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetDriverRideHistoryRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      }, url);
      return;
    }

    // ── Driver KYC routes ──────────────────────────────────────────────────

    // One photo of the application at a time (Submit then sends only the ids).
    if (url.pathname === "/drivers/kyc/photo") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      if (!driverKycStorage) {
        sendJson(res, 503, { error: 'KYC storage not configured' });
        return;
      }

      await handleDriverKycPhotoRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        kycStorage: driverKycStorage,
      });
      return;
    }

    if (url.pathname === "/drivers/kyc/submit") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      if (!driverKycStorage) {
        sendJson(res, 503, { error: 'KYC storage not configured' });
        return;
      }

      await handleDriverKycSubmitRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        kycStorage: driverKycStorage,
      });
      return;
    }

    // Chat with support: the person's side and the admin panel's inbox.
    if (await handleSupportChatRoute(req, res, {
      jwtSecret: gatewayEnv.JWT_SECRET,
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      sendToUser: (userId, type, payload) => registry.sendToUser(userId, type, payload),
      publisher,
    }, url)) {
      return;
    }

    // A driver proves their phone number with a code sent to it by SMS.
    if (await handleDriverPhoneRoute(req, res, {
      jwtSecret: gatewayEnv.JWT_SECRET,
      redisClient: redisCommandClient,
      otp: {
        metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
        metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
        metaOtpTemplateName: gatewayEnv.META_OTP_TEMPLATE_NAME,
        metaOtpTemplateLanguage: gatewayEnv.META_OTP_TEMPLATE_LANGUAGE,
        twilioAccountSid: gatewayEnv.TWILIO_ACCOUNT_SID,
        twilioAuthToken: gatewayEnv.TWILIO_AUTH_TOKEN,
        twilioFromNumber: gatewayEnv.TWILIO_FROM_NUMBER,
        termiiApiKey: gatewayEnv.TERMII_API_KEY,
        termiiSenderId: gatewayEnv.TERMII_SENDER_ID,
        termiiBaseUrl: gatewayEnv.TERMII_BASE_URL,
        termiiChannel: gatewayEnv.TERMII_CHANNEL,
        smsProvider: gatewayEnv.SMS_PROVIDER,
      },
    }, url)) {
      return;
    }

    // The papers a driver keeps for their car, and their name as on the licence.
    if (await handleDriverPapersRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, kycStorage: driverKycStorage }, url)) {
      return;
    }

    // A verified driver's new car, from Settings (21 Dec 2026).
    if (await handleDriverVehicleChangeRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, kycStorage: driverKycStorage }, url)) {
      return;
    }

    // The drivers' Feed and the CNG stations.
    if (await handleFeedRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, feedStorage }, url)) {
      return;
    }

    if (url.pathname === "/drivers/kyc/resubmit") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      if (!driverKycStorage) {
        sendJson(res, 503, { error: 'KYC storage not configured' });
        return;
      }

      await handleDriverKycResubmitRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        kycStorage: driverKycStorage,
      });
      return;
    }

    if (url.pathname === "/drivers/kyc/status") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleDriverKycStatusRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    // ── Admin auth routes ──────────────────────────────────────────────────

    if (await handleAdminAuthenticatorRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redis: redisCommandClient }, url)) {
      return;
    }

    // Push for the Wheelers Admin app: this phone, which kinds, a test.
    if (await handleAdminPushRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redis: redisCommandClient }, url)) {
      return;
    }

    if (url.pathname === "/admin/login") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminLoginRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
      });
      return;
    }

    if (url.pathname === "/admin/create-admin") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleCreateAdminRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
      });
      return;
    }

    // ── Admin routes ──────────────────────────────────────────────────────

    if (url.pathname === "/admin/drivers") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      if (!driverKycStorage) {
        sendJson(res, 503, { error: 'Storage not configured' });
        return;
      }

      await handleAdminListDriversRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
        kycStorage: driverKycStorage,
      });
      return;
    }

    // Checking a driver's licence and car: Prembly (owners), and checks done by hand on government sites.
    if (await handleAdminDriverChecksRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
      kycStorage: driverKycStorage,
      prembly: premblyConfigFromEnv(),
      llm: licenceReader,
    }, url)) {
      return;
    }

    // Events: the list, the team's yes or no to a new find, and a rider's tap on an event.
    if (await handleEventsRoute(req, res, { adminApiKey: process.env.ADMIN_API_KEY ?? '', jwtSecret: gatewayEnv.JWT_SECRET, redis: redisCommandClient }, url)) {
      return;
    }

    // Our own place search for the app's search box (behind SEARCH_PROVIDER; off, the app keeps Google).
    if (await handlePlacesRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redis: redisCommandClient }, url)) {
      return;
    }

    // The blog: what readers see, and writing it.
    if (await handleBlogRoute(req, res, { images: blogImages, videos: blogVideos }, url)) {
      return;
    }
    if (await handleAdminBlogRoute(req, res, { adminApiKey: process.env.ADMIN_API_KEY ?? '', jwtSecret: gatewayEnv.JWT_SECRET, images: blogImages, videos: blogVideos }, url)) {
      return;
    }

    // The Mail page: support@ and hello@ on our own mail server, read and answered from the dashboard.
    if (await handleAdminMailRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
      jmapUrl: gatewayEnv.MAIL_JMAP_URL,
      tokens: { MAIL_SUPPORT_TOKEN: gatewayEnv.MAIL_SUPPORT_TOKEN, MAIL_HELLO_TOKEN: gatewayEnv.MAIL_HELLO_TOKEN },
      resendApiKey: gatewayEnv.RESEND_API_KEY,
    }, url)) {
      return;
    }

    // Driver campaigns: Gen-Z Fest notifications, popup config and online quest.
    if (await handleAdminCampaignRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
    }, url)) {
      return;
    }

    // The drivers' Feed: approving posts, Wheelers posts, pins.
    if (await handleAdminFeedRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
      feedStorage,
      publisher,
    }, url)) {
      return;
    }

    // Drivers' papers: the lists, one driver's papers, and approving or sending one back.
    if (await handleAdminDriverPapersRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
      kycStorage: driverKycStorage,
      publisher,
    }, url)) {
      return;
    }

    // Drivers' new cars: the list, one request, approve or send back.
    if (await handleAdminVehicleChangeRoute(req, res, {
      adminApiKey: process.env.ADMIN_API_KEY ?? '',
      jwtSecret: gatewayEnv.JWT_SECRET,
      kycStorage: driverKycStorage,
      publisher,
    }, url)) {
      return;
    }

    // Where a driver was at "I've arrived" and "Start trip": /admin/rides/:id/geo-checks, /admin/drivers/:id/geo-checks.
    if (await handleAdminGeoChecksRoute(req, res, { adminApiKey: process.env.ADMIN_API_KEY ?? '', jwtSecret: gatewayEnv.JWT_SECRET }, url)) {
      return;
    }

    if (url.pathname.startsWith("/admin/drivers/")) {
      const approveMatch = url.pathname.match(/^\/admin\/drivers\/([^/]+)\/approve$/);
      if (approveMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        if (!driverKycStorage) {
          sendJson(res, 503, { error: 'Storage not configured' });
          return;
        }

        await handleAdminApproveDriverRoute(req, res, {
          adminApiKey: process.env.ADMIN_API_KEY ?? '',
          jwtSecret: gatewayEnv.JWT_SECRET,
          kycStorage: driverKycStorage,
          resendApiKey: gatewayEnv.RESEND_API_KEY,
          publisher,
        }, approveMatch[1]!);
        return;
      }

      const fieldReviewMatch = url.pathname.match(/^\/admin\/drivers\/([^/]+)\/field-review$/);
      if (fieldReviewMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        if (!driverKycStorage) {
          sendJson(res, 503, { error: 'Storage not configured' });
          return;
        }

        await handleAdminFieldReviewRoute(req, res, {
          adminApiKey: process.env.ADMIN_API_KEY ?? '',
          jwtSecret: gatewayEnv.JWT_SECRET,
          kycStorage: driverKycStorage,
        }, fieldReviewMatch[1]!);
        return;
      }

      const rejectMatch = url.pathname.match(/^\/admin\/drivers\/([^/]+)\/reject$/);
      if (rejectMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        if (!driverKycStorage) {
          sendJson(res, 503, { error: 'Storage not configured' });
          return;
        }

        await handleAdminRejectDriverRoute(req, res, {
          adminApiKey: process.env.ADMIN_API_KEY ?? '',
          jwtSecret: gatewayEnv.JWT_SECRET,
          kycStorage: driverKycStorage,
          resendApiKey: gatewayEnv.RESEND_API_KEY,
          publisher,
        }, rejectMatch[1]!);
        return;
      }

      const driverDetailMatch = url.pathname.match(/^\/admin\/drivers\/([^/]+)$/);
      if (driverDetailMatch) {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }

        if (!driverKycStorage) {
          sendJson(res, 503, { error: 'Storage not configured' });
          return;
        }

        await handleAdminGetDriverRoute(req, res, {
          adminApiKey: process.env.ADMIN_API_KEY ?? '',
          jwtSecret: gatewayEnv.JWT_SECRET,
          kycStorage: driverKycStorage,
        }, driverDetailMatch[1]!);
        return;
      }
    }

    // ── Interstate travel ──────────────────────────────────────────────────
    if (url.pathname.startsWith("/safety/alerts")) {
      const safetyDeps = { jwtSecret: gatewayEnv.JWT_SECRET, publisher };

      if (url.pathname === "/safety/alerts/active") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleActiveSafetyAlertRoute(req, res, safetyDeps, url);
        return;
      }

      const cancelAlertMatch = url.pathname.match(
        /^\/safety\/alerts\/([^/]+)\/cancel$/,
      );
      if (cancelAlertMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleCancelSafetyAlertRoute(
          req,
          res,
          safetyDeps,
          decodeURIComponent(cancelAlertMatch[1]),
        );
        return;
      }

      if (url.pathname === "/safety/alerts") {
        if (req.method === "POST") {
          await handleRaiseSafetyAlertRoute(req, res, safetyDeps);
          return;
        }
        if (req.method === "GET") {
          await handleListSafetyAlertsRoute(req, res, safetyDeps);
          return;
        }
        sendMethodNotAllowed(res);
        return;
      }
    }

    if (url.pathname.startsWith("/interstate")) {
      const interstateDeps = {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
      };

      if (url.pathname === "/interstate/driver/available") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleListClaimableDeparturesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/driver/trips") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleListDriverDeparturesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/driver/offers") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleListInterstateOffersRoute(req, res, interstateDeps, url);
        return;
      }

      const acceptOfferMatch = url.pathname.match(
        /^\/interstate\/driver\/offers\/([^/]+)\/accept$/,
      );
      if (acceptOfferMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAcceptInterstateOfferRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(acceptOfferMatch[1]),
        );
        return;
      }

      const declineOfferMatch = url.pathname.match(
        /^\/interstate\/driver\/offers\/([^/]+)\/decline$/,
      );
      if (declineOfferMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleDeclineInterstateOfferRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(declineOfferMatch[1]),
        );
        return;
      }

      const claimMatch = url.pathname.match(
        /^\/interstate\/driver\/departures\/([^/]+)\/claim$/,
      );
      if (claimMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleClaimDepartureRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(claimMatch[1]),
        );
        return;
      }

      const startMatch = url.pathname.match(
        /^\/interstate\/driver\/departures\/([^/]+)\/start$/,
      );
      if (startMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleStartDepartureRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(startMatch[1]),
        );
        return;
      }

      const completeMatch = url.pathname.match(
        /^\/interstate\/driver\/departures\/([^/]+)\/complete$/,
      );
      if (completeMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleCompleteDepartureRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(completeMatch[1]),
        );
        return;
      }

      const manifestMatch = url.pathname.match(
        /^\/interstate\/driver\/departures\/([^/]+)\/manifest$/,
      );
      if (manifestMatch) {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleDepartureManifestRoute(
          req,
          res,
          interstateDeps,
          decodeURIComponent(manifestMatch[1]),
        );
        return;
      }

      if (url.pathname === "/interstate/vehicles") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleInterstateVehiclesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/requests") {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleCreateTravelRequestRoute(req, res, interstateDeps);
        return;
      }

      if (url.pathname === "/interstate/routes") {
        if (req.method !== "GET") { sendMethodNotAllowed(res); return; }
        await handleListInterstateRoutesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/cities") {
        if (req.method !== "GET") { sendMethodNotAllowed(res); return; }
        await handleInterstateCitiesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/quote") {
        if (req.method !== "POST") { sendMethodNotAllowed(res); return; }
        await handleInterstateQuoteRoute(req, res, interstateDeps);
        return;
      }

      if (url.pathname === "/interstate/departures") {
        if (req.method !== "GET") { sendMethodNotAllowed(res); return; }
        await handleInterstateDeparturesRoute(req, res, interstateDeps, url);
        return;
      }

      if (url.pathname === "/interstate/charters") {
        if (req.method !== "POST") { sendMethodNotAllowed(res); return; }
        await handleCreateInterstateCharterRoute(req, res, interstateDeps);
        return;
      }

      if (url.pathname === "/interstate/bookings") {
        if (req.method === "POST") {
          await handleCreateInterstateBookingRoute(req, res, interstateDeps);
          return;
        }
        if (req.method === "GET") {
          await handleListInterstateBookingsRoute(req, res, interstateDeps, url);
          return;
        }
        sendMethodNotAllowed(res);
        return;
      }

      const cancelMatch = url.pathname.match(/^\/interstate\/bookings\/([^/]+)\/cancel$/);
      if (cancelMatch) {
        if (req.method !== "POST") { sendMethodNotAllowed(res); return; }
        await handleCancelInterstateBookingRoute(req, res, interstateDeps, decodeURIComponent(cancelMatch[1]));
        return;
      }

      const bookingMatch = url.pathname.match(/^\/interstate\/bookings\/([^/]+)$/);
      if (bookingMatch) {
        if (req.method !== "GET") { sendMethodNotAllowed(res); return; }
        await handleGetInterstateBookingRoute(req, res, interstateDeps, decodeURIComponent(bookingMatch[1]));
        return;
      }
    }

    // ── Admin panel: directory + metrics ───────────────────────────────────
    // adminDeps is rebuilt per request so a rotated ADMIN_API_KEY takes effect
    // without a restart, matching the other admin routes.
    {
      const adminDeps = {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      };

      // ── Live map + dispatch ──
      if (url.pathname.startsWith("/admin/live/")) {
        const liveDeps = { ...adminDeps, publisher };
        const liveDriver = url.pathname.match(/^\/admin\/live\/drivers\/([^/]+)(?:\/(trail|nudge|contacts))?$/);
        const expectPost = liveDriver?.[2] === "nudge" || liveDriver?.[2] === "contacts";
        if (req.method !== (expectPost ? "POST" : "GET")) {
          sendMethodNotAllowed(res);
          return;
        }
        if (url.pathname === "/admin/live/drivers") {
          await handleLiveDriversRoute(req, res, liveDeps);
          return;
        }
        if (url.pathname === "/admin/live/dispatch") {
          await handleLiveDispatchRoute(req, res, liveDeps);
          return;
        }
        if (liveDriver) {
          const driverId = decodeURIComponent(liveDriver[1]);
          if (liveDriver[2] === "trail") await handleLiveDriverTrailRoute(req, res, liveDeps, driverId, url);
          else if (liveDriver[2] === "nudge") await handleLiveNudgeRoute(req, res, liveDeps, driverId);
          else if (liveDriver[2] === "contacts") await handleLiveContactRoute(req, res, liveDeps, driverId);
          else await handleLiveDriverDetailRoute(req, res, liveDeps, driverId);
          return;
        }
      }

      if (url.pathname === "/admin/users") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminListUsersRoute(req, res, adminDeps, url);
        return;
      }

      const adminFreezeMatch = url.pathname.match(/^\/admin\/users\/([^/]+)\/withdrawals\/(freeze|unfreeze)$/);
      if (adminFreezeMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminWithdrawalFreezeRoute(
          req,
          res,
          adminDeps,
          decodeURIComponent(adminFreezeMatch[1]),
          adminFreezeMatch[2] as "freeze" | "unfreeze",
        );
        return;
      }

      const adminSignOutMatch = url.pathname.match(/^\/admin\/users\/([^/]+)\/sign-out$/);
      if (adminSignOutMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminSignOutUserRoute(req, res, adminDeps, decodeURIComponent(adminSignOutMatch[1]));
        return;
      }

      const adminUserMatch = url.pathname.match(/^\/admin\/users\/([^/]+)$/);
      if (adminUserMatch) {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminGetUserRoute(
          req,
          res,
          adminDeps,
          decodeURIComponent(adminUserMatch[1]),
        );
        return;
      }

      // A trip's chat, calls and trip code, and support's unlock: /admin/rides/:id/trip…
      if (await handleAdminTripRoute(req, res, { ...adminDeps, redis: redisCommandClient, sockets: registry, stellar }, url)) {
        return;
      }

      if (url.pathname === "/admin/rides") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminListRidesRoute(req, res, adminDeps, url);
        return;
      }

      // Home analytics and the Fees page: /admin/insights/* and /admin/fees/*.
      if (await handleAdminInsightsRoute(req, res, adminDeps, url)) {
        return;
      }

      // Where riders stop: datasets to download for Power BI or Python, and the funnel.
      if (await handleAdminDataRoute(req, res, adminDeps, url)) {
        return;
      }

      // Who brought whom: the Referrals page.
      if (await handleAdminReferralsRoute(req, res, adminDeps, url)) {
        return;
      }

      // The admin panel reports a screenshot attempt it noticed.
      if (await handleAdminSecurityRoute(req, res, adminDeps, url)) {
        return;
      }

      // Who is signed in, the team, roles and the activity timeline.
      if (await handleAdminTeamRoute(req, res, adminDeps, url)) {
        return;
      }

      // The support desk's look-ups: people and trips, with no money in them.
      if (await handleAdminDeskRoute(req, res, adminDeps, url)) {
        return;
      }

      // The database's own figures: slowest SQL, and table scans and dead rows.
      if (await handleAdminHealthSqlRoute(req, res, { ...adminDeps, redis: redisCommandClient }, url)) {
        return;
      }

      if (url.pathname === "/admin/health") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminHealthRoute(req, res, {
          ...adminDeps,
          redis: redisCommandClient,
          horizonUrl: stellarConfig?.horizonUrl ?? null,
        }, url);
        return;
      }

      if (url.pathname === "/admin/usage/services") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminServiceUsageRoute(req, res, { ...adminDeps, redisClient: redisCommandClient }, url);
        return;
      }

      if (url.pathname === "/admin/metrics/overview") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminOverviewRoute(req, res, adminDeps);
        return;
      }

      if (url.pathname === "/admin/metrics/timeseries") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminTimeseriesRoute(req, res, adminDeps, url);
        return;
      }

      if (url.pathname === "/admin/metrics/group-rides") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminGroupRideMetricsRoute(req, res, adminDeps);
        return;
      }

      if (url.pathname === "/admin/alerts") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminListAlertsRoute(req, res, adminDeps, url);
        return;
      }

      if (url.pathname === "/admin/alerts/count") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminAlertCountRoute(req, res, adminDeps);
        return;
      }

      const ackAlertMatch = url.pathname.match(
        /^\/admin\/alerts\/([^/]+)\/acknowledge$/,
      );
      if (ackAlertMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminAcknowledgeAlertRoute(
          req,
          res,
          adminDeps,
          decodeURIComponent(ackAlertMatch[1]),
        );
        return;
      }

      const resolveAlertMatch = url.pathname.match(
        /^\/admin\/alerts\/([^/]+)\/resolve$/,
      );
      if (resolveAlertMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminResolveAlertRoute(
          req,
          res,
          adminDeps,
          decodeURIComponent(resolveAlertMatch[1]),
        );
        return;
      }

      if (url.pathname === "/admin/metrics/cancellations") {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }
        await handleAdminCancellationsRoute(req, res, adminDeps);
        return;
      }
    }

    // ── Admin analytics routes ──────────────────────────────────────────────

    if (url.pathname === "/admin/analytics/platform") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminPlatformStatsRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/admin/analytics/drivers") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminDriverAnalyticsRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/admin/analytics/riders") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminRiderAnalyticsRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/admin/analytics/recent-rides") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminRecentRidesRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      });
      return;
    }

    if (url.pathname === "/admin/analytics/activity") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminUserActivityRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      }, url);
      return;
    }

    if (url.pathname === "/admin/analytics/app-activity") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminAppActivityRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      }, url);
      return;
    }

    if (url.pathname === "/admin/analytics/activity-feed") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleAdminActivityFeedRoute(req, res, {
        adminApiKey: process.env.ADMIN_API_KEY ?? '',
        jwtSecret: gatewayEnv.JWT_SECRET,
      }, url);
      return;
    }

    // GET /rides/:rideId/messages — chat history
    if (url.pathname.startsWith("/rides/") && url.pathname.endsWith("/messages")) {
      const chatMatch = url.pathname.match(/^\/rides\/([^/]+)\/messages$/);
      if (chatMatch) {
        if (req.method !== "GET") {
          sendMethodNotAllowed(res);
          return;
        }

        const handler = handleGetRideChatMessagesRoute({
          jwtSecret: gatewayEnv.JWT_SECRET,
          liveCallEnabled: gatewayEnv.LIVE_CALL_ENABLED,
        });
        await handler(req, res, { rideId: chatMatch[1] });
        return;
      }
    }

    // Bid again on an ended search (LATE_BIDS_ENABLED): a driver's list, the rider's late offers.
    if (url.pathname === "/drivers/ended-requests" || url.pathname.startsWith("/rides/late-offers")) {
      const handled = await handleLateBidsRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient, publisher, driverPhoto, tellDriver: (userId, type, payload) => registry.sendToUser(userId, type, payload) }, url);
      if (handled) return;
    }

    if (url.pathname === "/rides/active") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleActiveRideRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient, driverPhoto });
      return;
    }

    // POST /rides/:rideId/group — the rider's answer to a group ride offer
    // POST /rides/:rideId/group/counter — a rider in a group answering a driver's counter over their seat
    const groupCounterMatch = url.pathname.match(/^\/rides\/([^/]+)\/group\/counter$/);
    if (groupCounterMatch) {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleGroupCounterRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient, publisher }, decodeURIComponent(groupCounterMatch[1]));
      return;
    }

    const groupAnswerMatch = url.pathname.match(/^\/rides\/([^/]+)\/group$/);
    if (groupAnswerMatch) {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleGroupAnswerRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient }, decodeURIComponent(groupAnswerMatch[1]));
      return;
    }

    // POST /rides/:rideId/waiting — the waiting price (rider or assigned driver)
    const waitingDealMatch = url.pathname.match(/^\/rides\/([^/]+)\/waiting$/);
    if (waitingDealMatch) {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleWaitingDealRoute(req, res, { jwtSecret: gatewayEnv.JWT_SECRET, redisClient: redisCommandClient }, decodeURIComponent(waitingDealMatch[1]));
      return;
    }

    // GET /rides/:rideId — single ride detail (after the fixed /rides/* paths)
    const rideDetailMatch = url.pathname.match(/^\/rides\/([^/]+)$/);
    if (rideDetailMatch && !["estimate", "history", "active"].includes(rideDetailMatch[1])) {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleGetRideRoute(
        req,
        res,
        { jwtSecret: gatewayEnv.JWT_SECRET },
        decodeURIComponent(rideDetailMatch[1]),
      );
      return;
    }

    if (url.pathname === "/rides/estimate") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleRideEstimateRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        routePlanner,
      });

      return;
    }

    if (url.pathname === "/rides/history") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleRiderRideHistoryRoute(
        req,
        res,
        {
          jwtSecret: gatewayEnv.JWT_SECRET,
        },
        url,
      );

      return;
    }

    if (url.pathname === "/scheduled-rides") {
      if (req.method === "GET") {
        await handleListScheduledRidesRoute(req, res, scheduledRideDeps, url);
        return;
      }

      if (req.method === "POST") {
        await handleCreateScheduledRideRoute(req, res, scheduledRideDeps);
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    if (url.pathname.startsWith("/scheduled-rides/")) {
      const scheduledRideMatch = url.pathname.match(
        /^\/scheduled-rides\/([^/]+)\/cancel$/,
      );

      if (!scheduledRideMatch) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleCancelScheduledRideRoute(
        req,
        res,
        scheduledRideDeps,
        decodeURIComponent(scheduledRideMatch[1]),
      );

      return;
    }

    if (url.pathname === "/group-rides/requests") {
      if (req.method === "GET") {
        await handleListGroupRideMatchRequestsRoute(req, res, groupRideDeps, url);
        return;
      }

      if (req.method === "POST") {
        await handleCreateGroupRideMatchRequestRoute(req, res, groupRideDeps);
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    // POST /group-rides/selfie — the group ride selfie for the live offer (taken once, reused)
    if (url.pathname === "/group-rides/selfie") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }
      await handleGroupLiveSelfieRoute(req, res, groupRideDeps);
      return;
    }

    if (url.pathname === "/group-rides/face-check") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGroupRideFaceCheckRoute(req, res, groupRideDeps);
      return;
    }

    if (url.pathname.startsWith("/group-rides/requests/")) {
      const uploadUrlMatch = url.pathname.match(
        /^\/group-rides\/requests\/([^/]+)\/face-upload-url$/,
      );
      if (uploadUrlMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        await handleCreateGroupRideFaceUploadUrlRoute(
          req,
          res,
          groupRideDeps,
          decodeURIComponent(uploadUrlMatch[1]),
        );
        return;
      }

      const completeUploadMatch = url.pathname.match(
        /^\/group-rides\/requests\/([^/]+)\/face-upload-complete$/,
      );
      if (completeUploadMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        await handleCompleteGroupRideFaceUploadRoute(
          req,
          res,
          groupRideDeps,
          decodeURIComponent(completeUploadMatch[1]),
        );
        return;
      }

      const cancelMatch = url.pathname.match(
        /^\/group-rides\/requests\/([^/]+)\/cancel$/,
      );
      if (cancelMatch) {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        await handleCancelGroupRideMatchRequestRoute(
          req,
          res,
          groupRideDeps,
          decodeURIComponent(cancelMatch[1]),
        );
        return;
      }

      const requestMatch = url.pathname.match(/^\/group-rides\/requests\/([^/]+)$/);
      if (!requestMatch) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (req.method === "GET") {
        await handleGetGroupRideMatchRequestRoute(
          req,
          res,
          groupRideDeps,
          decodeURIComponent(requestMatch[1]),
        );
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    if (url.pathname.startsWith("/wallet-page/")) {
      const handled = await handleWalletPageRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        paymentsClient,
        publisher,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
        notifyUser: notifyUserOnWhatsapp,
      }, url);
      if (handled) return;
    }

    if (url.pathname === "/wallet/security" || url.pathname.startsWith("/wallet/pin")) {
      const handled = await handleWalletSecurityRoute(req, res, {
        jwtSecret: gatewayEnv.JWT_SECRET,
        redisClient: redisCommandClient,
        resendApiKey: gatewayEnv.RESEND_API_KEY,
        notifyUser: notifyUserOnWhatsapp,
      }, url);
      if (handled) return;
    }

    if (url.pathname === "/webhooks/paystack") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handlePaystackWebhookRoute(req, res, {
        publisher,
        paymentsClient,
        redisClient: redisCommandClient,
      });

      return;
    }

    if (url.pathname === "/wallet/overview") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleWalletOverviewRoute(req, res, walletDeps);
      return;
    }

    if (url.pathname === "/wallet/deposit-info") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleWalletDepositInfoRoute(req, res, walletDeps);
      return;
    }

    if (url.pathname === "/wallet/deposit-preview") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleWalletDepositPreviewRoute(req, res, walletDeps, url);
      return;
    }

    if (url.pathname === "/wallet/provision-virtual-account") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleProvisionVirtualAccountRoute(req, res, walletDeps);
      return;
    }

    if (url.pathname === "/wallet/transactions") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleWalletTransactionsRoute(req, res, walletDeps, url);
      return;
    }

    if (url.pathname === "/wallet/withdrawals/bank-networks") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleListWithdrawalBankNetworksRoute(req, res, walletDeps, url);
      return;
    }

    if (url.pathname === "/wallet/withdrawals/verify-bank-account") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleVerifyWithdrawalBankAccountRoute(req, res, walletDeps);
      return;
    }

    if (url.pathname === "/wallet/withdrawals") {
      if (req.method === "GET") {
        await handleListWalletWithdrawalsRoute(req, res, walletDeps, url);
        return;
      }

      if (req.method === "POST") {
        await handleCreateWalletWithdrawalRoute(req, res, walletDeps);
        return;
      }

      sendMethodNotAllowed(res);
      return;
    }

    if (url.pathname.startsWith("/wallet/withdrawals/")) {
      const withdrawalMatch = url.pathname.match(/^\/wallet\/withdrawals\/([^/]+)$/);

      if (!withdrawalMatch) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetWalletWithdrawalRoute(
        req, res, walletDeps, decodeURIComponent(withdrawalMatch[1]),
      );
      return;
    }

    // ── KYC routes ──────────────────────────────────────────────────────────
    if (url.pathname === "/kyc/status") {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleGetKycStatusRoute(req, res, kycDeps);
      return;
    }

    if (url.pathname === "/kyc/verify") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return;
      }

      await handleVerifyKycRoute(req, res, kycDeps);
      return;
    }

    // ── Widget static files ──────────────────────────────────────────────────
    if (req.method === "GET" && url.pathname.startsWith("/widget/")) {
      await serveWidgetFile(url.pathname, res);
      return;
    }

    sendJson(res, 404, {
      error: "Not found",
    });
    } catch (error) {
      console.error("[http] unhandled request error", {
        method: req.method ?? null,
        path: getSafePathForLog(url),
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });

      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
        return;
      }

      res.destroy(error instanceof Error ? error : undefined);
    }
  }));

  // A bid withdrawn when its driver goes offline leaves the ride page and the chat's offer list too.
  const whatsappSenderForBids =
    gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
      ? {
          metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
          metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
          offersFlowId: gatewayEnv.WHATSAPP_OFFERS_FLOW_ID,
          legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
          flowTokenSecret: gatewayEnv.JWT_SECRET,
          offersFormFlowId: gatewayEnv.WHATSAPP_OFFERS_FORM_FLOW_ID,
          quickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
          riderIdFor: (phone: string) => lookupUserIdByPhone(redisCommandClient, phone),
        }
      : undefined;

  const dropWithdrawnBid = (rideId: string, riderId: string, driverId: string) =>
    dropBidFromWhatsappRide({ redisClient: redisCommandClient, whatsappNotifier: whatsappSenderForBids }, rideId, riderId, driverId);
  onDriverOwing = (userId) => {
    void pullBidsOfOwingDriver(redisCommandClient, userId, (driverUserId) => withdrawDriverFromMarket(registry, driverUserId, dropWithdrawnBid, 'driver_owes'))
      .catch((error) => console.warn('[cash] could not take back an owing driver\'s bids', { userId, error: error instanceof Error ? error.message : String(error) }));
  };

  createGatewayWebSocketServer({
    server,
    dropWithdrawnBid,
    jwtSecret: gatewayEnv.JWT_SECRET,
    allowedOrigins,
    idleTimeoutMs: Number(gatewayEnv.WS_IDLE_TIMEOUT_MS),
    registry,
    publisher,
    routePlanner,
    redis: redisCommandClient,
    driverStatusPushes: gatewayEnv.DRIVER_STATUS_PUSHES_ENABLED,
    maxPayloadBytes: gatewayEnv.WS_MAX_PAYLOAD_BYTES,
    rateLimitPerSecond: gatewayEnv.WS_RATE_LIMIT_PER_SECOND,
    rateLimitBurst: gatewayEnv.WS_RATE_LIMIT_BURST,
    maxPendingUpgrades: gatewayEnv.WS_MAX_PENDING_UPGRADES,
    verboseLog: gatewayEnv.WS_VERBOSE_LOG,
    tripChat,
    pageOrigins,
  });

  // Jobs that must run once, however many gateway processes there are.
  const leader = createLeaderLock(redisCommandClient, registry.instanceId);

  const outboxPublisher = startOutboxPublisher({
    producer: asRawProducer(producer),
    intervalMs: 2_000,
    batchSize: 100,
    shouldRun: leader.isLeader,
  });

  // Referral rewards are told as a push and in-app; a chat-only rider in the chat (Meta settings set).
  configureReferralNotices({
    publisher,
    whatsapp: gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
      ? { metaAccessToken: gatewayEnv.META_ACCESS_TOKEN, metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID }
      : undefined,
  });
  const referralJobs = startReferralJobs(leader.isLeader);
  const stopStellarJob = stellar ? startStellarJob(stellar, leader.isLeader) : () => undefined;
  const stopEscrowJob = escrow ? startEscrowJob(escrow, leader.isLeader) : () => undefined;
  const stopMainnetJob = mainnetWallet ? startMainnetJob(mainnetWallet, leader.isLeader) : () => undefined;
  const stopHoldSweeper = startHoldSweeper(leader.isLeader);
  const stopBusynessJob = startBusynessJob(redisCommandClient, leader.isLeader);
  const stopSurgeJob = startSurgeJob(redisCommandClient, leader.isLeader);
  const stopHourCurveJob = startHourCurveJob(leader.isLeader);
  const stopEventsJob = startEventsJob(redisCommandClient, leader.isLeader);
  // Admin Mail sends to many people: a batch of 100 every few seconds, one process.
  // MAIL_BULK_VIA=own: mail to many people leaves through our own mail server (one sender per mailbox with a key).
  const ownSenders = new Map(mailBoxes(gatewayEnv).map((b) => [b.id, new OwnSender(new JmapMailbox(b, gatewayEnv.MAIL_JMAP_URL))] as const));
  const stopMailBulkJob = startMailBulkJob({
    store: mailBulkClient,
    resendApiKey: gatewayEnv.RESEND_API_KEY,
    baseUrl: gatewayEnv.APP_BASE_URL,
    via: gatewayEnv.MAIL_BULK_VIA,
    own: (box) => ownSenders.get(box) ?? null,
  }, leader.isLeader);
  if (gatewayEnv.MAIL_BULK_VIA === 'own') console.info('[admin-mail] mail to many people goes through our own mail server', { boxes: [...ownSenders.keys()] });
  // Rain at each zone every 15 minutes, for pricing (needs the Weather API enabled on the Google key).
  const stopWeatherJob = startWeatherJob(redisCommandClient, gatewayEnv.GOOGLE_MAPS_API_KEY, leader.isLeader);
  const stopPaperReminders = startPaperReminderJob({ publisher }, leader.isLeader, () => lagosToday());
  // Mr James's in-app messages (26 Dec 2026): LIFECYCLE_MESSAGES off (default) | preview | on; every 5 minutes, one process.
  const stopLifecycleJob = startLifecycleJob({ publisher }, leader.isLeader);
  // Always online (1 Jan 2027): silent wakes for consented drivers; AUTO_ONLINE off (default) | shadow | on, one process.
  const stopAutoOnlineJob = startAutoOnlineJob({ publisher }, leader.isLeader);
  // Driver campaigns: batch SMS/push delivery and online-quest reconciliation/payout, one process.
  const stopCampaignJob = startCampaignJob({ publisher }, leader.isLeader);
  // Face checks past their 2 minutes end (the ride goes back to the search); frames older than 30 days are deleted.
  const faceSweep = setInterval(() => {
    void leader.isLeader().then((lead) => (lead ? sweepFaceChecks(faceChecks) : null)).catch((error) => console.warn('[face-check] sweep failed', { error: error instanceof Error ? error.message : String(error) }));
  }, 15_000);
  faceSweep.unref();
  // Crypto checks no webhook settled, and reviews waiting over 5 minutes (emailed again): every minute, one process.
  const cryptoKycJob = cryptoKyc
    ? setInterval(() => {
        void leader.isLeader().then((lead) => (lead ? cryptoKyc.runJobs() : null)).catch((error) => console.warn("[crypto-kyc] jobs", { error: error instanceof Error ? error.message : String(error) }));
      }, 60_000)
    : null;
  cryptoKycJob?.unref();
  // Linq orders no webhook settled: every minute, one process.
  const linqJob = linq
    ? setInterval(() => {
        void leader.isLeader().then((lead) => (lead ? linq.runJobs() : null)).catch((error) => console.warn("[linq] jobs", { error: error instanceof Error ? error.message : String(error) }));
      }, 60_000)
    : null;
  linqJob?.unref();
  const stopHealthJobs = startHealthJobs({
    redis: redisCommandClient,
    recorder: healthStats,
    instanceId: registry.instanceId,
    sockets: () => registry.connectionCount,
    isLeader: leader.isLeader,
    horizonUrl: stellarConfig?.horizonUrl ?? null,
    // ride-service (offers, bookings) and this gateway's own consumer group.
    kafkaLag: () => consumerLag(["ride-service", sharedEnv.KAFKA_CLIENT_ID]),
  });
  if (stellar) {
    void stellar.ensureOperations()
      .then((ops) => console.info("[stellar] testnet on; operations account", { publicKey: ops.publicKey }))
      .catch((error) => console.warn("[stellar] operations account not ready yet", { error: error instanceof Error ? error.message : String(error) }));
  }

  await startGatewayKafkaConsumer({
    consumer,
    driverStatusPushes: gatewayEnv.DRIVER_STATUS_PUSHES_ENABLED,
    driverPhoto,
    routePlanner,
    registry,
    publisher,
    redisClient: redisCommandClient,
    whatsappNotifier:
      gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
        ? {
            metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
            metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
            offersFlowId: gatewayEnv.WHATSAPP_OFFERS_FLOW_ID,
            legacyFlowsEnabled: gatewayEnv.WHATSAPP_LEGACY_FLOWS_ENABLED,
            flowTokenSecret: gatewayEnv.JWT_SECRET,
            offersFormFlowId: gatewayEnv.WHATSAPP_OFFERS_FORM_FLOW_ID,
            quickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
            riderIdFor: (phone: string) => lookupUserIdByPhone(redisCommandClient, phone),
            // The waiting messages open the meter on the ride page.
            ridePageUrl: (riderId: string) => ridePageUrl(buildMetaWhatsappDeps(), riderId),
            // Live call on: "driver is here" carries Chat or call (the trip page) instead of the driver's number.
            liveCallPageUrl: gatewayEnv.LIVE_CALL_ENABLED && gatewayEnv.APP_BASE_URL
              ? (riderId: string, rideId: string) => tripPageUrl(gatewayEnv.APP_BASE_URL!, gatewayEnv.JWT_SECRET, riderId, rideId)
              : undefined,
          }
        : undefined,
    kycStorage: driverKycStorage ?? undefined,
    // A rider who tapped a driver and went to add money: the deposit confirms the ride.
    onWhatsappDeposit: createWhatsappDepositFinisher(buildMetaWhatsappDeps()),
    stellar,
    // With the escrow's paymaster, listed testers hold 0 XLM: the XLM copy of a fare is not for a ride of theirs.
    stellarNotFor: escrow ? (userIds: string[]) => escrow.keepsAtZero(userIds) : undefined,
    // "Trip started" says the trip may be recorded while the server records trips.
    tripsMayBeRecorded: Boolean(gatewayEnv.TRIP_RECORDING_ENABLED && tripRecordingStorage),
    ridePageUrlFor: (userId: string) => ridePageUrl(buildMetaWhatsappDeps(), userId),
    // The ride page's news, told to the chat once the rider has left the page.
    ridePageChat: (event) => sayRidePageEventInChat(buildMetaWhatsappDeps(), event),
    isLeader: leader.isLeader,
    faceChecks,
  });

  // Riders stuck in the group matching pool get a "still waiting?" check-in
  // (reply: normal / wait / cancel group) instead of silence.
  startGroupRideWaitNudgeSweep({
    redisClient: redisCommandClient,
    whatsappNotifier:
      gatewayEnv.META_ACCESS_TOKEN && gatewayEnv.META_PHONE_NUMBER_ID
        ? {
            metaAccessToken: gatewayEnv.META_ACCESS_TOKEN,
            metaPhoneNumberId: gatewayEnv.META_PHONE_NUMBER_ID,
            flowTokenSecret: gatewayEnv.JWT_SECRET,
            quickActionsFlowId: gatewayEnv.WHATSAPP_QUICK_ACTIONS_FLOW_ID,
            riderIdFor: (phone: string) => lookupUserIdByPhone(redisCommandClient, phone),
          }
        : undefined,
  });

  const port = Number(gatewayEnv.PORT);

  await new Promise<void>((resolve) => {
    startLocationHistoryCleanup(gatewayEnv.LOCATION_HISTORY_DAYS);

    server.listen(port, () => {
      console.log(`[api-gateway] listening on :${port}`);
      resolve();
    });
  });

  // First: let go of the sockets and the job lock while Redis is still connected.
  onShutdown(async () => {
    await walletLive?.stop();
    tripChat.stop();
    stopStellarJob();
    stopEscrowJob();
    stopMainnetJob();
    stopMainnetPrices();
    stopHoldSweeper();
    stopBusynessJob();
    stopSurgeJob();
    stopHourCurveJob();
    stopEventsJob();
    stopMailBulkJob();
    stopWeatherJob();
    stopPaperReminders();
    stopLifecycleJob();
    stopAutoOnlineJob();
    stopCampaignJob();
    stopPricingSync();
    stopHealthJobs();
    await leader.release();
    await registry.shutdown();
  });

  onShutdown(async () => {
    await closeServer(server);
  });

  onShutdown(async () => {
    await dispatcherQueue.close();
  });

  onShutdown(async () => {
    await dispatcherRedis.quit();
  });

  onShutdown(async () => {
    outboxPublisher.shutdown();
  });

  onShutdown(async () => {
    referralJobs.shutdown();
  });

  onShutdown(async () => {
    await producer.disconnect();
  });

  onShutdown(async () => {
    await consumer.disconnect();
  });

  onShutdown(async () => {
    await redisSubscriberClient.disconnect();
  });

  onShutdown(async () => {
    await redisCommandClient.disconnect();
  });
}

process.on("unhandledRejection", (reason) => {
  console.error("[api-gateway] unhandled rejection", {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

process.on("uncaughtException", (error) => {
  console.error("[api-gateway] uncaught exception", {
    message: error.message,
    stack: error.stack,
  });
  process.exit(1);
});

bootstrap().catch((error) => {
  console.error("[api-gateway] Failed to start:", error);
  process.exit(1);
});
