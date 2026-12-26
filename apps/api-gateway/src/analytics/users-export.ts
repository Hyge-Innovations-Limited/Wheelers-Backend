import ExcelJS from 'exceljs';
import { prisma, userDeviceClient } from '@wheleers/db';
import { cleanText } from './clean-text';
import { addSheet, type Column } from './workbook';
import { zipFiles } from './zip';

/**
 * The Users page download (Timi, 27 Dec 2026: "download data of drivers and riders in Users, different files in
 * zip: users then drivers and riders, all their data, phone number"): one .zip with three Excel files.
 *
 *   users.xlsx     everyone, one row a person
 *   drivers.xlsx   people with a driver record, with the car, the papers and what they earned
 *   riders.xlsx    everyone else, with their rides and what they spent
 *
 * The people are the Users page's: the fees account and the hidden test and staff accounts (User.hiddenFromAdmin)
 * are left out, and a rider is a person with no driver record. Phone numbers and emails are whole, so the route
 * gives it to owners only. Left out on purpose: NIN, BVN, licence numbers, bank accounts, photos and documents.
 */

const PLATFORM_USER_ID = '00000000-0000-0000-0000-000000000001';
/** Rows per file; past it the file says it was cut. Far above today's number of people. */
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
    phone: p.phone ?? '',
    email: p.email ?? '',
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
    verifiedPhone: p.verifiedPhone ?? '',
    status: words(p.driverStatus),
    papers: p.driverKycStatus ? PAPERS[p.driverKycStatus] ?? words(p.driverKycStatus) : '',
    papersSent: dayTime(p.papersSentAt),
    vehicleMake: p.vehicleMake ?? '',
    vehicleModel: p.vehicleModel ?? '',
    vehicleYear: p.vehicleYear,
    vehiclePlate: p.vehiclePlate ?? '',
    licenceExpires: p.licenceExpiresOn ? p.licenceExpiresOn.toISOString().slice(0, 10) : '',
    driverRating: driver && (p.driverRatingCount ?? 0) > 0 ? p.driverRating : null,
    driverRatingCount: driver ? p.driverRatingCount ?? 0 : null,
    driverTotalRides: driver ? p.driverTotalRides ?? 0 : null,
    driverEarningsNgn: driver ? p.driverEarningsNgn ?? 0 : null,
    lastSeen: dayTime(p.driverLastSeenAt),
    driverId: p.driverId ?? '',
  };
}

async function workbook(sheet: string, columns: Column[], rows: readonly object[], note: string | undefined): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = 'Wheelers';
  book.created = new Date();
  addSheet(book, sheet, columns, rows, note);
  return Buffer.from(await book.xlsx.writeBuffer());
}

export interface UsersExport {
  /** The .zip: users.xlsx, drivers.xlsx, riders.xlsx. */
  file: Buffer;
  users: number;
  drivers: number;
  riders: number;
}

export async function buildUsersExport(now = new Date()): Promise<UsersExport> {
  const found = await people();
  const rows = found.slice(0, MAX_ROWS);
  const note = found.length > MAX_ROWS ? `Showing the newest ${MAX_ROWS.toLocaleString()} people only.` : undefined;
  const devices = await userDeviceClient.platformsFor(rows.map((p) => p.id)).catch(() => new Map<string, NonNullable<Device>>());
  const all = rows.map((p) => ({ driver: p.driverId !== null, cells: cells(p, devices.get(p.id)) }));
  const drivers = all.filter((p) => p.driver).map((p) => p.cells);
  const riders = all.filter((p) => !p.driver).map((p) => p.cells);
  const file = zipFiles([
    { name: 'users.xlsx', data: await workbook('Users', USERS, all.map((p) => p.cells), note) },
    { name: 'drivers.xlsx', data: await workbook('Drivers', DRIVERS, drivers, note) },
    { name: 'riders.xlsx', data: await workbook('Riders', RIDERS, riders, note) },
  ], now);
  return { file, users: all.length, drivers: drivers.length, riders: riders.length };
}
