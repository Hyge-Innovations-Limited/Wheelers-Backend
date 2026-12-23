import { cashRidesEnabled, formatTripId, lagosWhen } from '@wheleers/config';
import { chatClient, driverClient, rideClient, tripCodeClient, userClient, virtualAccountClient } from '@wheleers/db';
import { createWalletPageToken, DEPOSIT_PAGE_TOKEN_TTL_SECONDS } from '../auth/local';
import type { RidePageChatEvent } from '../http/ride-page.route';
import { confirmRideWithOffer, offerKey } from '../rides/whatsapp-ride.service';
import { cancelRiderSos, raiseRiderSos } from '../safety/rider-sos';
import { appendWhatsappConversation } from '../LLM/conversation-store';
import { logActivity } from '../analytics/log-activity';
import { getActiveRide, clearActiveRide, getBids, storeLastBatch, getRideState, getRideMeta, getGroupSeat, storePendingAccept, markOffersMessageSent, getPendingAccept, clearPendingAccept, isRidePageOpen, whatsappWindowEnd, holdChatUntilAnswered } from '../whatsapp-flows/bid-state';
import { ChatUnreachableError, sendScheduledStartTemplate } from './scheduled-template';
import type { WhatsappBid } from '../whatsapp-flows/bid-state';
import { deferUntilPageLeft } from '../whatsapp-flows/page-catchup';
import { tripLines as sharedTripLines } from '../whatsapp-flows/trip-text';
import { formatBidList, sendOffersInChat, sortOffers, withOnChain } from '../whatsapp-flows/whatsapp-notifier';
import { MetaWhatsappRouteDeps } from './deps';
import { sendInteractive, sendInteractiveForId, sendMetaLinkButton, sendMetaReply } from './send';
import { rememberRideCard } from '../trip-chat/card-status';
import { ridePageUrl, sendSearchStarted } from './trip';
import { loadTripChat } from '../trip-chat/access';
import { tripPageUrl } from '../trip-chat/whatsapp';

export interface ConfirmedRideForChat {
  driverId: string; driverName: string; driverPhone: string; driverRating: number; totalRides: number;
  vehicleModel: string; vehiclePlate: string; etaSeconds: number; fareNgn: number;
  pickupAddress?: string; destAddress?: string; stopAddresses?: string[];
  /** The short trip ID, e.g. WH-01234. Filled in by sendRideConfirmation when absent. */
  tripId?: string | null;
  /** The 4 digits the rider gives the driver to start the trip. */
  tripCode?: string | null;
  /** Paid from the rider's Stellar (testnet) balance, not their naira wallet. */
  paidWithXlm?: { amountXlm: string; ngnPerXlm: number; unit?: string };
  /** Paid to the driver in cash in the car (nothing held). */
  paidInCash?: true;
  /** Booked ahead: its pickup time. The chat says "Ride booked"; the live card comes when it goes live. */
  bookedAheadFor?: string;
}

/** "9:30 AM", "Tomorrow, 9:30 AM" or "Sat 27 Dec, 9:30 AM" (Lagos). */
function bookedWhen(iso: string): string {
  return lagosWhen(new Date(iso));
}

/**
 * A ride for later booked ahead (Timi, 23 Dec 2026): who, when, the money held, reminders, and the page to cancel.
 * No trip card yet: it comes when the ride goes live, 15 min before pickup.
 */
export function rideBookedAheadText(ride: ConfirmedRideForChat): string {
  const when = bookedWhen(ride.bookedAheadFor!);
  const car = [ride.vehicleModel, ride.vehiclePlate].filter(Boolean).join(', ');
  const first = ride.driverName.trim().split(/\s+/)[0] || 'Your driver';
  return [
    `*Ride booked.* ${first}${car ? ` (${car})` : ''} picks you up ${when.includes(',') ? when : `at ${when}`}.`,
    `₦${Math.round(ride.fareNgn).toLocaleString('en-NG')} is held in your wallet.`,
    'We remind you from 1 hour before. Cancelling is free.',
  ].join('\n');
}

/** An old offer tapped, or a payment for a search that is over: one message for all of them. */
export const SEARCH_ENDED_REPLY = 'That search has ended. Nothing was charged.\n\nReply *search again* for the same trip, or send a new one.';

export const SOS_REPLY_ID = 'ride_sos';

export const SOS_CANCEL_REPLY_ID = 'ride_sos_cancel';

export const TRACK_REPLY_ID = 'ride_track';

export const CHAT_REPLY_ID = 'ride_chat';

/** The third button. WhatsApp allows 20 characters. */
export function chatButtonTitle(deps: Pick<MetaWhatsappRouteDeps, 'liveCallEnabled'>): string {
  return deps.liveCallEnabled ? 'Chat or call driver' : 'Chat with driver';
}

