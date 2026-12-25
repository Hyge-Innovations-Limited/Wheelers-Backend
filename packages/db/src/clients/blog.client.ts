import type { BlogPost, Prisma } from '@prisma/client';
import { prisma } from '../prisma';

/**
 * The blog (Timi, 30 Nov 2026). A post's row is its draft; readers see its live version (a whole copy), and only once
 * publishedAt has come. Nothing here runs on a timer: a scheduled post is simply not due yet.
 */

export interface BlogDraft {
  title: string; slug: string; summary: string; category: string; coverId: string | null; coverAlt: string; body: Prisma.InputJsonValue;
}
export type BlogListName = 'all' | 'drafts' | 'scheduled' | 'live';

/** Drafts kept along the way, the newest of each post. Published copies are kept for good. */
const KEPT_DRAFTS = 30;
const EDITING_MS = 60_000;

const copyOf = (p: BlogPost, published: boolean, byName: string): Prisma.BlogVersionUncheckedCreateInput => ({
  postId: p.id, published, title: p.title, slug: p.slug, summary: p.summary, category: p.category, coverId: p.coverId, coverAlt: p.coverAlt,
  body: p.body as Prisma.InputJsonValue, byName: byName.slice(0, 120),
});

async function keepDraft(tx: Prisma.TransactionClient, p: BlogPost): Promise<void> {
  await tx.blogVersion.create({ data: copyOf(p, false, p.updatedByName) });
  const old = await tx.blogVersion.findMany({ where: { postId: p.id, published: false }, orderBy: { createdAt: 'desc' }, skip: KEPT_DRAFTS, select: { id: true } });
  if (old.length) await tx.blogVersion.deleteMany({ where: { id: { in: old.map((v) => v.id) } } });
}

const where = (list: BlogListName, now: Date): Prisma.BlogPostWhereInput => ({
  deletedAt: null,
  ...(list === 'drafts' ? { liveVersionId: null } : list === 'scheduled' ? { liveVersionId: { not: null }, publishedAt: { gt: now } } : list === 'live' ? { liveVersionId: { not: null }, publishedAt: { lte: now } } : {}),
});
/** What readers may see now. */
const due = (now: Date): Prisma.BlogPostWhereInput => where('live', now);

const LIST_SELECT = {
  id: true, title: true, slug: true, category: true, coverId: true, draftNumber: true, updatedByName: true, liveVersionId: true, liveSlug: true, liveDraftNumber: true,
  publishedAt: true, editingById: true, editingByName: true, editingAt: true, createdByName: true, createdAt: true, updatedAt: true,
} satisfies Prisma.BlogPostSelect;

const CARD_SELECT = { id: true, title: true, slug: true, summary: true, category: true, coverId: true, coverAlt: true } as const;

async function cards(posts: Array<{ liveVersionId: string | null; liveSlug: string | null; publishedAt: Date | null }>) {
  const versions = await prisma.blogVersion.findMany({ where: { id: { in: posts.map((p) => p.liveVersionId!) } }, select: CARD_SELECT });
  const byId = new Map(versions.map((v) => [v.id, v]));
  return posts.flatMap((p) => { const v = byId.get(p.liveVersionId!); return v ? [{ ...v, slug: p.liveSlug!, publishedAt: p.publishedAt! }] : []; });
}

