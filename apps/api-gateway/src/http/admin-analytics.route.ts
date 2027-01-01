import type { IncomingMessage, ServerResponse } from 'http';
import { activityClient, analyticsClient, userClient } from '@wheleers/db';
import { adminMay, verifyAdminAuth } from './admin-auth.route';
import { sendJson } from './utils';
import { activityFullFor, limitedPeople } from '../admin/activity-numbers';
import { GUEST_USER_ID, OUTCOME_FAILED, OUTCOME_OK, OUTCOME_PROBE } from '../analytics/user-outcomes';

interface AnalyticsDeps {
  adminApiKey: string;
  jwtSecret: string;
}

export async function handleAdminPlatformStatsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const stats = await analyticsClient.platformStats();
  sendJson(res, 200, stats);
}

export async function handleAdminDriverAnalyticsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const analytics = await analyticsClient.driverAnalytics();
  sendJson(res, 200, analytics);
}

export async function handleAdminRiderAnalyticsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const analytics = await analyticsClient.riderAnalytics();
  sendJson(res, 200, analytics);
}

export async function handleAdminRecentRidesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const rides = await analyticsClient.recentRides();
  sendJson(res, 200, { rides });
}

export async function handleAdminUserActivityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
  url: URL,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }
  // The same rows as the Activity page: refused to an admin an owner switched Activity off for (Team).
  if (!adminMay(auth, 'activity')) {
    sendJson(res, 403, { error: 'This page is not available.' });
    return;
  }

  const userId = url.searchParams.get('userId');
  if (!userId) {
    sendJson(res, 400, { error: 'userId query parameter is required' });
    return;
  }

  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const [result, users] = await Promise.all([
    activityClient.listByUser(userId, {
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
      cursor: url.searchParams.get('cursor') ?? undefined,
      eventType: url.searchParams.get('type') ?? undefined,
    }),
    userClient.findManyByIds([userId]).catch(() => []),
  ]);

  sendJson(res, 200, { ...result, user: users[0] ?? null });
}

export async function handleAdminActivityFeedRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
  url: URL,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }
  // The same rows as the Activity page: refused to an admin an owner switched Activity off for (Team).
  if (!adminMay(auth, 'activity')) {
    sendJson(res, 403, { error: 'This page is not available.' });
    return;
  }

  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [recent, counts] = await Promise.all([
    activityClient.listRecent(limit),
    activityClient.countsByType(since),
  ]);

  // Resolve names so the feed reads as people, not uuids
  const userIds = [...new Set(recent.map((row) => row.userId))];
  const users = userIds.length
    ? await userClient.findManyByIds(userIds).catch(() => [])
    : [];
  const nameById = new Map(users.map((u) => [u.id, { name: u.name, phone: u.phone }]));

  sendJson(res, 200, {
    counts,
    recent: recent.map((row) => ({
      id: row.id,
      userId: row.userId,
      userName: nameById.get(row.userId)?.name ?? null,
      userPhone: nameById.get(row.userId)?.phone ?? null,
      eventType: row.eventType,
      source: row.source,
      rideId: row.rideId,
      metadata: row.metadata,
      occurredAt: row.occurredAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    })),
  });
}

