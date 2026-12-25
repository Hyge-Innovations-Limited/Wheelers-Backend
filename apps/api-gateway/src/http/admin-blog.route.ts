import type { IncomingMessage, ServerResponse } from 'http';
import { adminClient, blogClient, type BlogDraft, type BlogListName } from '@wheleers/db';
import { clientIp, recordAdminActivity } from '../admin/activity';
import {
  BLOG_CATEGORIES, BLOG_RESERVED_SLUGS, BLOG_SLUG_MAX, BLOG_SUMMARY_MAX, BLOG_TITLE_MAX, EMPTY_BODY, bodyImageIds, bodyVideoIds, cleanBody, isEmptyBody, keepVideos, slugFrom, summaryFrom, type BlogNode,
} from '../blog/blog-body';
import type { BlogImageStore } from '../blog/blog-images';
import {
  BLOG_VIDEO_MAX_BYTES, BLOG_VIDEO_PART_BYTES, BLOG_VIDEOS_PER_POST, VIDEO_ERRORS, VIDEO_TYPES, pieceBytes, pieceCount, sniffVideo, type BlogVideoStore,
} from '../blog/blog-videos';
import { shrinkFeedPhoto } from '../storage/feed-photos';
import { getString, isRecord } from '../utils/object';
import { forgetAdmin, verifyAdminAuth, type AdminAuth } from './admin-auth.route';
import { readingMinutes } from './blog.route';
import { readJsonBody, readRawBody, sendJson } from './utils';

/**
 * Writing the blog (Timi, 30 Nov 2026): owners, and admins an owner let in (AdminUser.canBlog). Every post is by
 * Wheelers; who wrote it is kept for the team only.
 *   GET  /admin/blog?status&q                       the posts and how many of each
 *   POST /admin/blog                                a new draft
 *   GET  /admin/blog/:id
 *   POST /admin/blog/:id/save      { base, title, slug, summary, category, coverId, coverAlt, body }
 *   POST /admin/blog/:id/publish   { base, at? }    now, or at a time
 *   POST /admin/blog/:id/unpublish | /delete
 *   GET  /admin/blog/:id/versions[/:versionId]
 *   POST /admin/blog/:id/restore   { base, versionId }
 *   POST /admin/blog/:id/editing                    I have it open; who else does
 *   POST /admin/blog/images        { image: base64 }
 *   POST /admin/blog/videos        { sizeBytes, type }   a video to send in pieces (2 a post, 100 MB each)
 *   POST /admin/blog/videos/:id/pieces/:n                one piece, as the raw bytes
 *   POST /admin/blog/videos/:id/done { pieces: [{ n, etag }] }
 *   POST /admin/blog/videos/:id/cancel
 *   GET  /admin/blog/allowed                        may I (the site asks before it refreshes its pages)
 *   POST /admin/blog/access/:adminId { allowed }    owners
 */
export interface AdminBlogDeps { adminApiKey: string; jwtSecret: string; images: BlogImageStore | null; videos?: BlogVideoStore | null; shrink?: typeof shrinkFeedPhoto }

const ID = '([0-9a-f-]{36})';
const SAVED_BY_OTHER = 'Someone saved a newer version of this post.';

export async function mayBlog(auth: AdminAuth): Promise<boolean> {
  if (auth.role === 'OWNER') return true;
  if (auth.role !== 'STAFF' || !auth.adminId) return false;
  return (await adminClient.findById(auth.adminId))?.canBlog === true;
}

type Post = NonNullable<Awaited<ReturnType<typeof blogClient.find>>>;
type Listed = Awaited<ReturnType<typeof blogClient.list>>[number];
function standing(p: Pick<Post, 'liveVersionId' | 'publishedAt' | 'draftNumber' | 'liveDraftNumber' | 'liveSlug'>) {
  const status = !p.liveVersionId ? 'draft' : p.publishedAt && p.publishedAt.getTime() > Date.now() ? 'scheduled' : 'live';
  return { status, publishedAt: p.publishedAt?.toISOString() ?? null, liveSlug: p.liveSlug, changed: Boolean(p.liveVersionId) && p.draftNumber !== p.liveDraftNumber };
}
const listView = (p: Listed) => ({ id: p.id, title: p.title, slug: p.slug, category: p.category, coverId: p.coverId, updatedByName: p.updatedByName, createdByName: p.createdByName, updatedAt: p.updatedAt.toISOString(), ...standing(p) });
const fullView = (p: Post) => ({
  ...standing(p), id: p.id, title: p.title, slug: p.slug, summary: p.summary, category: p.category, coverId: p.coverId, coverAlt: p.coverAlt, body: p.body,
  draftNumber: p.draftNumber, updatedByName: p.updatedByName, updatedAt: p.updatedAt.toISOString(), minutes: readingMinutes(p.body as unknown as BlogNode),
});

