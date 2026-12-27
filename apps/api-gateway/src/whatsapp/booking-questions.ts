/**
 * Questions riders ask while the trip card or the price prompt is on screen.
 * The booking stages end with the trip card and nothing used to answer "is
 * this private?" or "what time?" — the bot repeated the card ("I did not catch
 * that"), which read as dumb. These answers come from the words, so they work
 * even when the model is out of quota.
 */
export interface BookingQuestionContext {
  /** The planned trip time, for "how long does it take?". */
  durationSeconds?: number;
  /** The planned trip distance, for "how far is it?". */
  distanceKm?: number;
  /** The suggested fare, for "how much is it?". */
  suggestedFareNgn?: number;
  /** The lowest offer, for "how much is it?" at the price step. */
  minOfferNgn?: number;
  /** What the rider does next: confirm this trip, send their price, or say yes to find drivers. */
  nextStep?: 'confirm' | 'price' | 'route';
}

const PRIVATE_OR_SEATS = /\b(private|exclusive|nobody else|only (me|us)|just (me|us)|my own (car|ride|vehicle)|shared|sharing|share (this|the) (ride|car|vehicle)|stranger|strangers|other (people|passengers?|persons?|riders?|customers?)|how many (people|passengers?|persons?|seats?|pple)|seats? (for|available)|(carry|take|fit|hold|enter|accommodate|accomodate)\s+(one|1|two|2|three|3|four|4|five|5|many)|we (are|be)\s+(one|1|two|2|three|3|four|4)|we're\s+(one|1|two|2|three|3|four|4)|(one|1|two|2|three|3|four|4) of us|for (two|2|three|3|four|4)( people)?|(two|2|three|3|four|4) people)\b/;

const TIME = /\b(what time|what'?s the time|when\b|till when|until when|how soon|how long|eta|arriv\w*|pick(?:ed)?[ -]?up time|how many minutes|minutes away|schedule\w*|later|tomorrow|tonight|how fast|is it now)\b/;

const DISTANCE = /\b(how far|distance|how many (km|kilomet\w*|miles)|how far away)\b/;

const FARE = /\b(how much|price|fare|cost|charge|how much is it|what'?s the (price|fare|cost)|cheap|expensive)\b/;

const PAYMENT = /\b(pay|payment|wallet|cash|transfer|card|pos|how do i pay|do i pay|can i pay)\b/;

const GREETING = /^(hi|hello|hey|yo|hiya|good\s+(morning|afternoon|evening)|are you there|you there|you dey|abeg)[\s!.,?]*$/i;

export function answerBookingQuestion(message: string, context: BookingQuestionContext = {}): string | null {
  const text = message.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
  const answers: string[] = [];

  if (PRIVATE_OR_SEATS.test(text)) {
    answers.push("Yes — Wheelers is a private ride: the car is yours, not shared with other riders. It seats up to 4 passengers, and the fare is for the whole car, not per person.");
  }

  if (TIME.test(text) || DISTANCE.test(text)) {
    const minutes = context.durationSeconds ? Math.ceil(context.durationSeconds / 60) : null;
    const km = typeof context.distanceKm === 'number' && Number.isFinite(context.distanceKm) ? `${context.distanceKm.toFixed(1)} km` : null;
    const trip = [km, minutes ? `about ${minutes} min` : null].filter(Boolean).join(', ');
    const next = context.nextStep === 'price' ? 'once you send your price' : 'once you confirm';
    answers.push(`This is a ride for now — ${next}, we start finding a driver right away, and pickup depends on the closest driver.${trip ? ` The trip itself is ${trip}.` : ''} If you need it later, book when you're ready.`);
  }

  if (FARE.test(text) && typeof context.suggestedFareNgn === 'number' && Number.isFinite(context.suggestedFareNgn)) {
    const fare = `₦${Math.round(context.suggestedFareNgn).toLocaleString()}`;
    if (context.nextStep === 'price' && typeof context.minOfferNgn === 'number' && Number.isFinite(context.minOfferNgn)) {
      answers.push(`Suggested price for this trip: *${fare}*. Lowest you can offer: *₦${Math.round(context.minOfferNgn).toLocaleString()}*.`);
    } else if (context.nextStep === 'route') {
      answers.push(`Suggested price for this trip: *${fare}*.`);
    } else {
      answers.push(`Suggested price for this trip: *${fare}*. Reply *yes* to confirm, then you can name your price.`);
    }
  }

  if (PAYMENT.test(text)) {
    answers.push("You pay from your Wheelers wallet when you accept a driver's offer. Need to top up? Tap *Quick Actions* → *Add money*.");
  }

  if (GREETING.test(text)) {
    answers.push("I'm here — your trip is ready.");
  }

  return answers.length ? answers.join('\n\n') : null;
}
