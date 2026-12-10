import { prisma } from '../prisma';
import { Prisma, type AdminRole } from '@prisma/client';

export const adminClient = {
  findByUsername: (username: string) =>
    prisma.adminUser.findUnique({ where: { username } }),

  findById: (id: string) =>
    prisma.adminUser.findUnique({ where: { id } }),

  create: (data: { username: string; passwordHash: string; name: string; role?: AdminRole }) =>
    prisma.adminUser.create({ data }),

  list: () =>
    prisma.adminUser.findMany({
      where: { active: true },
      select: { id: true, username: true, name: true, role: true, canBlog: true, access: true, createdAt: true, totpEnabledAt: true },
      orderBy: { createdAt: 'asc' },
    }),

  /**
   * Changes an admin's role, refusing to leave the dashboard with no owner:
   * the last active owner cannot be made staff or support. Null when refused.
   */
  setRole: (id: string, role: AdminRole) =>
    prisma.$transaction(async (tx) => {
      if (role !== 'OWNER') {
        const owners = await tx.adminUser.count({ where: { role: 'OWNER', active: true, id: { not: id } } });
        if (owners === 0) return null;
      }
      return tx.adminUser.update({ where: { id }, data: { role } });
    }),

  setCanBlog: (id: string, canBlog: boolean) =>
    prisma.adminUser.update({ where: { id }, data: { canBlog } }),

  /** An owner's switches for this admin (admin/access in the gateway); null puts them back on the role's defaults. */
  setAccess: (id: string, access: Record<string, boolean> | null) =>
    prisma.adminUser.update({ where: { id }, data: { access: access ?? Prisma.DbNull } }),

  deactivate: (id: string) =>
    prisma.adminUser.update({ where: { id }, data: { active: false } }),

  updatePassword: (id: string, passwordHash: string) =>
    prisma.adminUser.update({ where: { id }, data: { passwordHash } }),
};
