/**
 * A blog post's text, as blocks (what the editor sends). Only these are kept, each rebuilt from its known parts, so
 * nothing pasted (HTML, scripts, styles, odd links) ever reaches a reader. The site draws the same list
 * (Wheelers-Frontend components/blog/blog-body.tsx).
 */

export const BLOG_CATEGORIES = [
  { key: 'riders', label: 'Riders' },
  { key: 'drivers', label: 'Drivers' },
  { key: 'news', label: 'News' },
  { key: 'lagos', label: 'Lagos' },
] as const;
export const BLOG_TITLE_MAX = 120;
export const BLOG_SUMMARY_MAX = 200;
export const BLOG_SLUG_MAX = 80;
/** Names the site uses itself under /blog. */
export const BLOG_RESERVED_SLUGS: readonly string[] = ['category', 'page', 'media', 'search', 'rss', 'feed', 'preview', 'images', 'posts'];

export type BlogNode = { type: string; attrs?: Record<string, unknown>; content?: BlogNode[]; text?: string; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> };
export const EMPTY_BODY: BlogNode = { type: 'doc', content: [{ type: 'paragraph' }] };

const MAX_NODES = 5000;
const MAX_DEPTH = 12;
const BLOCKS = new Set(['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'horizontalRule', 'image', 'video', 'youtube', 'rideButton']);
const UUID = /^[0-9a-f-]{36}$/i;
const YOUTUBE = /^[A-Za-z0-9_-]{11}$/;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, max) : '');

