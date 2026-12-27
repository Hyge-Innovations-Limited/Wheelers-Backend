import type { IncomingMessage, ServerResponse } from 'http';
import { campaignClient, GEN_Z_FEST_CAMPAIGN, lagosDayEnd, lagosDayStart, type CampaignInput, type CampaignStatusName } from '@wheleers/db';
import { clientIp, recordAdminActivity } from '../admin/activity';
import { verifyAdminAuth } from './admin-auth.route';
import { readJsonBody, sendJson } from './utils';
import { getString, isRecord } from '../utils/object';

/**
 * Admin campaign control room (Gen-Z Fest, 27 Dec 2026).
 *
 *   GET   /admin/campaigns                       list + Gen-Z Fest preset
 *   POST  /admin/campaigns                       create a DRAFT campaign
 *   GET   /admin/campaigns/:id                   overview, stats, preview, audience size
 *   PATCH /admin/campaigns/:id                   edit config before launch
 *   POST  /admin/campaigns/:id/activate          make popup/quest/live delivery active
 *   POST  /admin/campaigns/:id/deactivate        pause it
 *   POST  /admin/campaigns/:id/launch {confirm}  one-shot explicit SMS/push/in-app launch
 *   GET   /admin/campaigns/:id/drivers           driver-level delivery + quest tracking
 *
 * Owners and staff with the campaigns switch; support never gets here.
 */

interface Deps {
  adminApiKey: string;
  jwtSecret: string;
}

class BadRequest extends Error {}

function parseDateField(value: unknown, kind: 'start' | 'end'): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new BadRequest('Dates must be ISO strings or YYYY-MM-DD.');
  const raw = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return kind === 'start' ? lagosDayStart(raw) : lagosDayEnd(raw);
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) throw new BadRequest('That date is not valid.');
  return parsed;
}

function parseCampaignBody(raw: unknown): CampaignInput {
  if (!isRecord(raw)) throw new BadRequest('Body must be a JSON object.');
  const out: CampaignInput = {};
  const strings = [
    'slug', 'name', 'pushTitle', 'pushBody', 'smsBody', 'inAppTitle', 'inAppBody',
    'popupEyebrow', 'popupHeadline', 'popupBody', 'popupSubline', 'popupRewardText',
    'popupQuestText', 'popupCtaLabel', 'popupDismissLabel', 'questTitle', 'questDescription',
  ] as const;
  for (const key of strings) {
    const value = getString(raw, key);
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  if (out.pushTitle && out.pushTitle.length > 100) throw new BadRequest('Push title must be 100 characters or fewer.');
  if (out.pushBody && out.pushBody.length > 300) throw new BadRequest('Push body must be 300 characters or fewer.');
  if (out.inAppBody && out.inAppBody.length > 500) throw new BadRequest('In-app body must be 500 characters or fewer.');
  if (out.smsBody && out.smsBody.length > 160) throw new BadRequest('SMS body must fit in one SMS (160 characters or fewer).');
  const reward = raw.rewardAmountNgn;
  if (reward !== undefined) {
    if (typeof reward !== 'number' || !Number.isFinite(reward) || reward <= 0 || reward > 1_000_000) throw new BadRequest('rewardAmountNgn must be a positive number.');
    out.rewardAmountNgn = reward;
  }
  const hours = raw.requiredHours;
  if (hours !== undefined) {
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24) throw new BadRequest('requiredHours must be a whole number from 1 to 24.');
    out.requiredHours = hours;
  }
  const days = raw.requiredDays;
  if (days !== undefined) {
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 60) throw new BadRequest('requiredDays must be a whole number from 1 to 60.');
    out.requiredDays = days;
  }
  const startsAt = parseDateField(raw.startsAt, 'start');
  const endsAt = parseDateField(raw.endsAt, 'end');
  if (startsAt) out.startsAt = startsAt;
  if (endsAt) out.endsAt = endsAt;
  if (out.startsAt && out.endsAt && out.endsAt.getTime() <= out.startsAt.getTime()) throw new BadRequest('endsAt must be after startsAt.');
  if (isRecord(raw.audience)) {
    const type = raw.audience.type === 'ALL_DRIVERS' ? 'ALL_DRIVERS' : 'APPROVED_DRIVERS';
    out.audience = { type, ...(raw.audience.requirePhone === true ? { requirePhone: true } : {}) };
  }
  return out;
}

function parseId(url: URL): { id: string; action: string | null } | null {
  const m = /^\/admin\/campaigns\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/i.exec(url.pathname);
  if (!m) return null;
  return { id: m[1]!, action: m[2] ?? null };
}

