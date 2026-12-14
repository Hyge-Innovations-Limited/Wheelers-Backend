import type { IncomingMessage, ServerResponse } from "http";
import { prisma, referralClient, REFERRAL_TERMS_URLS } from "@wheleers/db";
import { authenticateHttpUser } from "./authenticate";
import { readJsonBody, sendJson } from "./utils";
import { getNumber, getString, isRecord } from "../utils/object";
import { logActivity } from "../analytics/log-activity";
import { noteRequestDetail } from "../analytics/user-outcomes";
import { referralChatMessage, referralLinkTarget, referralShareLink } from "../whatsapp/referral";
import { referralAppLink } from "../referrals/join-page";

interface ReferralRouteDeps {
  jwtSecret: string;
  /** Where the invite page lives (APP_BASE_URL): the rider app's link is <origin>/join/CODE. */
  appBaseUrl?: string;
}

/** The rider app's invite link, or null when there is no code or nowhere to point it. */
function appLinkOf(code: string | null | undefined, deps: ReferralRouteDeps): string | null {
  if (!code || !deps.appBaseUrl) return null;
  try {
    return referralAppLink(code, deps.appBaseUrl);
  } catch {
    return null;
  }
}

/** A code from an invite link is added with nothing typed only to an account this new. */
export const AUTO_REFERRAL_WITHIN_MS = 24 * 60 * 60 * 1000;

/** The short referral terms pages (Timi, 14 Dec 2026): one line in the app and the chat, these for the details. */

/** The most friends one list answers when the app asks for all of them. */
export const REFERRAL_LIST_ALL = 500;

function decimalToNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (
    value &&
    typeof value === "object" &&
    "toString" in value &&
    typeof value.toString === "function"
  ) {
    const parsed = Number(value.toString());
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function mapReferralItem(
  referral: Awaited<ReturnType<typeof referralClient.listReferrals>>[number],
) {
  // Their first name only: a friend's phone number or email is not the referrer's to see.
  const referredUser =
    referral.referredUser.name?.trim().split(/\s+/)[0] ||
    referral.referredUser.username ||
    "A friend";

  return {
    id: referral.id,
    referredUserId: referral.referredUserId,
    referredUser,
    status: referral.status,
    appliedAt: referral.appliedAt.toISOString(),
    expiresAt: referral.expiresAt.toISOString(),
    closesAt: referral.closesAt.toISOString(),
    firstRideId: referral.firstRideId ?? null,
    qualifiedAt: referral.qualifiedAt?.toISOString() ?? null,
    settledAt: referral.settledAt?.toISOString() ?? null,
    usedToUnlockCashbackId: referral.usedToUnlockCashbackId ?? null,
    unlockedAmountNgn: decimalToNumber(referral.unlockedAmountNgn),
    // What it earned (referral rewards): RIDE_CREDIT | DRIVER_CASH | FEE_CREDIT | OVER_LIMIT | NONE, PAID | REVERSED.
    reward: referral.reward
      ? {
          kind: referral.reward.kind,
          amountNgn: decimalToNumber(referral.reward.amountNgn) ?? 0,
          status: referral.reward.status,
        }
      : null,
  };
}

function mapCashbackItem(
  cashback: Awaited<ReturnType<typeof referralClient.listCashback>>[number],
) {
  return {
    id: cashback.id,
    sourceReferralId: cashback.sourceReferralId ?? null,
    sourceReferralStatus: cashback.sourceReferral?.status ?? null,
    type: cashback.type,
    amountNgn: decimalToNumber(cashback.amountNgn) ?? 0,
    remainingAmountNgn: decimalToNumber(cashback.remainingAmountNgn) ?? 0,
    status: cashback.status,
    freezesAt: cashback.freezesAt.toISOString(),
    frozenAt: cashback.frozenAt?.toISOString() ?? null,
    usedAt: cashback.usedAt?.toISOString() ?? null,
    createdAt: cashback.createdAt.toISOString(),
  };
}

export async function handleGetReferralSummaryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const summary = await referralClient.findSummary(user.id);

    // The link a referral QR code holds: a chat with the Wheelers bot with the code typed.
    sendJson(res, 200, {
      ...summary,
      shareLink: summary.code ? referralShareLink(summary.code) : null,
      shareMessage: summary.code ? referralChatMessage(summary.code) : null,
      // The rider app shares this one: it opens the app, not WhatsApp. Apps from before it keep shareLink.
      appLink: appLinkOf(summary.code, deps),
      // Whether someone else's code is already on this account: one per person.
      hasAppliedCode: await referralClient.hasAppliedCode(user.id),
      // The short terms page for how this person is rewarded (a driver's, or a rider's), and both.
      termsUrl: summary.asDriver ? REFERRAL_TERMS_URLS.drivers : REFERRAL_TERMS_URLS.riders,
      termsUrls: REFERRAL_TERMS_URLS,
    });
  } catch (error) {
    sendJson(res, 400, {
      error:
        error instanceof Error
          ? error.message
          : "Could not load referral summary.",
    });
  }
}

/**
 * GET /r/:code, no sign-in: a referral link of the kind shared for a day
 * (app.wheelersng.com/r/CODE). Sends the friend to the chat with the bot,
 * the code typed, so those links keep working.
 */
