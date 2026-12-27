import { OUTCOME_FAILED, OUTCOME_OK } from '../analytics/user-outcomes';

/**
 * One line of a person's activity (the Activity tab on their admin page), in words anyone on the team can read
 * (Timi, 27 Dec 2026: "make activity readable"). The raw event name and request stay, as the technical line.
 *
 * Rows come from two places: what the app asked for and how it went (request_failed / request_ok, already in words),
 * and every Kafka event about the person (RIDE_OFFER_SENT, PUSH_SEND…), archived by the analytics worker with the
 * event itself as metadata. One event is archived once per person it is about (rider and driver), so a line says
 * who did what from this person's side where it can tell.
 */

type Meta = Record<string, unknown>;

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const naira = (value: unknown): string | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? `₦${Math.round(n).toLocaleString('en-NG')}` : null;
};
const at = (price: string | null) => (price ? ` at ${price}` : '');
const quoted = (value: unknown) => (text(value) ? `"${text(value)}"` : null);

/** Words for each event: `driver` is true when this row is the driver's copy of it. */
const EVENTS: Record<string, (meta: Meta, driver: boolean) => string> = {
  USER_CREATED: () => 'Created their account',
  USER_ROLE_CHANGED: (m) => `Account changed to ${text(m.newRole)?.toLowerCase() ?? 'a new role'}`,
  USER_CONSENT_LOGGED: () => 'Agreed to the privacy terms',
  USER_KYC_APPROVED: () => 'Identity check passed',
  RIDER_KYC_VERIFIED: () => 'Identity check passed',
  DRIVER_KYC_SUBMITTED: () => 'Sent their driver application',
  DRIVER_KYC_APPROVED: () => 'Driver application approved',
  DRIVER_KYC_REJECTED: (m) => `Driver application refused${text(m.reason) ? `: ${text(m.reason)}` : ''}`,
  DRIVER_ONLINE: () => 'Went online',
  DRIVER_OFFLINE: (m) => (m.reason === 'inactivity' ? 'Went offline (app closed or no signal)' : 'Went offline'),

  RIDE_REQUESTED: (m, driver) =>
    driver ? 'A ride was requested' : `${m.scheduled ? 'Booked a ride for later' : 'Searched for a driver'}${at(naira(m.riderOfferNgn))}`,
  RIDE_OFFER_SENT: (m, driver) =>
    driver ? `Got a ride request${at(naira(m.riderOfferNgn))}` : `Their request went to a driver${at(naira(m.riderOfferNgn))}`,
  RIDE_COUNTER_OFFER: (m, driver) =>
    driver ? `Made an offer: ${naira(m.counterOfferNgn) ?? 'a price'}` : `A driver offered ${naira(m.counterOfferNgn) ?? 'a price'}`,
  RIDE_RIDER_COUNTER_OFFER: (m, driver) =>
    driver ? `The rider offered ${naira(m.counterOfferNgn) ?? 'a new price'}` : `Changed their price to ${naira(m.counterOfferNgn) ?? 'a new price'}`,
  RIDE_BIDS_DECLINED: (_m, driver) => (driver ? 'The rider declined their offer' : 'Declined drivers\' offers'),
  RIDE_DRIVER_REJECTED: (_m, driver) => (driver ? 'Turned the request down' : 'A driver turned the request down'),
  RIDE_OFFER_ACCEPTED: (m, driver) =>
    driver ? `Their offer was accepted${at(naira(m.agreedFareNgn))}` : `Accepted a driver's offer${at(naira(m.agreedFareNgn))}`,
  RIDE_RIDER_PAYING: () => 'The rider is paying for the chosen driver',
  RIDE_RIDER_PAYING_ENDED: () => 'The rider stopped paying (the request stays open)',
  RIDE_BOOKED: (m) => `Ride for later booked${at(naira(m.agreedFareNgn))}`,
  RIDE_DRIVER_ASSIGNED: (m, driver) =>
    driver ? `Got the trip${at(naira(m.agreedFareNgn))}` : `Driver found${at(naira(m.agreedFareNgn))}`,
  RIDE_ASSIGNMENT_FAILED: (m) => `Booking the driver failed${text(m.reason) ? `: ${text(m.reason)}` : ''}`,
  RIDE_DISPATCH_DIRECTED: () => 'Our team sent the request to a driver',
  RIDE_BID_TIMEOUT: () => 'The search ended with no driver chosen',
  RIDE_ARRIVED: (_m, driver) => (driver ? 'Arrived at pickup' : 'Their driver arrived'),
  RIDE_STARTED: () => 'Trip started',
  RIDE_STOP_CONFIRMED: () => 'A stop was reached',
  RIDE_ROUTE_UPDATE_REQUESTED: () => 'Asked to change the destination',
  RIDE_ROUTE_UPDATED: (m) => `Destination changed${text((m.destination as Meta | undefined)?.address) ? ` to ${text((m.destination as Meta).address)}` : ''}`,
  RIDE_COMPLETION_REQUESTED: () => 'Ended the trip',
  RIDE_COMPLETED: (m) => `Trip completed${at(naira(m.fareNgn))}`,
  RIDE_CANCELLED: (m) => {
    const by = text(m.cancelledBy)?.toLowerCase();
    const who = by === 'rider' ? 'by the rider' : by === 'driver' ? 'by the driver' : by === 'system' ? 'by Wheelers' : '';
    return `Ride cancelled${who ? ` ${who}` : ''}${text(m.reason) ? ` (${text(m.reason)})` : ''}`;
  },
  SCHEDULED_RIDE_REMINDER: (m) => `Reminder sent for their ride for later${typeof m.minutesLeft === 'number' ? ` (${m.minutesLeft} min to go)` : ''}`,
  SCHEDULED_RIDE_HELD: () => 'Ride for later held until a driver is chosen',
  SCHEDULED_RIDE_GAVE_UP: () => 'Ride for later ended: no driver',
  DISPUTE_OPENED: () => 'Opened a dispute about a trip',
  DISPUTE_RESOLVED: () => 'A dispute was settled',
  FEEDBACK_LOGGED: (m) => `Trip rated${typeof m.rating === 'number' ? ` ${m.rating} stars` : ''}${text(m.comment) ? `: "${text(m.comment)}"` : ''}`,
  CHAT_MESSAGE_SENT: () => 'Sent a chat message on a trip',
  GPS_STALE_WARNING: () => 'Their phone stopped sending its location on a trip',

  WALLET_CREDITED: (m) => `${naira(m.amountNgn) ?? 'Money'} added to their wallet`,
  WALLET_DEBITED: (m) => `${naira(m.amountNgn) ?? 'Money'} taken from their wallet`,
  WALLET_HOLD_ADJUSTED: (m) => `Money held for the trip changed${naira(m.lockedAmountNgn) ? ` to ${naira(m.lockedAmountNgn)}` : ''}`,
  WALLET_LOCKED: () => 'Wallet locked',
  WALLET_UNLOCKED: () => 'Wallet unlocked',
  VIRTUAL_ACCOUNT_CREDITED: (m) => `${naira(m.amountNgn) ?? 'Money'} paid in by bank transfer`,
  PAYOUT_CREATED: (m) => `Asked to withdraw ${naira(m.amountNgn) ?? 'money'}`,
  PAYOUT_COMPLETED: (m) => `Withdrawal of ${naira(m.amountNgn) ?? 'money'} paid out`,
  PAYOUT_FAILED: (m) => `Withdrawal of ${naira(m.amountNgn) ?? 'money'} failed${text(m.reason) ? `: ${text(m.reason)}` : ''}`,

  PUSH_SEND: (m) => `Sent a phone notification: ${[quoted(m.title), text(m.body)].filter(Boolean).join(' · ') || '(no text)'}`,
  IN_APP_SEND: (m) => `Sent an in-app message: ${[quoted(m.title), text(m.body)].filter(Boolean).join(' · ') || '(no text)'}`,
  SMS_SEND: () => 'Sent a text message',

  GROUP_RIDE_PLANNED: () => 'Asked for a group ride',
  GROUP_TRIP_FORMED: () => 'Group ride formed',
  GROUP_RIDE_DRIVER_ASSIGNED: () => 'Group ride got a driver',
  GROUP_RIDE_MATCH_CANCELLED: () => 'Group ride search cancelled',
  GROUP_TRIP_ENDED: () => 'Group ride ended',

  CRYPTO_WALLET_CREATED: () => 'Crypto wallet created',
  CRYPTO_DEPOSIT_ADDRESS: () => 'Asked for a crypto deposit address',
  CRYPTO_WITHDRAW_REQUESTED: () => 'Asked to send crypto',
  CRYPTO_WITHDRAW_COMPLETED: () => 'Crypto sent',
};