export async function handleAdminCampaignRoute(req: IncomingMessage, res: ServerResponse, deps: Deps, url: URL): Promise<boolean> {
  if (url.pathname !== '/admin/campaigns' && !url.pathname.startsWith('/admin/campaigns/')) return false;

  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }
  if (auth.role === 'SUPPORT') {
    sendJson(res, 403, { error: 'Not for the support desk.' });
    return true;
  }
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (url.pathname === '/admin/campaigns') {
      if (req.method === 'GET') {
        sendJson(res, 200, { campaigns: await campaignClient.list(), preset: GEN_Z_FEST_CAMPAIGN });
        return true;
      }
      if (req.method === 'POST') {
        const input = parseCampaignBody(await readJsonBody(req));
        const campaign = await campaignClient.create(input);
        recordAdminActivity({ kind: 'action', adminId: auth.adminId, adminName: auth.adminName, page: url.pathname, detail: { action: 'campaign_create', campaignId: campaign.id, slug: campaign.slug }, ip: clientIp(req) });
        sendJson(res, 201, { campaign });
        return true;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }

    const parsed = parseId(url);
    if (!parsed) {
      sendJson(res, 404, { error: 'Not found.' });
      return true;
    }
    const { id, action } = parsed;

    if (action === 'activate' || action === 'deactivate') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const status: CampaignStatusName = action === 'activate' ? 'ACTIVE' : 'PAUSED';
      const campaign = await campaignClient.setStatus(id, status);
      if (!campaign) {
        sendJson(res, 404, { error: 'No such campaign.' });
        return true;
      }
      recordAdminActivity({ kind: 'action', adminId: auth.adminId, adminName: auth.adminName, page: url.pathname, detail: { action: `campaign_${action}`, campaignId: id, status }, ip: clientIp(req) });
      sendJson(res, 200, { campaign });
      return true;
    }

    if (action === 'launch') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const confirmed = isRecord(body) && (body.confirm === true || body.confirm === 'LAUNCH');
      if (!confirmed) {
        sendJson(res, 400, { error: 'Launch needs explicit confirmation.', code: 'CONFIRM_REQUIRED' });
        return true;
      }
      const result = await campaignClient.launch(id, auth.adminName);
      if (!result.ok) {
        if (result.reason === 'NOT_FOUND') {
          sendJson(res, 404, { error: 'No such campaign.' });
        } else {
          sendJson(res, 409, { error: 'This campaign has already been launched.', code: 'ALREADY_LAUNCHED' });
        }
        return true;
      }
      recordAdminActivity({ kind: 'action', adminId: auth.adminId, adminName: auth.adminName, page: url.pathname, detail: { action: 'campaign_launch', campaignId: id, recipients: result.recipientCount }, ip: clientIp(req) });
      sendJson(res, 200, result);
      return true;
    }

    if (action === 'drivers') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const int = (key: string, fallback: number) => {
        const n = Number.parseInt(url.searchParams.get(key) ?? '', 10);
        return Number.isFinite(n) && n >= 0 ? n : fallback;
      };
      const data = await campaignClient.adminDrivers(id, {
        q: (url.searchParams.get('q') ?? '').trim().slice(0, 60) || null,
        filter: (url.searchParams.get('filter') ?? 'all').trim(),
        limit: Math.min(int('limit', 50), 200),
        offset: int('offset', 0),
      });
      if (!data) {
        sendJson(res, 404, { error: 'No such campaign.' });
        return true;
      }
      sendJson(res, 200, data);
      return true;
    }

    if (action !== null) {
      sendJson(res, 404, { error: 'Not found.' });
      return true;
    }

    if (req.method === 'GET') {
      const data = await campaignClient.adminOverview(id);
      if (!data) {
        sendJson(res, 404, { error: 'No such campaign.' });
        return true;
      }
      sendJson(res, 200, data);
      return true;
    }

    if (req.method === 'PATCH') {
      const input = parseCampaignBody(await readJsonBody(req));
      const campaign = await campaignClient.update(id, input);
      if (!campaign) {
        sendJson(res, 404, { error: 'No such campaign.' });
        return true;
      }
      recordAdminActivity({ kind: 'action', adminId: auth.adminId, adminName: auth.adminName, page: url.pathname, detail: { action: 'campaign_update', campaignId: id }, ip: clientIp(req) });
      sendJson(res, 200, { campaign });
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  } catch (error) {
    if (error instanceof BadRequest) {
      sendJson(res, 400, { error: error.message, code: 'BAD_REQUEST' });
      return true;
    }
    const code = (error as { code?: string } | null)?.code;
    if (code === 'SLUG_TAKEN' || code === 'ALREADY_LAUNCHED' || code === 'BAD_DATES') {
      sendJson(res, code === 'ALREADY_LAUNCHED' ? 409 : 400, { error: error instanceof Error ? error.message : 'Invalid campaign.', code });
      return true;
    }
    console.error('[admin-campaign] request failed', { path: url.pathname, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Could not complete the campaign request.' });
    return true;
  }
}
