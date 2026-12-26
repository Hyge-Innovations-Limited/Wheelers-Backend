import { prisma, userDeviceClient } from '@wheleers/db';
import { cleanText } from './clean-text';
import type { Column } from './workbook';
import { zipFiles } from './zip';

/**
 * The Users page download (Timi, 27 Dec 2026: "download data of drivers and riders in Users, different files in
 * zip: users then drivers and riders, all their data, phone number"): one .zip with three CSV files (Timi, 27 Dec 2026:
 * "csv instead of excel format … clean properly … populates new users"). Made fresh on every download, newest first,
 * so whoever signed up a minute ago is in it.
 *
 *   users.csv     everyone, one row a person
 *   drivers.csv   people with a driver record, with the car, the papers and what they earned
 *   riders.csv    everyone else, with their rides and what they spent
 *
 * The people are the Users page's: the fees account and the hidden test and staff accounts (User.hiddenFromAdmin)
 * are left out, and a rider is a person with no driver record. Phone numbers and emails are whole, so the route
 * gives it to owners only. Left out on purpose: NIN, BVN, licence numbers, bank accounts, photos and documents.
 */

const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
/** Rows per file. Far above today's number of people. */
const MAX_ROWS = 100_000;

const NAIRA = '"₦"#,##0.00';
const WHOLE = '#,##0';
const RATING = '0.0';

interface PersonRow {
  id: string;
  name: string | null;
  username: string | null;
  phone: string | null;
  email: string | null;
  createdAt: Date;
  riderKycStatus: string;
  riderRating: number | null;
  riderRatingCount: number;
  driverId: string | null;
  driverStatus: string | null;
  driverKycStatus: string | null;
  legalName: string | null;
  verifiedPhone: string | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  vehicleYear: number | null;
  vehiclePlate: string | null;
  licenceExpiresOn: Date | null;
  driverRating: number | null;
  driverRatingCount: number | null;
  driverTotalRides: number | null;
  driverEarningsNgn: number | null;
  driverLastSeenAt: Date | null;
  papersSentAt: Date | null;
  walletNgn: number;
  walletHeldNgn: number;
  ridesTotal: number;
  ridesCompleted: number;
  ridesCancelled: number;
  spentNgn: number;
  lastRideAt: Date | null;
  ownCode: string | null;
  joinedWithCode: string | null;
}

/** Everyone the Users page lists, the newest first, with every column the three files need. */
async function people(): Promise<PersonRow[]> {
  return prisma.$queryRaw<PersonRow[]>`
    SELECT
      u.id,
      u.name,
      u.username,
      u.phone,
      COALESCE(NULLIF(u.email, ''), u."contactEmail") AS email,
      u."createdAt",
      u."riderKycStatus"::text             AS "riderKycStatus",
      u."riderRating"::float8              AS "riderRating",
      u."riderRatingCount"::int            AS "riderRatingCount",
      d.id                                 AS "driverId",
      d.status::text                       AS "driverStatus",
      d."kycStatus"::text                  AS "driverKycStatus",
      d."legalName",
      d."verifiedPhone",
      d."vehicleMake",
      d."vehicleModel",
      d."vehicleYear",
      d."vehiclePlate",
      d."licenceExpiresOn",
      d.rating::float8                     AS "driverRating",
      d."ratingCount"::int                 AS "driverRatingCount",
      d."totalRides"::int                  AS "driverTotalRides",
      d."totalEarningsNgn"::float8         AS "driverEarningsNgn",
      d."lastSeenAt"                       AS "driverLastSeenAt",
      ks."submittedAt"                     AS "papersSentAt",
      COALESCE(w."balanceNgn", 0)::float8  AS "walletNgn",
      COALESCE(w."lockedNgn", 0)::float8   AS "walletHeldNgn",
      COALESCE(r.total, 0)::int            AS "ridesTotal",
      COALESCE(r.completed, 0)::int        AS "ridesCompleted",
      COALESCE(r.cancelled, 0)::int        AS "ridesCancelled",
      COALESCE(r.spent, 0)::float8         AS "spentNgn",
      r."lastRideAt",
      rc.code                              AS "ownCode",
      rf.code                              AS "joinedWithCode"
    FROM "User" u
    LEFT JOIN "Driver" d ON d."userId" = u.id
    LEFT JOIN "Wallet" w ON w."userId" = u.id
    LEFT JOIN "DriverKycSubmission" ks ON ks."driverId" = d.id
    LEFT JOIN "ReferralCode" rc ON rc."userId" = u.id
    LEFT JOIN "Referral" rf ON rf."referredUserId" = u.id
    LEFT JOIN (
      SELECT
        ride."riderId",
        COUNT(*)                                                   AS total,
        COUNT(*) FILTER (WHERE ride.status = 'COMPLETED')          AS completed,
        COUNT(*) FILTER (WHERE ride.status = 'CANCELLED')          AS cancelled,
        COALESCE(SUM(ride."fareFinalNgn") FILTER (WHERE ride.status = 'COMPLETED'), 0) AS spent,
        MAX(ride."createdAt")                                      AS "lastRideAt"
      FROM "Ride" ride
      WHERE ride."groupRole" IS DISTINCT FROM 'TRIP'
      GROUP BY ride."riderId"
    ) r ON r."riderId" = u.id
    WHERE u.id <> ${PLATFORM_USER_ID} AND u."hiddenFromAdmin" = false
    ORDER BY u."createdAt" DESC, u.id
    LIMIT ${MAX_ROWS + 1}
  `;
}

