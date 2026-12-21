import type { IncomingMessage, ServerResponse } from 'http';
import { randomUUID } from 'node:crypto';
import { DRIVER_PAPERS, DRIVER_PAPER_NEEDS, driverPaper } from '@wheleers/config';
import { cleanFreeText, driverClient, vehicleChangeClient, type VehicleChangePaper } from '@wheleers/db';
import type { NotificationEvent } from '@wheleers/kafka-schemas';
import { verifyLocalAccessToken } from '../auth/local';
import { notifyAdminsLater } from '../admin/push';
import { clientIp, recordAdminActivity } from '../admin/activity';
import { logActivity } from '../analytics/log-activity';
import { textDriver } from '../sms/driver-sms';
import { sniffKycFileType, type DriverKycStorage } from '../storage/driver-kyc-storage';
import { isRecord, getString } from '../utils/object';
import { verifyAdminAuth } from './admin-auth.route';
import { CAR_PHOTOS_NEEDED, CAR_PLACES, KYC_PHOTO_BODY_MAX_BYTES, hasNeededCarPlaces, keyOfPhotoId, photoIdFor } from './driver-kyc.route';
import { lagosToday, readPaperFields } from './driver-papers.route';
import { readJsonBody, sendJson } from './utils';

/**
 * A verified driver's new car (Timi, 21 Dec 2026: "when you have a new car we see the request for changes and
 * documents", in the driver's Settings). The driver sends the car's details, camera photos (front, back, the open
 * boot, a side if they like) and its papers; an admin approves it or sends it back with a reason. The car on file
 * stays until approval. Photos and papers are sent one per request first (as at sign-up), then the request names them.
 *
 *   GET  /drivers/vehicle-change          the latest request and the papers a car needs
 *   POST /drivers/vehicle-change/photo    { place, image (base64) } → { photo }
 *   POST /drivers/vehicle-change/paper    { type, file (base64 photo or PDF) } → { paper }
 *   POST /drivers/vehicle-change          { vehicleMake, vehicleModel, vehiclePlate, vehicleYear,
 *                                           photos: [{ place, photo }], papers: [{ type, paper, expiresOn?, issuedOn?, number? }] }
 *
 *   GET  /admin/vehicle-changes?status=PENDING|APPROVED|REJECTED
 *   GET  /admin/vehicle-changes/:id       the old car, the new one, links to its photos and papers
 *   POST /admin/vehicle-changes/:id/decide { decision: "approve" | "reject", reason? }  (a reason to send it back)
 */

interface DriverDeps {
  jwtSecret: string;
  kycStorage: Pick<DriverKycStorage, 'upload'> | null;
}

interface AdminDeps {
  adminApiKey: string;
  jwtSecret: string;
  kycStorage: Pick<DriverKycStorage, 'getSignedUrl' | 'fileTypeOf'> | null;
  publisher?: { publishNotificationEvent(event: NotificationEvent): Promise<void> };
}

const MAX_PAPER_BYTES = 10 * 1024 * 1024;
/** A photo id names its place: a front photo cannot be sent again as the boot. */
const photoPart = (place: string) => `change-photo:${place}`;
const paperPart = (type: string) => `change-paper:${type}`;
const labelOf = (type: string) => DRIVER_PAPERS.find((p) => p.type === type)?.label ?? type;
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

function userIdOf(req: IncomingMessage, jwtSecret: string): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  try {
    return verifyLocalAccessToken(header.slice(7), jwtSecret).sub;
  } catch {
    return null;
  }
}

/** Short free text as typed: cleaned, one space between words, cut before cleaning so a huge body costs nothing. */
const shortText = (value: unknown, max: number) => (typeof value === 'string' ? cleanFreeText(value.slice(0, max * 4)).replace(/\s+/g, ' ').trim() : '');

