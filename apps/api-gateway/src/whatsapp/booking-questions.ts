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

const PRIVATE_OR_SEATS = /\b(private|exclusive|nobody else|only (me|us)|just (me|us)|my own (car|ride|vehicle)|shared|sharing|share (this|the) (ride|car|vehicle)|stranger|strangers|other (people|passengers?|persons?|riders?|customers?)|how many (people|passengers?|persons?|seats?|pple|fit|can)|seats? (for|available)|(carry|take|fit|hold|enter|accommodate|accomodate)\s+(one|1|two|2|three|3|four|4|five|5|many)(?!\s*(?:minutes?|mins?|hours?|hrs?|km|kilomet\w*|naira|ngn))\b|we (are|be)\s+(one|1|two|2|three|3|four|4)|we're\s+(one|1|two|2|three|3|four|4)|(one|1|two|2|three|3|four|4) of us|for (two|2|three|3|four|4)\s+(?:people|persons|passengers|pple|friends|guys)|(two|2|three|3|four|4) (people|persons|passengers|pple|friends|guys))\b/;

// A "is it shared?" question expects "No", not "Yes — it's private".
const ASKS_IF_SHARED = /\b(shared|sharing|share (this|the) (ride|car|vehicle)|stranger|strangers|other (people|passengers?|persons?|riders?|customers?))\b/;

const TIME = /\b(what time|what'?s (the )?time|what is (the )?time|when\b|till when|until when|how soon|how long|eta|arriv\w*|pick(?:ed)?[ -]?up time|how many minutes|minutes away|schedule\w*|later|tomorrow|tonight|how fast|is it now)\b/;

const DISTANCE = /\b(how far|distance|how many (km|kilomet\w*|miles)|how far away)\b/;

// Nigerian Pidgin greetings that contain "how far" but ask nothing about
// distance. A bare "how far?" in a booking is answered with the trip distance.
const HOW_FAR_GREETING = /^(how far you dey|how you dey|how things|how e dey go|wetin dey happen)[\s!?.,]*$/i;

const FARE = /\b(how much|price|fare|cost|charge|cheap|expensive)\b/;

const PAYMENT = /\b(pay|payment|wallet|cash|transfer|card|pos|how do i pay|do i pay|can i pay)\b/;

const GREETING = /^(hi|hello|hey|yo|hiya|good\s+(morning|afternoon|evening)|are you there|you there|you dey|abeg)[\s!.,?]*$/i;

function nextAction(nextStep: BookingQuestionContext['nextStep']): string {
  if (nextStep === 'price') return 'once you send your price';
  if (nextStep === 'route') return 'once you reply *yes*';
  return 'once you confirm';
}

export function answerBookingQuestion(message: string, context: BookingQuestionContext = {}): string | null {
  const text = message.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
  const answers: string[] = [];

  const minutes = context.durationSeconds ? Math.ceil(context.durationSeconds / 60) : null;
  const km = typeof context.distanceKm === 'number' && Number.isFinite(context.distanceKm)
    ? `${context.distanceKm.toFixed(1)} km`
    : null;
  const trip = [km, minutes ? `about ${minutes} min` : null].filter(Boolean).join(', ');

  if (PRIVATE_OR_SEATS.test(text)) {
    const opening = ASKS_IF_SHARED.test(text) ? 'No' : 'Yes';
    answers.push(`${opening} — Wheelers is a private ride: the car is yours, not shared with other riders. It seats up to 4 passengers, and the fare is for the whole car, not per person.`);
  }

  if (HOW_FAR_GREETING.test(text)) {
    answers.push("I'm here — your trip is ready.");
  } else {
    const asksTime = TIME.test(text);
    const asksDistance = DISTANCE.test(text);
    if (asksTime || asksDistance) {
      if (asksTime) {
        const next = nextAction(context.nextStep);
        answers.push(`This is a ride for now — ${next}, we start finding a driver right away, and pickup depends on the closest driver.${trip ? ` The trip itself is ${trip}.` : ''} If you need it later, book when you're ready.`);
      } else {
        answers.push(`This trip is ${km ? `about ${km}` : 'the distance shown on the trip'}${minutes ? `, roughly ${minutes} min` : ''}.`);
      }
    }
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
    answers.push("You pay from your Wheelers wallet when you accept a driver's offer — the fare is held until the ride ends. Where cash is offered, you can choose to pay the driver in cash instead. Need to top up? Tap *Quick Actions* → *Add money*.");
  }

  if (GREETING.test(text)) {
    answers.push("I'm here — your trip is ready.");
  }

  return answers.length ? answers.join('\n\n') : null;
}
