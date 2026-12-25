// Blog videos (Timi, 25 Dec 2026): admins add up to 2 videos a post, 100 MB each, sent in 10 MB pieces; every refusal
// says what to do. Only a video sent whole can be in a post or reach a reader.
//   node scripts/run-with-env.cjs node --test --test-concurrency=1 --test-force-exit test/blog-videos.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { prisma } = require('@wheleers/db');
const local = require('../apps/api-gateway/dist/auth/local.js');
const { handleBlogRoute } = require('../apps/api-gateway/dist/http/blog.route.js');
const { handleAdminBlogRoute } = require('../apps/api-gateway/dist/http/admin-blog.route.js');
const V = require('../apps/api-gateway/dist/blog/blog-videos.js');
const B = require('../apps/api-gateway/dist/blog/blog-body.js');

const SECRET = 'test-secret-for-the-blog-videos-25-dec';
const MB = 1024 * 1024;
const uploads = new Map(); // uploadId -> { key, parts: Map<n, Buffer>, type }
const objects = new Map(); // key -> Buffer
const gone = { aborted: [], removed: [] };
const videos = {
  start: async (type) => { const key = `blog/videos/${randomUUID()}`; const uploadId = randomUUID(); uploads.set(uploadId, { key, parts: new Map(), type }); return { key, uploadId }; },
  piece: async (key, uploadId, n, bytes) => { uploads.get(uploadId).parts.set(n, Buffer.from(bytes)); return `"etag-${n}"`; },
  finish: async (key, uploadId, pieces) => {
    const u = uploads.get(uploadId);
    const whole = Buffer.concat([...pieces].sort((a, b) => a.n - b.n).map((x) => u.parts.get(x.n)));
    objects.set(key, whole); uploads.delete(uploadId);
    return whole.byteLength;
  },
  abort: async (key, uploadId) => { gone.aborted.push(key); uploads.delete(uploadId); },
  remove: async (key) => { gone.removed.push(key); objects.delete(key); },
  link: async (key, type) => `https://files.test/${key}?type=${encodeURIComponent(type)}`,
};
const made = { admins: [], posts: [], videos: [] };
let server; let base; let owner;