/** A signed URL for one of a driver's KYC photos. Null when there is none, storage is off, or it fails. */
export async function driverPhotoUrl(deps: MetaWhatsappRouteDeps, driverId: string, which: 'selfie' | 'car'): Promise<string | null> {
  if (!deps.driverKycStorage) return null;
  try {
    const kyc = await driverClient.findKycSubmission(driverId);
    const key = which === 'selfie' ? kyc?.selfieKey : kyc?.vehicleImageKeys?.[0];
    return key ? await deps.driverKycStorage.getSignedUrl(key) : null;
  } catch {
    return null;
  }
}

/* ── quick actions: the menu, history, repeat / reverse ─────────────────── */

/** Everything about the ride, as one tidy list — the text under the driver's photo. */
export function rideDetailsText(ride: ConfirmedRideForChat, options: { chat?: 'chat' | 'chat_and_call' } = {}): string {
  return [
    // "Booked", not "confirmed & paid": the fare is held, and paid when they arrive.
    `*Your ride is booked*`,
    ``,
    `*YOUR DRIVER*`,
    `${ride.driverName} · ★${ride.driverRating.toFixed(1)} · ${ride.totalRides.toLocaleString()} rides`,
    // No phone number: calls and messages go through Wheelers (Chat or call driver).
    ``,
    `*THE CAR*`,
    `${ride.vehicleModel} · plate *${ride.vehiclePlate}*`,
    `Check the plate before you get in.`,
    ``,
    ...(ride.tripCode ? [`*TRIP CODE: ${ride.tripCode}*`, `Give this to your driver when you get in. They can't start the trip without it.`, ``] : []),
    // No trip ID in the chat: riders never need it (admin and the Excel keep it).
    `*YOUR TRIP*`,
    ...(ride.pickupAddress && ride.destAddress
      ? sharedTripLines({ pickupAddress: ride.pickupAddress, destAddress: ride.destAddress, stops: (ride.stopAddresses ?? []).map((address) => ({ address })) })
      : []),
    ``,
    ride.paidWithXlm
      ? `Fare ₦${ride.fareNgn.toLocaleString()} · *${ride.paidWithXlm.amountXlm} ${ride.paidWithXlm.unit ?? 'XLM'}* from your Stellar wallet, paid when you arrive`
      : ride.paidInCash
        ? `Fare ₦${ride.fareNgn.toLocaleString()} · *pay your driver in cash* when you arrive`
        : `Fare ₦${ride.fareNgn.toLocaleString()} · held in your wallet, paid when you arrive`,
    `Arriving in about ${Math.max(1, Math.ceil(ride.etaSeconds / 60))} min`,
    ``,
    ...(options.chat === 'chat_and_call'
      ? [`*Chat or call driver*: reach ${ride.driverName.split(' ')[0] || 'your driver'} through Wheelers.`]
      : options.chat === 'chat' ? [`*Chat with driver*: message ${ride.driverName.split(' ')[0] || 'your driver'} through Wheelers.`] : []),
    `*SOS*: feel unsafe? One tap alerts our safety team with your trip and location.`,
  ].join('\n').slice(0, 1024);   // WhatsApp's limit for a button message's body
}

/**
 * "Your ride is confirmed" — TWO messages, the same from the chat, the offers
 * form and the page:
 *
 * ONE message: the DRIVER'S photo on top, every detail under it, and two
 * buttons — Track live trip, SOS.
 *
 * A face is what the rider needs now; the car matters later, at the kerb, so
 * its photo rides on "has arrived" instead (sendDriverArrivedNotification).
 * This used to be two messages and the card wore the car.
 *
 * WhatsApp gives a message ONE link button or up to three reply buttons, never
 * both. Two buttons means reply buttons, and a reply button cannot open a link —
 * so SOS acts on the tap, and Track live trip answers with the map's link button
 * (handleRideCardTap). That one extra message is the price of the second button.
 *
 * No photo on file, or WhatsApp refuses the picture → the same card without it;
 * refuses that too → plain text. The details always arrive.
 */
