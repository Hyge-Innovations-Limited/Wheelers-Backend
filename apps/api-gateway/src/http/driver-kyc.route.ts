import type { IncomingMessage, ServerResponse } from 'http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { driverClient, driverPaperClient, userClient } from '@wheleers/db';
import { verifyLocalAccessToken } from '../auth/local';
import { isRecord, getString } from '../utils/object';
import { readJsonBody, sendJson } from './utils';
import { logActivity } from '../analytics/log-activity';
import { sniffKycFileType, type DriverKycStorage } from '../storage/driver-kyc-storage';
import { lagosToday, readDriverDetails, readLegalName } from './driver-papers.route';
import { licenceAccountName } from '../auth/learned-names';
import { KYC_FIELD_LABELS, fieldReasonsFrom, isKycField, KYC_FIELDS, type KycField } from '../drivers/kyc-fields';
import { notifyAdminsLater } from '../admin/push';

interface DriverKycDeps {
  jwtSecret: string;
  kycStorage: DriverKycStorage;
}

function extractUserId(req: IncomingMessage, jwtSecret: string): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;

  try {
    const payload = verifyLocalAccessToken(authHeader.slice(7), jwtSecret);
    return payload.sub;
  } catch {
    return null;
  }
}

/**
 * A photo in an application: its bytes as base64 (older apps send everything
 * in one request), or a photo already stored through POST /drivers/kyc/photo
 * (newer apps send one photo per request, so a phone with little memory never
 * builds a 30 MB request).
 */
type KycPhoto = string | { key: string };

/** One document to storage, named and typed by what its bytes are (a licence can be a PDF). One sent before is not stored again. */
function uploadKycFile(deps: DriverKycDeps, driverId: string, type: string, photo: KycPhoto): Promise<string> {
  if (typeof photo !== 'string') return Promise.resolve(photo.key);
  const bytes = Buffer.from(photo, 'base64');
  return deps.kycStorage.upload({ driverId, type, imageBuffer: bytes, mimeType: sniffKycFileType(bytes) });
}

/** The parts of an application the app can send one photo at a time. */
const PHOTO_PARTS = ['licence', 'selfie', 'vehicle'] as const;
type PhotoPart = (typeof PHOTO_PARTS)[number];
/**
 * One photo or PDF as base64 (4/3 of the file) and the few fields around it: room for a 22 MB file, so a big
 * licence PDF that the one-request Submit took (50 MB for everything) is not refused when sent on its own.
 */
export const KYC_PHOTO_BODY_MAX_BYTES = 30_000_000;
/** A stored photo's id is its key and a signature: far under this; anything longer is refused unread. */
const PHOTO_ID_MAX = 600;
const MAX_VEHICLE_PHOTOS = 10;
/** Front and back of the car; a side view is optional (Timi, 14 Dec 2026; was 7). Old apps still send 7. */
export const MIN_VEHICLE_PHOTOS = 2;
/** Where a car photo is taken. Newer apps say so for each photo (21 Dec 2026). */
export const CAR_PLACES = ['front', 'back', 'side', 'boot'] as const;
/** With places sent: front, back and the open boot are needed (the boot shows a CNG tank; Timi, 21 Dec 2026). */
export const CAR_PLACES_NEEDED = ['front', 'back', 'boot'] as const;
export const CAR_PHOTOS_NEEDED = 'Take a photo of the front, the back and the open boot of the car.';

/**
 * The places sent with the car photos: one per photo, each a known place, none twice; null when none were sent
 * (an older app); 'bad' otherwise.
 */
export function readCarPlaces(value: unknown, photoCount: number): string[] | null | 'bad' {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length !== photoCount || value.length > CAR_PLACES.length) return 'bad';
  const places = value.filter((v): v is string => typeof v === 'string' && (CAR_PLACES as readonly string[]).includes(v));
  return places.length === value.length && new Set(places).size === places.length ? places : 'bad';
}

export const hasNeededCarPlaces = (places: readonly string[]) => CAR_PLACES_NEEDED.every((p) => places.includes(p));

function photoSignature(secret: string, driverId: string, part: string, key: string): string {
  return createHmac('sha256', secret).update(`kyc-photo:${driverId}:${part}:${key}`).digest('base64url');
}