/** A link a reader may follow: a web page, an email, a phone number, or a page of this site. Null: none. */
export function safeHref(value: unknown): string | null {
  const href = text(value, 2000).trim();
  if (/[\s<>"'`\\]/.test(href)) return null;
  if (/^\/(?![/\\])/.test(href) || /^#[\w-]+$/.test(href)) return href;
  if (/^(mailto:[^@]+@[^@]+|tel:\+?[0-9()-]+)$/i.test(href)) return href;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function cleanMarks(marks: unknown): BlogNode['marks'] {
  const out: NonNullable<BlogNode['marks']> = [];
  for (const raw of Array.isArray(marks) ? marks : []) {
    const m = rec(raw);
    if ((m.type === 'bold' || m.type === 'italic' || m.type === 'underline' || m.type === 'strike') && !out.some((o) => o.type === m.type)) out.push({ type: m.type });
    if (m.type === 'link' && !out.some((o) => o.type === 'link')) {
      const href = safeHref(rec(m.attrs).href);
      if (href) out.push({ type: 'link', attrs: { href } });
    }
  }
  return out;
}

/** The allowed blocks in `value`, rebuilt. Anything else is dropped (its words too, when they were not in a block). */
export function cleanBody(value: unknown): BlogNode {
  let nodes = 0;
  const inline = (content: unknown): BlogNode[] => {
    const out: BlogNode[] = [];
    for (const raw of Array.isArray(content) ? content : []) {
      if (++nodes > MAX_NODES) break;
      const n = rec(raw);
      if (n.type === 'text') {
        const words = text(n.text, 20_000);
        const marks = cleanMarks(n.marks);
        if (words) out.push({ type: 'text', text: words, ...(marks?.length ? { marks } : {}) });
      } else if (n.type === 'hardBreak') out.push({ type: 'hardBreak' });
    }
    return out;
  };
  const blocks = (content: unknown, depth: number): BlogNode[] => {
    const out: BlogNode[] = [];
    if (depth > MAX_DEPTH) return out;
    for (const raw of Array.isArray(content) ? content : []) {
      if (++nodes > MAX_NODES) break;
      const n = rec(raw);
      const type = String(n.type);
      if (!BLOCKS.has(type)) continue;
      const a = rec(n.attrs);
      if (type === 'paragraph') { const c = inline(n.content); out.push({ type, ...(c.length ? { content: c } : {}) }); }
      else if (type === 'heading') { const c = inline(n.content); if (c.length) out.push({ type, attrs: { level: a.level === 3 ? 3 : 2 }, content: c }); }
      else if (type === 'bulletList' || type === 'orderedList') {
        const items: BlogNode[] = [];
        for (const rawItem of Array.isArray(n.content) ? n.content : []) {
          if (++nodes > MAX_NODES) break;
          if (rec(rawItem).type !== 'listItem') continue;
          const c = blocks(rec(rawItem).content, depth + 1);
          if (c.length) items.push({ type: 'listItem', content: c });
        }
        if (items.length) out.push({ type, content: items });
      } else if (type === 'blockquote') { const c = blocks(n.content, depth + 1); if (c.length) out.push({ type, content: c }); }
      else if (type === 'horizontalRule') out.push({ type });
      else if (type === 'image') {
        const id = text(a.id, 36);
        const size = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 20_000 ? v : null);
        if (UUID.test(id)) out.push({ type, attrs: { id: id.toLowerCase(), alt: text(a.alt, 200).trim(), caption: text(a.caption, 300).trim(), width: size(a.width), height: size(a.height) } });
      } else if (type === 'video') {
        // A video we hold (25 Dec 2026): its id, and a caption.
        const id = text(a.id, 36);
        if (UUID.test(id)) out.push({ type, attrs: { id: id.toLowerCase(), caption: text(a.caption, 300).trim() } });
      } else if (type === 'youtube') {
        const id = text(a.videoId, 11);
        if (YOUTUBE.test(id)) out.push({ type, attrs: { videoId: id } });
      } else if (type === 'rideButton') out.push({ type, attrs: { label: text(a.label, 60).trim() || 'Ride with Wheelers' } });
    }
    return out;
  };
  const doc = rec(value);
  const content = doc.type === 'doc' ? blocks(doc.content, 0) : [];
  return content.length ? { type: 'doc', content } : { type: 'doc', content: [{ type: 'paragraph' }] };
}

/** Every word in it, for the summary and the reading time. */
export function bodyWords(node: BlogNode): string {
  if (node.type === 'text') return node.text ?? '';
  const inner = (node.content ?? []).map(bodyWords).join(node.type === 'doc' || node.type.endsWith('List') || node.type === 'listItem' || node.type === 'blockquote' ? ' ' : '');
  return node.type === 'hardBreak' ? ' ' : inner;
}
export const isEmptyBody = (node: BlogNode): boolean =>
  !bodyWords(node).trim() && !(node.content ?? []).some((n) => n.type === 'image' || n.type === 'video' || n.type === 'youtube');
export const bodyImageIds = (node: BlogNode): string[] => [
  ...(node.type === 'image' ? [String(node.attrs?.id)] : []),
  ...(node.content ?? []).flatMap(bodyImageIds),
];

export const bodyVideoIds = (node: BlogNode): string[] => [
  ...(node.type === 'video' ? [String(node.attrs?.id)] : []),
  ...(node.content ?? []).flatMap(bodyVideoIds),
];
/** The body without the videos not in `keep` (one never sent whole, or not ours). */
export function keepVideos(node: BlogNode, keep: ReadonlySet<string>): BlogNode {
  if (!node.content) return node;
  const content = node.content.filter((n) => n.type !== 'video' || keep.has(String(n.attrs?.id))).map((n) => keepVideos(n, keep));
  return { ...node, content };
}

/** The first words, cut at a word, for a post with no summary. */
export function summaryFrom(body: BlogNode): string {
  const words = bodyWords(body).replace(/\s+/g, ' ').trim();
  if (words.length <= 155) return words;
  return `${words.slice(0, 154).replace(/\s+\S*$/, '').replace(/[,.;:!?-]+$/, '')}…`;
}

/** "Why we ride (at night)!" → "why-we-ride-at-night". */
export function slugFrom(title: string): string {
  return title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, BLOG_SLUG_MAX).replace(/-+$/, '');
}