export async function sendRideConfirmation(
  deps: MetaWhatsappRouteDeps,
  userId: string,
  phone: string,
  ride: ConfirmedRideForChat,
): Promise<string> {
  if (ride.bookedAheadFor) {
    const text = rideBookedAheadText(ride);
    const url = ridePageUrl(deps, userId);
    const sent = url ? await sendMetaLinkButton(deps, phone, text, 'Manage ride', url).catch(() => false) : false;
    if (!sent) await sendMetaReply(deps, phone, text);
    return text;
  }
  const selfieUrl = await driverPhotoUrl(deps, ride.driverId, 'selfie');
  // The ride was assigned a moment ago, so it is the rider's active ride: its trip ID goes on the card.
  const active = await rideClient.findActiveByRider(userId).catch(() => null);
  const tripId = ride.tripId ?? formatTripId(active?.tripNumber);
  // The trip code, on the card the rider already gets: no extra message. Not for a group seat.
  const groupSeat = active?.id ? await getGroupSeat(deps.redisClient, active.id).catch(() => null) : null;
  const tripCode = ride.tripCode ?? (active?.id && !groupSeat ? await tripCodeClient.ensure(active.id).catch(() => null) : null);
  const details = rideDetailsText({ ...ride, tripId, tripCode }, deps.appBaseUrl ? { chat: deps.liveCallEnabled ? 'chat_and_call' : 'chat' } : {});

  const card = (photo: string | null) => ({
    type: 'button',
    ...(photo ? { header: { type: 'image', image: { link: photo } } } : {}),
    body: { text: details },
    action: {
      buttons: [
        ...(deps.appBaseUrl ? [{ type: 'reply', reply: { id: TRACK_REPLY_ID, title: 'Track live trip' } }] : []),
        ...(deps.appBaseUrl ? [{ type: 'reply', reply: { id: CHAT_REPLY_ID, title: chatButtonTitle(deps) } }] : []),
        { type: 'reply', reply: { id: SOS_REPLY_ID, title: 'SOS' } },
      ],
    },
  });
  // A photo Meta refuses (an expired link, a format it dislikes) must not cost
  // the rider their driver's details: the same card goes again without it.
  const withPhoto = selfieUrl !== null ? await sendInteractiveForId(deps, phone, card(selfieUrl)) : null;
  const sentId = withPhoto ?? await sendInteractiveForId(deps, phone, card(null));
  if (sentId === null) {
    await sendMetaReply(deps, phone, details);
    return details;
  }
  // The card is the one message: it carries the trip's status light (🟢 now,
  // 💬 / 📞 when the driver writes or calls). The chat link is NOT sent with it
  // any more — one message too many; "Chat or call driver" on the card sends it
  // when the rider wants it, and the light moves onto that message.
  if (active?.id && sentId) await lightTrip(deps, active.id, phone, sentId);
  return details;
}

/**
 * The ride card's buttons, and "I'm safe". Answered whatever else the chat is
 * doing. SOS gets one short message: a person who has just asked for help must
 * see that it was heard — and one who slipped needs the way to take it back.
 */
export async function handleRideCardTap(deps: MetaWhatsappRouteDeps, userId: string, phone: string, replyId: string): Promise<void> {
  if (replyId === TRACK_REPLY_ID) {
    const url = ridePageUrl(deps, userId);
    if (url) await sendMetaLinkButton(deps, phone, 'Follow your driver live.', 'Open live map', url);
    return;
  }
  if (replyId === CHAT_REPLY_ID) {
    await sendTripChatLink(deps, userId, phone);
    return;
  }
  if (replyId === SOS_CANCEL_REPLY_ID) {
    const withdrawn = await cancelRiderSos(userId);
    await sendMetaReply(deps, phone, withdrawn ? "Glad you're safe. We've closed the alert." : "You don't have an open alert. Tap *SOS* on your ride card if you ever need us.");
    return;
  }
  const { alreadyOpen } = await raiseRiderSos(userId);
  logActivity({ userId, eventType: 'safety_alert_raised', source: 'whatsapp', metadata: { alreadyOpen } });
  const text = `*${alreadyOpen ? 'We already have your SOS' : "We've got your SOS"}.* Our safety team can see your trip, your driver and where you are.\n\nIn immediate danger? Call *112*.`;
  const sent = await sendInteractive(deps, phone, {
    type: 'button',
    body: { text },
    action: { buttons: [{ type: 'reply', reply: { id: SOS_CANCEL_REPLY_ID, title: "I'm safe" } }] },
  });
  if (!sent) await sendMetaReply(deps, phone, text);
}

/** Put the trip's status light on this message (and take it off any other). */
async function lightTrip(deps: MetaWhatsappRouteDeps, rideId: string, phone: string, messageId: string): Promise<void> {
  if (!messageId || !deps.metaAccessToken || !deps.metaPhoneNumberId) return;
  await rememberRideCard(
    { redis: deps.redisClient, meta: { metaAccessToken: deps.metaAccessToken, metaPhoneNumberId: deps.metaPhoneNumberId } },
    rideId, phone, messageId,
  ).catch((error) => console.warn('[ride-card] status light not set', { error: error instanceof Error ? error.message : String(error) }));
}

/** The chat message's text: who to reach, and what the light on it means. */
export function tripChatLinkText(driverFirstName: string, liveCall: boolean): string {
  return [
    `${liveCall ? 'Chat or call' : 'Chat with'} *${driverFirstName}*, your driver, through Wheelers.`,
    ``,
    `This message shows your trip: 🟢 on the way · 💬 new message${liveCall ? ' · 📞 calling' : ''}.`,
  ].join('\n');
}

/**
 * "Chat or call driver": the link to the Trip chat page, sent whenever the
 * rider taps it on the ride card (links expire). The newest one
 * carries the trip's status light. After the trip, the rider is told the
 * chat has closed and where to go instead. The message id when a chat
 * message went out, else null.
 */
