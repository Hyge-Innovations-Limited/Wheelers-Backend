import { prisma } from '@wheleers/db';

/**
 * Did this approved driver ever come online? The day-one cohort for Always online (Timi, 1 Jan 2027):
 * an approved driver with any of these signals:
 *   - a DriverShift row (opened when they went ONLINE / ON_RIDE),
 *   - Driver.lastSeenAt set (a location ping or socket online),
 *   - a Ride with driverId (any status, including COMPLETED),
 *   - a DriverLocationPoint with source = 'online' (standby points do not count),
 *   - or currently ONLINE / ON_RIDE.
 * The same rule is used by the API (GET /drivers/me/auto-online) and the lifecycle messages.
 */

export type OnlineHistoryDriver = {
  id: string;
  kycStatus: string;
  status: string;
  lastSeenAt: Date | null;
};

export type OnlineHistorySignals = {
  shift: boolean;
  ride: boolean;
  onlinePoint: boolean;
};

/** The rule itself: approved and any signal at all. */
export function beenOnlineRule(driver: Pick<OnlineHistoryDriver, 'kycStatus' | 'status' | 'lastSeenAt'>, signals: Partial<OnlineHistorySignals> = {}): boolean {
  if (driver.kycStatus !== 'APPROVED') return false;
  return Boolean(
    signals.shift ||
    signals.ride ||
    signals.onlinePoint ||
    driver.lastSeenAt !== null ||
    driver.status === 'ONLINE' ||
    driver.status === 'ON_RIDE',
  );
}

/**
 * Batched: one driver list in, one answer per driver out. Two signals (lastSeenAt, current status) are on the
 * loaded row already. For the rest, one raw query runs EXISTS per signal per driver, each stopping at its first
 * matching indexed row; never one query per driver and never counting full history.
 */
export async function previouslyOnlineForDrivers(drivers: OnlineHistoryDriver[]): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const needsLookup: OnlineHistoryDriver[] = [];
  for (const driver of drivers) {
    result.set(driver.id, false);
    if (driver.kycStatus !== 'APPROVED') continue;
    if (driver.lastSeenAt !== null || driver.status === 'ONLINE' || driver.status === 'ON_RIDE') {
      result.set(driver.id, true);
    } else {
      needsLookup.push(driver);
    }
  }
  if (needsLookup.length === 0) return result;

  const ids = [...new Set(needsLookup.map((driver) => driver.id))];
  const rows = await prisma.$queryRaw<Array<{
    driverId: string;
    hasShift: boolean;
    hasRide: boolean;
    hasOnlinePoint: boolean;
  }>>`
    WITH ids AS (
      SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) AS id
    )
    SELECT
      i.id AS "driverId",
      EXISTS (SELECT 1 FROM "DriverShift" s WHERE s."driverId" = i.id) AS "hasShift",
      EXISTS (SELECT 1 FROM "Ride" r WHERE r."driverId" = i.id) AS "hasRide",
      EXISTS (
        SELECT 1 FROM "DriverLocationPoint" p
        WHERE p."driverId" = i.id AND p."source" = 'online'
      ) AS "hasOnlinePoint"
    FROM ids i
  `;
  const byDriver = new Map(rows.map((row) => [row.driverId, row] as const));
  for (const driver of needsLookup) {
    const row = byDriver.get(driver.id);
    result.set(driver.id, beenOnlineRule(driver, {
      shift: row?.hasShift ?? false,
      ride: row?.hasRide ?? false,
      onlinePoint: row?.hasOnlinePoint ?? false,
    }));
  }
  return result;
}

/** Batched form for callers holding only ids. */
export async function previouslyOnlineMany(driverIds: string[]): Promise<Map<string, boolean>> {
  const ids = [...new Set(driverIds)];
  if (ids.length === 0) return new Map();
  const drivers = await prisma.driver.findMany({
    where: { id: { in: ids } },
    select: { id: true, kycStatus: true, status: true, lastSeenAt: true },
  });
  const result = await previouslyOnlineForDrivers(drivers);
  for (const id of ids) if (!result.has(id)) result.set(id, false);
  return result;
}

/** One driver. Unknown driver or not approved: false. */
export async function previouslyOnline(driverId: string): Promise<boolean> {
  const map = await previouslyOnlineMany([driverId]);
  return map.get(driverId) ?? false;
}