export const blogClient = {
  list: (list: BlogListName, q: string, take: number, now = new Date()) =>
    prisma.blogPost.findMany({
      where: { ...where(list, now), ...(q ? { OR: [{ title: { contains: q, mode: 'insensitive' as const } }, { slug: { contains: q.toLowerCase() } }] } : {}) },
      orderBy: { updatedAt: 'desc' }, take, select: LIST_SELECT,
    }),

  counts: async (now = new Date()) => {
    const [all, drafts, scheduled, live] = await Promise.all((['all', 'drafts', 'scheduled', 'live'] as const).map((l) => prisma.blogPost.count({ where: where(l, now) })));
    return { all: all!, drafts: drafts!, scheduled: scheduled!, live: live! };
  },

  find: (id: string) => prisma.blogPost.findFirst({ where: { id, deletedAt: null } }),

  create: (by: { id: string | null; name: string }, body: Prisma.InputJsonValue) =>
    prisma.blogPost.create({ data: { body, createdByName: by.name.slice(0, 120), updatedByName: by.name.slice(0, 120), updatedById: by.id } }),

  /** True when another post has (or had, live) this link name. */
  slugTaken: async (slug: string, exceptId: string): Promise<boolean> => {
    const [used, drafted] = await Promise.all([
      prisma.blogSlug.findFirst({ where: { slug, postId: { not: exceptId } }, select: { slug: true } }),
      prisma.blogPost.findFirst({ where: { slug, id: { not: exceptId }, deletedAt: null }, select: { id: true } }),
    ]);
    return Boolean(used || drafted);
  },

  /**
   * Saves the draft over `base`; null when someone saved since. Another person's draft (or one ten minutes old) is
   * kept as a version first, so nobody's words are ever lost.
   */
  save: (id: string, base: number, draft: BlogDraft, by: { id: string | null; name: string }) =>
    prisma.$transaction(async (tx) => {
      const before = await tx.blogPost.findFirst({ where: { id, deletedAt: null } });
      if (!before || before.draftNumber !== base) return null;
      const last = await tx.blogVersion.findFirst({ where: { postId: id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      const now = new Date();
      if (before.updatedById !== by.id || now.getTime() - (last?.createdAt ?? before.createdAt).getTime() > 10 * 60_000) await keepDraft(tx, before);
      const done = await tx.blogPost.updateMany({ where: { id, draftNumber: base, deletedAt: null }, data: { ...draft, draftNumber: base + 1, updatedById: by.id, updatedByName: by.name.slice(0, 120) } });
      if (done.count === 0) throw new Error('blog: saved by someone else');   // rolls back the kept draft
      return tx.blogPost.findUnique({ where: { id } });
    }).catch((error: Error) => { if (error.message === 'blog: saved by someone else') return null; throw error; }),

  /** Readers see this draft from `at` on. 'stale': someone saved since; 'slug': the link name is another post's. */
  publish: (id: string, base: number, at: Date, byName: string, summary: string): Promise<BlogPost | 'stale' | 'slug'> =>
    prisma.$transaction(async (tx) => {
      const post = await tx.blogPost.findFirst({ where: { id, deletedAt: null } });
      if (!post || post.draftNumber !== base) return 'stale' as const;
      const owner = await tx.blogSlug.upsert({ where: { slug: post.slug }, create: { slug: post.slug, postId: id }, update: {} });
      if (owner.postId !== id) return 'slug' as const;
      const version = await tx.blogVersion.create({ data: { ...copyOf(post, true, byName), summary } });
      const done = await tx.blogPost.updateMany({ where: { id, draftNumber: base, deletedAt: null }, data: { liveVersionId: version.id, liveSlug: post.slug, liveDraftNumber: base, publishedAt: at } });
      if (done.count === 0) throw new Error('blog: saved by someone else');
      return (await tx.blogPost.findUnique({ where: { id } }))!;
    }).catch((error: Error & { code?: string }) => {
      if (error.message === 'blog: saved by someone else') return 'stale' as const;
      if (error.code === 'P2002') return 'slug' as const;
      throw error;
    }),

  unpublish: (id: string) =>
    prisma.blogPost.updateMany({ where: { id, deletedAt: null, liveVersionId: { not: null } }, data: { liveVersionId: null, liveSlug: null, liveDraftNumber: null } }),

  /** Only one that is not live or scheduled. */
  remove: (id: string) =>
    prisma.$transaction(async (tx) => {
      const done = await tx.blogPost.updateMany({ where: { id, deletedAt: null, liveVersionId: null }, data: { deletedAt: new Date() } });
      // Its link names are free again.
      if (done.count > 0) await tx.blogSlug.deleteMany({ where: { postId: id } });
      return done;
    }),

  versions: (postId: string) =>
    prisma.blogVersion.findMany({ where: { postId }, orderBy: { createdAt: 'desc' }, take: 100, select: { id: true, published: true, title: true, byName: true, createdAt: true } }),

  version: (postId: string, id: string) => prisma.blogVersion.findFirst({ where: { id, postId } }),

  /** Back to an earlier version, as a draft: what was there is kept; what readers see does not change. */
  restore: (postId: string, versionId: string, base: number, by: { id: string | null; name: string }) =>
    prisma.$transaction(async (tx) => {
      const [post, v] = await Promise.all([tx.blogPost.findFirst({ where: { id: postId, deletedAt: null } }), tx.blogVersion.findFirst({ where: { id: versionId, postId } })]);
      if (!post || !v || post.draftNumber !== base) return null;
      await keepDraft(tx, post);
      const done = await tx.blogPost.updateMany({
        where: { id: postId, draftNumber: base },
        data: { title: v.title, slug: v.slug, summary: v.summary, category: v.category, coverId: v.coverId, coverAlt: v.coverAlt, body: v.body as Prisma.InputJsonValue, draftNumber: base + 1, updatedById: by.id, updatedByName: by.name.slice(0, 120) },
      });
      if (done.count === 0) throw new Error('blog: saved by someone else');
      return tx.blogPost.findUnique({ where: { id: postId } });
    }).catch((error: Error) => { if (error.message === 'blog: saved by someone else') return null; throw error; }),

  /** This admin has it open; who else does (in the last minute), or null. */
  editing: async (id: string, by: { id: string | null; name: string }, now = new Date()): Promise<{ other: string | null; draftNumber: number } | null> => {
    const post = await prisma.blogPost.findFirst({ where: { id, deletedAt: null }, select: { editingById: true, editingByName: true, editingAt: true, draftNumber: true } });
    if (!post) return null;
    const me = by.id ?? 'api-key';
    const other = post.editingById && post.editingById !== me && post.editingAt && now.getTime() - post.editingAt.getTime() < EDITING_MS ? post.editingByName : null;
    // The first to open it stays the one named until they leave.
    if (!other) await prisma.blogPost.updateMany({ where: { id }, data: { editingById: me, editingByName: by.name.slice(0, 120), editingAt: now } });
    return { other, draftNumber: post.draftNumber };
  },

  addImage: (data: { fileKey: string; width: number; height: number; byName: string }) => prisma.blogImage.create({ data: { ...data, byName: data.byName.slice(0, 120) } }),
  image: (id: string) => prisma.blogImage.findUnique({ where: { id } }),
  images: (ids: string[]) => prisma.blogImage.findMany({ where: { id: { in: ids } }, select: { id: true, width: true, height: true } }),

  addVideo: (data: { fileKey: string; uploadId: string; contentType: string; sizeBytes: number; byName: string }) =>
    prisma.blogVideo.create({ data: { ...data, byName: data.byName.slice(0, 120) } }),
  video: (id: string) => prisma.blogVideo.findUnique({ where: { id } }),
  /** Whole: only while still being sent, so a second "done" changes nothing. */
  videoReady: (id: string, sizeBytes: number) =>
    prisma.blogVideo.updateMany({ where: { id, status: 'UPLOADING' }, data: { status: 'READY', uploadId: null, sizeBytes, readyAt: new Date() } }),
  /** What its first bytes say it is (not what the browser said). */
  videoType: (id: string, contentType: string) => prisma.blogVideo.updateMany({ where: { id, status: 'UPLOADING' }, data: { contentType } }),
  dropVideo: (id: string) => prisma.blogVideo.deleteMany({ where: { id, status: 'UPLOADING' } }),
  readyVideos: (ids: string[]) => prisma.blogVideo.findMany({ where: { id: { in: ids }, status: 'READY' }, select: { id: true } }),

  /* ── readers ── */

  livePage: async (category: string | null, page: number, size: number, now = new Date()) => {
    const w: Prisma.BlogPostWhereInput = { ...due(now) };
    // The category readers see is the live version's, not the draft's.
    if (category) {
      const inCategory = await prisma.blogVersion.findMany({ where: { category, published: true, post: { is: due(now) } }, select: { id: true } });
      w.liveVersionId = { in: inCategory.map((v) => v.id) };
    }
    const [total, posts] = await Promise.all([
      prisma.blogPost.count({ where: w }),
      prisma.blogPost.findMany({ where: w, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * size, take: size, select: { liveVersionId: true, liveSlug: true, publishedAt: true } }),
    ]);
    return { total, posts: await cards(posts) };
  },

  /** The live post under this link name; `movedTo` when it has a new one; null when there is none. */
  liveBySlug: async (slug: string, now = new Date()) => {
    const named = await prisma.blogSlug.findUnique({ where: { slug }, select: { postId: true } });
    if (!named) return null;
    const post = await prisma.blogPost.findFirst({ where: { id: named.postId, ...due(now) } });
    if (!post?.liveVersionId) return null;
    if (post.liveSlug !== slug) return { movedTo: post.liveSlug! };
    const version = await prisma.blogVersion.findUnique({ where: { id: post.liveVersionId } });
    return version ? { post, version } : null;
  },

  /** Others to read next: the same category first, then the newest. */
  related: async (postId: string, category: string, take: number, now = new Date()) => {
    const posts = await prisma.blogPost.findMany({ where: { ...due(now), id: { not: postId } }, orderBy: { publishedAt: 'desc' }, take: 40, select: { liveVersionId: true, liveSlug: true, publishedAt: true } });
    const all = await cards(posts);
    return [...all.filter((c) => c.category === category), ...all.filter((c) => c.category !== category)].slice(0, take);
  },

  liveSlugs: (now = new Date()) =>
    prisma.blogPost.findMany({ where: due(now), orderBy: { publishedAt: 'desc' }, take: 5000, select: { liveSlug: true, publishedAt: true, liveVersionId: true } }),
};
