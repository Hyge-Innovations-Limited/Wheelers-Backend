/**
 * Someone writes in about an event we are driving people to (Timi, 26 Dec 2026: "I got your contact from the genz
 * fest platform" met the plain Welcome form twice). They get a welcome made for it: the form says "Going to Gen Z
 * Fest?", and once they are in, "Hi Faith! Going to Gen Z Fest? Tap Quick Actions to book your ride." with the Quick
 * Actions button.
 *
 * Only a message ABOUT the event. A trip to or from it ("Yaba to genz fest", "take me to genzfest", "from Gen Z Fest
 * to Ikeja") is booked as usual: the place search knows the venue (data/places/ours.json). Each event stops being
 * greeted after its last night.
 */

interface GreetedEvent {
  name: string;
  /** The event's name as people type it: "Gen Z Fest", "genz fest", "genzfest", "Gen-Z Fest". */
  words: string;
  /** No greeting from this moment. */
  until: Date;
}

const EVENTS: GreetedEvent[] = [
  { name: 'Gen Z Fest', words: 'gen[\\s-]*z[\\s-]*fest', until: new Date('2026-12-28T06:00:00+01:00') },
];

/** The event this message is about, while it is on. Null for a trip to or from it, or none. */
export function eventGreetingFor(text: string, now = new Date()): string | null {
  const said = text.trim();
  if (!said) return null;
  for (const event of EVENTS) {
    if (now >= event.until) continue;
    if (!new RegExp(`\\b${event.words}\\b`, 'i').test(said)) continue;
    // A trip: to the event, or from it to somewhere.
    const toIt = new RegExp(`\\bto\\s+(?:the\\s+)?${event.words}\\b`, 'i');
    const fromItTo = new RegExp(`\\b${event.words}\\b[^.?!]*?\\s+to\\s+\\S`, 'i');
    if (toIt.test(said) || fromItTo.test(said)) return null;
    return event.name;
  }
  return null;
}

/** On the Welcome form, for someone who named the event. */
export function welcomeFormEventBody(event: string, returning: boolean): string {
  return `${returning ? '*Welcome back to Wheelers*' : '*Welcome to Wheelers*'}\n\nGoing to ${event}? Tap *Get started* to book your ride.`;
}

/** Over the Quick Actions button, once they are in. */
export function quickActionsEventBody(event: string, firstName: string | null): string {
  return `${firstName ? `Hi ${firstName}!` : 'Hi!'} Going to ${event}? Tap *Quick Actions* to book your ride.`;
}
