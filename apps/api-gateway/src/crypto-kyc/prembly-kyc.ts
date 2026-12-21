import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CryptoKycConfig } from './config';

/**
 * Prembly calls for the crypto identity check, as Prembly documents them (docs.prembly.com, read 21 Dec 2026):
 *
 *   Start      POST /api/v1/compliance-workflow/sdk/sessions/initiate/      X-API-Key (secret)
 *              { workflow_id, first_name, last_name, email, prefill: { bvn }, redirect_url } → data.session_url
 *              The BVN set here is locked: the rider sees it masked and cannot change it (an ID sent from a phone can be).
 *   Look up    GET  /api/v1/checker-widget/sdk/sessions/{session_id}/         x-api-key (secret), + x-organisation-id when set
 *              → response.verification_status ("VERIFIED", ...), response.confidence_score
 *   Webhook    X-Prembly-Signature = base64(HMAC-SHA256(public key, raw body)). Signed with a PUBLIC key, so it only
 *              tells us something finished: we always look the session up ourselves before acting.
 *
 * Never throws; every answer is a kind.
 */

export type StartAnswer =
  | { kind: 'ok'; sessionId: string; sessionUrl: string }
  | { kind: 'refused'; detail: string }
  | { kind: 'error'; detail: string };

export type LookupAnswer =
  | { kind: 'verified' | 'failed' | 'review' | 'pending' | 'expired'; result: string; confidence: number | null }
  | { kind: 'not_found'; detail: string }
  | { kind: 'error'; detail: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
/** A session id as Prembly writes them (a UUID in its examples); nothing that could step out of a URL path. */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

async function call(config: CryptoKycConfig, path: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }, fetchImpl: typeof fetch) {
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(config.timeoutMs) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { res: null, raw: null, detail: timedOut ? 'No answer from Prembly in time.' : 'Could not reach Prembly.' };
  }
  let raw: unknown = null;
  try { raw = await res.json(); } catch { raw = null; }
  const r = isObject(raw) ? raw : {};
  const detail = String(r.detail ?? r.message ?? '').trim().slice(0, 300) || `Prembly answered ${res.status}.`;
  return { res, raw: isObject(raw) ? raw : null, detail };
}

/** Start one Prembly session for this rider, the BVN set by us. */
export async function startKycSession(
  config: CryptoKycConfig,
  input: { firstName: string; lastName: string; email: string; bvn: string },
  fetchImpl: typeof fetch = fetch,
): Promise<StartAnswer> {
  // Only the fields Prembly documents for this call: an unknown one could make it refuse every start.
  const { res, raw, detail } = await call(config, '/api/v1/compliance-workflow/sdk/sessions/initiate/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'X-API-Key': config.apiKey },
    body: JSON.stringify({
      workflow_id: config.workflowId,
      first_name: input.firstName,
      last_name: input.lastName,
      email: input.email,
      prefill: { bvn: input.bvn },
      redirect_url: config.doneUrl,
    }),
  }, fetchImpl);
  if (!res) return { kind: 'error', detail };
  if (res.status === 401 || res.status === 403) return { kind: 'error', detail: `Prembly refused our key: ${detail}` };
  if (res.status === 402) return { kind: 'error', detail: `Prembly balance: ${detail}` };
  if (res.status >= 500 || !raw) return { kind: 'error', detail };
  if (res.status >= 400) return { kind: 'refused', detail };
  const data = isObject(raw.data) ? raw.data : isObject(raw.response) ? raw.response : raw;
  const sessionUrl = str(data.session_url) ?? str(data.sessionUrl);
  let sessionId = str(data.session_id) ?? str(data.sessionId) ?? str(data.id);
  if (!sessionUrl || !/^https:\/\//i.test(sessionUrl)) return { kind: 'error', detail: 'Prembly gave no session link.' };
  if (!sessionId) {
    // Not in the documented example: the session link carries it (its last UUID).
    const ids = sessionUrl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
    sessionId = ids ? ids[ids.length - 1]! : null;
  }
  if (!sessionId || !SESSION_ID.test(sessionId)) return { kind: 'error', detail: 'Prembly gave no session id.' };
  return { kind: 'ok', sessionId, sessionUrl };
}

// Strict on purpose: only a plain "verified" passes. Anything we do not know waits, and runs out (the rider tries again).
const VERIFIED = new Set(['VERIFIED', 'PASSED', 'APPROVED']);
const FAILED = new Set(['NOT-VERIFIED', 'NOT_VERIFIED', 'NOTVERIFIED', 'UNVERIFIED', 'FAILED', 'FAIL', 'REJECTED', 'DECLINED']);
const REVIEW = new Set(['MANUAL_REVIEW', 'MANUAL-REVIEW', 'PENDING_REVIEW', 'IN_REVIEW', 'REVIEW', 'PENDING_APPROVAL', 'FLAGGED']);
const EXPIRED = new Set(['EXPIRED', 'ABANDONED', 'CANCELLED', 'CANCELED']);