/** The new car's details, checked; the error is in the driver's words. */
export function readCarDetails(body: Record<string, unknown>, year: number) {
  const vehicleMake = shortText(body.vehicleMake, 40);
  const vehicleModel = shortText(body.vehicleModel, 40);
  const vehiclePlate = shortText(body.vehiclePlate, 12).toUpperCase();
  const vehicleYear = typeof body.vehicleYear === 'number' ? body.vehicleYear : Number.NaN;
  if (vehicleMake.length < 2 || vehicleMake.length > 40) return { ok: false as const, error: 'Enter the make of the car, e.g. Toyota.' };
  if (vehicleModel.length < 1 || vehicleModel.length > 40) return { ok: false as const, error: 'Enter the model of the car, e.g. Corolla.' };
  if (!/^[A-Z0-9][A-Z0-9 -]{3,10}[A-Z0-9]$/.test(vehiclePlate)) return { ok: false as const, error: 'Enter the plate number as it is on the car.' };
  if (!Number.isInteger(vehicleYear) || vehicleYear < 1980 || vehicleYear > year + 1) return { ok: false as const, error: 'Enter the year the car was made.' };
  return { ok: true as const, car: { vehicleMake, vehicleModel, vehiclePlate, vehicleYear } };
}

/** What the app shows: the request as it stands (the reason when sent back). */
function changeView(c: NonNullable<Awaited<ReturnType<typeof vehicleChangeClient.latestFor>>>) {
  return {
    id: c.id,
    status: c.status,
    vehicleMake: c.vehicleMake,
    vehicleModel: c.vehicleModel,
    vehiclePlate: c.vehiclePlate,
    vehicleYear: c.vehicleYear,
    reason: c.status === 'REJECTED' ? c.reason : null,
    sentAt: c.createdAt.toISOString(),
    decidedAt: c.reviewedAt ? c.reviewedAt.toISOString() : null,
  };
}

/** The papers a car needs, as the papers screen lists them (needed first). */
const NEEDS_VIEW = DRIVER_PAPER_NEEDS.map((need) => ({
  key: need.key,
  label: need.label,
  required: need.required,
  papers: need.anyOf.map((type) => {
    const p = driverPaper(type)!;
    return { type: p.type, label: p.label, hint: p.hint, expires: p.expires, numbered: p.numbered, maxAgeMonths: p.maxAgeMonths ?? null };
  }),
}));

