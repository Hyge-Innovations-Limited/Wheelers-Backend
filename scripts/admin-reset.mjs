#!/usr/bin/env node
/**
 * A lost phone or a forgotten password, reset on the server (Timi, 11 Dec 2026: no Team buttons).
 * Either one signs that admin out everywhere at once.
 *
 *   npm run admin:reset -- USERNAME authenticator   lost phone: the app is cleared; they set it up again at sign-in
 *   npm run admin:reset -- USERNAME password        a one-time password, shown once; they choose a new one at sign-in
 *   npm run admin:reset -- USERNAME both            both
 *
 * Each reset is on Team → Activity, flagged.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { adminClient, prisma } = require('@wheleers/db');
const { hashPassword } = require('../apps/api-gateway/dist/auth/local.js');

const WHAT = new Set(['authenticator', 'password', 'both']);

async function main() {
  const args = process.argv.slice(2);
  const username = (args[0] ?? '').trim().toLowerCase();
  const what = (args[1] ?? '').trim().toLowerCase();
  if (!username || !WHAT.has(what) || args.length !== 2) throw new Error('Use: npm run admin:reset -- USERNAME authenticator|password|both');
  const admin = await adminClient.findByUsername(username);
  if (!admin) throw new Error(`No admin is called ${username}.`);
  if (!admin.active) throw new Error(`${username} is switched off on Team.`);

  // Whole seconds: logins from before this second are refused (adminSessionRefuses).
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const data = { passwordChangedAt: now, totpFails: 0, totpBlockedUntil: null };
  let password = null;
  if (what === 'authenticator' || what === 'both') {
    Object.assign(data, { totpSecret: null, totpPending: null, totpEnabledAt: null, totpLastStep: null, totpBackupCodes: [] });
  }
  if (what === 'password' || what === 'both') {
    // 16 letters and digits, easy to read out: no 0/O or 1/l/I.
    const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    password = [...randomBytes(16)].map((b) => alphabet[b % alphabet.length]).join('');
    Object.assign(data, { passwordHash: await hashPassword(password), mustChangePassword: true });
  }
  await prisma.adminUser.update({ where: { id: admin.id }, data });
  // A new password turns the admin's push phones off (a lost phone stops getting alerts).
  if (data.passwordHash) await prisma.adminPushDevice.updateMany({ where: { adminId: admin.id }, data: { enabled: false } });
  await prisma.adminActivity.create({
    data: { adminId: admin.id, adminName: admin.name, kind: 'reset', flagged: true, detail: { what, by: 'server' } },
  });

  console.log(`${admin.name} (${admin.username}) is signed out everywhere.`);
  if (what !== 'password') console.log('  The authenticator is cleared: they scan a new QR code at their next sign-in.');
  if (password) {
    console.log(`  one-time password  ${password}`);
    console.log('  They choose their own at sign-in. It is not kept anywhere: copy it now and give it to them privately.');
  }
}

main()
  .catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