const mp4Head = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1')]);
const fileOf = (size, head = mp4Head()) => { const b = Buffer.alloc(size, 7); head.copy(b, 0); return b; };
const call = async (method, path, body, raw) => {
  const res = await fetch(base + path, {
    method, redirect: 'manual',
    headers: { authorization: `Bearer ${owner.token}`, 'content-type': raw ? 'application/octet-stream' : 'application/json' },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const t = await res.text();
  return { status: res.status, location: res.headers.get('location'), body: t ? JSON.parse(t) : null };
};
async function send(file, type = 'video/mp4') {
  const start = await call('POST', '/admin/blog/videos', { sizeBytes: file.byteLength, type });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const id = start.body.video.id; made.videos.push(id);
  const pieces = [];
  for (let n = 1; n <= start.body.pieces; n++) {
    const part = file.subarray((n - 1) * start.body.pieceBytes, n * start.body.pieceBytes);
    const r = await call('POST', `/admin/blog/videos/${id}/pieces/${n}`, null, part);
    if (r.status !== 200) return { id, failed: r };
    pieces.push({ n, etag: r.body.etag });
  }
  const done = await call('POST', `/admin/blog/videos/${id}/done`, { pieces });
  return { id, done };
}
const videoNode = (id, caption = '') => ({ type: 'video', attrs: { id, caption } });
const docWith = (...nodes) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Words' }] }, ...nodes] });
async function draft() {
  const { body } = await call('POST', '/admin/blog');
  made.posts.push(body.post.id);
  return body.post.id;
}
const save = (id, body) => call('POST', `/admin/blog/${id}/save`, { base: 1, title: `Videos ${randomUUID().slice(0, 6)}`, slug: '', summary: 'S.', category: 'riders', body });

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    void (async () => {
      if (await handleBlogRoute(req, res, { images: null, videos }, url)) return;
      if (await handleAdminBlogRoute(req, res, { adminApiKey: 'unused-key', jwtSecret: SECRET, images: null, videos }, url)) return;
      res.statusCode = 404; res.end('{}');
    })();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const row = await prisma.adminUser.create({ data: { username: `vid-${randomUUID().slice(0, 8)}`, passwordHash: 'x', name: 'Timi', role: 'OWNER' } });
  made.admins.push(row.id);
  owner = { token: local.createLocalAccessToken(row.id, SECRET, 3600) };
});
test.after(async () => {
  await prisma.blogPost.deleteMany({ where: { id: { in: made.posts } } });
  await prisma.blogVideo.deleteMany({ where: { id: { in: made.videos } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  server.close();
  await prisma.$disconnect();
});

test('pieces: 10 MB each, the last one the rest; what a file is comes from its bytes', () => {
  assert.equal(V.pieceCount(1), 1);
  assert.equal(V.pieceCount(10 * MB), 1);
  assert.equal(V.pieceCount(10 * MB + 1), 2);
  assert.equal(V.pieceCount(100 * MB), 10);
  assert.equal(V.pieceBytes(25 * MB, 3), 5 * MB);
  assert.equal(V.pieceBytes(25 * MB, 4), -1);
  assert.equal(V.pieceBytes(25 * MB, 0), -1);
  assert.equal(V.sniffVideo(mp4Head()), 'video/mp4');
  assert.equal(V.sniffVideo(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'latin1')])), 'video/quicktime');
  assert.equal(V.sniffVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])), 'video/webm');
  assert.equal(V.sniffVideo(Buffer.from('%PDF-1.7 not a video', 'latin1')), null);
  assert.match(V.VIDEO_ERRORS.tooBig(150 * MB), /150 MB.*100 MB at most/);
});

test('refused before a byte is sent: over 100 MB, empty, not a video, and each says why', async () => {
  const big = await call('POST', '/admin/blog/videos', { sizeBytes: 100 * MB + 1, type: 'video/mp4' });
  assert.equal(big.status, 400);
  assert.equal(big.body.code, 'TOO_BIG');
  assert.match(big.body.error, /101 MB\. Videos can be 100 MB at most/);
  const empty = await call('POST', '/admin/blog/videos', { sizeBytes: 0, type: 'video/mp4' });
  assert.equal(empty.body.error, V.VIDEO_ERRORS.empty);
  const pdf = await call('POST', '/admin/blog/videos', { sizeBytes: 500, type: 'application/pdf' });
  assert.equal(pdf.status, 400);
  assert.equal(pdf.body.error, 'Only MP4, MOV or WebM videos can be added.');
  // Exactly 100 MB is allowed.
  const max = await call('POST', '/admin/blog/videos', { sizeBytes: 100 * MB, type: 'video/mp4' });
  assert.equal(max.status, 201);
  assert.equal(max.body.pieces, 10);
  made.videos.push(max.body.video.id);
  await call('POST', `/admin/blog/videos/${max.body.video.id}/cancel`, {});
  assert.equal(await prisma.blogVideo.count({ where: { id: max.body.video.id } }), 0);
});

test('a file named .mp4 that is not a video is stopped at its first piece and nothing is kept', async () => {
  const fake = fileOf(4000, Buffer.from('<html><body>hi</body></html>', 'latin1'));
  const r = await send(fake);
  assert.equal(r.failed.status, 400);
  assert.equal(r.failed.body.error, V.VIDEO_ERRORS.type);
  assert.equal(await prisma.blogVideo.count({ where: { id: r.id } }), 0);
});