export async function sendTripChatLink(deps: MetaWhatsappRouteDeps, userId: string, phone: string, rideId?: string): Promise<string | null> {
  const latest = rideId ? { id: rideId } : await chatClient.latestTripOfRider(userId).catch(() => null);
  const info = latest ? await loadTripChat(latest.id).catch(() => null) : null;
  if (!info || !info.driver || !deps.appBaseUrl) {
    if (rideId) return null;   // sent with the card: the card then carries the light, no "no trip" message
    await sendMetaReply(deps, phone, "You don't have a driver right now. Once a driver accepts your ride, you can chat or call them here.");
    return null;
  }
  if (!info.open) {
    if (rideId) return null;
    await sendMetaReply(deps, phone, `Your chat with ${info.driver.firstName} closed when the trip ended.

Left something in the car? Tap *Quick Actions*, then *Contact support*.`);
    return null;
  }
  const url = tripPageUrl(deps.appBaseUrl, deps.jwtSecret, userId, info.rideId);
  const text = tripChatLinkText(info.driver.firstName, Boolean(deps.liveCallEnabled));
  const button = deps.liveCallEnabled ? 'Chat or call' : 'Open chat';
  const sentId = await sendInteractiveForId(deps, phone, {
    type: 'cta_url',
    body: { text },
    action: { name: 'cta_url', parameters: { display_text: button, url } },
  });
  if (sentId === null) {
    // Meta refused the button: the plain link still gets through, without the light.
    await sendMetaLinkButton(deps, phone, text, button, url);
    return null;
  }
  await lightTrip(deps, info.rideId, phone, sentId);
  return sentId || null;
}

/**
 * What happened on the bidding page, told to the chat. The page is where the
 * rider acts; the chat is the record — and where the driver's details need to
 * be when the page is closed and the car is outside.
 */
/** Said when a search is cancelled from the page or a form. Sent as a plain reply, so Quick Actions is on it. */
export const SEARCH_CANCELLED_REPLY = 'Search cancelled — nothing was charged.\n\nTap *Quick Actions* to book again, or just send your next trip.';

/**
 * The page's events, told to the chat only once the rider has left the page
 * (page-catchup): while they are on it, the page is where they see it. A
 * search they cancelled there is not told at all — they did it.
 */
export function createRidePageChatNotifier(deps: MetaWhatsappRouteDeps) {
  return async (event: RidePageChatEvent): Promise<void> => {
    if (!event.phone) return;
    if (event.kind === 'search_cancelled') {
      await appendWhatsappConversation(deps.redisClient, event.phone, [
        { role: 'user', content: '[cancelled the search on the offers page]' },
      ]).catch(() => undefined);
      return;
    }
    const rideId = event.kind === 'search_started' ? event.rideId : event.ride.rideId;
    await deferUntilPageLeft(deps.redisClient, event.userId, { kind: event.kind, rideId, event: event as unknown as Record<string, unknown> });
  };
}

/** Says a page event in the chat now: the catch-up, once the rider has left the page. */
export async function sayRidePageEventInChat(deps: MetaWhatsappRouteDeps, event: RidePageChatEvent): Promise<void> {
  {
    if (!event.phone) return;

    if (event.kind === 'search_started') {
      // A ride for later starting outside the rider's 24 h window: only the approved template reaches
      // them there. Never a plain message (it would not arrive): no template sent, the caller is told.
      if (event.scheduled && !(await whatsappWindowEnd(deps.redisClient, event.userId).catch(() => null))) {
        if (!(await sendScheduledStartTemplate(deps, event.userId, event.phone, event))) throw new ChatUnreachableError();
        // Until they answer or tap it, plain messages fail: the first offer adds no bubble, and what the
        // chat would say about this ride waits for the page (said once they answer, if still true).
        await markOffersMessageSent(deps.redisClient, event.rideId).catch(() => undefined);
        await holdChatUntilAnswered(deps.redisClient, event.userId).catch(() => undefined);
        await appendWhatsappConversation(deps.redisClient, event.phone, [
          { role: 'user', content: `[a ride scheduled on the offers page started its search: ₦${event.offerNgn.toLocaleString()}]` },
          { role: 'assistant', content: '[your ride for later is looking for a driver — sent the template with See driver offers]' },
        ]).catch(() => undefined);
        return;
      }
      const text = await sendSearchStarted(deps, { id: event.userId }, event.phone, event);
      await appendWhatsappConversation(deps.redisClient, event.phone, [
        { role: 'user', content: event.scheduled ? `[a ride scheduled on the offers page started its search: ₦${event.offerNgn.toLocaleString()}]` : `[named a price on the offers page: ₦${event.offerNgn.toLocaleString()}]` },
        { role: 'assistant', content: text },
      ]);
      return;
    }

    if (event.kind === 'search_cancelled') return;

    const ride = event.ride;
    const text = await sendRideConfirmation(deps, event.userId, event.phone, ride);
    await appendWhatsappConversation(deps.redisClient, event.phone, [
      { role: 'user', content: `[accepted ${ride.driverName}'s offer on the offers page]` },
      { role: 'assistant', content: text },
    ]);
  }
}

