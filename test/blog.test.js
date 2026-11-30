// The blog (Timi, 30 Nov 2026): only owners and admins let in may write; readers see only what is published and due, and
// a live post changes only on Update; an older screen never saves over a newer one; old link names lead to the new one;
// nothing pasted reaches a reader but the allowed blocks.
//   node scripts/run-with-env.cjs node --test --test-force-exit test/blog.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const Jimp = require('jimp');
const { prisma } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleBlogRoute } = require('../apps/api-gateway/dist/http/blog.route.js');
const { handleAdminBlogRoute } = require('../apps/api-gateway/dist/http/admin-blog.route.js');
const { handleAdminTeamRoute } = require('../apps/api-gateway/dist/http/admin-team.route.js');
const B = require('../apps/api-gateway/dist/blog/blog-body.js');

const SECRET = 'test-secret-for-the-blog-routes-30-nov';
const files = new Map();
const images = { put: async (bytes) => { const key = `blog/${randomUUID()}.jpg`; files.set(key, bytes); return key; }, link: async (key) => `https://files.test/${key}` };
const made = { admins: [], posts: [], images: [] };
let server; let base;

async function admin(role, extra = {}) {
  const row = await prisma.adminUser.create({ data: { username: `blog-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: extra.name ?? 'Ada', role, ...extra } });
  made.admins.push(row.id);
  return { id: row.id, name: row.name, token: local.createLocalAccessToken(row.id, SECRET, 3600) };
}
const call = async (who, method, path, body) => {
  const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, location: res.headers.get('location'), body: t ? JSON.parse(t) : null };
};
const doc = (...words) => ({ type: 'doc', content: words.map((w) => ({ type: 'paragraph', content: [{ type: 'text', text: w }] })) });
const word = () => `t${randomUUID().slice(0, 8)}`;
async function draft(who, over = {}) {
  const { body } = await call(who, 'POST', '/admin/blog');
  made.posts.push(body.post.id);
  const title = over.title ?? `Riding in Lagos ${word()}`;
  const saved = await call(who, 'POST', `/admin/blog/${body.post.id}/save`, { base: 1, title, slug: '', summary: 'Short.', category: 'riders', body: doc('First words'), ...over });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body.post;
}
const publish = (who, p, at) => call(who, 'POST', `/admin/blog/${p.id}/publish`, { base: p.draftNumber, ...(at ? { at } : {}) });
const read = (slug) => call(null, 'GET', `/blog/posts/${slug}`);
let owner; let writer; let staff; let support;

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    void (async () => {
      if (await handleBlogRoute(req, res, { images }, url)) return;
      if (await handleAdminBlogRoute(req, res, { adminApiKey: 'unused-key', jwtSecret: SECRET, images }, url)) return;
      if (await handleAdminTeamRoute(req, res, { adminApiKey: 'unused-key', jwtSecret: SECRET }, url)) return;
      res.statusCode = 404; res.end('{}');
    })();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await admin('OWNER', { name: 'Timi' });
  writer = await admin('STAFF', { name: 'Ajuwono', canBlog: true });
  staff = await admin('STAFF');
  support = await admin('SUPPORT', { canBlog: true });
});
test.after(async () => {
  await prisma.blogPost.deleteMany({ where: { id: { in: made.posts } } });
  await prisma.blogImage.deleteMany({ where: { id: { in: made.images } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  server.close();
  await prisma.$disconnect();
});

test('who may write: owners and those let in; nobody else, on every door', async () => {
  const p = await draft(owner);
  for (const [method, path] of [['GET', '/admin/blog'], ['POST', '/admin/blog'], ['GET', `/admin/blog/${p.id}`], ['POST', `/admin/blog/${p.id}/save`], ['POST', `/admin/blog/${p.id}/publish`], ['POST', `/admin/blog/${p.id}/unpublish`], ['POST', `/admin/blog/${p.id}/delete`], ['GET', `/admin/blog/${p.id}/versions`], ['POST', `/admin/blog/${p.id}/restore`], ['POST', `/admin/blog/${p.id}/editing`], ['POST', '/admin/blog/images'], ['GET', '/admin/blog/allowed']]) {
    assert.equal((await call(null, method, path, method === 'POST' ? {} : undefined)).status, 401, `signed out ${path}`);
    assert.equal((await call(staff, method, path, method === 'POST' ? {} : undefined)).status, 404, `staff ${path}`);
    assert.ok([401, 404].includes((await call(support, method, path, method === 'POST' ? {} : undefined)).status), `support ${path}`);
  }
  assert.equal((await call(writer, 'GET', '/admin/blog/allowed')).body.allowed, true);
});

test('the switch: an owner lets an admin in and out, and it works at once; nobody else can flip it', async () => {
  const x = await admin('STAFF');
  assert.equal((await call(x, 'GET', '/admin/me')).body.canBlog, false);
  for (const who of [writer, staff, x]) assert.equal((await call(who, 'POST', `/admin/blog/access/${x.id}`, { allowed: true })).status, 404);
  assert.equal((await call(x, 'GET', '/admin/blog')).status, 404);
  assert.equal((await call(owner, 'POST', `/admin/blog/access/${x.id}`, { allowed: true })).body.canBlog, true);
  assert.equal((await call(x, 'GET', '/admin/blog')).status, 200);
  assert.equal((await call(x, 'GET', '/admin/me')).body.canBlog, true);
  assert.equal((await call(owner, 'GET', '/admin/team')).body.admins.find((a) => a.id === x.id).canBlog, true);
  await call(owner, 'POST', `/admin/blog/access/${x.id}`, { allowed: false });
  assert.equal((await call(x, 'GET', '/admin/blog')).status, 404);
});

test('a draft never reaches a reader; either writer publishes alone; it is by nobody but Wheelers', async () => {
  const p = await draft(writer);
  assert.equal((await read(p.slug)).body.code, 'POST_NOT_FOUND');
  assert.ok(!JSON.stringify((await call(null, 'GET', '/blog/posts')).body).includes(p.slug));
  assert.ok(!JSON.stringify((await call(null, 'GET', '/blog/slugs')).body).includes(p.slug));
  const done = await publish(writer, p);
  assert.deepEqual([done.status, done.body.post.status, done.body.post.changed], [200, 'live', false]);
  const out = await read(p.slug);
  assert.equal(out.body.post.title, p.title);
  assert.doesNotMatch(JSON.stringify(out.body), /Ajuwono|Timi|Ada|byName/, 'no writer named to readers');
  assert.ok((await call(null, 'GET', '/blog/posts?category=riders')).body.posts.some((x) => x.slug === p.slug));
  assert.ok(!(await call(null, 'GET', '/blog/posts?category=drivers')).body.posts.some((x) => x.slug === p.slug));
});

test('writing in a live post: readers keep the old words (and category) until Update; the date stays', async () => {
  const p = (await publish(owner, await draft(owner))).body.post;
  const next = (await call(owner, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: p.draftNumber, title: 'Changed title', category: 'drivers', body: doc('New words') })).body.post;
  assert.deepEqual([next.status, next.changed], ['live', true]);
  const before = (await read(p.slug)).body.post;
  assert.equal(before.title, p.title);
  assert.match(JSON.stringify(before.body), /First words/);
  assert.ok((await call(null, 'GET', '/blog/posts?category=riders')).body.posts.some((x) => x.slug === p.slug));
  const after = (await publish(owner, next)).body.post;
  assert.equal(after.publishedAt, p.publishedAt);
  assert.match(JSON.stringify((await read(p.slug)).body.post.body), /New words/);
  assert.ok(!(await call(null, 'GET', '/blog/posts?category=riders')).body.posts.some((x) => x.slug === p.slug));
});

test('two writers on one post: the older screen is refused, told who saved, and nothing is lost', async () => {
  const p = await draft(owner);
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/editing`)).body.other, null);
  assert.equal((await call(writer, 'POST', `/admin/blog/${p.id}/editing`)).body.other, 'Timi');
  const theirs = await call(writer, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: p.draftNumber, body: doc('Ajuwono wrote this') });
  assert.equal(theirs.status, 200);
  const mine = await call(owner, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: p.draftNumber, body: doc('Timi wrote this') });
  assert.deepEqual([mine.status, mine.body.code, mine.body.by], [409, 'STALE', 'Ajuwono']);
  // Keep mine, on purpose: theirs is kept as a version.
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: mine.body.draftNumber, body: doc('Timi wrote this') })).status, 200);
  const list = (await call(owner, 'GET', `/admin/blog/${p.id}/versions`)).body.versions;
  const kept = await Promise.all(list.map((v) => call(owner, 'GET', `/admin/blog/${p.id}/versions/${v.id}`)));
  assert.ok(kept.some((v) => JSON.stringify(v.body.version.body).includes('Ajuwono wrote this')));
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/publish`, { base: p.draftNumber })).status, 409, 'nor publish an older screen');
  const race = await Promise.all([1, 2, 3, 4].map((n) => call(owner, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: p.draftNumber + 2, body: doc(`race ${n}`) })));
  assert.equal(race.filter((r) => r.status === 200).length, 1, 'four at once: one wins');
});

test('schedule: not seen before its time, seen after with no timer; a past time is refused; publish now', async () => {
  const p = await draft(owner);
  for (const at of ['2020-01-01T00:00:00Z', 'soon', new Date(Date.now() + 500 * 86_400_000).toISOString()]) assert.equal((await publish(owner, p, at)).status, 400, at);
  const s = (await publish(owner, p, new Date(Date.now() + 3600_000).toISOString())).body.post;
  assert.equal(s.status, 'scheduled');
  assert.equal((await read(p.slug)).status, 404);
  assert.ok((await call(owner, 'GET', '/admin/blog?status=scheduled')).body.posts.some((x) => x.id === p.id));
  await prisma.blogPost.update({ where: { id: p.id }, data: { publishedAt: new Date(Date.now() - 1000) } });
  assert.equal((await read(p.slug)).status, 200);
  const q = (await publish(owner, await draft(owner), new Date(Date.now() + 3600_000).toISOString())).body.post;
  const now = (await publish(owner, q)).body.post;
  assert.equal(now.status, 'live');
  assert.ok(Date.parse(now.publishedAt) <= Date.now());
});

test('unpublish takes it down at once, delete only after; its link name is free again', async () => {
  const p = (await publish(owner, await draft(owner))).body.post;
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/delete`)).status, 409);
  assert.equal((await call(writer, 'POST', `/admin/blog/${p.id}/unpublish`)).body.post.status, 'draft');
  assert.equal((await read(p.slug)).status, 404);
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/unpublish`)).status, 409);
  assert.equal((await call(owner, 'POST', `/admin/blog/${p.id}/delete`)).body.deleted, true);
  assert.equal((await call(owner, 'GET', `/admin/blog/${p.id}`)).status, 404);
  assert.equal((await publish(owner, await draft(owner, { title: p.title }))).status, 200);
});

test('link names: made from the title, never two the same, an old one leads to the new one', async () => {
  const a = (await publish(owner, await draft(owner, { title: `Why we ride, at night! ${word()}` }))).body.post;
  assert.match(a.slug, /^why-we-ride-at-night-t[0-9a-f]{8}$/);
  const b = await call(owner, 'POST', `/admin/blog/${(await draft(owner)).id}/save`, { base: 2, title: 'Other', slug: a.slug, category: 'news', body: doc('x') });
  assert.equal(b.body.slugTaken, true);
  const refused = await publish(owner, b.body.post);
  assert.deepEqual([refused.status, refused.body.code], [409, 'SLUG']);
  const moved = (await call(owner, 'POST', `/admin/blog/${a.id}/save`, { ...a, base: a.draftNumber, slug: `${a.slug}-2` })).body.post;
  assert.equal((await read(a.slug)).status, 200, 'the live link stays until Update');
  await publish(owner, moved);
  assert.equal((await read(a.slug)).body.movedTo, `${a.slug}-2`);
  assert.equal((await read(`${a.slug}-2`)).body.post.slug, `${a.slug}-2`);
  const reserved = await draft(owner, { title: `x ${word()}`, slug: 'category' });
  assert.equal((await publish(owner, reserved)).status, 400);
  for (const bad of ['../admin', 'A-B', 'a--b', '%2e%2e', 'x'.repeat(90)]) assert.equal((await read(bad)).status, 404, bad);
});

test('versions: back to an earlier one as a draft, readers unchanged until Update', async () => {
  let p = (await publish(owner, await draft(owner))).body.post;
  p = (await call(owner, 'POST', `/admin/blog/${p.id}/save`, { ...p, base: p.draftNumber, body: doc('Second') })).body.post;
  p = (await publish(owner, p)).body.post;
  const list = (await call(owner, 'GET', `/admin/blog/${p.id}/versions`)).body.versions;
  const first = list.filter((v) => v.published).at(-1);
  assert.equal(list.filter((v) => v.live).length, 1);
  const back = (await call(writer, 'POST', `/admin/blog/${p.id}/restore`, { base: p.draftNumber, versionId: first.id })).body.post;
  assert.match(JSON.stringify(back.body), /First words/);
  assert.match(JSON.stringify((await read(p.slug)).body.post.body), /Second/);
  assert.equal((await call(writer, 'POST', `/admin/blog/${p.id}/restore`, { base: p.draftNumber, versionId: first.id })).status, 409);
  const other = await draft(owner);
  assert.equal((await call(owner, 'POST', `/admin/blog/${other.id}/restore`, { base: other.draftNumber, versionId: first.id })).status, 409, 'not another post\'s version');
});

test('only the allowed blocks reach a reader', async () => {
  const evil = { type: 'doc', content: [
    { type: 'html', content: [{ type: 'text', text: '<script>alert(1)</script>' }] },
    { type: 'paragraph', attrs: { onclick: 'x', style: 'y' }, content: [
      { type: 'text', text: '<b>plain</b>', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)', onmouseover: 'x' } }, { type: 'bold' }, { type: 'textStyle', attrs: { color: 'red' } }] },
      { type: 'text', text: 'go', marks: [{ type: 'link', attrs: { href: 'https://wheelersng.com/x?y=1' } }] },
    ] },
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Big' }] },
    { type: 'youtube', attrs: { videoId: '"><script>', src: 'https://evil.test' } },
    { type: 'youtube', attrs: { videoId: 'dQw4w9WgXcQ', src: 'https://evil.test' } },
    { type: 'image', attrs: { id: 'x', src: 'https://evil.test/a.svg' } },
    { type: 'rideButton', attrs: { label: 'Ride', href: 'https://evil.test' } },
  ] };
  const p = (await publish(owner, await draft(owner, { body: evil }))).body.post;
  const out = JSON.stringify((await read(p.slug)).body.post.body);
  assert.doesNotMatch(out, /javascript:|evil|onclick|onmouseover|style|color|alert/);
  assert.match(out, /"<b>plain<\/b>"/, 'typed as words: drawn as words');
  assert.match(out, /"level":2/);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' data:text/html,x', '//evil.test', '/\\evil.test', 'vbscript:x', 'https://a b', 'ftp://x', 'x']) assert.equal(B.safeHref(bad), null, bad);
  for (const ok of ['https://a.ng/x', 'http://a.ng/', '/blog/x', '#part', 'mailto:a@b.ng', 'tel:+2348000']) assert.ok(B.safeHref(ok), ok);
  const deep = (n) => (n === 0 ? { type: 'paragraph', content: [{ type: 'text', text: 'x' }] } : { type: 'blockquote', content: [deep(n - 1)] });
  B.cleanBody({ type: 'doc', content: [deep(500)] });
  assert.ok(JSON.stringify(B.cleanBody({ type: 'doc', content: Array.from({ length: 9000 }, () => ({ type: 'paragraph' })) })).length < 200_000);
  for (const junk of [null, 'x', [], { type: 'doc' }, { content: [] }]) assert.deepEqual(B.cleanBody(junk), B.EMPTY_BODY);
});

test('publishing needs a title and words; a summary is made when there is none', async () => {
  assert.equal((await publish(owner, await draft(owner, { title: '', slug: `s-${word()}` }))).status, 400);
  assert.equal((await publish(owner, await draft(owner, { body: doc('  ') }))).status, 400);
  const p = (await publish(owner, await draft(owner, { summary: '', body: doc('Lagos traffic '.repeat(40)) }))).body.post;
  const s = (await read(p.slug)).body.post.summary;
  assert.ok(s.length <= 156 && s.endsWith('…') && s.startsWith('Lagos traffic'));
});

test('photos: made smaller, a public link that never changes; only a photo we hold can be a cover', async () => {
  const big = await new Jimp(2000, 1000, 0xff7700ff).quality(90).getBufferAsync(Jimp.MIME_JPEG);
  const up = await call(writer, 'POST', '/admin/blog/images', { image: big.toString('base64') });
  assert.equal(up.status, 201);
  made.images.push(up.body.image.id);
  assert.deepEqual([up.body.image.width, up.body.image.height], [1280, 640]);
  const shown = await call(null, 'GET', `/blog/images/${up.body.image.id}.jpg`);
  assert.equal(shown.status, 302);
  assert.match(shown.location, /^https:\/\/files\.test\/blog\//);
  assert.equal((await call(null, 'GET', `/blog/images/${randomUUID()}`)).status, 404);
  assert.equal((await call(writer, 'POST', '/admin/blog/images', { image: Buffer.from('<svg onload=alert(1)>').toString('base64') })).status, 400);
  assert.equal((await draft(owner, { coverId: up.body.image.id })).coverId, up.body.image.id);
  assert.equal((await draft(owner, { coverId: randomUUID() })).coverId, null);
});

test('readers\' doors only read; pages and related posts', async () => {
  for (const m of ['POST', 'PUT', 'DELETE']) assert.equal((await call(null, m, '/blog/posts', {})).status, 405);
  const a = (await publish(owner, await draft(owner))).body.post;
  const related = (await read(a.slug)).body.related;
  assert.ok(related.length <= 3 && related.every((r) => r.slug !== a.slug));
  assert.equal((await call(null, 'GET', '/blog/posts?page=-4&category=%27%20OR%201')).status, 200);
});
