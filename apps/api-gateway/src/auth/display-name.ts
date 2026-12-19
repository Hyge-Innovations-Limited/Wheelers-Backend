import { userClient } from '@wheleers/db';
import { splitJoinedName } from './name-words';

/**
 * The name this server used to make from an email, before names were split
 * (18 Dec 2026): the first word, capitalised, never split. Kept so the
 * one-off fix (scripts/split-email-names.mjs) can tell a name we made from a
 * name the person typed: only a name equal to this is ever changed.
 */
export function joinedNameFromEmail(email?: string | null): string | null {
  const local = email?.split('@')[0]?.split('+')[0] ?? '';
  const first = local
    .split(/[._\-\s]+/)
    .map((part) => part.replace(/[^a-zA-Z]/g, ''))
    .find((part) => part.length >= 2);
  if (!first) return null;
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/**
 * Is this name one we made from their email, split or not? "Timilehinolowu" and
 * "Timilehin Olowu" both are, for timilehinolowu46@…; a name they typed is not.
 */
export function isEmailMadeName(name?: string | null, email?: string | null): boolean {
  const joined = joinedNameFromEmail(email);
  if (!name || !joined) return false;
  return name.replace(/[^a-zA-Z]/g, '').toLowerCase() === joined.toLowerCase();
}

/**
 * A name for someone who never gave one: the first word of their email,
 * capitalised, and split into names when they are run together (Timi, 18 Dec
 * 2026). "timilehin.olowu46@gmail.com" → "Timilehin",
 * "timilehinolowu46@gmail.com" → "Timilehin Olowu", "johnndubusi6@…" →
 * "John Ndubusi"; a word it cannot split with confidence stays one word.
 * Null when nothing usable (no email, or only digits and symbols before the @).
 */
export function nameFromEmail(email?: string | null): string | null {
  const joined = joinedNameFromEmail(email);
  return joined ? splitJoinedName(joined) : null;
}

/**
 * An account with no name gets one, and keeps it: the name Google / Apple /
 * the sign-up form gave, else one from the email. Never overwrites a name the
 * person has. The profile used to fall back to "Driver" (or "Rider").
 */
export async function fillMissingName<T extends { id: string; name: string | null; email: string | null }>(
  user: T,
  given?: string | null,
): Promise<T> {
  if (user.name?.trim()) return user;
  const name = given?.trim() || nameFromEmail(user.email);
  if (!name) return user;
  await userClient.updateProfile(user.id, { name }).catch(() => undefined);
  return { ...user, name };
}
