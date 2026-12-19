import { prisma } from '@wheleers/db';
import type { RedisClient } from '../redis/client';
import { isEmailMadeName, joinedNameFromEmail, nameFromEmail } from './display-name';
import { learnNames, nameWords } from './name-words';

/**
 * Names learned from our own people (Timi, 19 Dec 2026): the splitter's list
 * cannot know every Nigerian name, but our riders and drivers do. A word is
 * learned when it is in the full names of at least two different people:
 * account names they typed or Google gave (never one we made from an email),
 * the name on a driver's licence, and bank-checked account names.
 */

const LEARN_EVERY_MS = 60 * 60 * 1000;
const MIN_PEOPLE = 2;

export interface NameSeen {
  /** Whose name it is: one person counts once, however many times their name appears. */
  person: string;
  name: string | null;
  /** Set for account names: a name made from this email is never learned from. */
  email?: string | null;
}

/** The words in at least MIN_PEOPLE different people's full names (two words or more). */
export function wordsFromNames(seen: Iterable<NameSeen>): string[] {
  const people = new Map<string, Set<string>>();
  for (const { person, name, email } of seen) {
    if (!name || isEmailMadeName(name, email)) continue;
    const words = nameWords(name);
    if (words.length < 2) continue; // one word may be a joined name someone typed
    for (const word of words) {
      const who = people.get(word) ?? new Set<string>();
      who.add(person);
      people.set(word, who);
    }
  }
  return [...people].filter(([, who]) => who.size >= MIN_PEOPLE).map(([word]) => word);
}

/** Read the names, learn their words. Returns how many words are known from them. */
export async function loadLearnedNames(): Promise<number> {
  const [users, drivers, banks] = await Promise.all([
    prisma.user.findMany({ where: { name: { contains: ' ' } }, select: { id: true, name: true, email: true } }),
    prisma.driver.findMany({ where: { legalName: { not: null } }, select: { userId: true, legalName: true } }),
    prisma.withdrawalRequest.findMany({ distinct: ['userId', 'bankAccountName'], select: { userId: true, bankAccountName: true } }),
  ]);
  const seen: NameSeen[] = [
    ...users.map((u) => ({ person: u.id, name: u.name, email: u.email })),
    ...drivers.map((d) => ({ person: d.userId, name: d.legalName })),
    ...banks.map((b) => ({ person: b.userId, name: b.bankAccountName })),
  ];
  return learnNames(wordsFromNames(seen));
}

/**
 * The account name a licence gives: the licence name when the account has no
 * name or still has the one we made from the email. Each word in all capitals
 * or all small letters is tidied ("Madu Kenneth IKECHUKWU" → "Madu Kenneth
 * Ikechukwu", "JOHN NDUBUISI" → "John Ndubuisi"); a word in mixed case
 * ("McEze") is kept as typed.
 */
/** One word: all capitals or all small → capitalised after each start, ' and -; mixed case left alone. */
function tidyWord(word: string): string {
  if (word !== word.toUpperCase() && word !== word.toLowerCase()) return word;
  return word.toLowerCase().replace(/(^|['’-])(\p{L})/gu, (_, gap: string, letter: string) => gap + letter.toUpperCase());
}

export function licenceAccountName(user: { name: string | null; email: string | null }, legalName: string): string | null {
  if (user.name?.trim() && !isEmailMadeName(user.name, user.email)) return null;
  const name = legalName.replace(/\s+/g, ' ').trim();
  if (!name) return null;
  return name.split(' ').map(tidyWord).join(' ');
}

export interface NameChange {
  id: string;
  role: string;
  from: string | null;
  to: string;
  why: 'licence' | 'split';
}

/**
 * The accounts whose name we made from their email and can now do better:
 * a driver's licence name first, else the email name split. A name the person
 * typed, or Google gave, is never in the list. With `apply`, each is written
 * only if the name is still the one read.
 */
export async function fixEmailNames(options: { apply: boolean }): Promise<{ changes: NameChange[]; leftAlone: number; written: number }> {
  const changes: NameChange[] = [];
  const changed = new Set<string>();

  const drivers = await prisma.driver.findMany({
    where: { legalName: { not: null } },
    select: { legalName: true, user: { select: { id: true, name: true, email: true, role: true } } },
  });
  for (const { legalName, user } of drivers) {
    const to = legalName ? licenceAccountName(user, legalName) : null;
    if (!to || to === user.name) continue;
    changes.push({ id: user.id, role: user.role, from: user.name, to, why: 'licence' });
    changed.add(user.id);
  }

  let leftAlone = 0;
  const users = await prisma.user.findMany({
    where: { email: { not: null }, name: { not: null } },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { createdAt: 'asc' },
  });
  for (const user of users) {
    if (changed.has(user.id)) continue;
    const made = joinedNameFromEmail(user.email);
    if (!made || user.name !== made) continue; // they typed it, Google gave it, or it is already split
    const split = nameFromEmail(user.email);
    if (!split || split === user.name) { leftAlone += 1; continue; }
    changes.push({ id: user.id, role: user.role, from: user.name, to: split, why: 'split' });
  }

  let written = 0;
  if (options.apply) {
    for (const c of changes) {
      const { count } = await prisma.user.updateMany({ where: { id: c.id, name: c.from }, data: { name: c.to } });
      written += count;
    }
  }
  return { changes, leftAlone, written };
}

/** Lagos date, for the once-a-night lock. */
const lagosDay = (now: Date): string => now.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
const lagosHour = (now: Date): number => Number(now.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hourCycle: 'h23' }));

/**
 * Every gateway process learns names now and every hour. Once a night (the
 * first hour from 3 a.m. Lagos, one process only) the email-made names are
 * fixed. Returns a stop function.
 */
export function startLearnedNames(redis: Pick<RedisClient, 'setIfNotExists'>): () => void {
  const tick = async (): Promise<void> => {
    try {
      await loadLearnedNames();
    } catch (error) {
      console.warn('[names] learning failed', error instanceof Error ? error.message : String(error));
      return;
    }
    const now = new Date();
    if (lagosHour(now) < 3) return;
    const mine = await redis.setIfNotExists(`names:nightly:${lagosDay(now)}`, '1', 2 * 86_400).catch(() => false);
    if (!mine) return;
    try {
      const { written } = await fixEmailNames({ apply: true });
      if (written) console.log(`[names] fixed ${written} name(s) made from emails`);
    } catch (error) {
      console.warn('[names] nightly fix failed', error instanceof Error ? error.message : String(error));
    }
  };
  const first = setTimeout(() => void tick(), 30_000);
  first.unref();
  const every = setInterval(() => void tick(), LEARN_EVERY_MS);
  every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