test('sent whole in pieces: ready, its type from its bytes; a piece of the wrong size is refused', async () => {
  const file = fileOf(10 * MB + 5);
  const r = await send(file, 'video/x-m4v');
  assert.equal(r.done.status, 200, JSON.stringify(r.done.body));
  const row = await prisma.blogVideo.findUnique({ where: { id: r.id } });
  assert.equal(row.status, 'READY');
  assert.equal(row.contentType, 'video/mp4');
  assert.equal(row.sizeBytes, 10 * MB + 5);
  assert.ok(objects.get(row.fileKey).equals(file));
  // Done twice changes nothing.
  assert.equal((await call('POST', `/admin/blog/videos/${r.id}/done`, { pieces: [] })).status, 200);
  // A piece after it is whole: gone.
  assert.equal((await call('POST', `/admin/blog/videos/${r.id}/pieces/1`, null, Buffer.alloc(10))).body.code, 'GONE');

  const start = await call('POST', '/admin/blog/videos', { sizeBytes: 3000, type: 'video/mp4' });
  made.videos.push(start.body.video.id);
  const short = await call('POST', `/admin/blog/videos/${start.body.video.id}/pieces/1`, null, fileOf(2999));
  assert.equal(short.status, 400);
  assert.equal(short.body.error, V.VIDEO_ERRORS.piece);
  const long = await call('POST', `/admin/blog/videos/${start.body.video.id}/pieces/1`, null, fileOf(3001));
  assert.equal(long.body.code, 'PIECE');
  const missing = await call('POST', `/admin/blog/videos/${start.body.video.id}/done`, { pieces: [] });
  assert.equal(missing.body.code, 'PIECE');
});

test('a post keeps at most 2 videos, and only ones sent whole; readers get only ready ones', async () => {
  const a = await send(fileOf(2000));
  const b = await send(fileOf(3000));
  const c = await send(fileOf(4000));
  const half = await call('POST', '/admin/blog/videos', { sizeBytes: 5000, type: 'video/mp4' });
  made.videos.push(half.body.video.id);
  const id = await draft();

  const three = await save(id, docWith(videoNode(a.id), videoNode(b.id), videoNode(c.id)));
  assert.equal(three.status, 400);
  assert.equal(three.body.error, 'A post can have 2 videos at most. Remove one to add another.');

  const two = await save(id, docWith(videoNode(a.id, 'Pickup at Yaba'), videoNode(half.body.video.id), videoNode('not-a-uuid')));
  assert.equal(two.status, 200, JSON.stringify(two.body));
  const kept = two.body.post.body.content.filter((n) => n.type === 'video');
  assert.deepEqual(kept, [{ type: 'video', attrs: { id: a.id, caption: 'Pickup at Yaba' } }]);

  const link = await call('GET', `/blog/videos/${a.id}`);
  assert.equal(link.status, 302);
  assert.match(link.location, /type=video%2Fmp4/);
  assert.equal((await call('GET', `/blog/videos/${half.body.video.id}`)).status, 404);
  assert.equal((await call('GET', `/blog/videos/${randomUUID()}`)).status, 404);
});

test('the body keeps a video block with only its id and a short caption', () => {
  const id = randomUUID();
  const clean = B.cleanBody({ type: 'doc', content: [{ type: 'video', attrs: { id: id.toUpperCase(), caption: 'x'.repeat(400), src: 'https://evil.test/a.mp4', onerror: 'alert(1)' } }] });
  assert.deepEqual(clean.content[0], { type: 'video', attrs: { id, caption: 'x'.repeat(300) } });
  assert.equal(B.isEmptyBody(clean), false);
  assert.deepEqual(B.bodyVideoIds(clean), [id]);
});

test('no storage set up: says so', async () => {
  const s = http.createServer((req, res) => { void handleAdminBlogRoute(req, res, { adminApiKey: 'unused-key', jwtSecret: SECRET, images: null, videos: null }, new URL(req.url, 'http://x')); });
  await new Promise((resolve) => s.listen(0, resolve));
  const r = await fetch(`http://127.0.0.1:${s.address().port}/admin/blog/videos`, { method: 'POST', headers: { authorization: `Bearer ${owner.token}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, V.VIDEO_ERRORS.notSetUp);
  s.close();
});