/** What the app keeps for a photo it sent: only this driver can use it, and only as this part. */
export function photoIdFor(secret: string, driverId: string, part: string, key: string): string {
  return `${Buffer.from(key, 'utf8').toString('base64url')}.${photoSignature(secret, driverId, part, key)}`;
}

/** The stored key behind a photo id, when this server gave it to this driver for this part; else null. */
export function keyOfPhotoId(secret: string, driverId: string, part: string, id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0 || id.length > PHOTO_ID_MAX) return null;
  const dot = id.indexOf('.');
  if (dot <= 0 || dot !== id.lastIndexOf('.')) return null;
  const key = Buffer.from(id.slice(0, dot), 'base64url').toString('utf8');
  if (!key.includes(`/${driverId}/`)) return null;
  const given = Buffer.from(id.slice(dot + 1));
  const wanted = Buffer.from(photoSignature(secret, driverId, part, key));
  return given.length === wanted.length && timingSafeEqual(given, wanted) ? key : null;
}

type KycInput = {
  ninImage?: string;
  licenceImage?: KycPhoto;
  selfieImage?: KycPhoto;
  /** How the app took the selfie; anything else is not recorded. */
  selfieCheck?: 'passed' | 'skipped' | 'unavailable';
  vehicleImages: KycPhoto[];
  /** Where each vehicle photo was taken; null from an older app. */
  vehiclePlaces: string[] | null;
  /** Places were sent but do not match the photos. */
  badPlaces: boolean;
  vehicle?: { vehicleMake: string; vehicleModel: string; vehiclePlate: string; vehicleYear: number };
  phone?: string;
  /** A photo id was sent that this server did not give this driver (or it was cut): nothing is stored. */
  badPhoto: boolean;
};

/** `photos`: how to read the ids of photos sent before (this driver's, signed by this server). */
function readKycInput(body: Record<string, unknown>, photos: { secret: string; driverId: string }): KycInput {
  const vehicleMake = getString(body, 'vehicleMake');
  const vehicleModel = getString(body, 'vehicleModel');
  const vehiclePlate = getString(body, 'vehiclePlate');
  const vehicleYear = typeof body.vehicleYear === 'number' ? body.vehicleYear : undefined;
  let badPhoto = false;
  const sent = (part: PhotoPart, id: unknown): KycPhoto | undefined => {
    if (id === undefined || id === null) return undefined;
    const key = keyOfPhotoId(photos.secret, photos.driverId, part, id);
    if (!key) {
      badPhoto = true;
      return undefined;
    }
    return { key };
  };
  // Ids from a newer app; base64 from an older one. Ten photos at most, cut before any is read.
  const vehicleImages: KycPhoto[] = Array.isArray(body.vehiclePhotos)
    ? body.vehiclePhotos.slice(0, MAX_VEHICLE_PHOTOS).map((id) => sent('vehicle', id)).filter((p): p is KycPhoto => p !== undefined)
    : Array.isArray(body.vehicleImages)
      ? body.vehicleImages.filter((img): img is string => typeof img === 'string' && img.length > 0)
      : [];
  const places = readCarPlaces(body.vehiclePhotoPlaces, vehicleImages.length);
  const licenceImage = getString(body, 'licenceImage') ?? sent('licence', body.licencePhoto);
  const selfieImage = getString(body, 'selfieImage') ?? sent('selfie', body.selfiePhoto);
  return {
    ninImage: getString(body, 'ninImage') ?? undefined,
    licenceImage,
    selfieImage,
    selfieCheck: (['passed', 'skipped', 'unavailable'] as const).find((value) => value === body.selfieCheck),
    vehicleImages,
    vehiclePlaces: places === 'bad' ? null : places,
    badPlaces: places === 'bad',
    vehicle: vehicleMake && vehicleModel && vehiclePlate && vehicleYear
      ? { vehicleMake, vehicleModel, vehiclePlate, vehicleYear }
      : undefined,
    phone: getString(body, 'phone') ?? undefined,
    badPhoto,
  };
}

const BAD_PHOTO = {
  error: 'A photo did not arrive. Send it again.',
  code: 'BAD_PHOTO',
} as const;

/** Which of these items the request is missing. */
function missingFields(input: KycInput, fields: readonly KycField[]): KycField[] {
  return fields.filter((field) => {
    switch (field) {
      case 'nin': return !input.ninImage;
      case 'licence': return !input.licenceImage;
      case 'selfie': return !input.selfieImage;
      case 'vehicle': return !input.vehicle;
      case 'vehiclePhotos': return input.vehicleImages.length < MIN_VEHICLE_PHOTOS || Boolean(input.vehiclePlaces && !hasNeededCarPlaces(input.vehiclePlaces));
    }
  });
}

