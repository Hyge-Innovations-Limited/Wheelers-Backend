import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { PLATFORM_USER_ID } from './platform-wallet';

/**
 * Email to many people from the admin's Mail (Timi, 26 Dec 2026): who to send to (the Users page's filters, people
 * ticked one by one, a CSV), the sends themselves, and the worker's batches.
 *
 * A person's address is their sign-in email (User.email), else the one they typed on WhatsApp (contactEmail).
 * Hidden accounts (test and staff, npm run users:hide) are never picked, as in every other admin list.
 */

export interface MailPeopleFilter {
  role: 'all' | 'rider' | 'driver';
  /** Drivers only: where their papers are, as on the Users page. */
  papers?: 'none' | 'waiting' | 'verified' | 'sent_back';
  device?: 'android' | 'ios' | 'computer';
  /** Lagos dates, YYYY-MM-DD, both days counted. */
  joinedFrom?: string;
  joinedTo?: string;
}

export interface MailPerson { userId: string; email: string; name: string | null; isDriver: boolean }

const PAPERS_STATUS = { none: 'PENDING', waiting: 'SUBMITTED', verified: 'APPROVED', sent_back: 'REJECTED' } as const;
const ADDRESS = Prisma.sql`LOWER(TRIM(COALESCE(NULLIF(TRIM(u.email), ''), NULLIF(TRIM(u."contactEmail"), ''))))`;
const VISIBLE = Prisma.sql`u.id <> ${PLATFORM_USER_ID} AND u."hiddenFromAdmin" = false`;

type Row = { userId: string; email: string; name: string | null; isDriver: boolean };