/** Lagos is an hour ahead of UTC all year. */
const lagos = (at: Date | null) => (at ? new Date(at.getTime() + 3_600_000).toISOString() : null);
const day = (at: Date | null) => lagos(at)?.slice(0, 10) ?? '';
const time = (at: Date | null) => lagos(at)?.slice(11, 16) ?? '';
const dayTime = (at: Date | null) => lagos(at)?.replace('T', ' ').slice(0, 16) ?? '';
/** "ON_TRIP" as "On trip". */
const words = (value: string | null) => (value ? (value.charAt(0) + value.slice(1).toLowerCase()).replace(/_/g, ' ') : '');
/** The Users page's own words for where a driver's documents are. */
const PAPERS: Record<string, string> = { APPROVED: 'Verified', SUBMITTED: 'Not verified', REJECTED: 'Sent back', PENDING: 'No documents' };
const SYSTEM: Record<string, string> = { ios: 'iPhone', android: 'Android', windows: 'Windows', mac: 'Mac', linux: 'Linux' };

type Device = { platform: string | null; model: string | null; source: string } | undefined;
const deviceCells = (d: Device) => ({
  device: d?.platform ? SYSTEM[d.platform] ?? d.platform : '',
  deviceModel: d?.model ?? '',
  deviceUse: d ? (d.source === 'app' ? 'App' : 'Web') : '',
});

const WHO: Column[] = [
  { header: 'Name', key: 'name', width: 28 },
  { header: 'Username', key: 'username', width: 18 },
  { header: 'Phone', key: 'phone', width: 18 },
  { header: 'Email', key: 'email', width: 32 },
];
const JOINED: Column[] = [
  { header: 'Joined (day)', key: 'joinedDay', width: 14, note: 'Lagos day, YYYY-MM-DD.' },
  { header: 'Joined (time)', key: 'joinedTime', width: 13, note: 'Lagos time.' },
];
const DEVICE: Column[] = [
  { header: 'Device', key: 'device', width: 12, note: 'The latest phone or computer they used the app or our pages on. Empty: WhatsApp only.' },
  { header: 'Device model', key: 'deviceModel', width: 20 },
  { header: 'App or web', key: 'deviceUse', width: 12 },
];
const RIDES: Column[] = [
  { header: 'Rides requested', key: 'ridesTotal', format: WHOLE },
  { header: 'Rides completed', key: 'ridesCompleted', format: WHOLE },
  { header: 'Rides cancelled', key: 'ridesCancelled', format: WHOLE },
  { header: 'Spent', key: 'spentNgn', width: 16, format: NAIRA, note: 'Fares of their completed rides.' },
  { header: 'Last ride', key: 'lastRide', width: 18, note: 'When they last asked for a ride, Lagos time.' },
];
const WALLET: Column[] = [
  { header: 'Wallet', key: 'walletNgn', width: 16, format: NAIRA },
  { header: 'Wallet held', key: 'walletHeldNgn', width: 16, format: NAIRA, note: 'Held for a ride or a withdrawal in progress.' },
];
const CODES: Column[] = [
  { header: 'Referral code', key: 'ownCode', width: 16, note: 'Their own code, the one they share.' },
  { header: 'Joined with code', key: 'joinedWithCode', width: 18, note: 'The code they came in with, if any.' },
];
const USER_ID: Column = { header: 'User ID', key: 'id', width: 38 };