/** Stores the given items; returns only the keys for what was stored. */
async function uploadKycFields(deps: DriverKycDeps, driverId: string, input: KycInput, fields: readonly KycField[]) {
  const has = (f: KycField) => fields.includes(f);
  const [ninImageKey, licenceImageKey, selfieKey, vehicleImageKeys] = await Promise.all([
    has('nin') && input.ninImage ? uploadKycFile(deps, driverId, 'nin', input.ninImage) : undefined,
    has('licence') ? uploadKycFile(deps, driverId, 'licence', input.licenceImage!) : undefined,
    has('selfie') ? uploadKycFile(deps, driverId, 'selfie', input.selfieImage!) : undefined,
    has('vehiclePhotos')
      ? Promise.all(input.vehicleImages.slice(0, MAX_VEHICLE_PHOTOS).map((img, i) => uploadKycFile(deps, driverId, `vehicle-${i}`, img)))
      : undefined,
  ]);
  return {
    ...(ninImageKey ? { ninImageKey } : {}),
    ...(licenceImageKey ? { licenceImageKey } : {}),
    // A new selfie carries how it was taken; from an older app, nothing (null), never the last photo's.
    ...(selfieKey ? { selfieKey, selfieCheck: input.selfieCheck ?? null } : {}),
    // Sent again without places (an older app): the old places no longer describe these photos.
    ...(vehicleImageKeys ? { vehicleImageKeys, vehicleImagePlaces: input.vehiclePlaces ?? [] } : {}),
    ...(has('vehicle') && input.vehicle ? input.vehicle : {}),
  };
}

const ALREADY_APPROVED = {
  error: 'You are already verified. Nothing to send.',
  code: 'ALREADY_APPROVED',
} as const;

/**
 * POST /drivers/kyc/photo
 * One photo of the application, stored at once: { part: 'licence' | 'selfie' | 'vehicle', image: base64 }
 * (a licence may be a PDF). Answers { photo }, an id the app sends with Submit or Send for review in
 * place of the photo, so no request carries more than one photo. Refused for an approved driver.
 */
export async function handleDriverKycPhotoRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverKycDeps,
): Promise<void> {
  const userId = extractUserId(req, deps.jwtSecret);
  if (!userId) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const driver = await driverClient.findByUserId(userId);
  if (!driver) {
    sendJson(res, 404, { error: 'Driver record not found' });
    return;
  }
  if (driver.kycStatus === 'APPROVED') {
    sendJson(res, 409, ALREADY_APPROVED);
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req, KYC_PHOTO_BODY_MAX_BYTES);
  } catch (error) {
    const tooBig = error instanceof Error && /too large/i.test(error.message);
    sendJson(res, tooBig ? 413 : 400, tooBig
      ? { error: 'That photo is too big. Take it again.', code: 'FILE_TOO_BIG' }
      : { error: 'That photo did not arrive in one piece. Check your connection and send it again.', code: 'BAD_UPLOAD' });
    return;
  }
  const part = isRecord(body) ? PHOTO_PARTS.find((p) => p === body.part) : undefined;
  const image = isRecord(body) ? getString(body, 'image') : undefined;
  if (!part || !image) {
    sendJson(res, 400, { error: 'That photo did not arrive in one piece. Check your connection and send it again.', code: 'BAD_UPLOAD' });
    return;
  }

  try {
    const key = await uploadKycFile(deps, driver.id, part, image);
    sendJson(res, 200, { photo: photoIdFor(deps.jwtSecret, driver.id, part, key) });
  } catch (error) {
    console.error('[driver-kyc] photo upload failed', {
      driverId: driver.id,
      part,
      error: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 500, { error: 'That photo was not saved. Please try again.' });
  }
}

/**
 * POST /drivers/kyc/submit
 * The whole application: licence (photo or PDF), selfie, the name on the licence, vehicle
 * details and 7–10 vehicle photos, base64. For a new driver, or an app that
 * resends everything after a rejection. Refused for an approved driver: it
 * would put a working driver back under review and off the road.
 */