/* ── offers in the chat: tap one and it is yours ────────────────────────── */

/**
 * The offers on the table right now, as a fresh message to tap. `news` is the
 * reason a fresh one is needed ("Tunde changed their price…") and leads it.
 * Returns what was said, for the conversation log.
 */
export async function sendCurrentOffers(
  deps: MetaWhatsappRouteDeps,
  phone: string,
  rideId: string,
  news?: string,
): Promise<string> {
  const bids = sortOffers(await getBids(deps.redisClient, rideId));
  if (bids.length === 0) {
    const text = `${news ? `${news}\n\n` : ''}Still asking drivers near you. I'll let you know as soon as one answers.\n\nSend a new price (e.g. *3000*) to change it, or reply *cancel* to stop.`;
    await sendMetaReply(deps, phone, text);
    return text;
  }

  const meta = await getRideMeta(deps.redisClient, rideId);
  const offerNgn = meta?.offerNgn ?? 0;
  // What "1" means if they type a number must be what this message shows.
  await storeLastBatch(deps.redisClient, rideId, bids);

  // A group seat is booked by number: the car only moves when every rider picks the same driver.
  const groupSeat = await getGroupSeat(deps.redisClient, rideId).catch(() => null);
  if (!groupSeat && deps.metaAccessToken && deps.metaPhoneNumberId) {
    const sent = await sendOffersInChat(
      { metaAccessToken: deps.metaAccessToken, metaPhoneNumberId: deps.metaPhoneNumberId, offersFormFlowId: deps.whatsappOffersFormFlowId, flowTokenSecret: deps.jwtSecret },
      phone, bids, offerNgn, news ? [news] : undefined, meta?.riderId,
    );
    if (sent === 'form') await markOffersMessageSent(deps.redisClient, rideId).catch(() => undefined);
    if (sent) return `${news ? `${news} ` : ''}[sent ${bids.length} offer${bids.length === 1 ? '' : 's'} to tap]`;
  }
  const text = `${news ? `${news}\n\n` : ''}${formatBidList(await withOnChain(meta?.riderId, bids), offerNgn)}`;
  await sendMetaReply(deps, phone, text);
  return text;
}

/**
 * "Add money to ride with Tunde" — one button, to the deposit page, which opens
 * straight on the amount to send. Nothing else to do: the deposit landing is
 * what confirms the driver (see createWhatsappDepositFinisher).
 */
export async function sendRideTopupButton(
  deps: MetaWhatsappRouteDeps,
  userId: string,
  phone: string,
  short: { driverName: string; fareNgn: number; balanceNgn: number; shortNgn: number; sendNgn: number },
  news?: string,
): Promise<string> {
  const driver = short.driverName.split(' ')[0] || short.driverName;
  const lines = [
    ...(news ? [news, ''] : []),
    `*Add money to ride with ${driver}*`,
    ``,
    `Fare ₦${short.fareNgn.toLocaleString()} · your wallet ₦${short.balanceNgn.toLocaleString()}`,
    `Send *₦${short.sendNgn.toLocaleString()}* and ₦${short.shortNgn.toLocaleString()} lands in your wallet.`,
    ``,
    `${driver} is booked the moment it lands. You don't need to tap anything again.`,
    // Cash (Timi, 18 Nov 2026): no money needed now.
    ...(cashRidesEnabled() ? [``, `Or reply *cash* to pay ${driver} in cash.`] : []),
  ];

  if (deps.appBaseUrl) {
    const token = createWalletPageToken(userId, 'deposit', deps.jwtSecret, DEPOSIT_PAGE_TOKEN_TTL_SECONDS);
    const url = `${deps.appBaseUrl.replace(/\/+$/, '')}/widget/wallet/deposit.html#t=${encodeURIComponent(token)}`;
    const text = lines.join('\n');
    await sendMetaLinkButton(deps, phone, text, 'Add money', url);
    return text;
  }

  // No page to open: the account number goes in the chat, as it used to.
  const account = await virtualAccountClient.findByUserId(userId).catch(() => null);
  if (account) {
    lines.push(``, `Bank: *${account.bankName}*`, `Account: \`\`\`${account.accountNumber}\`\`\``, `Name: *${account.accountName}*`);
  }
  const text = lines.join('\n');
  await sendMetaReply(deps, phone, text);
  return text;
}