export function handleReferralLinkRoute(req: IncomingMessage, res: ServerResponse, rawCode: string): void {
  let code = "";
  try {
    code = referralClient.normalizeCode(decodeURIComponent(rawCode)).slice(0, 12);
  } catch {
    // A broken escape: no code, still sent on.
  }
  res.statusCode = 302;
  res.setHeader("Location", referralLinkTarget(code));
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

/** PUT /referrals/me/code { code } — the person's own choice of referral code. */
export async function handleSetReferralCodeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  let userId: string;
  try {
    userId = (await authenticateHttpUser(req, deps.jwtSecret)).id;
  } catch {
    sendJson(res, 401, { error: "Please sign in again." });
    return;
  }
  try {
    const rawBody = await readJsonBody(req);
    const wanted = isRecord(rawBody) ? getString(rawBody, "code") : undefined;
    if (!wanted) {
      sendJson(res, 400, { error: "Type the code you want." });
      return;
    }
    const saved = await referralClient.setCustomCode(userId, wanted);
    logActivity({ userId, eventType: "referral_code_changed", metadata: { code: saved.code } });
    sendJson(res, 200, {
      code: saved.code,
      shareLink: referralShareLink(saved.code),
      shareMessage: referralChatMessage(saved.code),
      appLink: appLinkOf(saved.code, deps),
    });
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : "Could not change your referral code." });
  }
}

export async function handleApplyReferralCodeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const rawBody = await readJsonBody(req);
    if (!isRecord(rawBody)) {
      sendJson(res, 400, { error: "Body must be a JSON object" });
      return;
    }

    const code = getString(rawBody, "code");
    if (!code) {
      sendJson(res, 400, { error: "code is required" });
      return;
    }
    // The Activity page shows the code they entered, worked or not.
    noteRequestDetail(res, referralClient.normalizeCode(code));

    // { auto: true }: a code from an invite link the app adds with nothing typed (Timi, 14 Dec 2026).
    // Only for an account made in the last day: an older one adds a code by typing it, as before.
    const auto = rawBody["auto"] === true;
    if (auto) {
      const account = await prisma.user.findUnique({ where: { id: user.id }, select: { createdAt: true } });
      if (!account || Date.now() - account.createdAt.getTime() > AUTO_REFERRAL_WITHIN_MS) {
        sendJson(res, 400, { error: "This account is too old to add a referral code from a link." });
        return;
      }
    }

    const result = await referralClient.applyCode({
      referredUserId: user.id,
      code,
    });

    logActivity({
      userId: user.id,
      eventType: "referral_code_applied",
      metadata: auto ? { code, via: "link" } : { code },
    });

    sendJson(res, 201, {
      referral: {
        id: result.referral.id,
        referrerId: result.referral.referrerId,
        status: result.referral.status,
        appliedAt: result.referral.appliedAt.toISOString(),
        expiresAt: result.referral.expiresAt.toISOString(),
        closesAt: result.referral.closesAt.toISOString(),
      },
      unlockedCashback: result.unlockedCashback,
    });
  } catch (error) {
    sendJson(res, 400, {
      error:
        error instanceof Error
          ? error.message
          : "Could not apply referral code.",
    });
  }
}

export async function handleListReferralReferralsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    // ?all=1 (the rider app's Invite friends): everyone, newest first. Otherwise the last 30, as before.
    const all = new URL(req.url ?? "/", "http://local").searchParams.get("all") === "1";
    const items = await referralClient.listReferrals(user.id, all ? REFERRAL_LIST_ALL : undefined);

    sendJson(res, 200, {
      items: items.map(mapReferralItem),
    });
  } catch (error) {
    sendJson(res, 400, {
      error:
        error instanceof Error ? error.message : "Could not load referrals.",
    });
  }
}

export async function handleListReferralCashbackRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const items = await referralClient.listCashback(user.id);

    sendJson(res, 200, {
      items: items.map(mapCashbackItem),
    });
  } catch (error) {
    sendJson(res, 400, {
      error:
        error instanceof Error ? error.message : "Could not load cashback.",
    });
  }
}

/** GET /referrals/me/credit-history: ride credit and fee credit lines (added, used, ended), newest first. */
export async function handleReferralCreditHistoryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    sendJson(res, 200, { items: await referralClient.creditHistory(user.id) });
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : "Could not load credit history." });
  }
}

/**
 * GET /referrals/me/credit-used?rideId=: the referral credit this person spent on one ride (ride credit as its rider,
 * fee credit as its driver), for the receipt's "Ride credit" and the payout's "Fee credit" line. Zero until it is paid.
 */
export async function handleReferralCreditUsedRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ReferralRouteDeps,
): Promise<void> {
  try {
    const user = await authenticateHttpUser(req, deps.jwtSecret);
    const rideId = new URL(req.url ?? "/", "http://local").searchParams.get("rideId") ?? "";
    if (!/^[0-9a-fA-F-]{36}$/.test(rideId)) {
      sendJson(res, 400, { error: "rideId is required" });
      return;
    }
    sendJson(res, 200, await referralClient.creditUsedOnRide(user.id, rideId));
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : "Could not load credit used." });
  }
}
