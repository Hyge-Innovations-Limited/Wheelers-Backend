import type { IncomingMessage, ServerResponse } from 'http';
import { blogClient } from '@wheleers/db';
import { BLOG_CATEGORIES, bodyWords, type BlogNode } from '../blog/blog-body';
import type { BlogImageStore } from '../blog/blog-images';
import type { BlogVideoStore } from '../blog/blog-videos';
import { sendJson } from './utils';

/**
 * The blog, for readers (the website reads it; no sign-in). Only what is live and due, never a draft:
 *   GET /blog/posts?category&page        { posts, total, page, pages, categories }
 *   GET /blog/posts/:slug                { post, related } | { movedTo }   404 { code: "POST_NOT_FOUND" }
 *   GET /blog/slugs                      for the sitemap
 *   GET /blog/images/:id                 302 to the photo
 *   GET /blog/videos/:id                 302 to the video (only once sent whole)
 */
export interface BlogDeps { images: BlogImageStore | null; videos?: BlogVideoStore | null }

export const BLOG_PAGE_SIZE = 12;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const readingMinutes = (body: BlogNode): number => Math.max(1, Math.round(bodyWords(body).split(/\s+/).filter(Boolean).length / 220));
const card = (c: { title: string; slug: string; summary: string; category: string; coverId: string | null; coverAlt: string; publishedAt: Date }) => ({
  title: c.title, slug: c.slug, summary: c.summary, category: c.category, coverId: c.coverId, coverAlt: c.coverAlt, publishedAt: c.publishedAt.toISOString(),
});

export async function handleBlogRoute(req: IncomingMessage, res: ServerResponse, deps: BlogDeps, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (path !== '/blog/posts' && path !== '/blog/slugs' && !path.startsWith('/blog/posts/') && !path.startsWith('/blog/images/') && !path.startsWith('/blog/videos/')) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'Method not allowed' }); return true; }
  try {
    if (path === '/blog/posts') {
      const asked = url.searchParams.get('category');
      const category = asked && BLOG_CATEGORIES.some((c) => c.key === asked) ? asked : null;
      const page = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1)));
      const { total, posts } = await blogClient.livePage(category, page, BLOG_PAGE_SIZE);
      sendJson(res, 200, { posts: posts.map(card), total, page, pages: Math.max(1, Math.ceil(total / BLOG_PAGE_SIZE)), categories: BLOG_CATEGORIES });
      return true;
    }
    if (path === '/blog/slugs') {
      sendJson(res, 200, { slugs: (await blogClient.liveSlugs()).map((p) => ({ slug: p.liveSlug, publishedAt: p.publishedAt!.toISOString() })) });
      return true;
    }
    const image = /^\/blog\/images\/([0-9a-f-]{36})(?:\.jpg)?$/i.exec(path);
    if (image) {
      const row = deps.images ? await blogClient.image(image[1]!.toLowerCase()) : null;
      if (!row) { sendJson(res, 404, { error: 'Not found' }); return true; }
      res.statusCode = 302;
      res.setHeader('location', await deps.images!.link(row.fileKey));
      res.setHeader('cache-control', 'no-store');
      res.end();
      return true;
    }
    const video = /^\/blog\/videos\/([0-9a-f-]{36})$/i.exec(path);
    if (video) {
      const row = deps.videos ? await blogClient.video(video[1]!.toLowerCase()) : null;
      if (!row || row.status !== 'READY') { sendJson(res, 404, { error: 'Not found' }); return true; }
      res.statusCode = 302;
      res.setHeader('location', await deps.videos!.link(row.fileKey, row.contentType));
      res.setHeader('cache-control', 'no-store');
      res.end();
      return true;
    }
    const slug = path.slice('/blog/posts/'.length);
    const found = path.startsWith('/blog/posts/') && slug.length <= 80 && SLUG.test(slug) ? await blogClient.liveBySlug(slug) : null;
    if (!found) { sendJson(res, 404, { error: 'Not found', code: 'POST_NOT_FOUND' }); return true; }
    if ('movedTo' in found) { sendJson(res, 200, { movedTo: found.movedTo }); return true; }
    const { post, version } = found;
    const body = version.body as unknown as BlogNode;
    const related = await blogClient.related(post.id, version.category, 3);
    sendJson(res, 200, {
      post: { ...card({ ...version, slug: post.liveSlug!, publishedAt: post.publishedAt! }), body, updatedAt: version.createdAt.toISOString(), minutes: readingMinutes(body) },
      related: related.map(card),
    });
  } catch (error) {
    console.error('[blog] read failed', { path, error: error instanceof Error ? error.message : String(error) });
    sendJson(res, 500, { error: 'Something went wrong. Try again.' });
  }
  return true;
}