/** Remember who they chose, so a deposit (or a typed *pay*) can finish the job. */
export async function rememberChosenOffer(deps: Pick<MetaWhatsappRouteDeps, 'redisClient'>, userId: string, rideId: string, bid: WhatsappBid): Promise<void> {
  const driver = await driverClient.findById(bid.driverId).catch(() => null);
  await storePendingAccept(deps.redisClient, userId, {
    rideId,
    bidId: bid.bidId,
    driverId: bid.driverId,
    driverUserId: bid.driverUserId,
    driverName: bid.driverName,
    driverPhone: driver?.user?.phone ?? '',
    driverRating: bid.driverRating,
    totalRides: driver?.totalRides ?? 0,
    vehicleModel: bid.vehicleModel,
    vehiclePlate: bid.vehiclePlate,
    etaSeconds: bid.etaSeconds,
    fareNgn: bid.counterOfferNgn,
  });
}

/**
 * The rider took an offer in the chat — a tapped button, a tapped list row, a
 * typed number, or *pay*. One path for all four, and the same rules as the
 * page's Accept because it IS the same function underneath.
 *
 * `shownPriceNgn` is the price on the message they tapped. Chat messages cannot
 * be edited, so an old one can show a price the driver has since changed; a tap
 * on it shows them the new price instead of holding it.
 */
export async function acceptOfferInChat(
  deps: MetaWhatsappRouteDeps,
  user: { id: string },
  phone: string,
  incomingMessage: string,
  rideId: string,
  key: string,
  shownPriceNgn: number | null,
  /** 'cash': the rider replied *cash* (pay the driver in the car, nothing held). Else the wallet. */
  method: 'wallet' | 'cash' = 'wallet',
): Promise<void> {
  const log = (reply: string) => appendWhatsappConversation(deps.redisClient, phone, [
    { role: 'user', content: incomingMessage },
    { role: 'assistant', content: reply },
  ]);

  const bid = (await getBids(deps.redisClient, rideId)).find((candidate) => offerKey(candidate) === key);
  if (!bid) {
    await clearPendingAccept(deps.redisClient, user.id);
    await log(await sendCurrentOffers(deps, phone, rideId, "That offer isn't available any more. Nothing was charged."));
    return;
  }
  if (shownPriceNgn !== null && bid.counterOfferNgn !== shownPriceNgn) {
    await clearPendingAccept(deps.redisClient, user.id);
    await log(await sendCurrentOffers(deps, phone, rideId,
      `${bid.driverName} changed their price to ₦${bid.counterOfferNgn.toLocaleString()} (was ₦${shownPriceNgn.toLocaleString()}). Nothing was charged.`));
    return;
  }

  // The price they saw must still be the price when the booking takes its lock.
  const result = await confirmRideWithOffer({ redisClient: deps.redisClient, publisher: deps.publisher }, user.id, rideId, key, {
    ...(shownPriceNgn !== null ? { expectedFareNgn: shownPriceNgn } : {}),
    ...(method === 'cash' ? { method: 'CASH' as const } : {}),
  });
  if (result.ok) {
    logActivity({ userId: user.id, eventType: 'ride_offer_accepted', source: 'whatsapp', rideId, metadata: { fareNgn: result.ride.fareNgn, driverId: result.ride.driverId } });
    await log(await sendRideConfirmation(deps, user.id, phone, result.ride));
    return;
  }

  const driver = `*${bid.driverName}*`;
  switch (result.code) {
    case 'OFFER_CHANGED':
      await clearPendingAccept(deps.redisClient, user.id);
      await log(await sendCurrentOffers(deps, phone, rideId,
        `${bid.driverName} changed their price to ₦${result.fareNgn.toLocaleString()} (was ₦${bid.counterOfferNgn.toLocaleString()}). Nothing was charged.`));
      return;
    case 'WALLET_SHORT':
      await rememberChosenOffer(deps, user.id, rideId, bid);
      await log(await sendRideTopupButton(deps, user.id, phone, { driverName: bid.driverName, ...result }));
      return;
    case 'DRIVER_UNAVAILABLE':
      await clearPendingAccept(deps.redisClient, user.id);
      await log(await sendCurrentOffers(deps, phone, rideId, `${bid.driverName} can't be reached right now. Nothing was charged. Pick another driver.`));
      return;
    case 'DRIVER_AWAY':
      await clearPendingAccept(deps.redisClient, user.id);
      await log(await sendCurrentOffers(deps, phone, rideId, `${bid.driverName}'s app is closed for a moment — we've sent them a notification. Try again in a minute, or pick another driver. Nothing was charged.`));
      return;
    case 'DRIVER_TAKEN':
      await clearPendingAccept(deps.redisClient, user.id);
      await log(await sendCurrentOffers(deps, phone, rideId, `Another rider is booking ${bid.driverName} right now. Nothing was charged. Pick another driver.`));
      return;
    case 'CASH_UNAVAILABLE': {
      // Cash switched off while they chose it: the driver stays chosen, the wallet way is still open.
      await rememberChosenOffer(deps, user.id, rideId, bid);
      const reply = `Cash isn't available right now. Reply *pay* to pay ${driver} from your wallet.`;
      await log(reply);
      await sendMetaReply(deps, phone, reply);
      return;
    }
    case 'ALREADY_CONFIRMING': {
      // Maybe another driver: never named here.
      const reply = 'One moment, your ride is being booked…';
      await log(reply);
      await sendMetaReply(deps, phone, reply);
      return;
    }
    case 'ALREADY_BOOKED': {
      await clearPendingAccept(deps.redisClient, user.id);
      const reply = 'Your ride is already booked.';
      await log(reply);
      await sendMetaReply(deps, phone, reply);
      return;
    }
    case 'HOLD_FAILED':
    case 'CONFIRM_FAILED': {
      await rememberChosenOffer(deps, user.id, rideId, bid);
      const reply = result.code === 'HOLD_FAILED'
        ? `I couldn't hold the fare in your wallet. Nothing was charged.\n\nReply *pay* to try ${driver} again.`
        : `I couldn't confirm the ride. Your money is held safely in your wallet.\n\nReply *pay* to try ${driver} again.`;
      await log(reply);
      await sendMetaReply(deps, phone, reply);
      return;
    }
    default: {
      await clearPendingAccept(deps.redisClient, user.id);
      await clearActiveRide(deps.redisClient, user.id);
      const reply = SEARCH_ENDED_REPLY;
      await log(reply);
      await sendMetaReply(deps, phone, reply);
    }
  }
}

