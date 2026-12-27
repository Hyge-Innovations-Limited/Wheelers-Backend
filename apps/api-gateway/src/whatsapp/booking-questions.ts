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
  /** What the rider does next: confirm this trip, or send their price. */
  nextStep?: 'confirm' | 'price';
}

const PRIVATE_OR_SEATS = /\b(private|exclusive|nobody else|only (me|us)|just (me|us)|my own (car|ride|vehicle)|shared|sharing|share (this|the) (ride|car|vehicle)|stranger|strangers|other (people|passengers?|persons?|riders?|customers?)|how many (people|passengers?|persons?|seats?|pple)|seats? (for|available)|take (two|2|three|3|four|4)|for (two|2|three|3|four|4)( people)?|(two|2|three|3|four|4) people)\b/;

const TIME = /\b(what time|when (will|can|do|does|should|is|are|would|to)|how soon|how long|eta|arriv\w*|pick(?:ed)?[ -]?up time|how many minutes|minutes away|schedule\w*|later|tomorrow|tonight|how fast)\b/;

export function answerBookingQuestion(message: string, context: BookingQuestionContext = {}): string | null {
  const text = message.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();

  if (PRIVATE_OR_SEATS.test(text)) {
    return "Yes — Wheelers is a private ride: the car is yours, not shared with other riders. It seats up to 4 passengers, and the fare is for the whole car, not per person.";
  }

  if (TIME.test(text)) {
    const minutes = context.durationSeconds ? Math.ceil(context.durationSeconds / 60) : null;
    const next = context.nextStep === 'price' ? 'once you send your price' : 'once you confirm';
    return `This is a ride for now — ${next}, we start finding a driver right away, and pickup depends on the closest driver.${minutes ? ` The trip itself is about ${minutes} min.` : ''} If you need it later, book when you're ready.`;
  }

  return null;
}
