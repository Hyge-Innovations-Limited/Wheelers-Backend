import type { IncomingMessage, ServerResponse } from 'http';
import { campaignClient, driverClient } from '@wheleers/db';
import { authenticateHttpUser, HttpAuthError } from './authenticate';
import { readJsonBody, sendJson } from './utils';

interface DriverCampaignDeps {
  jwtSecret: string;
}

function fail(res: ServerResponse, route: string, error: unknown, fallback: string): void {
  if (error instanceof HttpAuthError) {
    sendJson(res, 401, { error: error.message });
    return;
  }
  console.error(`[api-gateway][campaign] ${route} failed`, { error: error instanceof Error ? error.message : String(error) });
  sendJson(res, 500, { error: fallback });
}

async function driverFor(req: IncomingMessage, jwtSecret: string) {
  const user = await authenticateHttpUser(req, jwtSecret);
  const driver = await driverClient.findByUserId(user.id);
  return { user, driver };
}

/**
 * Driver-side campaign quest and popup state.
 *
 *   GET  /drivers/me/quests                                active quests with server-computed progress
 *   POST /drivers/me/campaigns/:slug/popup-dismiss         remember "Maybe Later" for this driver
 */
export async function handleDriverCampaignRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DriverCampaignDeps,
  url: URL,
): Promise<boolean> {
  if (url.pathname === '/drivers/me/quests') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    try {
      const { driver } = await driverFor(req, deps.jwtSecret);
      if (!driver) {
        sendJson(res, 404, { error: 'No driver profile found.' });
        return true;
      }
      const quests = await campaignClient.driverQuests({ id: driver.id, userId: driver.userId });
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { quests });
      return true;
    } catch (error) {
      fail(res, 'GET /drivers/me/quests', error, 'Could not load your quests.');
      return true;
    }
  }

  const dismiss = /^\/drivers\/me\/campaigns\/([a-z0-9-]+)\/popup-dismiss$/.exec(url.pathname);
  if (dismiss) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    try {
      const { driver } = await driverFor(req, deps.jwtSecret);
      if (!driver) {
        sendJson(res, 404, { error: 'No driver profile found.' });
        return true;
      }
      const campaign = await campaignClient.findBySlug(dismiss[1]!);
      if (!campaign || campaign.status !== 'ACTIVE') {
        sendJson(res, 404, { error: 'That campaign is not running.' });
        return true;
      }
      await readJsonBody(req).catch(() => ({}));
      const saved = await campaignClient.dismissPopup(campaign.id, driver.id);
      sendJson(res, 200, { dismissed: true, dismissedAt: saved.dismissedAt.toISOString() });
      return true;
    } catch (error) {
      fail(res, 'POST /drivers/me/campaigns/:slug/popup-dismiss', error, 'Could not save that choice.');
      return true;
    }
  }

  return false;
}