export const mailBulkClient = {
  /** Everyone the filter picks who has an address; at most `limit` (ask for one more than the cap to know it is over). */
  peopleFor: async (filter: MailPeopleFilter, limit: number): Promise<MailPerson[]> => {
    const where: Prisma.Sql[] = [VISIBLE, Prisma.sql`${ADDRESS} IS NOT NULL`];
    if (filter.role === 'driver') where.push(Prisma.sql`d.id IS NOT NULL`);
    else if (filter.role === 'rider') where.push(Prisma.sql`d.id IS NULL`);
    if (filter.role === 'driver' && filter.papers) where.push(Prisma.sql`d."kycStatus"::text = ${PAPERS_STATUS[filter.papers]}`);
    if (filter.device === 'computer') {
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM "UserDevice" ud WHERE ud."userId" = u.id AND ud.source IN ('app', 'web') AND ud."formFactor" = 'computer')`);
    } else if (filter.device === 'android' || filter.device === 'ios') {
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM "UserDevice" ud WHERE ud."userId" = u.id AND ud.source IN ('app', 'web') AND ud.platform = ${filter.device} AND COALESCE(ud."formFactor", '') <> 'computer')`);
    }
    if (filter.joinedFrom) where.push(Prisma.sql`u."createdAt" >= ${new Date(`${filter.joinedFrom}T00:00:00+01:00`)}`);
    if (filter.joinedTo) where.push(Prisma.sql`u."createdAt" < ${new Date(new Date(`${filter.joinedTo}T00:00:00+01:00`).getTime() + 86_400_000)}`);
    return prisma.$queryRaw<Row[]>`
      SELECT DISTINCT ON (${ADDRESS}) u.id AS "userId", ${ADDRESS} AS email, NULLIF(TRIM(u.name), '') AS name, (d.id IS NOT NULL) AS "isDriver"
      FROM "User" u LEFT JOIN "Driver" d ON d."userId" = u.id
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY ${ADDRESS}, u."createdAt" ASC
      LIMIT ${limit}
    `;
  },

  /** The people these addresses belong to (sign-in or WhatsApp email), hidden accounts left out. */
  peopleByEmail: async (emails: string[]): Promise<Map<string, MailPerson>> => {
    const list = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    const found = new Map<string, MailPerson>();
    for (let i = 0; i < list.length; i += 1000) {
      const part = list.slice(i, i + 1000);
      const rows = await prisma.$queryRaw<Row[]>`
        SELECT u.id AS "userId", LOWER(TRIM(COALESCE(NULLIF(TRIM(u.email), ''), NULLIF(TRIM(u."contactEmail"), '')))) AS email,
               LOWER(TRIM(u.email)) AS "signIn", LOWER(TRIM(u."contactEmail")) AS "typed",
               NULLIF(TRIM(u.name), '') AS name, (d.id IS NOT NULL) AS "isDriver"
        FROM "User" u LEFT JOIN "Driver" d ON d."userId" = u.id
        WHERE ${VISIBLE} AND (LOWER(TRIM(u.email)) IN (${Prisma.join(part)}) OR LOWER(TRIM(u."contactEmail")) IN (${Prisma.join(part)}))
        ORDER BY u."createdAt" ASC
      `;
      for (const r of rows as Array<Row & { signIn: string | null; typed: string | null }>) {
        for (const key of [r.signIn, r.typed]) {
          if (key && part.includes(key) && !found.has(key)) found.set(key, { userId: r.userId, email: key, name: r.name, isDriver: r.isDriver });
        }
      }
    }
    return found;
  },

  /** People with an address, by name, phone or email, for ticking one by one. */
  searchPeople: async (q: string, limit = 20): Promise<MailPerson[]> => {
    const like = `%${q.trim()}%`;
    return prisma.$queryRaw<Row[]>`
      SELECT u.id AS "userId", ${ADDRESS} AS email, NULLIF(TRIM(u.name), '') AS name, (d.id IS NOT NULL) AS "isDriver"
      FROM "User" u LEFT JOIN "Driver" d ON d."userId" = u.id
      WHERE ${VISIBLE} AND ${ADDRESS} IS NOT NULL
        AND (u.name ILIKE ${like} OR u.email ILIKE ${like} OR u."contactEmail" ILIKE ${like} OR u.phone ILIKE ${like} OR u.username ILIKE ${like})
      ORDER BY u.name ASC NULLS LAST
      LIMIT ${Math.min(Math.max(limit, 1), 50)}
    `;
  },

  createSend: async (input: {
    box: string; subject: string; text: string; byName: string; byId: string | null;
    ctaLabel?: string | null; ctaUrl?: string | null; tracked?: boolean; kind?: string | null;
    people: Array<{ email: string; name: string | null; userId: string | null; vars?: Record<string, string> | null }>;
  }) => {
    const people = [...new Map(input.people.map((p) => [p.email.trim().toLowerCase(), { ...p, email: p.email.trim().toLowerCase() }])).values()];
    return prisma.$transaction(async (tx) => {
      const send = await tx.mailBulkSend.create({ data: { box: input.box, subject: input.subject, text: input.text, total: people.length, byName: input.byName, byId: input.byId, ctaLabel: input.ctaLabel ?? null, ctaUrl: input.ctaUrl ?? null, tracked: input.tracked ?? false, kind: input.kind ?? null } });
      for (let i = 0; i < people.length; i += 1000) {
        await tx.mailBulkRecipient.createMany({ data: people.slice(i, i + 1000).map((p) => ({ sendId: send.id, email: p.email, name: p.name, userId: p.userId, vars: p.vars ?? undefined })), skipDuplicates: true });
      }
      return send;
    }, { timeout: 60_000 });
  },

  /** The sends, newest first; tracked ones with how many opened it and tapped the button. */
  listSends: async (box: string, limit = 20) => {
    const sends = await prisma.mailBulkSend.findMany({ where: { box }, orderBy: { createdAt: 'desc' }, take: limit, select: { id: true, subject: true, total: true, sent: true, failed: true, status: true, pausedReason: true, nextAt: true, byName: true, createdAt: true, doneAt: true, tracked: true, kind: true } });
    const ids = sends.filter((x) => x.tracked).map((x) => x.id);
    const counts = ids.length
      ? await prisma.$queryRaw<Array<{ sendId: string; opened: number; clicked: number }>>`
          SELECT "sendId", COUNT(*) FILTER (WHERE "openedAt" IS NOT NULL OR "clickedAt" IS NOT NULL)::int AS opened, COUNT(*) FILTER (WHERE "clickedAt" IS NOT NULL)::int AS clicked
          FROM "MailBulkRecipient" WHERE "sendId" IN (${Prisma.join(ids)}) GROUP BY "sendId"`
      : [];
    const by = new Map(counts.map((c) => [c.sendId, c]));
    return sends.map((x) => ({ ...x, opened: x.tracked ? by.get(x.id)?.opened ?? 0 : null, clicked: x.tracked ? by.get(x.id)?.clicked ?? 0 : null }));
  },

  /**
   * Everyone a send went to, with whether it reached them and what they did with it: opened, tapped, neither, or
   * failed; `q` finds a name or address.
   */
  peopleOf: (box: string, sendId: string, show: 'all' | 'opened' | 'clicked' | 'not_opened' | 'failed', q = '') => {
    const term = q.trim().slice(0, 100);
    return prisma.mailBulkRecipient.findMany({
      where: {
        sendId, send: { box },
        ...(show === 'opened' ? { OR: [{ openedAt: { not: null } }, { clickedAt: { not: null } }] } : {}),
        ...(show === 'clicked' ? { clickedAt: { not: null } } : {}),
        ...(show === 'not_opened' ? { status: 'SENT', openedAt: null, clickedAt: null } : {}),
        ...(show === 'failed' ? { status: 'FAILED' } : {}),
        ...(term ? { AND: [{ OR: [{ email: { contains: term, mode: 'insensitive' as const } }, { name: { contains: term, mode: 'insensitive' as const } }] }] } : {}),
      },
      orderBy: [{ clickedAt: { sort: 'desc', nulls: 'last' } }, { openedAt: { sort: 'desc', nulls: 'last' } }, { email: 'asc' }],
      take: 1000,
      select: { id: true, email: true, name: true, userId: true, status: true, error: true, sentAt: true, openedAt: true, openCount: true, clickedAt: true, clickCount: true },
    });
  },

  /** How many people each filter of a send holds (the page's tabs). */
  countsOf: async (box: string, sendId: string): Promise<{ all: number; opened: number; clicked: number; notOpened: number; failed: number }> => {
    const [row] = await prisma.$queryRaw<Array<{ all: number; opened: number; clicked: number; notOpened: number; failed: number }>>`
      SELECT COUNT(*)::int AS "all",
        COUNT(*) FILTER (WHERE r."openedAt" IS NOT NULL OR r."clickedAt" IS NOT NULL)::int AS opened,
        COUNT(*) FILTER (WHERE r."clickedAt" IS NOT NULL)::int AS clicked,
        COUNT(*) FILTER (WHERE r.status = 'SENT' AND r."openedAt" IS NULL AND r."clickedAt" IS NULL)::int AS "notOpened",
        COUNT(*) FILTER (WHERE r.status = 'FAILED')::int AS failed
      FROM "MailBulkRecipient" r JOIN "MailBulkSend" s ON s.id = r."sendId"
      WHERE r."sendId" = ${sendId} AND s.box = ${box}`;
    return row ?? { all: 0, opened: 0, clicked: 0, notOpened: 0, failed: 0 };
  },

  /** One person of a send, with what the send said (to show the copy they got). */
  personOf: (box: string, sendId: string, recipientId: string) =>
    prisma.mailBulkRecipient.findFirst({
      where: { id: recipientId, sendId, send: { box } },
      select: {
        id: true, email: true, name: true, userId: true, status: true, error: true, sentAt: true, openedAt: true, openCount: true, clickedAt: true, clickCount: true, vars: true,
        send: { select: { id: true, box: true, subject: true, text: true, ctaLabel: true, ctaUrl: true, tracked: true, createdAt: true } },
      },
    }),

  /** The email's picture was loaded. Unknown ids are ignored. */
  recordOpen: async (recipientId: string): Promise<void> => {
    await prisma.$executeRaw`
      UPDATE "MailBulkRecipient" SET "openCount" = "openCount" + 1, "openedAt" = COALESCE("openedAt", NOW())
      WHERE id = ${recipientId} AND status = 'SENT'`;
  },

  /** The button was tapped: counted (an open too), and where it goes, which is only ever the send's own link. */
  recordClick: async (recipientId: string): Promise<string | null> => {
    const rows = await prisma.$queryRaw<Array<{ ctaUrl: string | null }>>`
      UPDATE "MailBulkRecipient" r SET "clickCount" = r."clickCount" + 1, "clickedAt" = COALESCE(r."clickedAt", NOW()), "openedAt" = COALESCE(r."openedAt", NOW())
      FROM "MailBulkSend" s WHERE r.id = ${recipientId} AND s.id = r."sendId" AND r.status = 'SENT'
      RETURNING s."ctaUrl" AS "ctaUrl"`;
    return rows[0]?.ctaUrl ?? null;
  },

  /** Of these addresses, the ones a send of this kind already went to (or is going to) since then. */
  alreadySent: async (kind: string, since: Date): Promise<Set<string>> => {
    const rows = await prisma.$queryRaw<Array<{ email: string }>>`
      SELECT DISTINCT r.email FROM "MailBulkRecipient" r JOIN "MailBulkSend" s ON s.id = r."sendId"
      WHERE s.kind = ${kind} AND s."createdAt" >= ${since} AND r.status IN ('WAITING', 'SENDING', 'SENT')`;
    return new Set(rows.map((r) => r.email));
  },

  failedOf: (box: string, sendId: string) =>
    prisma.mailBulkRecipient.findMany({ where: { sendId, status: 'FAILED', send: { box } }, orderBy: { email: 'asc' }, take: 500, select: { email: true, name: true, error: true } }),

  /** Stop a send: the people not sent yet stay WAITING and never go. */
  stop: async (box: string, sendId: string): Promise<boolean> => {
    const out = await prisma.mailBulkSend.updateMany({ where: { id: sendId, box, status: 'SENDING' }, data: { status: 'STOPPED', doneAt: new Date(), pausedReason: null } });
    return out.count > 0;
  },

  // ---- the worker ----

  /** The send whose turn it is: oldest first, not waiting on a pause. */
  nextSend: () => prisma.mailBulkSend.findFirst({ where: { status: 'SENDING', nextAt: { lte: new Date() } }, orderBy: { createdAt: 'asc' } }),

  /**
   * The next batch: one cut off halfway (claimed over `staleMs` ago) goes again whole under its own key; else up to
   * `size` waiting people are claimed under a new key. Rows are locked as they are claimed, so two processes never
   * take the same person.
   */
  claimBatch: async (sendId: string, size: number, staleMs: number): Promise<{ key: string; rows: Array<{ id: string; email: string; name: string | null; attempts: number; vars: unknown }> } | null> => {
    const stale = await prisma.$queryRaw<Array<{ batchKey: string }>>`
      SELECT "batchKey" FROM "MailBulkRecipient"
      WHERE "sendId" = ${sendId} AND status = 'SENDING' AND "claimedAt" < ${new Date(Date.now() - staleMs)}
      LIMIT 1
    `;
    if (stale[0]?.batchKey) {
      const key = stale[0].batchKey;
      const rows = await prisma.$queryRaw<Array<{ id: string; email: string; name: string | null; attempts: number; vars: unknown }>>`
        UPDATE "MailBulkRecipient" SET "claimedAt" = NOW(), attempts = attempts + 1
        WHERE "sendId" = ${sendId} AND "batchKey" = ${key} AND status = 'SENDING'
        RETURNING id, email, name, attempts, vars
      `;
      return rows.length ? { key, rows: rows.sort((a, b) => a.email.localeCompare(b.email)) } : null;
    }
    const key = randomUUID();
    const rows = await prisma.$queryRaw<Array<{ id: string; email: string; name: string | null; attempts: number; vars: unknown }>>`
      UPDATE "MailBulkRecipient" SET status = 'SENDING', "batchKey" = ${key}, "claimedAt" = NOW(), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM "MailBulkRecipient" WHERE "sendId" = ${sendId} AND status = 'WAITING'
        ORDER BY email LIMIT ${size} FOR UPDATE SKIP LOCKED
      )
      RETURNING id, email, name, attempts, vars
    `;
    return rows.length ? { key, rows: rows.sort((a, b) => a.email.localeCompare(b.email)) } : null;
  },

  markSent: async (sendId: string, sent: Array<{ id: string; resendId: string | null }>) => {
    if (!sent.length) return;
    await prisma.$transaction(async (tx) => {
      let n = 0;
      for (const s of sent) {
        const out = await tx.mailBulkRecipient.updateMany({ where: { id: s.id, status: 'SENDING' }, data: { status: 'SENT', resendId: s.resendId, sentAt: new Date(), error: null } });
        n += out.count;
      }
      if (n) await tx.mailBulkSend.update({ where: { id: sendId }, data: { sent: { increment: n }, pausedReason: null } });
    });
  },

  markFailed: async (sendId: string, failed: Array<{ id: string; error: string }>) => {
    if (!failed.length) return;
    await prisma.$transaction(async (tx) => {
      let n = 0;
      for (const f of failed) {
        const out = await tx.mailBulkRecipient.updateMany({ where: { id: f.id, status: 'SENDING' }, data: { status: 'FAILED', error: f.error.slice(0, 300) } });
        n += out.count;
      }
      if (n) await tx.mailBulkSend.update({ where: { id: sendId }, data: { failed: { increment: n } } });
    });
  },

  /** Nothing was sent (a limit): back in the queue, and the send waits until `until`. */
  putBack: async (sendId: string, ids: string[], until: Date, reason: string | null) => {
    await prisma.$transaction([
      prisma.mailBulkRecipient.updateMany({ where: { id: { in: ids }, status: 'SENDING' }, data: { status: 'WAITING', batchKey: null, claimedAt: null } }),
      prisma.mailBulkSend.update({ where: { id: sendId }, data: { nextAt: until, pausedReason: reason } }),
    ]);
  },

  /** Try this batch again later under the same key (Resend did not answer). */
  later: (sendId: string, until: Date) => prisma.mailBulkSend.update({ where: { id: sendId }, data: { nextAt: until } }),

  /** DONE once nobody is waiting or in a batch. */
  finishIfDone: async (sendId: string): Promise<boolean> => {
    const left = await prisma.mailBulkRecipient.count({ where: { sendId, status: { in: ['WAITING', 'SENDING'] } } });
    if (left > 0) return false;
    const out = await prisma.mailBulkSend.updateMany({ where: { id: sendId, status: 'SENDING' }, data: { status: 'DONE', doneAt: new Date(), pausedReason: null } });
    return out.count > 0;
  },
};