export async function handleAdminBlogRoute(req: IncomingMessage, res: ServerResponse, deps: AdminBlogDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/admin/blog' && !path.startsWith('/admin/blog/')) return false;
  const auth = await verifyAdminAuth(req, deps);
  if (!auth) { sendJson(res, 401, { error: 'Unauthorized' }); return true; }
  // Said as any missing page is.
  if (!(await mayBlog(auth))) { sendJson(res, 404, { error: 'Not found' }); return true; }

  const by = { id: auth.adminId, name: auth.adminName };
  const note = (detail: Record<string, unknown>) => recordAdminActivity({ adminId: auth.adminId, adminName: auth.adminName, kind: 'action', page: '/admin/dashboard/blog', detail, ip: clientIp(req) });
  const body = async (): Promise<Record<string, unknown>> => { try { const b = await readJsonBody(req); return isRecord(b) ? b : {}; } catch { return {}; } };
  const stale = async (id: string) => {
    const now = await blogClient.find(id);
    if (!now) sendJson(res, 404, { error: 'This post was deleted.' });
    else sendJson(res, 409, { error: SAVED_BY_OTHER, code: 'STALE', by: now.updatedByName, draftNumber: now.draftNumber });
  };

  try {
    if (path === '/admin/blog/allowed' && req.method === 'GET') { sendJson(res, 200, { allowed: true, categories: BLOG_CATEGORIES }); return true; }

    if (path === '/admin/blog' && req.method === 'GET') {
      const asked = url.searchParams.get('status') ?? 'all';
      const list = (['all', 'drafts', 'scheduled', 'live'] as const).find((l) => l === asked) ?? ('all' as BlogListName);
      const [posts, counts] = await Promise.all([blogClient.list(list, (url.searchParams.get('q') ?? '').trim().slice(0, 80), 200), blogClient.counts()]);
      sendJson(res, 200, { status: list, counts, categories: BLOG_CATEGORIES, posts: posts.map(listView) });
      return true;
    }

    if (req.method === 'GET') {
      const one = new RegExp(`^/admin/blog/${ID}$`).exec(path);
      const versions = new RegExp(`^/admin/blog/${ID}/versions$`).exec(path);
      const version = new RegExp(`^/admin/blog/${ID}/versions/${ID}$`).exec(path);
      if (one) {
        const post = await blogClient.find(one[1]!);
        if (!post) sendJson(res, 404, { error: 'This post was deleted.' });
        else sendJson(res, 200, { post: fullView(post), categories: BLOG_CATEGORIES });
        return true;
      }
      if (versions) {
        const [post, rows] = await Promise.all([blogClient.find(versions[1]!), blogClient.versions(versions[1]!)]);
        sendJson(res, 200, { versions: rows.map((v) => ({ ...v, createdAt: v.createdAt.toISOString(), live: v.id === post?.liveVersionId })) });
        return true;
      }
      if (version) {
        const v = await blogClient.version(version[1]!, version[2]!);
        if (!v) sendJson(res, 404, { error: 'Not found' });
        else sendJson(res, 200, { version: { ...v, createdAt: v.createdAt.toISOString() } });
        return true;
      }
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }

    if (path === '/admin/blog') {
      const post = await blogClient.create(by, EMPTY_BODY as object);
      note({ what: 'started a blog post', postId: post.id });
      sendJson(res, 201, { post: fullView(post) });
      return true;
    }

    const access = new RegExp(`^/admin/blog/access/${ID}$`).exec(path);
    if (access) {
      if (auth.role !== 'OWNER') { sendJson(res, 404, { error: 'Not found' }); return true; }
      const allowed = (await body()).allowed === true;
      const target = await adminClient.findById(access[1]!);
      if (!target) { sendJson(res, 404, { error: 'No such admin' }); return true; }
      await adminClient.setCanBlog(target.id, allowed);
      forgetAdmin(target.id);
      note({ what: allowed ? 'let an admin write the blog' : 'stopped an admin writing the blog', admin: target.name });
      sendJson(res, 200, { id: target.id, canBlog: allowed });
      return true;
    }

    if (path === '/admin/blog/images') {
      if (!deps.images) { sendJson(res, 503, { error: 'Photo storage is not set up.' }); return true; }
      const raw = (await body()).image;
      const shrunk = await (deps.shrink ?? shrinkFeedPhoto)(Buffer.from(typeof raw === 'string' ? raw.replace(/^data:[^,]*,/, '') : '', 'base64'));
      if (!shrunk.ok) { sendJson(res, 400, { error: shrunk.error }); return true; }
      const image = await blogClient.addImage({ fileKey: await deps.images.put(shrunk.photo.bytes), width: shrunk.photo.width, height: shrunk.photo.height, byName: auth.adminName });
      sendJson(res, 201, { image: { id: image.id, width: image.width, height: image.height } });
      return true;
    }

    if (path === '/admin/blog/videos' || path.startsWith('/admin/blog/videos/')) {
      await videoRoute(req, res, path, deps.videos ?? null, auth.adminName, body);
      return true;
    }

    const act = new RegExp(`^/admin/blog/${ID}/(save|publish|unpublish|delete|restore|editing)$`).exec(path);
    if (!act) { sendJson(res, 404, { error: 'Not found' }); return true; }
    const id = act[1]!;
    const b = await body();
    const base = typeof b.base === 'number' ? b.base : -1;

    switch (act[2]) {
      case 'editing': {
        const who = await blogClient.editing(id, by);
        if (!who) sendJson(res, 404, { error: 'This post was deleted.' });
        else sendJson(res, 200, who);
        return true;
      }
      case 'save': {
        const title = (getString(b, 'title') ?? '').replace(/\s+/g, ' ').trim().slice(0, BLOG_TITLE_MAX);
        const cleaned = cleanBody(b.body);
        const videoIds = [...new Set(bodyVideoIds(cleaned))];
        if (bodyVideoIds(cleaned).length > BLOG_VIDEOS_PER_POST) { sendJson(res, 400, { error: VIDEO_ERRORS.perPost, code: 'TOO_MANY_VIDEOS' }); return true; }
        // Only videos sent whole stay in the post.
        const ready = new Set((videoIds.length ? await blogClient.readyVideos(videoIds) : []).map((v) => v.id));
        const kept = videoIds.length ? keepVideos(cleaned, ready) : cleaned;
        const content = kept.content?.length ? kept : (EMPTY_BODY as BlogNode);
        const coverId = getString(b, 'coverId') ?? null;
        const ids = [...new Set([...(coverId ? [coverId] : []), ...bodyImageIds(content)])];
        const known = new Set((ids.length ? await blogClient.images(ids) : []).map((i) => i.id));
        const draft: BlogDraft = {
          title,
          slug: slugFrom(getString(b, 'slug') ?? '') || slugFrom(title),
          summary: (getString(b, 'summary') ?? '').replace(/\s+/g, ' ').trim().slice(0, BLOG_SUMMARY_MAX),
          category: BLOG_CATEGORIES.some((c) => c.key === b.category) ? String(b.category) : 'news',
          coverId: coverId && known.has(coverId) ? coverId : null,
          coverAlt: (getString(b, 'coverAlt') ?? '').trim().slice(0, 200),
          body: content as object,
        };
        const saved = await blogClient.save(id, base, draft, by);
        if (!saved) await stale(id);
        else sendJson(res, 200, { post: fullView(saved), slugTaken: Boolean(draft.slug) && (BLOG_RESERVED_SLUGS.includes(draft.slug) || (await blogClient.slugTaken(draft.slug, id))) });
        return true;
      }
      case 'publish': {
        const post = await blogClient.find(id);
        if (!post || post.draftNumber !== base) { await stale(id); return true; }
        const content = post.body as unknown as BlogNode;
        if (!post.title) { sendJson(res, 400, { error: 'Give the post a title.' }); return true; }
        if (isEmptyBody(content)) { sendJson(res, 400, { error: 'Write something first.' }); return true; }
        if (!post.slug || post.slug.length > BLOG_SLUG_MAX || BLOG_RESERVED_SLUGS.includes(post.slug)) { sendJson(res, 400, { error: 'Pick another link name.' }); return true; }
        const now = Date.now();
        let at: Date;
        if (b.at !== undefined && b.at !== null) {
          const asked = typeof b.at === 'string' ? Date.parse(b.at) : NaN;
          if (!Number.isFinite(asked) || asked < now + 60_000) { sendJson(res, 400, { error: 'Pick a time at least a minute from now.' }); return true; }
          if (asked > now + 366 * 86_400_000) { sendJson(res, 400, { error: 'Pick a time within a year.' }); return true; }
          at = new Date(asked);
        } else {
          // Update keeps the date it first went out; publishing a scheduled one now is now.
          at = post.publishedAt && post.publishedAt.getTime() <= now ? post.publishedAt : new Date(now);
        }
        const done = await blogClient.publish(id, base, at, auth.adminName, post.summary || summaryFrom(content));
        if (done === 'stale') { await stale(id); return true; }
        if (done === 'slug') { sendJson(res, 409, { error: 'Another post has that link name. Change it.', code: 'SLUG' }); return true; }
        const s = standing(done);
        note({ what: s.status === 'scheduled' ? 'scheduled a blog post' : post.liveVersionId ? 'updated a live blog post' : 'published a blog post', postId: id, slug: done.liveSlug, ...(s.status === 'scheduled' ? { at: s.publishedAt } : {}) });
        sendJson(res, 200, { post: fullView(done) });
        return true;
      }
      case 'unpublish': {
        const post = await blogClient.find(id);
        if ((await blogClient.unpublish(id)).count === 0) { sendJson(res, 409, { error: 'This post is not published.' }); return true; }
        note({ what: 'unpublished a blog post', postId: id, slug: post?.liveSlug });
        const after = await blogClient.find(id);
        sendJson(res, 200, { post: after ? fullView(after) : null, was: post?.liveSlug ?? null });
        return true;
      }
      case 'delete': {
        if ((await blogClient.remove(id)).count === 0) { sendJson(res, 409, { error: 'Unpublish it first.' }); return true; }
        note({ what: 'deleted a blog draft', postId: id });
        sendJson(res, 200, { deleted: true });
        return true;
      }
      default: {
        const back = await blogClient.restore(id, getString(b, 'versionId') ?? '', base, by);
        if (!back) { await stale(id); return true; }
        note({ what: 'went back to an earlier version of a blog post', postId: id });
        sendJson(res, 200, { post: fullView(back) });
        return true;
      }
    }
  } catch (error) {
    console.error('[admin-blog] failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Something went wrong. Try again.' });
    return true;
  }
}