/** "ride_offer_accepted" -> "Ride offer accepted": the last resort for a name with no words above. */
function spaced(eventType: string): string {
  const words = eventType.replace(/[_:.]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Activity';
}

/** Where it came from, in a word. */
function whereWords(source: string): string {
  if (source === 'whatsapp' || source.startsWith('whatsapp_') || source === 'flow' || source === 'ride_page') return 'WhatsApp';
  if (source === 'app' || source === 'live' || source === 'api-gateway') return 'App';
  if (source.includes('.')) return 'Server'; // a Kafka topic (ride.events…)
  return spaced(source);
}

export interface ActivityLine {
  /** What happened, as a sentence. */
  what: string;
  /** False: a request the app made that was refused. */
  ok: boolean;
  /** For a refusal: the sentence the person saw. */
  message: string | null;
  ourFault: boolean;
  where: string;
  /** The raw event name and request, for whoever reads the logs. */
  technical: string;
}

export function describeActivity(row: { userId: string; eventType: string; source: string; metadata: unknown }): ActivityLine {
  const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Meta;
  const request = [text(meta.method), text(meta.path), typeof meta.status === 'number' ? String(meta.status) : null].filter(Boolean).join(' ');
  const technical = [row.eventType, request || null].filter(Boolean).join(' · ');
  if (row.eventType === OUTCOME_FAILED || row.eventType === OUTCOME_OK) {
    const failed = row.eventType === OUTCOME_FAILED;
    return {
      what: [text(meta.action) ?? 'Used the app', text(meta.detail)].filter(Boolean).join(': '),
      ok: !failed,
      message: failed ? (text(meta.message) ?? 'The request was refused.') : null,
      ourFault: meta.fault === 'ours',
      where: whereWords(row.source),
      technical,
    };
  }
  const driver = text(meta.driverUserId) === row.userId;
  const words = EVENTS[row.eventType];
  let what: string;
  try {
    what = words ? words(meta, driver) : spaced(row.eventType);
  } catch {
    what = spaced(row.eventType);
  }
  return { what, ok: true, message: null, ourFault: false, where: whereWords(row.source), technical };
}
