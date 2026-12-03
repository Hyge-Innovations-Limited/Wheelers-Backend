// LOOK at the escrow screens without a phone or the real server (npm run preview:stellar).
//
// A stand-in API on 127.0.0.1:4599: the gateway's real Stellar routes and escrow service, over the LOCAL database seeded
// with a few fares, partners, shares and ratings, and a chain that only answers reads. No network, no real keys, nothing
// is ever sent; Ctrl-C removes what it seeded.
//   - The driver app's three screens (their real code, bundled for a browser): http://127.0.0.1:4599/preview/
//   - The admin Stellar page: run the site against it, and paste the line this prints into the browser's console.
// Build first (npm run build): it runs the built gateway code.
const path = require('path'); const fs = require('fs'); const http = require('http');
const { randomBytes, randomUUID, createHash } = require('crypto');
const ROOT = path.resolve(__dirname, '../..');
const { buildPreview } = require('./app/build.cjs');
const req = require('module').createRequire(path.join(ROOT, 'apps/api-gateway/package.json'));
const sdk = req('@stellar/stellar-sdk');
const { prisma } = req('@wheleers/db');
const S = req('./dist/stellar/escrow/service.js');
const local = req('./dist/auth/local.js');
const { keypairAt } = req('./dist/stellar/keys.js');
const { handleStellarRoute } = req('./dist/stellar/routes.js');

const host = new URL(process.env.DATABASE_URL).hostname;
if (host !== 'localhost' && host !== '127.0.0.1') throw new Error(`Not a local database (${host}).`);
const SECRET = `preview-${randomBytes(24).toString('hex')}`;
const seed = randomBytes(32);
const C = () => sdk.StrKey.encodeContract(randomBytes(32));
const [ESCROW, SPLIT, REP] = [C(), C(), C()];
const PAYER = sdk.Keypair.random().publicKey();
const made = { users: [], drivers: [], accounts: [], admins: [], partners: [], trips: [], hashes: [] };
const U = (usdc) => BigInt(Math.round(usdc * 1e7));
const hash = () => { const h = randomBytes(32).toString('hex'); made.hashes.push(h); return h; };
const ago = (min) => new Date(Date.now() - min * 60_000);

async function person(role, name, index, phone) {
  const u = await prisma.user.create({ data: { privyDid: `did:preview:${randomUUID()}`, role, name, phone } });
  made.users.push(u.id);
  const publicKey = keypairAt(seed, index).publicKey();
  made.accounts.push((await prisma.stellarAccount.create({ data: { userId: u.id, role: 'user', publicKey, derivationIndex: index, openedAt: new Date() } })).id);
  return { id: u.id, phone, key: publicKey, name };
}