const USERS: Column[] = [
  ...WHO,
  { header: 'Type', key: 'type', width: 10 },
  ...JOINED,
  ...DEVICE,
  ...RIDES,
  { header: 'Rides driven', key: 'driverTotalRides', format: WHOLE, note: 'Drivers only.' },
  { header: 'Earned', key: 'driverEarningsNgn', width: 16, format: NAIRA, note: 'Drivers only.' },
  ...WALLET,
  ...CODES,
  USER_ID,
];
const RIDERS: Column[] = [
  ...WHO,
  ...JOINED,
  { header: 'Verified rider', key: 'verified', width: 14 },
  ...DEVICE,
  ...RIDES,
  { header: 'Rating', key: 'riderRating', format: RATING, note: 'Empty until a driver has rated them.' },
  { header: 'Ratings', key: 'riderRatingCount', format: WHOLE },
  ...WALLET,
  ...CODES,
  USER_ID,
];
const DRIVERS: Column[] = [
  { header: 'Name', key: 'name', width: 28 },
  { header: 'Legal name', key: 'legalName', width: 28, note: 'The name on their documents.' },
  { header: 'Username', key: 'username', width: 18 },
  { header: 'Phone', key: 'phone', width: 18 },
  { header: 'Verified phone', key: 'verifiedPhone', width: 18, note: 'The number they proved with a code.' },
  { header: 'Email', key: 'email', width: 32 },
  ...JOINED,
  { header: 'Status', key: 'status', width: 12 },
  { header: 'Papers', key: 'papers', width: 14 },
  { header: 'Papers sent', key: 'papersSent', width: 18, note: 'When they last sent their documents, Lagos time.' },
  { header: 'Car make', key: 'vehicleMake', width: 14 },
  { header: 'Car model', key: 'vehicleModel', width: 14 },
  { header: 'Car year', key: 'vehicleYear', width: 10 },
  { header: 'Plate', key: 'vehiclePlate', width: 14 },
  { header: 'Licence expires', key: 'licenceExpires', width: 16 },
  { header: 'Rating', key: 'driverRating', format: RATING, note: 'Empty until a rider has rated them.' },
  { header: 'Ratings', key: 'driverRatingCount', format: WHOLE },
  { header: 'Rides driven', key: 'driverTotalRides', format: WHOLE },
  { header: 'Earned', key: 'driverEarningsNgn', width: 16, format: NAIRA },
  { header: 'Last seen', key: 'lastSeen', width: 18, note: 'When their app last sent its position, Lagos time.' },
  ...DEVICE,
  ...WALLET,
  ...CODES,
  USER_ID,
  { header: 'Driver ID', key: 'driverId', width: 38 },
];

