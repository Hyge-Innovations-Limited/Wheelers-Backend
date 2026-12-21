import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/** Given the account's name and email, the name it should take from the licence, or null to keep its own. */
export type AccountName = (user: { name: string | null; email: string | null }, legalName: string) => string | null;

/** The rule before 19 Dec 2026: the licence name only for an account with no name. */
const onlyWhenNameless: AccountName = (user, legalName) => (user.name?.trim() ? null : legalName);

/** The licence name becomes the account's name when `accountName` says so; only if the name is still the one read. */
async function takeLicenceName(
  tx: Prisma.TransactionClient,
  userId: string,
  user: { name: string | null; email: string | null },
  legalName: string,
  accountName: AccountName,
): Promise<void> {
  const name = accountName(user, legalName);
  if (!name || name === user.name) return;
  await tx.user.updateMany({ where: { id: userId, name: user.name }, data: { name } });
}

/** The papers a driver keeps for their car, and the name and licence details they typed. */
export const driverPaperClient = {
  listForDriver: (driverId: string) =>
    prisma.driverDocument.findMany({ where: { driverId }, orderBy: { uploadedAt: 'asc' } }),

  find: (driverId: string, type: string) =>
    prisma.driverDocument.findUnique({ where: { driverId_type: { driverId, type } } }),

  /**
   * A paper sent (or sent again): the new file replaces the old, and it goes
   * back to waiting for review whatever it was before.
   */
  save: (input: { driverId: string; type: string; fileKey: string; fileType: string; number: string | null; expiresOn: Date | null; issuedOn?: Date | null }) =>
    prisma.driverDocument.upsert({
      where: { driverId_type: { driverId: input.driverId, type: input.type } },
      create: { driverId: input.driverId, type: input.type, fileKey: input.fileKey, fileType: input.fileType, number: input.number, expiresOn: input.expiresOn, issuedOn: input.issuedOn ?? null },
      update: {
        fileKey: input.fileKey, fileType: input.fileType, number: input.number, expiresOn: input.expiresOn, issuedOn: input.issuedOn ?? null,
        status: 'PENDING', rejectionReason: null, uploadedAt: new Date(), reviewedAt: null, reviewedBy: null, remindedAt: null,
      },
    }),

  /** An admin's answer on one paper. */
  review: (driverId: string, type: string, decision: { status: 'APPROVED' | 'REJECTED'; reason: string | null; by: string }) =>
    prisma.driverDocument.update({
      where: { driverId_type: { driverId, type } },
      data: { status: decision.status, rejectionReason: decision.status === 'REJECTED' ? decision.reason : null, reviewedAt: new Date(), reviewedBy: decision.by.slice(0, 120) },
    }),

  /** These papers, each with whose it is: what a decision across several drivers works from. */
  findMany: (pairs: Array<{ driverId: string; type: string }>) =>
    pairs.length === 0 ? Promise.resolve([]) : prisma.driverDocument.findMany({
      where: { OR: pairs.map((p) => ({ driverId: p.driverId, type: p.type })) },
      include: { driver: { select: { userId: true } } },
    }),

  details: (driverId: string) =>
    prisma.driver.findUnique({ where: { id: driverId }, select: { legalName: true, licenceNumber: true, licenceExpiresOn: true } }),

  /**
   * The name on the licence, its number and expiry. A driver who signed up
   * with only an email or a username has no name on their account, and riders
   * and the admin saw "Driver" or "Unnamed driver": the licence name becomes
   * their name when they have none. A name they already have is left alone.
   * `accountName` decides instead when given (the gateway also replaces a
   * name made from their email): the name to set, or null to keep theirs.
   */
  saveDetails: (driverId: string, details: { legalName: string; licenceNumber: string; licenceExpiresOn: Date }, accountName: AccountName = onlyWhenNameless) =>
    prisma.$transaction(async (tx) => {
      const saved = await tx.driver.update({
        where: { id: driverId },
        data: { ...details, licenceRemindedAt: null },
        select: { legalName: true, licenceNumber: true, licenceExpiresOn: true, userId: true, user: { select: { name: true, email: true } } },
      });
      await takeLicenceName(tx, saved.userId, saved.user, details.legalName, accountName);
      return { legalName: saved.legalName, licenceNumber: saved.licenceNumber, licenceExpiresOn: saved.licenceExpiresOn };
    }),

  /** The name on the licence alone (the application no longer asks for its number or expiry); also their name when they have none. */
  saveName: (driverId: string, legalName: string, accountName: AccountName = onlyWhenNameless) =>
    prisma.$transaction(async (tx) => {
      const saved = await tx.driver.update({
        where: { id: driverId },
        data: { legalName },
        select: { userId: true, user: { select: { name: true, email: true } } },
      });
      await takeLicenceName(tx, saved.userId, saved.user, legalName, accountName);
    }),

  /**
   * The admin's lists. `waiting`: sent and not yet looked at, oldest first.
   * `expiring`: good, but running out on or before `soon`. `expired`: past
   * its date. `sentBack`: rejected and not yet sent again.
   */
  queue: (filter: 'waiting' | 'expiring' | 'expired' | 'sentBack', today: Date, soon: Date, limit = 200) =>
    prisma.driverDocument.findMany({
      where: filter === 'waiting' ? { status: 'PENDING', OR: [{ expiresOn: null }, { expiresOn: { gte: today } }] }
        : filter === 'expiring' ? { status: { not: 'REJECTED' }, expiresOn: { gte: today, lte: soon } }
          : filter === 'expired' ? { expiresOn: { lt: today } }
            : { status: 'REJECTED' },
      orderBy: filter === 'waiting' ? { uploadedAt: 'asc' } : filter === 'sentBack' ? { reviewedAt: 'desc' } : { expiresOn: 'asc' },
      take: limit,
      include: { driver: { select: { id: true, legalName: true, kycStatus: true, user: { select: { name: true, phone: true } } } } },
    }),

  counts: async (today: Date, soon: Date) => {
    const [waiting, expiring, expired, sentBack] = await Promise.all([
      prisma.driverDocument.count({ where: { status: 'PENDING', OR: [{ expiresOn: null }, { expiresOn: { gte: today } }] } }),
      prisma.driverDocument.count({ where: { status: { not: 'REJECTED' }, expiresOn: { gte: today, lte: soon } } }),
      prisma.driverDocument.count({ where: { expiresOn: { lt: today } } }),
      prisma.driverDocument.count({ where: { status: 'REJECTED' } }),
    ]);
    return { waiting, expiring, expired, sentBack };
  },

  /** Papers with a date on or before `until` (running out, or already out), with whose they are: what reminders are sent from. */
  dueForReminder: (until: Date) =>
    prisma.driverDocument.findMany({
      where: { expiresOn: { lte: until }, status: { not: 'REJECTED' } },
      select: { id: true, driverId: true, type: true, expiresOn: true, remindedAt: true, driver: { select: { userId: true } } },
    }),

  markReminded: (id: string, remindedAt: number) =>
    prisma.driverDocument.update({ where: { id }, data: { remindedAt } }),

  licencesDueForReminder: (until: Date) =>
    prisma.driver.findMany({
      where: { licenceExpiresOn: { lte: until } },
      select: { id: true, userId: true, licenceExpiresOn: true, licenceRemindedAt: true },
    }),

  markLicenceReminded: (driverId: string, remindedAt: number) =>
    prisma.driver.update({ where: { id: driverId }, data: { licenceRemindedAt: remindedAt } }),
};