export async function handleDriverVehicleChangeRoute(req: IncomingMessage, res: ServerResponse, deps: DriverDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/drivers/vehicle-change' && path !== '/drivers/vehicle-change/photo' && path !== '/drivers/vehicle-change/paper') return false;
  const userId = userIdOf(req, deps.jwtSecret);
  if (!userId) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }
  const driver = await driverClient.findByUserId(userId);
  if (!driver) {
    sendJson(res, 404, { error: 'Driver record not found' });
    return true;
  }

  if (path === '/drivers/vehicle-change' && req.method === 'GET') {
    const latest = await vehicleChangeClient.latestFor(driver.id);
    sendJson(res, 200, {
      current: { vehicleMake: driver.vehicleMake, vehicleModel: driver.vehicleModel, vehiclePlate: driver.vehiclePlate, vehicleYear: driver.vehicleYear },
      change: latest ? changeView(latest) : null,
      needs: NEEDS_VIEW,
      places: CAR_PLACES,
    });
    return true;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  // Only a verified driver changes their car; a new one sends it with sign-up.
  if (driver.kycStatus !== 'APPROVED') {
    sendJson(res, 409, { error: 'Finish your sign-up first. Your car goes with it.', code: 'NOT_VERIFIED' });
    return true;
  }
  if (!deps.kycStorage) {
    sendJson(res, 503, { error: 'This cannot be sent right now. Please try again later.', code: 'STORAGE_OFF' });
    return true;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req, path === '/drivers/vehicle-change/photo' ? KYC_PHOTO_BODY_MAX_BYTES : undefined);
  } catch (error) {
    const tooBig = error instanceof Error && /too large/i.test(error.message);
    sendJson(res, tooBig ? 413 : 400, tooBig
      ? { error: 'That file is too big. Send one under 10 MB.', code: 'FILE_TOO_BIG' }
      : { error: 'That did not arrive in one piece. Check your connection and send it again.', code: 'BAD_UPLOAD' });
    return true;
  }
  if (!isRecord(body)) {
    sendJson(res, 400, { error: 'That did not arrive in one piece. Check your connection and send it again.', code: 'BAD_UPLOAD' });
    return true;
  }

  if (path === '/drivers/vehicle-change/photo') {
    const place = (CAR_PLACES as readonly string[]).find((p) => p === body.place);
    const image = getString(body, 'image');
    const bytes = image ? Buffer.from(image, 'base64') : Buffer.alloc(0);
    if (!place || bytes.length < 512 || sniffKycFileType(bytes) === 'application/pdf') {
      sendJson(res, 400, { error: 'That photo did not arrive in one piece. Take it again.', code: 'BAD_UPLOAD' });
      return true;
    }
    try {
      const key = await deps.kycStorage.upload({ driverId: driver.id, type: `new-car-${place}`, imageBuffer: bytes, mimeType: sniffKycFileType(bytes) });
      sendJson(res, 200, { photo: photoIdFor(deps.jwtSecret, driver.id, photoPart(place), key) });
    } catch (error) {
      console.error('[vehicle-change] photo upload failed', { driverId: driver.id, error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: 'That photo was not saved. Please try again.' });
    }
    return true;
  }

  if (path === '/drivers/vehicle-change/paper') {
    const paper = driverPaper(getString(body, 'type') ?? '');
    if (!paper) {
      sendJson(res, 400, { error: 'That is not a paper we ask for.', code: 'UNKNOWN_PAPER' });
      return true;
    }
    const file = getString(body, 'file');
    const bytes = file ? Buffer.from(file, 'base64') : Buffer.alloc(0);
    const fileType = sniffKycFileType(bytes);
    const looksReal = bytes.length >= 512 && (fileType !== 'image/jpeg' || (bytes[0] === 0xff && bytes[1] === 0xd8));
    if (!looksReal) {
      sendJson(res, 400, { error: 'Send a clear photo or a PDF of the paper.', code: 'BAD_FILE' });
      return true;
    }
    if (bytes.length > MAX_PAPER_BYTES) {
      sendJson(res, 400, { error: 'That file is too big. Send one under 10 MB.', code: 'FILE_TOO_BIG' });
      return true;
    }
    try {
      const key = await deps.kycStorage.upload({ driverId: driver.id, type: `new-car-paper-${paper.type}`, imageBuffer: bytes, mimeType: fileType });
      sendJson(res, 200, { paper: photoIdFor(deps.jwtSecret, driver.id, paperPart(paper.type), `${key}|${fileType}`) });
    } catch (error) {
      console.error('[vehicle-change] paper upload failed', { driverId: driver.id, type: paper.type, error: error instanceof Error ? error.message : String(error) });
      sendJson(res, 500, { error: 'Could not save that paper. Please try again.' });
    }
    return true;
  }

  // The request itself.
  const car = readCarDetails(body, lagosToday().getUTCFullYear());
  if (!car.ok) {
    sendJson(res, 400, { error: car.error, code: 'BAD_CAR' });
    return true;
  }

  const sentPhotos = Array.isArray(body.photos) ? body.photos.slice(0, CAR_PLACES.length + 1) : [];
  const photoKeys: string[] = [];
  const photoPlaces: string[] = [];
  for (const item of sentPhotos) {
    const place = isRecord(item) ? (CAR_PLACES as readonly string[]).find((p) => p === item.place) : undefined;
    const key = place ? keyOfPhotoId(deps.jwtSecret, driver.id, photoPart(place), (item as Record<string, unknown>).photo) : null;
    if (!place || !key || photoPlaces.includes(place)) {
      sendJson(res, 400, { error: 'A photo did not arrive. Take it again.', code: 'BAD_PHOTO' });
      return true;
    }
    photoKeys.push(key);
    photoPlaces.push(place);
  }
  if (!hasNeededCarPlaces(photoPlaces)) {
    sendJson(res, 400, { error: CAR_PHOTOS_NEEDED, code: 'CAR_PHOTOS_NEEDED' });
    return true;
  }

  const today = lagosToday();
  const sentPapers = Array.isArray(body.papers) ? body.papers.slice(0, DRIVER_PAPERS.length + 1) : [];
  const papers: VehicleChangePaper[] = [];
  for (const item of sentPapers) {
    const paper = isRecord(item) ? driverPaper(getString(item, 'type') ?? '') : null;
    if (!isRecord(item) || !paper || papers.some((p) => p.type === paper.type)) {
      sendJson(res, 400, { error: 'A paper did not arrive. Send it again.', code: 'BAD_PAPER' });
      return true;
    }
    const signed = keyOfPhotoId(deps.jwtSecret, driver.id, paperPart(paper.type), item.paper);
    const bar = signed ? signed.lastIndexOf('|') : -1;
    if (!signed || bar <= 0) {
      sendJson(res, 400, { error: `Your ${paper.label.toLowerCase()} did not arrive. Send it again.`, code: 'BAD_PAPER' });
      return true;
    }
    const read = readPaperFields(paper, item, today);
    if (!read.ok) {
      sendJson(res, 400, { error: read.error, code: read.code, type: paper.type });
      return true;
    }
    papers.push({
      type: paper.type, fileKey: signed.slice(0, bar), fileType: signed.slice(bar + 1),
      number: read.fields.number, expiresOn: day(read.fields.expiresOn), issuedOn: day(read.fields.issuedOn),
    });
  }
  const missing = DRIVER_PAPER_NEEDS.filter((n) => n.required && !n.anyOf.some((t) => papers.some((p) => p.type === t)));
  if (missing.length > 0) {
    sendJson(res, 400, { error: `Still needed: ${missing.map((n) => n.label).join(', ')}.`, code: 'MISSING_PAPERS', missing: missing.map((n) => n.key) });
    return true;
  }

  const made = await vehicleChangeClient.create({ driverId: driver.id, ...car.car, photoKeys, photoPlaces, papers });
  if (!made) {
    sendJson(res, 409, { error: 'Your new car is already being checked.', code: 'ALREADY_WAITING' });
    return true;
  }
  logActivity({ userId, eventType: 'driver_vehicle_change_sent', metadata: { papers: papers.length } });
  notifyAdminsLater('driver-papers', { title: 'New car to review', body: 'A driver sent a new car.', url: '/admin/dashboard/vehicle-changes' });
  sendJson(res, 200, { change: changeView(made) });
  return true;
}