const VIDEO_ID = /^\/admin\/blog\/videos\/([0-9a-f-]{36})\/(pieces\/(\d{1,3})|done|cancel)$/;

/** The video upload: start, its pieces, done (or cancel). Every refusal says what to do. */
async function videoRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  store: BlogVideoStore | null,
  byName: string,
  body: () => Promise<Record<string, unknown>>,
): Promise<void> {
  if (!store) { sendJson(res, 503, { error: VIDEO_ERRORS.notSetUp }); return; }

  if (path === '/admin/blog/videos') {
    const b = await body();
    const size = typeof b.sizeBytes === 'number' && Number.isInteger(b.sizeBytes) ? b.sizeBytes : -1;
    const type = typeof b.type === 'string' ? b.type.toLowerCase() : '';
    if (size === 0) { sendJson(res, 400, { error: VIDEO_ERRORS.empty, code: 'EMPTY' }); return; }
    if (size < 0) { sendJson(res, 400, { error: 'The video\'s size is missing. Add it again.', code: 'NO_SIZE' }); return; }
    if (size > BLOG_VIDEO_MAX_BYTES) { sendJson(res, 400, { error: VIDEO_ERRORS.tooBig(size), code: 'TOO_BIG', maxBytes: BLOG_VIDEO_MAX_BYTES }); return; }
    // An unknown type from the browser is still tried: the first piece's bytes decide.
    if (type && !VIDEO_TYPES.has(type)) { sendJson(res, 400, { error: VIDEO_ERRORS.type, code: 'TYPE' }); return; }
    const declared = type === 'video/webm' || type === 'video/quicktime' ? type : 'video/mp4';
    const { key, uploadId } = await store.start(declared);
    const video = await blogClient.addVideo({ fileKey: key, uploadId, contentType: declared, sizeBytes: size, byName });
    sendJson(res, 201, { video: { id: video.id }, pieceBytes: BLOG_VIDEO_PART_BYTES, pieces: pieceCount(size), maxBytes: BLOG_VIDEO_MAX_BYTES });
    return;
  }

  const m = VIDEO_ID.exec(path);
  if (!m) { sendJson(res, 404, { error: 'Not found' }); return; }
  const video = await blogClient.video(m[1]!);
  if (!video || video.status !== 'UPLOADING' || !video.uploadId) {
    // A done sent twice is fine.
    if (video?.status === 'READY' && m[2] === 'done') { sendJson(res, 200, { video: { id: video.id } }); return; }
    sendJson(res, 404, { error: VIDEO_ERRORS.gone, code: 'GONE' });
    return;
  }

  if (m[3]) {
    const n = Number(m[3]);
    const expected = pieceBytes(video.sizeBytes, n);
    if (expected < 0) { sendJson(res, 400, { error: VIDEO_ERRORS.piece, code: 'PIECE' }); return; }
    let bytes: Buffer;
    try {
      bytes = await readRawBody(req, expected);
    } catch {
      sendJson(res, 400, { error: VIDEO_ERRORS.piece, code: 'PIECE' });
      return;
    }
    if (bytes.byteLength !== expected) { sendJson(res, 400, { error: VIDEO_ERRORS.piece, code: 'PIECE' }); return; }
    if (n === 1) {
      const kind = sniffVideo(bytes.subarray(0, 16));
      if (!kind) {
        await store.abort(video.fileKey, video.uploadId);
        await blogClient.dropVideo(video.id);
        sendJson(res, 400, { error: VIDEO_ERRORS.type, code: 'TYPE' });
        return;
      }
      await blogClient.videoType(video.id, kind);
    }
    const etag = await store.piece(video.fileKey, video.uploadId, n, bytes);
    sendJson(res, 200, { n, etag });
    return;
  }

  if (m[2] === 'cancel') {
    await store.abort(video.fileKey, video.uploadId);
    await blogClient.dropVideo(video.id);
    sendJson(res, 200, { ok: true });
    return;
  }

  // done
  const b = await body();
  const raw = Array.isArray(b.pieces) ? b.pieces : [];
  const pieces = raw
    .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {}))
    .map((x) => ({ n: Number(x.n), etag: typeof x.etag === 'string' ? x.etag : '' }))
    .filter((x) => Number.isInteger(x.n) && x.etag);
  const count = pieceCount(video.sizeBytes);
  const all = new Set(pieces.map((x) => x.n));
  if (all.size !== count || [...all].some((n) => n < 1 || n > count)) { sendJson(res, 400, { error: VIDEO_ERRORS.piece, code: 'PIECE' }); return; }
  let size: number;
  try {
    size = await store.finish(video.fileKey, video.uploadId, pieces);
  } catch {
    await store.abort(video.fileKey, video.uploadId);
    await blogClient.dropVideo(video.id);
    sendJson(res, 400, { error: VIDEO_ERRORS.piece, code: 'PIECE' });
    return;
  }
  if (size !== video.sizeBytes || size > BLOG_VIDEO_MAX_BYTES) {
    await store.remove(video.fileKey);
    await blogClient.dropVideo(video.id);
    sendJson(res, 400, { error: size > BLOG_VIDEO_MAX_BYTES ? VIDEO_ERRORS.tooBig(size) : VIDEO_ERRORS.piece, code: size > BLOG_VIDEO_MAX_BYTES ? 'TOO_BIG' : 'PIECE' });
    return;
  }
  await blogClient.videoReady(video.id, size);
  sendJson(res, 200, { video: { id: video.id } });
}
