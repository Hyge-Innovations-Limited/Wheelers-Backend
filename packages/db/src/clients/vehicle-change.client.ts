import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/** One of the new car's papers, as kept on the request until it is approved. */
export type VehicleChangePaper = {
  type: string;
  fileKey: string;
  fileType: string;
  number: string | null;
  /** "2027-03-31", or null for a paper that does not run out. */
  expiresOn: string | null;
  issuedOn: string | null;
};

export type NewVehicleChange = {
  driverId: string;
  vehicleMake: string;
  vehicleModel: string;
  vehiclePlate: string;
  vehicleYear: number;
  photoKeys: string[];
  photoPlaces: string[];
  papers: VehicleChangePaper[];
};

const asDay = (value: string | null) => (value ? new Date(`${value}T00:00:00.000Z`) : null);

/**
 * A verified driver's new car (Timi, 21 Dec 2026): sent from the app's Settings, approved or sent back by an
 * admin. One waits per driver at a time (a partial unique index); the car on file is unchanged until approval.
 */
export const vehicleChangeClient = {
  /** A new request; null when one is already waiting for this driver. */
  create: async (input: NewVehicleChange) => {
    try {
      return await prisma.driverVehicleChange.create({
        data: { ...input, papers: input.papers as unknown as Prisma.InputJsonArray },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null;
      throw error;
    }
  },

  latestFor: (driverId: string) =>
    prisma.driverVehicleChange.findFirst({ where: { driverId }, orderBy: { createdAt: 'desc' } }),

  find: (id: string) =>
    prisma.driverVehicleChange.findUnique({
      where: { id },
      include: { driver: { include: { user: { select: { name: true, phone: true, email: true } } } } },
    }),

  /** The admin list: waiting ones oldest first; decided ones newest first. */
  list: (status: 'PENDING' | 'APPROVED' | 'REJECTED') =>
    prisma.driverVehicleChange.findMany({
      where: { status },
      orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
      take: 200,
      include: { driver: { include: { user: { select: { name: true, phone: true } } } } },
    }),

  countPending: () => prisma.driverVehicleChange.count({ where: { status: 'PENDING' } }),

  /**
   * Approved: in one go, the request is decided (only while still waiting), the new car becomes the driver's
   * (details, photos and their places), and its papers replace the old car's. Papers of the old car that the new
   * one did not bring are removed: they describe a car the driver no longer drives. The papers it brings are
   * approved with it. False when the request was no longer waiting (a second click, another admin).
   */
  approve: (id: string, by: string) =>
    prisma.$transaction(async (tx) => {
      const now = new Date();
      const moved = await tx.driverVehicleChange.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'APPROVED', reviewedAt: now, reviewedBy: by.slice(0, 120), reason: null },
      });
      if (moved.count === 0) return false;
      const change = await tx.driverVehicleChange.findUniqueOrThrow({ where: { id } });
      const car = { vehicleMake: change.vehicleMake, vehicleModel: change.vehicleModel, vehiclePlate: change.vehiclePlate, vehicleYear: change.vehicleYear };
      await tx.driver.update({ where: { id: change.driverId }, data: car });
      await tx.driverKycSubmission.updateMany({
        where: { driverId: change.driverId },
        data: { ...car, vehicleImageKeys: change.photoKeys, vehicleImagePlaces: change.photoPlaces },
      });
      const papers = (Array.isArray(change.papers) ? change.papers : []) as unknown as VehicleChangePaper[];
      await tx.driverDocument.deleteMany({ where: { driverId: change.driverId, type: { notIn: papers.map((p) => p.type) } } });
      for (const p of papers) {
        const data = {
          fileKey: p.fileKey, fileType: p.fileType, number: p.number, expiresOn: asDay(p.expiresOn), issuedOn: asDay(p.issuedOn),
          status: 'APPROVED' as const, rejectionReason: null, uploadedAt: change.createdAt, reviewedAt: now, reviewedBy: by.slice(0, 120), remindedAt: null,
        };
        await tx.driverDocument.upsert({
          where: { driverId_type: { driverId: change.driverId, type: p.type } },
          create: { driverId: change.driverId, type: p.type, ...data },
          update: data,
        });
      }
      return true;
    }),

  /** Sent back with the reason the driver is told; false when no longer waiting. */
  reject: async (id: string, by: string, reason: string) =>
    (await prisma.driverVehicleChange.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', reviewedAt: new Date(), reviewedBy: by.slice(0, 120), reason },
    })).count === 1,
};