async function main() {
  const base = 500_000_000 + Math.floor(Math.random() * 1_000_000);
  const n = String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
  const rider = await person('RIDER', 'Ada Okafor', base + 1, `+2348011${n}`);
  const driverUser = await person('DRIVER', 'Tunde Bello', base + 2, `+2348022${n}`);
  const driver2 = await person('DRIVER', 'Kunle Ade', base + 3, `+2348033${n}`);
  const d = await prisma.driver.create({ data: { userId: driverUser.id, kycStatus: 'APPROVED' } }); made.drivers.push(d.id);
  const d2 = await prisma.driver.create({ data: { userId: driver2.id, kycStatus: 'APPROVED' } }); made.drivers.push(d2.id);
  const admin = await prisma.adminUser.create({ data: { username: `preview-${n}`, passwordHash: 'x', name: 'Preview Owner', role: 'OWNER' } }); made.admins.push(admin.id);

  const purse = new Map();
  const chain = {
    trip: async () => null, splitTrip: async () => null, driverStats: async () => ({ trips: 0, ratings: 0, stars: 0 }),
    prepare: async () => { throw new Error('preview: nothing is sent'); }, prepareTrust: async () => { throw new Error('preview'); }, prepareUsdc: async () => { throw new Error('preview'); },
    prepareHost: async () => { throw new Error('preview'); }, prepareOpen: async () => { throw new Error('preview'); }, prepareTakeOver: async () => { throw new Error('preview'); },
    send: async () => { throw new Error('preview: nothing is sent'); }, result: async () => null,
    usdc: async (k) => (purse.has(k) ? purse.get(k) : null), contractUsdc: async () => U(4.41), exists: async () => true,
    account: async () => ({ xlm: 0n, reserves: 3, sponsored: 3 }), payer: async () => PAYER, xlm: async () => 0n, events: async () => [],
  };
  const service = S.createEscrowService({
    config: { contractId: ESCROW, usdcIssuer: 'x', rpcUrl: 'x', testers: new Set([rider.phone.slice(1), driverUser.phone.slice(1), driver2.phone.slice(1)]), splitContractId: SPLIT, reputationContractId: REP, relayer: { url: 'http://127.0.0.1:8087', apiKey: 'k'.repeat(36), id: 'wheelers-testnet' }, maxFeeStroops: 50_000_000, dailyPerAccount: 40 },
    masterSeed: seed, chain, rate: async () => ({ ngnPerUsdc: 1361.68, at: new Date().toISOString() }), fund: async () => {},
  });
  for (const role of ['operator', 'admin', 'treasury']) purse.set((await service.accounts[role]()).publicKey(), role === 'treasury' ? U(118.4) : 0n);
  const fleet = await service.addPartner({ name: 'Mainland Fleet Ltd', phone: '08030000001', kind: 'FLEET_OWNER', by: 'Preview Owner' });
  const agent = await service.addPartner({ name: 'Bayo (agent)', kind: 'AGENT', by: 'Preview Owner' });
  made.partners.push(fleet.id, agent.id);
  purse.set(rider.key, U(45.59)); purse.set(driverUser.key, U(6.41)); purse.set(driver2.key, U(0)); purse.set(fleet.publicKey, U(1.6)); purse.set(agent.publicKey, U(0.4));
  await prisma.driverSplit.create({ data: { driverId: d.id, driverKey: driverUser.key, contractId: SPLIT, fleetPartnerId: fleet.id, fleetBps: 2000, agentPartnerId: agent.id, agentBps: 500, status: 'SET', txHash: hash(), setBy: 'Preview Owner' } });
  await prisma.driverSplit.create({ data: { driverId: d2.id, driverKey: driver2.key, contractId: SPLIT, fleetPartnerId: fleet.id, fleetBps: 1500, agentBps: 0, status: 'PENDING', setBy: 'Preview Owner', lastError: "Mainland Fleet Ltd's account is not ready yet" } });
  await prisma.driverReputation.create({ data: { driverKey: driverUser.key, driverId: d.id, contractId: REP, trips: 3, ratings: 2, stars: 9 } });

  const fee = { lock: 685_752n, arrive: 4_081n, start: 4_081n, release: 231_219n, cancel_by_rider: 210_000n, expire: 4_000n, record: 448_048n, rate: 10_307n };
  const trip = async (o, calls, minutesAgo) => {
    const rideId = randomUUID(); const tripKey = createHash('sha256').update(`${rideId}:1`).digest('hex');
    const t = await prisma.escrowTrip.create({ data: {
      tripKey, rideId, attempt: 1, riderId: rider.id, driverId: d.id, driverUserId: driverUser.id, riderKey: rider.key, driverKey: driverUser.key, contractId: ESCROW, splitContractId: SPLIT,
      fleetKey: fleet.publicKey, fleetBps: 2000, agentKey: agent.publicKey, agentBps: 500, ngnPerUsdc: 1361.68, createdAt: ago(minutesAgo), lockedAt: ago(minutesAgo), expiresAt: new Date(ago(minutesAgo).getTime() + 3 * 3600_000), bookedAt: ago(minutesAgo), ...o,
    } });
    made.trips.push(t.id);
    for (const call of calls) {
      const h = hash();
      await prisma.escrowTx.create({ data: { escrowTripId: t.id, call, hash: h, ledger: 6055000, feeStroops: fee[call], createdAt: ago(minutesAgo - 1) } });
      await prisma.stellarFeeLog.create({ data: { hash: h, kind: call, account: call === 'lock' || call === 'cancel_by_rider' ? rider.key : call === 'release' ? driverUser.key : null, tripKey, feeStroops: fee[call], paidBy: PAYER, at: ago(Math.max(1, minutesAgo - 1)) } });
    }
    return t;
  };
  // 4.41 USDC, 0.77 of it Wheelers': the 3.64 left shared 20% / 5% / the rest.
  await trip({ status: 'RELEASED', amountUnits: U(4.41), commissionUnits: U(0.77), fareNgn: 6000, endedAt: ago(170), toRiderUnits: 0n, toDriverUnits: U(2.73), toFleetUnits: U(0.728), toAgentUnits: U(0.182), toTreasuryUnits: U(0.77), recordedAt: ago(169), stars: 5, ratedAt: ago(160) }, ['lock', 'arrive', 'start', 'release'], 200);
  await trip({ status: 'RELEASED', amountUnits: U(8.1), commissionUnits: U(1.42), fareNgn: 11000, endedAt: ago(60), toRiderUnits: 0n, toDriverUnits: U(5.01), toFleetUnits: U(1.336), toAgentUnits: U(0.334), toTreasuryUnits: U(1.42), recordedAt: ago(59) }, ['lock', 'start', 'release'], 95);
  await trip({ status: 'CANCELLED', cancelledBy: 'rider', amountUnits: U(2.2), commissionUnits: U(0.38), fareNgn: 3000, endedAt: ago(40), toRiderUnits: U(1.76), toDriverUnits: U(0.44), toFleetUnits: 0n, toAgentUnits: 0n, toTreasuryUnits: 0n }, ['lock', 'arrive', 'cancel_by_rider'], 50);
  await trip({ status: 'FROZEN', amountUnits: U(5.5), commissionUnits: U(0.96), fareNgn: 7500, expiresAt: ago(20) }, ['lock', 'start', 'expire'], 200);
  await trip({ status: 'STARTED', amountUnits: U(4.41), commissionUnits: U(0.77), fareNgn: 6000 }, ['lock', 'arrive', 'start'], 12);
  for (const [kind, account, f] of [['open-account', fleet.publicKey, 400n], ['open-account', agent.publicKey, 400n], ['take-over', rider.key, 400n], ['take-over', driverUser.key, 500n], ['set_split', driverUser.key, 302_000n], ['record', null, 448_048n], ['rate', rider.key, 10_307n], ['usdc', driverUser.key, 200n]]) await prisma.stellarFeeLog.create({ data: { hash: hash(), kind, account, feeStroops: f, paidBy: PAYER, at: ago(30) } });
  await prisma.stellarFeeLog.create({ data: { hash: hash(), kind: 'lock', account: rider.key, status: 'REFUSED', reason: 'this account has had its 40 transactions for today', at: ago(5) } });
  await prisma.escrowWithdrawal.create({ data: { userId: driverUser.id, fromKey: driverUser.key, toKey: sdk.Keypair.random().publicKey(), units: U(1), status: 'DONE', txHash: hash() } });

  // Throwaway sign-ins, good for two hours and only against this stand-in (its secret is made at start and never kept).
  const tokens = { adminToken: local.createLocalAccessToken(admin.id, SECRET, 7200), adminUser: { id: admin.id, username: admin.username, name: admin.name, role: 'OWNER' }, driverToken: local.createLocalAccessToken(driverUser.id, SECRET, 7200) };
  const dist = await buildPreview('http://127.0.0.1:4599').catch((error) => { console.warn(`The driver screens were not bundled: ${error.message}`); return null; });
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.ttf': 'font/ttf' };

  const json = (res, status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const server = http.createServer((q, res) => {
    res.setHeader('Access-Control-Allow-Origin', q.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-admin-key, idempotency-key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (q.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    const url = new URL(q.url, 'http://x');
    void (async () => {
      // The driver screens' page, its fonts, and the throwaway sign-in it starts with.
      if (url.pathname === '/preview/driver-token') { res.setHeader('content-type', 'text/plain'); return res.end(tokens.driverToken); }
      if (url.pathname === '/preview') { res.statusCode = 302; res.setHeader('location', '/preview/'); return res.end(); }
      if (url.pathname.startsWith('/preview/')) {
        const file = dist ? path.join(dist, path.normalize(url.pathname.replace(/^\/preview\/?/, '') || 'index.html')) : null;
        if (!file || !file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: 'not in the preview' });
        res.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
        return res.end(fs.readFileSync(file));
      }
      // The Phase 1 views are not what is being looked at: just enough for their screens to show.
      if (url.pathname === '/admin/stellar') return json(res, 200, { enabled: true, network: 'testnet', operations: null, counts: [], transfers: [], rate: null });
      if (url.pathname === '/stellar/me') return json(res, 200, { enabled: true, network: 'testnet', rate: { ngnPerXlm: 520, source: 'preview', at: new Date().toISOString() }, reserveXlm: 1.5, account: { publicKey: driverUser.key, opened: true, balanceXlm: '0', balanceNgnEquivalent: 0, explorerUrl: `https://stellar.expert/explorer/testnet/account/${driverUser.key}` }, transfers: [] });
      // The admin panel's own lock and session checks: open, for this preview.
      if (url.pathname === '/admin/unlock/ping' || url.pathname === '/admin/unlock') return json(res, 200, { unlocked: true });
      if (url.pathname === '/admin/me') return json(res, 200, { admin: tokens.adminUser, ...tokens.adminUser });
      if (url.pathname === '/admin/activity' || url.pathname === '/admin/lock') return json(res, 200, { ok: true });
      if (await handleStellarRoute(q, res, { jwtSecret: SECRET, adminApiKey: 'no', stellar: null, escrow: service }, url)) return;
      console.log('  (not ours)', q.method, url.pathname);
      json(res, q.method === 'GET' ? 200 : 404, {});
    })().catch((error) => { console.error(error); json(res, 500, { error: 'preview failed' }); });
  });
  server.listen(4599, '127.0.0.1', () => {
    console.log('PREVIEW READY (Ctrl-C to stop and remove its data)\n');
    console.log('Driver app screens:   http://127.0.0.1:4599/preview/        (the split: tap a trip; Send USDC: the button)');
    console.log('Admin Stellar page:   in Wheelers-Frontend:  NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:4599 npx next dev -p 3210');
    console.log('                      open http://localhost:3210/admin/login, paste this in the browser console, then open /admin/dashboard/stellar:\n');
    console.log(`localStorage.setItem('wheelers_admin_token','${tokens.adminToken}');localStorage.setItem('wheelers_admin_user','${JSON.stringify(tokens.adminUser)}');localStorage.setItem('wheelers_admin_expires_at',String(Date.now()+7200000));\n`);
  });
}

async function cleanup() {
  await prisma.stellarFeeLog.deleteMany({ where: { hash: { in: made.hashes } } });
  await prisma.escrowWithdrawal.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.escrowTrip.deleteMany({ where: { id: { in: made.trips } } });
  await prisma.driverReputation.deleteMany({ where: { driverId: { in: made.drivers } } });
  await prisma.driverSplit.deleteMany({ where: { driverId: { in: made.drivers } } });
  await prisma.stellarPartner.deleteMany({ where: { OR: [{ id: { in: made.partners } }, { createdBy: 'Preview Owner' }] } });
  await prisma.stellarAccount.deleteMany({ where: { OR: [{ id: { in: made.accounts } }, { role: { startsWith: 'partner:' }, publicKey: { in: (await prisma.stellarAccount.findMany({ where: { role: { startsWith: 'partner:' } } })).filter((a) => keypairAt(seed, a.derivationIndex).publicKey() === a.publicKey).map((a) => a.publicKey) } }] } });
  await prisma.driver.deleteMany({ where: { id: { in: made.drivers } } });
  await prisma.adminActivity.deleteMany({ where: { adminId: { in: made.admins } } });
  await prisma.adminUser.deleteMany({ where: { id: { in: made.admins } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
}
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (closing) return; closing = true; cleanup().then(() => { console.log('preview data removed'); process.exit(0); }, (e) => { console.error(e); process.exit(1); }); });
main().catch(async (error) => { console.error('FAILED:', error); await cleanup().catch(() => {}); process.exit(1); });
