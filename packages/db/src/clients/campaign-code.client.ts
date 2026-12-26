import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { PLATFORM_USER_ID } from './platform-wallet';
import { CUSTOM_CODE_MAX, CUSTOM_CODE_MIN, referralClient } from './referral.client';

/**
 * Referral codes Wheelers owns (Timi, 26 Dec 2026: "create that referral link in our DB attached to Wheelers ...
 * that can mint referral codes"): GENZFEST, in the two QR codes of the poster. Wheelers mints as many as it wants
 * (npm run codes). One works everywhere a friend's code does, the WhatsApp link (wa.me ... REF-GENZFEST), the app
 * link (app.wheelersng.com/join/GENZFEST) and typed in, under the same rules: one code per person, only before
 * their first ride. The person becomes a referral of the Wheelers platform account with this code, which is how they
 * are counted. Nobody earns anything from one ("nothing for them ... our laws don't apply to that code").
 */
export interface CampaignCodeCount {
  code: string;
  label: string | null;
  active: boolean;
  createdAt: Date;
  /** People who joined with it. */
  joined: number;
  /** Of them, those whose first ride has ended. */
  rode: number;
  lastJoinedAt: Date | null;
}

export const campaignCodeClient = {
  /** Is this one of Wheelers' own codes (switched on or off)? */
  async isOne(code: string): Promise<boolean> {
    const tidy = referralClient.normalizeCode(code);
    if (!tidy) return false;
    return (await prisma.campaignCode.count({ where: { code: tidy } })) > 0;
  },

  /**
   * Mint a code: four to twelve letters and digits, and not a code a person already has. Minting one that exists
   * changes nothing (its label is kept) and answers it with created false. Throws a sentence to read when refused.
   */
  async mint(wanted: string, label?: string | null): Promise<{ code: string; label: string | null; active: boolean; created: boolean }> {
    const code = referralClient.normalizeCode(wanted);
    if (code.length < CUSTOM_CODE_MIN || code.length > CUSTOM_CODE_MAX) {
      throw new Error(`A code is ${CUSTOM_CODE_MIN} to ${CUSTOM_CODE_MAX} letters or numbers.`);
    }
    const existing = await prisma.campaignCode.findUnique({ where: { code } });
    if (existing) return { code: existing.code, label: existing.label, active: existing.isActive, created: false };
    const persons = await prisma.referralCode.findUnique({ where: { code }, select: { userId: true } });
    if (persons) throw new Error(`${code} is already a person's referral code (user ${persons.userId}). Pick another.`);
    try {
      const made = await prisma.campaignCode.create({ data: { code, label: label?.trim().slice(0, 120) || null } });
      return { code: made.code, label: made.label, active: made.isActive, created: true };
    } catch (error) {
      // Minted twice at once: the other one made it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const other = await prisma.campaignCode.findUniqueOrThrow({ where: { code } });
        return { code: other.code, label: other.label, active: other.isActive, created: false };
      }
      throw error;
    }
  },

  /** Switch a code off (nobody new is counted; those already counted stay) or on again. False when there is no such code. */
  async setActive(code: string, active: boolean): Promise<boolean> {
    const done = await prisma.campaignCode.updateMany({ where: { code: referralClient.normalizeCode(code) }, data: { isActive: active } });
    return done.count > 0;
  },

  /** Every code Wheelers owns, newest first, with how many people joined with it and how many of them have ridden. */
  async list(): Promise<CampaignCodeCount[]> {
    const rows = await prisma.$queryRaw<Array<{ code: string; label: string | null; isActive: boolean; createdAt: Date; joined: bigint; rode: bigint; lastJoinedAt: Date | null }>>`
      SELECT c."code", c."label", c."isActive", c."createdAt",
        count(r."id") AS joined,
        count(r."id") FILTER (WHERE r."status" = 'QUALIFIED_RIDE') AS rode,
        max(r."appliedAt") AS "lastJoinedAt"
      FROM "CampaignCode" c
      LEFT JOIN "Referral" r ON r."code" = c."code" AND r."referrerId" = ${PLATFORM_USER_ID}
      GROUP BY c."id"
      ORDER BY c."createdAt" DESC`;
    return rows.map((row) => ({
      code: row.code, label: row.label, active: row.isActive, createdAt: row.createdAt,
      joined: Number(row.joined), rode: Number(row.rode), lastJoinedAt: row.lastJoinedAt,
    }));
  },
};