export async function handleDriverKycSubmitRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverKycDeps,
): Promise<void> {
  const userId = extractUserId(req, deps.jwtSecret);
  if (!userId) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const driver = await driverClient.findByUserId(userId);
  if (!driver) {
    sendJson(res, 404, { error: 'Driver record not found' });
    return;
  }
  if (driver.kycStatus === 'APPROVED') {
    sendJson(res, 409, ALREADY_APPROVED);
    return;
  }
  // No sign-up without a number the driver has proved (Timi, 28 Dec 2026): an old app, or a call straight to the
  // server, cannot skip it.
  if (!driver.verifiedPhone || !driver.phoneVerifiedAt) {
    sendJson(res, 400, { error: 'Verify your phone number first, then send your sign-up again.', code: 'PHONE_NOT_VERIFIED' });
    return;
  }

  try {
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error: 'Body must be a JSON object' });
      return;
    }

    const input = readKycInput(rawBody, { secret: deps.jwtSecret, driverId: driver.id });
    if (input.badPhoto) {
      sendJson(res, 400, BAD_PHOTO);
      return;
    }

    // NIN: no longer asked for; older apps still send it, and it is kept.
    if (!input.licenceImage || !input.selfieImage) {
      sendJson(res, 400, { error: 'licenceImage and selfieImage are required (base64)' });
      return;
    }

    if (!input.vehicle) {
      sendJson(res, 400, { error: 'vehicleMake, vehicleModel, vehiclePlate, and vehicleYear are required' });
      return;
    }

    if (input.vehicleImages.length < MIN_VEHICLE_PHOTOS) {
      sendJson(res, 400, { error: 'Take a photo of the front and the back of the car.' });
      return;
    }
    if (input.badPlaces) {
      sendJson(res, 400, BAD_PHOTO);
      return;
    }
    if (input.vehiclePlaces && !hasNeededCarPlaces(input.vehiclePlaces)) {
      sendJson(res, 400, { error: CAR_PHOTOS_NEEDED, code: 'CAR_PHOTOS_NEEDED' });
      return;
    }

    // The name as on the licence, checked before anything is uploaded. Apps
    // from before the licence number and expiry were dropped send those too.
    const sentLicence = rawBody.licenceNumber !== undefined || rawBody.licenceExpiresOn !== undefined;
    const details = sentLicence ? readDriverDetails(rawBody, lagosToday()) : null;
    if (details && !details.ok) {
      sendJson(res, 400, { error: details.error, code: details.code });
      return;
    }
    const name = !sentLicence && rawBody.legalName !== undefined ? readLegalName(rawBody) : null;
    if (name && !name.ok) {
      sendJson(res, 400, { error: name.error, code: name.code });
      return;
    }

    const stored = await uploadKycFields(deps, driver.id, input, KYC_FIELDS);
    const accepted = await driverClient.submitFullKyc(driver.id, {
      ...stored,
      ...input.vehicle,
      licenceImageKey: stored.licenceImageKey!,
      selfieKey: stored.selfieKey!,
      vehicleImageKeys: stored.vehicleImageKeys!,
    });
    if (!accepted) {
      // Approved while the upload ran: nothing was changed.
      sendJson(res, 409, ALREADY_APPROVED);
      return;
    }

    // A number the driver has proved is theirs stays: only an unverified one is taken from the form.
    if (input.phone && !driver.verifiedPhone) {
      await userClient.updateProfile(userId, { phone: input.phone });
    }
    // The licence name becomes their name when they have none, or only the one made from their email.
    if (details?.ok) await driverPaperClient.saveDetails(driver.id, details.details, licenceAccountName);
    if (name?.ok) await driverPaperClient.saveName(driver.id, name.legalName, licenceAccountName);

    logActivity({ userId, eventType: 'driver_kyc_submitted', metadata: {} });
    notifyAdminsLater('driver-papers', { title: 'Driver papers to review', body: 'A driver sent their papers.', url: '/admin/dashboard/drivers' });

    sendJson(res, 200, { status: 'SUBMITTED' });
  } catch (error) {
    console.error('[driver-kyc] submit failed', {
      driverId: driver.id,
      error: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 500, { error: 'KYC submission failed' });
  }
}

/**
 * POST /drivers/kyc/resubmit
 * After a rejection, only the items sent back: the same body as submit,
 * holding just those. Everything already approved is kept. Only for a
 * rejected driver; any other status gets 409 and nothing changes.
 */
