import { prisma } from '../prisma';

/** Cash rides a rider did not show up for (Timi, 30 Nov 2026), each checked by the server before it is written here. */
export const riderNoShowClient = {
  /** Once per ride and driver. */
  record: (input: { riderId: string; rideId: string; driverId: string }) =>
    prisma.riderNoShow.upsert({
      where: { rideId_driverId: { rideId: input.rideId, driverId: input.driverId } },
      create: input,
      update: {},
    }),

  /** The ones that still count. */
  count: (riderId: string) => prisma.riderNoShow.count({ where: { riderId, clearedAt: null } }),

  /** Support gives the rider cash back. */
  clear: (riderId: string) => prisma.riderNoShow.updateMany({ where: { riderId, clearedAt: null }, data: { clearedAt: new Date() } }),
};