export function createOffersFormChatHooks(deps: MetaWhatsappRouteDeps) {
  const phoneOf = async (userId: string) => (await userClient.findById(userId).catch(() => null))?.phone ?? null;
  return {
    // A plain reply always carries the Quick Actions button: book again, trips, add money.
    onSearchCancelled: async (userId: string): Promise<void> => {
      const phone = await phoneOf(userId);
      if (!phone) return;
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: '[cancelled the search in the offers form]' },
        { role: 'assistant', content: SEARCH_CANCELLED_REPLY },
      ]);
      await sendMetaReply(deps, phone, SEARCH_CANCELLED_REPLY);
    },
    onRideConfirmed: async (userId: string, ride: ConfirmedRideForChat): Promise<void> => {
      const phone = await phoneOf(userId);
      if (!phone) return;
      logActivity({ userId, eventType: 'ride_offer_accepted', source: 'whatsapp_form', metadata: { fareNgn: ride.fareNgn, driverId: ride.driverId } });
      const said = await sendRideConfirmation(deps, userId, phone, ride);
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: `[accepted ${ride.driverName}'s offer in the offers form]` },
        { role: 'assistant', content: said },
      ]);
    },
    onWalletShort: async (userId: string, rideId: string, bid: WhatsappBid, short: { balanceNgn: number; fareNgn: number; shortNgn: number; sendNgn: number }): Promise<void> => {
      const phone = await phoneOf(userId);
      if (!phone) return;
      await rememberChosenOffer(deps, userId, rideId, bid);        // the deposit landing finishes the job
      const said = await sendRideTopupButton(deps, userId, phone, { driverName: bid.driverName, ...short });
      await appendWhatsappConversation(deps.redisClient, phone, [
        { role: 'user', content: `[chose ${bid.driverName} in the offers form — wallet short]` },
        { role: 'assistant', content: said },
      ]);
    },
  };
}

/**
 * A WhatsApp rider's deposit has landed. If they were adding money to take a
 * driver they had tapped, take that driver now — the deposit IS the "pay".
 * Returns true when the chat has been told what happened, so the plain
 * "deposit received" message is not sent on top.
 *
 * Everything that can go wrong between the tap and the transfer is answered
 * here, because nobody is looking at a screen when it happens:
 *   the driver left / re-priced / was taken → money stays in the wallet, fresh offers
 *   the search ended                        → money stays in the wallet, "search again"
 *   they sent too little                    → what is still missing, same button
 */