/** Prembly's score as 0 to 100 (its examples give 0.98). */
export function confidencePercent(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return n <= 1 ? Math.round(n * 1000) / 10 : Math.min(100, n);
}

/** Read Prembly's word for a session into what we do with it. */
export function readSessionStatus(response: Record<string, unknown>): { kind: 'verified' | 'failed' | 'review' | 'pending' | 'expired'; result: string } {
  const verification = String(response.verification_status ?? (isObject(response.verification) ? response.verification.status : '') ?? '').trim().toUpperCase();
  const session = String(response.status ?? response.session_status ?? '').trim().toUpperCase();
  const result = verification || session || 'UNKNOWN';
  if (REVIEW.has(verification) || REVIEW.has(session)) return { kind: 'review', result };
  if (VERIFIED.has(verification)) return { kind: 'verified', result };
  if (FAILED.has(verification)) return { kind: 'failed', result };
  if (EXPIRED.has(session) || EXPIRED.has(verification)) return { kind: 'expired', result };
  if (FAILED.has(session)) return { kind: 'failed', result };
  return { kind: 'pending', result };
}

const word = (v: unknown): string => String(v ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
const GOOD = new Set(['COMPLETED', 'COMPLETE', 'SUCCESS', 'SUCCESSFUL', 'PASSED', 'PASS', 'VERIFIED', 'APPROVED', 'MATCH', 'MATCHED']);
const WORKFLOW_REVIEW = new Set([...REVIEW, 'AWAITING_APPROVAL', 'PENDING_MANUAL_REVIEW', 'ON_HOLD', 'ESCALATED'].map(word));
const WORKFLOW_FAILED = new Set([...FAILED, 'ERROR'].map(word));
const WORKFLOW_EXPIRED = new Set([...EXPIRED].map(word));

/** The results of each check in a workflow run, by its key ("identity-liveness-verification", "aml-screening", ...). */
function verificationResults(response: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
  const all = isObject(response.verification_results) ? response.verification_results : {};
  return Object.entries(all).filter((e): e is [string, Record<string, unknown>] => isObject(e[1]));
}

/** Anything in a screening result that says it found someone: a hit, a match, a flag, a count above 0, a risk score. */
function screeningFound(value: unknown, depth = 0): boolean {
  if (depth > 5 || value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((v) => screeningFound(v, depth + 1));
  if (!isObject(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    const key = k.toLowerCase();
    const named = /hit|match|sanction|pep|adverse|watchlist|flag|risk/.test(key);
    if (named && v === true) return true;
    if (named && typeof v === 'number' && v > 0) return true;
    if (named && Array.isArray(v) && v.length > 0) return true;
    if (named && typeof v === 'string' && /^(true|yes|found|hit|match(ed)?|positive|high|medium)$/i.test(v.trim())) return true;
    if (isObject(v) || Array.isArray(v)) { if (screeningFound(v, depth + 1)) return true; }
  }
  return false;
}

/**
 * A workflow run as Prembly really answers it (seen 21 Dec 2026: data.status / process_status / effective_status
 * "completed", completed_steps[], verification_results{ "identity-liveness-verification": { face_match, liveness } }),
 * where the documented verification_status is missing. Strict: verified only when the run is completed, every step
 * says completed or success, the face match says success and screening found nothing; a word we do not know, a
 * missing face match or anything screening found goes to a person (review), never through.
 */
export function readWorkflowRun(response: Record<string, unknown>): { kind: 'verified' | 'failed' | 'review' | 'pending' | 'expired'; result: string } {
  const overall = word(response.effective_status) || word(response.process_status) || word(response.status);
  const overallResult = word(response.overall_result);
  const step = word(response.effective_current_step) || word(response.current_step);
  const result = overallResult || overall || 'UNKNOWN';
  if (WORKFLOW_REVIEW.has(overall) || WORKFLOW_REVIEW.has(overallResult) || str(response.manual_review_reason) || /MANUAL|APPROVAL|REVIEW/.test(step)) return { kind: 'review', result };
  if (WORKFLOW_FAILED.has(overall) || WORKFLOW_FAILED.has(overallResult)) return { kind: 'failed', result };
  if (WORKFLOW_EXPIRED.has(overall)) return { kind: 'expired', result };
  if (overall !== 'COMPLETED' && overall !== 'COMPLETE') return { kind: 'pending', result };

  const steps = Array.isArray(response.completed_steps) ? response.completed_steps.filter(isObject) : [];
  const stepWords = steps.flatMap((s) => [word(s.status), isObject(s.result) ? word(s.result.status) : ''].filter(Boolean));
  if (stepWords.some((w) => WORKFLOW_FAILED.has(w))) return { kind: 'failed', result: 'STEP_FAILED' };
  if (steps.length === 0 || !stepWords.every((w) => GOOD.has(w))) return { kind: 'review', result: 'UNCLEAR_STEPS' };
  if (overallResult && !GOOD.has(overallResult)) return { kind: 'review', result };

  const results = verificationResults(response);
  const faces = results.map(([, r]) => (isObject(r.face_match) ? word(r.face_match.status) : '')).filter(Boolean);
  if (faces.some((w) => WORKFLOW_FAILED.has(w) || w === 'FAILURE' || w === 'NO_MATCH' || w === 'MISMATCH')) return { kind: 'failed', result: 'FACE_NO_MATCH' };
  if (faces.length === 0 || !faces.every((w) => GOOD.has(w))) return { kind: 'review', result: 'FACE_UNCLEAR' };
  const screening = [
    ...results.filter(([key]) => /aml|sanction|pep|screen/i.test(key)).map(([, r]) => r),
    // The step list may carry the screening result too: any step that names itself AML or screening.
    ...steps.filter((st) => /aml|sanction|screen/i.test(JSON.stringify(Object.fromEntries(Object.entries(st).filter(([k]) => k !== 'result'))))).map((st) => st.result),
  ];
  if (screening.some((r) => screeningFound(r)) || (typeof response.risk_score === 'number' && response.risk_score > 0)) return { kind: 'review', result: 'SCREENING_FOUND' };
  return { kind: 'verified', result: 'COMPLETED' };
}

/** The lowest of the face match and liveness scores in a workflow run, 0 to 100 (null when it gives none). */
export function workflowConfidence(response: Record<string, unknown>): number | null {
  const scores = verificationResults(response).flatMap(([, r]) => [
    isObject(r.face_match) ? confidencePercent(r.face_match.confidence) : null,
    isObject(r.liveness) ? confidencePercent(r.liveness.confidence) : null,
  ]).filter((n): n is number => n !== null);
  return scores.length ? Math.min(...scores) : null;
}

/** A workflow run (completed_steps, process_status) rather than the documented session shape. */
const isWorkflowRun = (response: Record<string, unknown>): boolean =>
  !('verification_status' in response) && (Array.isArray(response.completed_steps) || 'process_status' in response || 'effective_status' in response);

/** Look a session up with our secret key: the only answer we act on. */
export async function lookupKycSession(config: CryptoKycConfig, sessionId: string, fetchImpl: typeof fetch = fetch): Promise<LookupAnswer> {
  if (!SESSION_ID.test(sessionId)) return { kind: 'not_found', detail: 'Not a session id.' };
  const { res, raw, detail } = await call(config, `/api/v1/checker-widget/sdk/sessions/${encodeURIComponent(sessionId)}/`, {
    method: 'GET',
    headers: { accept: 'application/json', 'x-api-key': config.apiKey, ...(config.orgId ? { 'x-organisation-id': config.orgId } : {}) },
  }, fetchImpl);
  if (!res) return { kind: 'error', detail };
  if (res.status === 404) return { kind: 'not_found', detail };
  if (res.status >= 400 || !raw) return { kind: 'error', detail };
  const response = isObject(raw.response) ? raw.response : isObject(raw.data) ? raw.data : null;
  if (!response) return { kind: 'error', detail: 'Prembly gave no session.' };
  // The answer must be about the session we asked for.
  const back = str(response.session_id);
  if (back && back !== sessionId) return { kind: 'error', detail: 'Prembly answered about another session.' };
  if (isWorkflowRun(response)) {
    return { ...readWorkflowRun(response), confidence: confidencePercent(response.confidence_score) ?? workflowConfidence(response) };
  }
  const read = readSessionStatus(response);
  return { ...read, confidence: confidencePercent(response.confidence_score) };
}

/** X-Prembly-Signature against each public key we were given (sandbox and live sign with their own). */
export function premblySignatureOk(rawBody: Buffer, header: string | string[] | undefined, publicKeys: readonly string[]): boolean {
  const received = Buffer.from(typeof header === 'string' ? header.trim() : '');
  if (!received.length) return false;
  for (const key of publicKeys) {
    const expected = Buffer.from(createHmac('sha256', key).update(rawBody).digest('base64'));
    if (expected.length === received.length && timingSafeEqual(expected, received)) return true;
  }
  return false;
}

/** The session a webhook is about (SDK and workflow results both carry it), or null. */
export function webhookSessionId(body: unknown): string | null {
  if (!isObject(body)) return null;
  const data = isObject(body.data) ? body.data : {};
  const fromData = isObject(data.widget_info) ? str(data.widget_info.session_id) : null;
  const fromTop = isObject(body.widget_info) ? str(body.widget_info.session_id) : null;
  const fromWorkflow = isObject(data.workflow) ? str(data.workflow.session_id) : null;
  const id = fromData ?? fromTop ?? fromWorkflow ?? str(body.sdk_session_id);
  return id && SESSION_ID.test(id) ? id : null;
}