/** One person as the cells of all three files; each file takes the columns it has. */
function cells(p: PersonRow, device: Device): Record<string, unknown> {
  const driver = p.driverId !== null;
  return {
    name: cleanText(p.name),
    username: p.username ?? '',
    phone: csvPhone(p.phone),
    email: (p.email ?? '').trim().toLowerCase(),
    type: driver ? 'Driver' : 'Rider',
    joinedDay: day(p.createdAt),
    joinedTime: time(p.createdAt),
    ...deviceCells(device),
    ridesTotal: p.ridesTotal,
    ridesCompleted: p.ridesCompleted,
    ridesCancelled: p.ridesCancelled,
    spentNgn: p.spentNgn,
    lastRide: dayTime(p.lastRideAt),
    walletNgn: p.walletNgn,
    walletHeldNgn: p.walletHeldNgn,
    ownCode: p.ownCode ?? '',
    joinedWithCode: p.joinedWithCode ?? '',
    id: p.id,
    verified: p.riderKycStatus === 'VERIFIED' ? 'Yes' : 'No',
    riderRating: p.riderRatingCount > 0 ? p.riderRating : null,
    riderRatingCount: p.riderRatingCount,
    legalName: cleanText(p.legalName),
    verifiedPhone: csvPhone(p.verifiedPhone),
    status: words(p.driverStatus),
    papers: p.driverKycStatus ? PAPERS[p.driverKycStatus] ?? words(p.driverKycStatus) : '',
    papersSent: dayTime(p.papersSentAt),
    vehicleMake: p.vehicleMake ?? '',
    vehicleModel: p.vehicleModel ?? '',
    vehicleYear: p.vehicleYear,
    vehiclePlate: (p.vehiclePlate ?? '').replace(/\s+/g, '').toUpperCase(),
    licenceExpires: p.licenceExpiresOn ? p.licenceExpiresOn.toISOString().slice(0, 10) : '',
    driverRating: driver && (p.driverRatingCount ?? 0) > 0 ? p.driverRating : null,
    driverRatingCount: driver ? p.driverRatingCount ?? 0 : null,
    driverTotalRides: driver ? p.driverTotalRides ?? 0 : null,
    driverEarningsNgn: driver ? p.driverEarningsNgn ?? 0 : null,
    lastSeen: dayTime(p.driverLastSeenAt),
    driverId: p.driverId ?? '',
  };
}

/** Phone numbers as 0803 123 4567: Excel and Google Sheets keep them as text (a bare +2348031234567 turns into a number). */
export function csvPhone(raw: string | null): string {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  const local = digits.startsWith('234') && digits.length === 13 ? `0${digits.slice(3)}` : digits.length === 11 && digits.startsWith('0') ? digits : null;
  if (local) return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
  // Another country: 00 and the digits, in groups of four, never a leading + (a spreadsheet reads that as a sum).
  return `00${digits}`.replace(/(\d{4})(?=\d)/g, '$1 ');
}

const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
/** One cell as plain text: no line breaks or hidden characters, spaces collapsed, never read as a formula. */
export function csvText(value: string): string {
  const text = value.replace(/[\r\n\t]+/g, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

function csvValue(value: unknown, format: string | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    if (format === RATING) return value.toFixed(1);
    if (format === NAIRA) return Number.isInteger(value) ? String(value) : value.toFixed(2);
    return String(Math.round(value));
  }
  return csvText(String(value));
}

const quoted = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);

/** A CSV file: a byte-order mark so Excel reads ₦ and names right, a header row, Windows line ends. */
function csvFile(columns: Column[], rows: readonly Record<string, unknown>[]): Buffer {
  const header = columns.map((c) => (c.format === NAIRA ? `${c.header} (₦)` : c.header));
  const lines = [header.map((h) => quoted(csvText(h))).join(',')];
  for (const row of rows) lines.push(columns.map((c) => quoted(csvValue(row[c.key], c.format))).join(','));
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

export interface UsersExport {
  /** The .zip: users.csv, drivers.csv, riders.csv. */
  file: Buffer;
  users: number;
  drivers: number;
  riders: number;
}

export async function buildUsersExport(now = new Date()): Promise<UsersExport> {
  const found = await people();
  const rows = found.slice(0, MAX_ROWS);
  const devices = await userDeviceClient.platformsFor(rows.map((p) => p.id)).catch(() => new Map<string, NonNullable<Device>>());
  const all = rows.map((p) => ({ driver: p.driverId !== null, cells: cells(p, devices.get(p.id)) }));
  const drivers = all.filter((p) => p.driver).map((p) => p.cells);
  const riders = all.filter((p) => !p.driver).map((p) => p.cells);
  const file = zipFiles([
    { name: 'users.csv', data: csvFile(USERS, all.map((p) => p.cells)) },
    { name: 'drivers.csv', data: csvFile(DRIVERS, drivers) },
    { name: 'riders.csv', data: csvFile(RIDERS, riders) },
  ], now);
  return { file, users: all.length, drivers: drivers.length, riders: riders.length };
}