/** The driver's push and in-app note, and a text (SMS: drivers rarely read email). Never throws. */
async function tellDriver(deps: AdminDeps, driver: { id: string; userId: string }, approved: boolean, reason: string | null): Promise<void> {
  const title = approved ? 'Your new car is approved' : 'Your new car needs a fix';
  const body = approved ? 'Riders now see your new car.' : `${reason ?? ''} Open Settings, then Change car, to send it again.`.trim();
  if (deps.publisher) {
    const timestamp = new Date().toISOString();
    const events: NotificationEvent[] = [
      { eventType: 'PUSH_SEND', notificationId: randomUUID(), userId: driver.userId, title, body, data: { type: approved ? 'vehicle_change_approved' : 'vehicle_change_rejected' }, priority: 'high', timestamp },
      { eventType: 'IN_APP_SEND', notificationId: randomUUID(), userId: driver.userId, title, body, category: 'kyc', read: false, timestamp },
    ];
    for (const event of events) {
      await deps.publisher.publishNotificationEvent(event).catch((error) =>
        console.warn('[vehicle-change] notification failed', { driverId: driver.id, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  const why = (reason ?? '').trim().replace(/[.!]+$/, '');
  await textDriver(
    driver.id,
    approved ? 'Your new car is approved. Riders now see it when you drive.' : `Your new car was not accepted${why ? `: ${why}` : ''}. Open the Wheelers app to send it again.`,
    approved ? 'vehicle_change_approved' : 'vehicle_change_rejected',
  );
}

export async function handleAdminVehicleChangeRoute(req: IncomingMessage, res: ServerResponse, deps: AdminDeps, url: URL): Promise<boolean> {
  const one = /^\/admin\/vehicle-changes\/([0-9a-f-]{36})$/i.exec(url.pathname);
  const decide = /^\/admin\/vehicle-changes\/([0-9a-f-]{36})\/decide$/i.exec(url.pathname);
  if (url.pathname !== '/admin/vehicle-changes' && !one && !decide) return false;
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }

  if (url.pathname === '/admin/vehicle-changes') {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
    const asked = url.searchParams.get('status');
    const status = asked === 'APPROVED' || asked === 'REJECTED' ? asked : 'PENDING';
    const [rows, pending] = await Promise.all([vehicleChangeClient.list(status), vehicleChangeClient.countPending()]);
    sendJson(res, 200, {
      pending,
      changes: rows.map((c) => ({
        id: c.id, status: c.status, driverId: c.driverId, name: c.driver.user.name, phone: c.driver.user.phone,
        from: { vehicleMake: c.driver.vehicleMake, vehicleModel: c.driver.vehicleModel, vehiclePlate: c.driver.vehiclePlate, vehicleYear: c.driver.vehicleYear },
        to: { vehicleMake: c.vehicleMake, vehicleModel: c.vehicleModel, vehiclePlate: c.vehiclePlate, vehicleYear: c.vehicleYear },
        sentAt: c.createdAt.toISOString(), decidedAt: c.reviewedAt?.toISOString() ?? null, decidedBy: c.reviewedBy, reason: c.reason,
      })),
    });
    return true;
  }

  if (one) {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
    const c = await vehicleChangeClient.find(one[1]!);
    if (!c) { sendJson(res, 404, { error: 'Not found' }); return true; }
    const storage = deps.kycStorage;
    const link = async (key: string, pdf = false) => (storage ? storage.getSignedUrl(key, 3600, pdf ? 'application/pdf' : undefined).catch(() => null) : null);
    const papers = (Array.isArray(c.papers) ? c.papers : []) as unknown as VehicleChangePaper[];
    sendJson(res, 200, {
      id: c.id, status: c.status, driverId: c.driverId,
      name: c.driver.user.name, phone: c.driver.user.phone, email: c.driver.user.email,
      // Approved: the car on file is now this one; before, the one being replaced.
      from: c.status === 'APPROVED' ? null : { vehicleMake: c.driver.vehicleMake, vehicleModel: c.driver.vehicleModel, vehiclePlate: c.driver.vehiclePlate, vehicleYear: c.driver.vehicleYear },
      to: { vehicleMake: c.vehicleMake, vehicleModel: c.vehicleModel, vehiclePlate: c.vehiclePlate, vehicleYear: c.vehicleYear },
      photos: await Promise.all(c.photoKeys.map(async (key, i) => ({ place: c.photoPlaces[i] ?? null, url: await link(key) }))),
      papers: await Promise.all(papers.map(async (p) => ({
        type: p.type, label: labelOf(p.type), fileType: p.fileType, url: await link(p.fileKey, p.fileType === 'application/pdf'),
        number: p.number, expiresOn: p.expiresOn, issuedOn: p.issuedOn,
      }))),
      sentAt: c.createdAt.toISOString(), decidedAt: c.reviewedAt?.toISOString() ?? null, decidedBy: c.reviewedBy, reason: c.reason,
    });
    return true;
  }

  // decide
  if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
  const body = await readJsonBody(req).catch(() => null);
  const decision = isRecord(body) ? body.decision : null;
  const reason = isRecord(body) ? shortText(body.reason, 300) : '';
  if (decision !== 'approve' && decision !== 'reject') {
    sendJson(res, 400, { error: 'decision must be "approve" or "reject"' });
    return true;
  }
  if (decision === 'reject' && reason.length < 3) {
    sendJson(res, 400, { error: 'Say why: it is what the driver is told.', code: 'REASON_NEEDED' });
    return true;
  }
  const c = await vehicleChangeClient.find(decide![1]!);
  if (!c) { sendJson(res, 404, { error: 'Not found' }); return true; }
  const done = decision === 'approve' ? await vehicleChangeClient.approve(c.id, auth.adminName) : await vehicleChangeClient.reject(c.id, auth.adminName, reason);
  if (!done) {
    sendJson(res, 409, { error: 'This was already decided.', code: 'ALREADY_DECIDED' });
    return true;
  }
  recordAdminActivity({
    adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/vehicle-changes',
    detail: { what: decision === 'approve' ? 'approved a new car' : 'sent back a new car', driverId: c.driverId, car: `${c.vehicleMake} ${c.vehicleModel} ${c.vehiclePlate}`, ...(decision === 'reject' ? { reason } : {}) },
    ip: clientIp(req),
  });
  void tellDriver(deps, { id: c.driverId, userId: c.driver.userId }, decision === 'approve', decision === 'reject' ? reason : null);
  sendJson(res, 200, { ok: true, status: decision === 'approve' ? 'APPROVED' : 'REJECTED' });
  return true;
}