export function createWhatsappDepositFinisher(deps: MetaWhatsappRouteDeps) {
  return async (deposit: { userId: string; amountNgn: number; newBalanceNgn: number }): Promise<boolean> => {
    const pending = await getPendingAccept(deps.redisClient, deposit.userId);
    if (!pending) return false;
    const phone = (await userClient.findById(deposit.userId).catch(() => null))?.phone;
    if (!phone) return false;

    const received = `₦${deposit.amountNgn.toLocaleString()} received. Your wallet balance is ₦${deposit.newBalanceNgn.toLocaleString()}.`;
    const log = (reply: string) => appendWhatsappConversation(deps.redisClient, phone, [
      { role: 'user', content: `[deposit of ₦${deposit.amountNgn.toLocaleString()} landed]` },
      { role: 'assistant', content: reply },
    ]);
    // On the ride page the page shows all of it (the booking, the balance, what went wrong): the chat
    // stays quiet, and a booking's card waits for them to leave (page-catchup). Returning true
    // keeps the plain "₦X received" out of the chat too.
    const onPage = await isRidePageOpen(deps.redisClient, deposit.userId).catch(() => false);
    const say = async (reply: string) => { if (onPage) return; await log(reply); await sendMetaReply(deps, phone, reply); };
    const offersSaying = async (rideId: string, news: string) => { if (!onPage) await log(await sendCurrentOffers(deps, phone, rideId, news)); };

    const activeRideId = await getActiveRide(deps.redisClient, deposit.userId);
    if (activeRideId !== pending.rideId) {
      // The search they were paying for is over. The money is theirs, in the wallet.
      await clearPendingAccept(deps.redisClient, deposit.userId);
      if (activeRideId) return false;
      await say(`${received}\n\nThe search ended while your transfer was on its way, so *${pending.driverName}* wasn't booked. Your money is safe in your wallet.\n\nReply *search again* to find a driver.`);
      return true;
    }
    const state = await getRideState(deps.redisClient, pending.rideId).catch(() => null);
    if (state === 'confirmed' || state === 'in_progress') {
      await clearPendingAccept(deps.redisClient, deposit.userId);
      return onPage;
    }

    const key = pending.bidId ?? `driver:${pending.driverId}`;
    const bid = (await getBids(deps.redisClient, pending.rideId)).find((candidate) => offerKey(candidate) === key);
    if (!bid || bid.counterOfferNgn !== pending.fareNgn) {
      await clearPendingAccept(deps.redisClient, deposit.userId);
      const why = bid
        ? `${pending.driverName} changed their price to ₦${bid.counterOfferNgn.toLocaleString()} while your transfer was on its way, so nothing was booked.`
        : `${pending.driverName} is no longer available, so nothing was booked.`;
      await offersSaying(pending.rideId, `${received} ${why} Your money is safe in your wallet.`);
      return true;
    }

    const result = await confirmRideWithOffer({ redisClient: deps.redisClient, publisher: deps.publisher }, deposit.userId, pending.rideId, key, { expectedFareNgn: pending.fareNgn });
    if (result.ok) {
      logActivity({ userId: deposit.userId, eventType: 'ride_offer_accepted', source: 'whatsapp_deposit', rideId: pending.rideId, metadata: { fareNgn: result.ride.fareNgn, driverId: result.ride.driverId } });
      if (onPage) {
        // The card (the chat's trip, calls, SOS) waits until they leave the page, and is sent once, if still true.
        const event: RidePageChatEvent = { kind: 'ride_confirmed', userId: deposit.userId, phone, ride: result.ride };
        await deferUntilPageLeft(deps.redisClient, deposit.userId, { kind: 'ride_confirmed', rideId: pending.rideId, event: event as unknown as Record<string, unknown> }).catch(() => undefined);
        return true;
      }
      await log(await sendRideConfirmation(deps, deposit.userId, phone, result.ride));
      return true;
    }
    if (result.code === 'WALLET_SHORT') {
      await rememberChosenOffer(deps, deposit.userId, pending.rideId, bid);   // keep the choice alive for the next transfer
      if (!onPage) {
        await log(await sendRideTopupButton(deps, deposit.userId, phone, { driverName: bid.driverName, ...result },
          `${received} That's not quite enough for this ride yet.`));
      }
      return true;
    }
    // Another booking got there first (theirs, or auto-accept): this deposit booked nothing, so the
    // plain "₦X received" is still said, once — off the page. A booking still going through keeps
    // the choice; a done one ends it.
    if (result.code === 'ALREADY_BOOKED') {
      await clearPendingAccept(deps.redisClient, deposit.userId);
      return onPage;
    }
    if (result.code === 'ALREADY_CONFIRMING') return onPage;
    if (result.code === 'DRIVER_AWAY') {
      // Their app is closed for a moment and they have been pinged: the choice stays, "pay" books them.
      await say(`${received}\n\n*${pending.driverName}*'s app is closed for a moment — we've sent them a notification. Reply *pay* in a minute to book them, or pick another driver. Your money is safe in your wallet.`);
      return true;
    }
    if (result.code === 'HOLD_FAILED' || result.code === 'CONFIRM_FAILED') {
      await say(`${received}\n\nI couldn't book *${pending.driverName}* just now. Reply *pay* to try again.`);
      return true;
    }
    await clearPendingAccept(deps.redisClient, deposit.userId);
    if (result.code === 'OFFER_CHANGED') {
      await offersSaying(pending.rideId, `${received} ${pending.driverName} changed their price to ₦${result.fareNgn.toLocaleString()} while your transfer was on its way, so nothing was booked. Your money is safe in your wallet.`);
      return true;
    }
    if (result.code === 'RIDE_GONE') {
      await say(`${received}\n\nThe search ended while your transfer was on its way, so *${pending.driverName}* wasn't booked. Your money is safe in your wallet.\n\nReply *search again* to find a driver.`);
      return true;
    }
    await offersSaying(pending.rideId,
      `${received} ${pending.driverName} ${result.code === 'DRIVER_TAKEN' ? 'was taken by another rider' : "can't be reached right now"}, so nothing was booked. Your money is safe in your wallet.`);
    return true;
  };
}