export async function handleDriverKycResubmitRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverKycDeps,
): Promise<void> {
  const userId = extractUserId(req, deps.jwtSecret);
  if (!userId) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const driver = await driverClient.findByUserId(userId);
  if (!driver) {
    sendJson(res, 404, { error: 'Driver record not found' });
    return;
  }
  if (driver.kycStatus === 'APPROVED') {
    sendJson(res, 409, ALREADY_APPROVED);
    return;
  }

  const submission = await driverClient.findKycSubmission(driver.id);
  if (driver.kycStatus !== 'REJECTED' || submission?.status !== 'REJECTED') {
    sendJson(res, 409, { error: 'There is nothing to fix right now.', code: 'NOT_REJECTED', kycStatus: driver.kycStatus });
    return;
  }

  const rejected = (submission.rejectedFields ?? []).filter(isKycField);
  let fields: KycField[] = rejected.length > 0 ? KYC_FIELDS.filter((f) => rejected.includes(f)) : [...KYC_FIELDS];

  try {
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error: 'Body must be a JSON object' });
      return;
    }

    const input = readKycInput(rawBody, { secret: deps.jwtSecret, driverId: driver.id });
    if (input.badPhoto || input.badPlaces) {
      sendJson(res, 400, BAD_PHOTO);
      return;
    }
    // The NIN is no longer asked for: an app that sends none is not held to it.
    // Sent back for the NIN alone, that app walks every other step and sends those.
    if (!input.ninImage && fields.includes('nin')) {
      fields = fields.filter((f) => f !== 'nin');
      if (fields.length === 0) fields = KYC_FIELDS.filter((f) => f !== 'nin');
    }
    const missing = missingFields(input, fields);
    if (missing.length > 0) {
      sendJson(res, 400, {
        error: `Still needed: ${missing.map((f) => KYC_FIELD_LABELS[f]).join(', ')}.`,
        code: 'MISSING_FIELDS',
        missing,
      });
      return;
    }

    const stored = await uploadKycFields(deps, driver.id, input, fields);
    const accepted = await driverClient.resubmitKycFields(driver.id, fields, stored);
    if (!accepted) {
      sendJson(res, 409, { error: 'There is nothing to fix right now.', code: 'NOT_REJECTED' });
      return;
    }

    if (input.phone && fields.includes('vehicle')) {
      await userClient.updateProfile(userId, { phone: input.phone });
    }

    logActivity({ userId, eventType: 'driver_kyc_resubmitted', metadata: { fields } });
    notifyAdminsLater('driver-papers', { title: 'Driver papers to review', body: 'A driver sent their papers again.', url: '/admin/dashboard/drivers' });

    sendJson(res, 200, { status: 'SUBMITTED', resubmitted: fields });
  } catch (error) {
    console.error('[driver-kyc] resubmit failed', {
      driverId: driver.id,
      error: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 500, { error: 'KYC resubmission failed' });
  }
}

/**
 * GET /drivers/kyc/status
 * Returns the current KYC submission status for the authenticated driver.
 */
export async function handleDriverKycStatusRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Pick<DriverKycDeps, 'jwtSecret'>,
): Promise<void> {
  const userId = extractUserId(req, deps.jwtSecret);
  if (!userId) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const driver = await driverClient.findByUserId(userId);
  if (!driver) {
    sendJson(res, 404, { error: 'Driver record not found' });
    return;
  }

  const submission = await driverClient.findKycSubmission(driver.id);

  // What to fix, only while rejected: after a resubmission rejectedFields
  // names what was resent, which is the reviewer's business, not the driver's.
  const rejected = submission?.status === 'REJECTED';
  const rejectedFields = rejected ? (submission.rejectedFields ?? []).filter(isKycField) : [];

  sendJson(res, 200, {
    kycStatus: driver.kycStatus,
    submission: submission ? {
      status: submission.status,
      submittedAt: submission.submittedAt,
      reviewedAt: submission.reviewedAt,
      rejectionReason: rejected ? submission.rejectionReason : null,
      rejectedFields,
      fieldReasons: rejected ? fieldReasonsFrom(submission.fieldStatuses, rejectedFields) : {},
      vehicleMake: submission.vehicleMake,
      vehicleModel: submission.vehicleModel,
      vehiclePlate: submission.vehiclePlate,
      vehicleYear: submission.vehicleYear,
    } : null,
  });
}
