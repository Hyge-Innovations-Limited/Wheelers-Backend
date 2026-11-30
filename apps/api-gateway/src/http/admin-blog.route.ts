import type { IncomingMessage, ServerResponse } from 'http';
import { adminClient, blogClient, type BlogDraft, type BlogListName } from '@wheleers/db';
import { clientIp, recordAdminActivity } from '../admin/activity';
import {
  BLOG_CATEGORIES, BLOG_RESERVED_SLUGS, BLOG_SLUG_MAX, BLOG_SUMMARY_MAX, BLOG_TITLE_MAX, EMPTY_BODY, bodyImageIds, cleanBody, isEmptyBody, slugFrom, summaryFrom, type BlogNode,
} from '../blog/blog-body';
import type { BlogImageStore } from '../blog/blog-images';
import { shrinkFeedPhoto } from '../storage/feed-photos';
import { getString, isRecord } from '../utils/object';
import { forgetAdmin, verifyAdminAuth, type AdminAuth } from './admin-auth.route';
import { readingMinutes } from './blog.route';
import { readJsonBody, sendJson } from './utils';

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
 *   GET  /admin/blog/allowed                        may I (the site asks before it refreshes its pages)
 *   POST /admin/blog/access/:adminId { allowed }    owners
 */
export interface AdminBlogDeps { adminApiKey: string; jwtSecret: string; images: BlogImageStore | null; shrink?: typeof shrinkFeedPhoto }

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
        const content = cleanBody(b.body);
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

