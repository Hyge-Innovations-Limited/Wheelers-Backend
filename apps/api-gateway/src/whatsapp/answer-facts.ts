/**
 * The facts a rider's question mid-booking may be answered from (Timi, 27 Dec 2026: "smarter without hallucinating…
 * with event times and venue"). Built by code from what we know — the trip on screen, how a Wheelers ride works, the
 * time in Lagos and the events on our list — and handed to the model, which may only put these into words
 * (smart-answer.ts). Every figure the model may say is written here, so its answer can be checked against it.
 */

export interface AnswerTrip {
  pickupAddress: string;
  destAddress: string;
  stops?: Array<{ address: string }>;
  distanceKm?: number;
  durationSeconds?: number;
  suggestedFareNgn?: number;
  minOfferNgn?: number;
  /** The rider's own price, once sent. */
  offerNgn?: number;
}

export interface AnswerEvent {
  name: string;
  /** The day in Lagos, YYYY-MM-DD. */
  date: string;
  /** Start in Lagos, HH:MM, when the organiser gives one. */
  time?: string;
  venue: string;
  area: string;
  price?: string;
  soldOut?: boolean;
  ticketUrl?: string;
}

/** What the rider does next on this step. */
export type AnswerStep = 'confirm' | 'price' | 'route';

const NEXT: Record<AnswerStep, string> = {
  confirm: 'reply *yes* to confirm the trip shown (then they name their price), or say what to change',
  price: 'send their price for this ride, in numbers',
  route: 'reply *yes* to start finding a driver, or send a corrected price or address',
};

const naira = (n: number) => `₦${Math.round(n).toLocaleString('en-NG')}`;
const LAGOS_MS = 3600_000;
const lagosDate = (at: number) => new Date(at + LAGOS_MS).toISOString().slice(0, 10);

/** "7:00 PM" from "19:00". */
export function clockWords(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const hour = ((h! + 11) % 12) + 1;
  return `${hour}:${String(m).padStart(2, '0')} ${h! < 12 ? 'AM' : 'PM'}`;
}

/** "today", "tomorrow", or "Sat 3 Jan", in Lagos. */
export function dayWords(date: string, now: number): string {
  if (date === lagosDate(now)) return 'today';
  if (date === lagosDate(now + 86_400_000)) return 'tomorrow';
  const at = new Date(`${date}T12:00:00+01:00`);
  return at.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
}

const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The event held where this trip ends: its venue (or name) is in the destination. */
export function eventAtDestination(destAddress: string, events: AnswerEvent[]): AnswerEvent | null {
  const dest = ` ${plain(destAddress)} `;
  for (const event of events) {
    const venue = plain(event.venue);
    const name = plain(event.name);
    if ((venue.length >= 4 && dest.includes(` ${venue} `)) || (name.length >= 4 && dest.includes(` ${name} `))) return event;
  }
  return null;
}

function eventLine(event: AnswerEvent, now: number): string {
  const when = `${dayWords(event.date, now)}${event.time ? ` at ${clockWords(event.time)}` : ' (start time not given by the organiser)'}`;
  const where = event.area && !/^lagos$/i.test(event.area.trim()) ? `${event.venue}, ${event.area}` : event.venue;
  return `${event.name}: ${when}, at ${where}.${event.price ? ` Tickets: ${event.price}${event.soldOut ? ' (sold out)' : ''}.` : event.soldOut ? ' Sold out.' : ''} Wheelers sells no tickets; the organiser does.`;
}

export function buildAnswerFacts(input: {
  trip: AnswerTrip;
  step: AnswerStep;
  events: AnswerEvent[];
  /** The ride page can book for later. */
  canBookLater: boolean;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const { trip } = input;
  const lines: string[] = [];
  const clock = new Date(now + LAGOS_MS).toISOString().slice(11, 16);
  lines.push(`Now in Lagos: ${dayWords(lagosDate(now), now)}, ${clockWords(clock)}.`);

  lines.push('THE TRIP ON SCREEN (not booked yet):');
  lines.push(`- Pickup: ${trip.pickupAddress}`);
  for (const [index, stop] of (trip.stops ?? []).entries()) lines.push(`- Stop ${index + 1}: ${stop.address}`);
  lines.push(`- Destination: ${trip.destAddress}`);
  if (typeof trip.distanceKm === 'number' && Number.isFinite(trip.distanceKm)) lines.push(`- Distance: ${trip.distanceKm.toFixed(1)} km`);
  if (trip.durationSeconds) lines.push(`- Drive time: about ${Math.ceil(trip.durationSeconds / 60)} min (traffic can change it)`);
  if (trip.suggestedFareNgn) lines.push(`- Suggested price: ${naira(trip.suggestedFareNgn)}`);
  if (trip.minOfferNgn) lines.push(`- Lowest price they can offer: ${naira(trip.minOfferNgn)}`);
  if (trip.offerNgn) lines.push(`- Their price so far: ${naira(trip.offerNgn)}`);
  lines.push(`- Next step for the rider: ${NEXT[input.step]}.`);

  lines.push('HOW A WHEELERS RIDE WORKS:');
  lines.push('- This is a ride for now: once the rider goes ahead, we find a driver straight away. Drivers send offers with how many minutes away they are; the rider picks one. Pickup time depends on the closest driver.');
  lines.push('- Private ride: the car is the rider\'s, never shared with other riders. Up to 4 passengers. The fare is for the whole car, not per person.');
  lines.push('- The rider names their price (not below the lowest price); drivers accept it or offer their own.');
  lines.push('- Paying: from the Wheelers wallet when the rider accepts a driver\'s offer; the fare is held until the ride ends. Where cash is offered, the rider can choose to pay the driver in cash. To add money: tap *Quick Actions*, then *Add money*.');
  if (input.canBookLater) lines.push('- Booking for later is possible: tap *Later* on the Wheelers ride page, or Schedule in the Wheelers app. Rides for later are paid from the wallet only.');

  const atDestination = eventAtDestination(trip.destAddress, input.events);
  if (atDestination) {
    lines.push('THE EVENT AT THIS TRIP\'S DESTINATION:');
    lines.push(`- ${eventLine(atDestination, now)}`);
  }
  const others = input.events.filter((event) => event !== atDestination).slice(0, 8);
  if (others.length) {
    lines.push('OTHER EVENTS ON OUR LIST:');
    for (const event of others) lines.push(`- ${eventLine(event, now)}`);
  }
  return lines.join('\n');
}