/** "referral_code_applied" → "Referral code applied": a name for the rows other parts of the server write. */
function eventWords(eventType: string): string {
  const words = eventType.replace(/[_:.]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Activity';
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * GET /admin/analytics/app-activity?outcome=failed|ok|all&before=<ISO>&limit=
 *
 * The admin Activity page: what people tried in the app and how it went, in
 * words. `failed` is the refusals, each with the sentence the person saw;
 * `ok` is everything that worked. With it, the last 24 hours counted: how
 * many problems, how many people, how many were our fault, and the problems
 * hitting the most people.
 *
 * An admin not on ADMIN_ACTIVITY_FULL (admin/activity-numbers.ts) gets `limited: true`, `summary: null` and
 * `problems` (each problem and half the people it hit, rounded up: limitedPeople), `failed` (how many failed rows
 * those people have) and the rows: everything that worked, and the failed rows of those people only. No probes.
 */
export async function handleAdminAppActivityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AnalyticsDeps,
  url: URL,
): Promise<void> {
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const outcome = url.searchParams.get('outcome') ?? 'all';
  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const moment = (name: string) => {
    const raw = url.searchParams.get(name);
    return raw && !Number.isNaN(Date.parse(raw)) ? new Date(raw) : undefined;
  };
  // The window looked at: `from`–`to` when a range is picked, else the last 24 hours.
  const to = moment('to');
  const since = moment('from') ?? new Date((to?.getTime() ?? Date.now()) - 24 * 60 * 60 * 1000);
  const full = activityFullFor(auth);
  const pageCursor = moment('before');
  const before = pageCursor && to ? (pageCursor < to ? pageCursor : to) : (pageCursor ?? to);

  const [page, failures, probes] = await Promise.all([
    activityClient.listPage({
      eventTypes: outcome === 'failed' ? [OUTCOME_FAILED] : undefined,
      exceptTypes: [OUTCOME_PROBE],
      userId: url.searchParams.get('userId') ?? undefined,
      before,
      after: since,
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 60,
    }),
    activityClient.listSince(OUTCOME_FAILED, since, 2000, to),
    full ? activityClient.listSince(OUTCOME_PROBE, since, 2000, to) : Promise.resolve([]),
  ]);
  // A bot's "not found" saved before probes were told apart is not a person's problem either.
  const byPerson = <T extends { userId: string; metadata: unknown }>(row: T) =>
    !(row.userId === GUEST_USER_ID && (row.metadata as Record<string, unknown> | null)?.status === 404 && !(row.metadata as Record<string, unknown>).phone);
  // The last 24 hours: each distinct problem, and how many different people met it.
  const problems = new Map<string, { action: string; message: string; count: number; people: Set<string>; ours: boolean }>();
  const affected = new Set<string>();
  let ours = 0;
  const problemKey = (meta: Record<string, unknown>) =>
    `${text(meta.action) ?? 'Used the app'}|${text(meta.message) ?? 'The request was refused.'}`;
  const personOf = (row: { userId: string }, meta: Record<string, unknown>) =>
    row.userId === GUEST_USER_ID ? `guest:${text(meta.phone) ?? ''}` : row.userId;
  for (const row of failures.filter(byPerson)) {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    const action = text(meta.action) ?? 'Used the app';
    const message = text(meta.message) ?? 'The request was refused.';
    const person = personOf(row, meta);
    affected.add(person);
    if (meta.fault === 'ours') ours += 1;
    const key = problemKey(meta);
    const known = problems.get(key) ?? { action, message, count: 0, people: new Set<string>(), ours: meta.fault === 'ours' };
    known.count += 1;
    known.people.add(person);
    problems.set(key, known);
  }

  // A limited admin sees half the people each problem hit (limitedPeople), and the failed rows of those people
  // only, so the list below matches the count above (Timi, 1 Jan 2027: 27 shows as 14, with its failed rows).
  const shown = new Set<string>();
  for (const [key, problem] of problems) {
    for (const person of [...problem.people].slice(0, limitedPeople(problem.people.size))) shown.add(`${key}#${person}`);
  }
  const failedRowShown = (row: { userId: string; metadata: unknown }) => {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    return shown.has(`${problemKey(meta)}#${personOf(row, meta)}`);
  };

  // "ok" is everything but the refusals; asked for alone, they are dropped from the page.
  const rows = page.rows
    .filter((row) => row.eventType !== OUTCOME_FAILED || (outcome !== 'ok' && (full || failedRowShown(row))))
    .filter(byPerson);

  const userIds = [...new Set(rows.map((row) => row.userId).filter((id) => id !== GUEST_USER_ID))];
  const users = userIds.length ? await userClient.findManyByIds(userIds).catch(() => []) : [];
  const userById = new Map(users.map((user) => [user.id, user]));

  // Bots probing the server: how many tries, from how many addresses, after what.
  const probePaths = new Map<string, number>();
  const probeAddresses = new Map<string, number>();
  for (const row of probes) {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    const path = `${text(meta.method) ?? ''} ${text(meta.path) ?? ''}`.trim();
    probePaths.set(path, (probePaths.get(path) ?? 0) + 1);
    const ip = text(meta.ip) ?? 'unknown';
    probeAddresses.set(ip, (probeAddresses.get(ip) ?? 0) + 1);
  }
  const topProblems = [...problems.values()]
    .sort((a, b) => b.people.size - a.people.size || b.count - a.count)
    .slice(0, 6);
  const most = (counts: Map<string, number>, take: number) =>
    [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, take).map(([name, count]) => ({ name, count }));

  const rowsOut = rows.map((row) => {
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    const failed = row.eventType === OUTCOME_FAILED;
    const user = userById.get(row.userId) ?? null;
    return {
      id: row.id,
      at: row.createdAt.toISOString(),
      ok: !failed,
      // What they entered, after what they did: "Entered a referral code: DEJI".
      action: [text(meta.action) ?? eventWords(row.eventType), text(meta.detail)].filter(Boolean).join(': '),
      message: failed ? (text(meta.message) ?? 'The request was refused.') : null,
      ourFault: meta.fault === 'ours',
      userId: user ? row.userId : null,
      name: user?.name ?? null,
      phone: user?.phone ?? text(meta.phone),
      role: user?.role ?? null,
      signedIn: row.userId !== GUEST_USER_ID,
      where: row.source,
      rideId: row.rideId,
      // For whoever has to find it in the logs.
      technical: [text(meta.method), text(meta.path), typeof meta.status === 'number' ? String(meta.status) : null].filter(Boolean).join(' ') || null,
    };
  });
  const range = { from: since.toISOString(), to: (to ?? new Date()).toISOString() };
  const paging = {
    hasMore: page.hasMore,
    nextBefore: page.rows.length ? page.rows[page.rows.length - 1].createdAt.toISOString() : null,
  };

  if (!full) {
    // summary is null so an older page shows no figures (and does not break).
    sendJson(res, 200, {
      limited: true,
      range,
      summary: null,
      // Half of the real count, rounded up (limitedPeople); Timi and Ike get the real one in summary.top.
      problems: topProblems.map((problem) => ({ action: problem.action, message: problem.message, people: limitedPeople(problem.people.size) })),
      failed: failures.filter(byPerson).filter(failedRowShown).length,
      rows: rowsOut,
      ...paging,
    });
    return;
  }

  sendJson(res, 200, {
    range,
    probes: {
      count: probes.length,
      addresses: probeAddresses.size,
      paths: most(probePaths, 8),
      fromWhere: most(probeAddresses, 5),
      recent: probes.slice(0, 15).map((row) => {
        const meta = (row.metadata ?? {}) as Record<string, unknown>;
        return { at: row.createdAt.toISOString(), method: text(meta.method), path: text(meta.path), ip: text(meta.ip), userAgent: text(meta.userAgent), status: typeof meta.status === 'number' ? meta.status : null };
      }),
    },
    summary: {
      failed: failures.filter(byPerson).length,
      people: affected.size,
      ourFault: ours,
      top: topProblems.map((problem) => ({ action: problem.action, message: problem.message, count: problem.count, people: problem.people.size, ours: problem.ours })),
    },
    rows: rowsOut,
    ...paging,
  });
}
