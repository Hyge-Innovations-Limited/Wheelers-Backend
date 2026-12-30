#!/usr/bin/env node
/**
 * Gen-Z Fest driver campaign from the server (Timi, 27 Dec 2026).
 *
 *   npm run campaign -- list
 *   npm run campaign -- create [--activate]      create the Gen-Z Fest draft (or show the existing one)
 *   npm run campaign -- create online-quest [--activate]
 *                                                the online quest (Timi, 29 Dec 2026): 6 h online on any 7 of
 *                                                14 days, ₦3,000 fee credit, popup on every open, a reminder
 *                                                push every 3 hours (Lagos 08:00-20:00) to drivers short of today
 *   npm run campaign -- create crossover-night [--activate]
 *                                                Crossover Night (Timi, 30 Dec 2026): the same quest terms
 *                                                with the Crossover Night copy, sent to approved/verified drivers
 *   npm run campaign -- activate <slug|id>       show popup/quest and allow delivery
 *   npm run campaign -- deactivate <slug|id>     pause popup/quest and delivery
 *   npm run campaign -- preview <slug|id>        exact SMS, push, in-app and popup copy; sends nothing
 *   npm run campaign -- status <slug|id>         overview: recipients, SMS/push/in-app, failures, quests, rewards
 *   npm run campaign -- launch <slug|id>         dry run: audience count + copy; sends nothing
 *   npm run campaign -- launch <slug|id> --confirm
 *                                                explicit one-shot launch: queues SMS + push + in-app for
 *                                                every driver in the audience. The api-gateway leader job
 *                                                delivers batches every couple of seconds. A second launch
 *                                                is refused (ALREADY_LAUNCHED); nothing is sent twice.
 *
 * SMS uses the same provider stack as sign-in codes (check first: `npm run sms`).
 * Push/in-app go through the existing notification Kafka pipeline.
 * Run after `npm run build`.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { campaignClient, CAMPAIGN_PRESETS, prisma } = require('@wheleers/db');

const args = process.argv.slice(2);
const command = args[0] ?? 'list';
const ref = args.slice(1).find((arg) => !arg.startsWith('--')) ?? null;
const flag = (name) => args.includes(name);

const when = (value) => {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
};
const smsLine = (body) => {
  const one = `Wheelers: ${String(body).replace(/\s+/g, ' ').trim()}`;
  return one.length <= 160 ? one : `${one.slice(0, 157).trimEnd()}...`;
};

async function resolve(refValue) {
  if (!refValue) {
    console.error('Give a campaign slug or id. Try: npm run campaign -- list');
    process.exitCode = 1;
    return null;
  }
  const bySlug = await campaignClient.findBySlug(refValue);
  if (bySlug) return bySlug;
  const byId = await campaignClient.findById(refValue);
  if (byId) return byId;
  console.error(`No campaign with slug or id "${refValue}".`);
  process.exitCode = 1;
  return null;
}

async function list() {
  const campaigns = await campaignClient.list();
  if (campaigns.length === 0) {
    console.log('No campaigns yet. Create the Gen-Z Fest draft: npm run campaign -- create');
    return;
  }
  console.log(`${campaigns.length} campaign${campaigns.length === 1 ? '' : 's'}:\n`);
  for (const c of campaigns) {
    console.log(`  ${c.slug}  ${c.id}`);
    console.log(`    ${c.status} · launch ${c.launchStatus}${c.launchedAt ? ` at ${when(c.launchedAt)}` : ''}`);
    console.log(`    window ${when(c.startsAt)} → ${when(c.endsAt)}`);
    console.log(`    recipients ${c.recipientCount} · enrolled ${c.enrollmentCount} · popup dismissed ${c.dismissalCount}`);
    console.log(`    quest ${c.questTitle} (${c.requiredHours}h/day × ${c.requiredDays} days, ₦${Number(c.rewardAmountNgn).toLocaleString('en-NG')})\n`);
  }
}

async function create() {
  const preset = CAMPAIGN_PRESETS[ref ?? 'gen-z-fest'];
  if (!preset) {
    console.error(`No ready-made campaign "${ref}". Try: ${Object.keys(CAMPAIGN_PRESETS).join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const existing = await campaignClient.findBySlug(preset.slug);
  let campaign = existing;
  if (existing) {
    console.log(`${preset.name} already exists: ${existing.id} (${existing.status}).`);
  } else {
    campaign = await campaignClient.create({ preset: preset.slug });
    console.log(`Created ${preset.name} draft: ${campaign.id}`);
    console.log(`Window: ${when(campaign.startsAt)} → ${when(campaign.endsAt)}`);
  }
  if (flag('--activate') && campaign.status !== 'ACTIVE') {
    campaign = await campaignClient.setStatus(campaign.id, 'ACTIVE');
    console.log(`Status: ${campaign.status}`);
  }
  if (campaign.status !== 'ACTIVE' && !flag('--activate')) {
    console.log(`It is a DRAFT (popup/quest hidden, nothing sent). Activate: npm run campaign -- activate ${campaign.slug}`);
  }
  console.log(`Preview: npm run campaign -- preview ${campaign.slug}`);
  console.log(`Launch dry run: npm run campaign -- launch ${campaign.slug}`);
}

async function setStatus(status) {
  const campaign = await resolve(ref);
  if (!campaign) return;
  const updated = await campaignClient.setStatus(campaign.id, status);
  console.log(`${updated.slug} is now ${updated.status}.`);
  if (status === 'PAUSED') console.log('Popup/quest paused and no new delivery rows are processed while paused.');
}

async function preview() {
  const campaign = await resolve(ref);
  if (!campaign) return;
  const audience = await campaignClient.audienceCount(campaign.id);
  console.log(`${campaign.name} (${campaign.slug}) · ${campaign.status} · launch ${campaign.launchStatus}`);
  console.log(`Window: ${when(campaign.startsAt)} → ${when(campaign.endsAt)}`);
  console.log(`Audience: ${audience} driver${audience === 1 ? '' : 's'} (${campaign.audience?.type === 'ALL_DRIVERS' ? 'all drivers' : 'approved drivers'}${campaign.audience?.requirePhone ? ', with phone' : ''})`);
  console.log('\nSMS (one text, Wheelers: prefix):');
  console.log(`  ${smsLine(campaign.smsBody)}`);
  console.log('\nPush notification:');
  console.log(`  ${campaign.pushTitle}\n  ${campaign.pushBody}`);
  console.log('\nIn-app notification:');
  console.log(`  ${campaign.inAppTitle}\n  ${campaign.inAppBody}`);
  console.log('\nDriver app popup:');
  console.log(`  ${campaign.popupEyebrow}\n  ${campaign.popupHeadline}\n  ${campaign.popupBody}\n  ${campaign.popupSubline}`);
  console.log(`  ${campaign.popupRewardText}\n  ${campaign.popupQuestText}`);
  console.log(`  [${campaign.popupCtaLabel}]  [${campaign.popupDismissLabel}]`);
  console.log('\nQuest:');
  console.log(`  ${campaign.questTitle}\n  ${campaign.questDescription}`);
  console.log(`  ${campaign.requiredHours}h online per Lagos day on ${campaign.requiredDays} days · reward ₦${Number(campaign.rewardAmountNgn).toLocaleString('en-NG')} ${campaign.rewardKind === 'FEE_CREDIT' ? 'fee credit' : 'to the wallet'}`);
  console.log(`  Popup: ${campaign.popupEveryOpen ? 'every time the app opens, until paid' : 'once'}`);
  console.log(`  Reminders: ${campaign.reminderEveryHours ? `push every ${campaign.reminderEveryHours} h, Lagos 08:00-20:00, to drivers short of today's hours` : 'none'}`);
  console.log('\nNothing sent.');
}

async function status() {
  const campaign = await resolve(ref);
  if (!campaign) return;
  const data = await campaignClient.adminOverview(campaign.id);
  if (!data) { console.error('No such campaign.'); process.exitCode = 1; return; }
  const { stats } = data;
  console.log(`${data.campaign.name} (${data.campaign.slug}) · ${data.campaign.status} · launch ${data.campaign.launchStatus}`);
  console.log(`Launched: ${when(data.campaign.launchedAt)}${data.campaign.launchedByName ? ` by ${data.campaign.launchedByName}` : ''} · finished: ${when(data.campaign.launchFinishedAt)}`);
  console.log(`Window: ${when(data.campaign.startsAt)} → ${when(data.campaign.endsAt)}`);
  console.log(`\nAudience ${stats.audienceSize} · recipients ${stats.totalRecipients}`);
  console.log(`SMS     sent ${stats.sms.sent} · failed ${stats.sms.failed} · pending ${stats.sms.pending} · skipped ${stats.sms.skipped}`);
  console.log(`Push    queued/sent ${stats.push.queued} · failed ${stats.push.failed} · pending ${stats.push.pending} · skipped ${stats.push.skipped}`);
  console.log(`In-app  queued/sent ${stats.inApp.queued} · failed ${stats.inApp.failed} · pending ${stats.inApp.pending} · skipped ${stats.inApp.skipped}`);
  console.log(`Failures ${stats.failures} · popup dismissed ${stats.popupDismissed} · online today ${stats.onlineToday}`);
  console.log(`Quest   enrolled ${stats.enrolled} · qualified ${stats.qualified} · rewards paid ${stats.rewardsPaid} (₦${Number(stats.rewardsPaidNgn).toLocaleString('en-NG')})`);
  if (stats.failures > 0) console.log('\nPer-driver failures are on the admin Campaigns page (or GET /admin/campaigns/:id/drivers?filter=failed).');
}

async function launch() {
  const campaign = await resolve(ref);
  if (!campaign) return;
  const audience = await campaignClient.audienceCount(campaign.id);
  if (campaign.launchedAt) {
    console.log(`${campaign.slug} was already launched at ${when(campaign.launchedAt)} (by ${campaign.launchedByName ?? 'unknown'}). Nothing was sent again.`);
    process.exitCode = 1;
    return;
  }
  if (!flag('--confirm')) {
    console.log(`DRY RUN — nothing sent. ${campaign.slug} would notify ${audience} driver${audience === 1 ? '' : 's'}.`);
    console.log(`  SMS: ${smsLine(campaign.smsBody)}`);
    console.log(`  Push: ${campaign.pushTitle} — ${campaign.pushBody}`);
    console.log(`  In-app: ${campaign.inAppTitle} — ${campaign.inAppBody}`);
    console.log(`\nTo launch for real (one shot, cannot be undone): npm run campaign -- launch ${campaign.slug} --confirm`);
    return;
  }
  const hasSms = Boolean((process.env.TERMII_API_KEY && process.env.TERMII_SENDER_ID) || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN));
  if (!hasSms) {
    console.warn('Warning: no SMS provider is configured in .env (Termii or Twilio). SMS rows will be recorded as FAILED. Check with: npm run sms');
  }
  const result = await campaignClient.launch(campaign.id, 'server-cli');
  if (!result.ok) {
    if (result.reason === 'ALREADY_LAUNCHED') {
      console.error(`${campaign.slug} has already been launched. Nothing was sent again.`);
    } else {
      console.error(`No campaign with id ${campaign.id}.`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`Launched ${campaign.slug}: ${result.recipientCount} recipient${result.recipientCount === 1 ? '' : 's'} queued (${result.launchStatus}).`);
  console.log('The api-gateway leader job sends SMS + push + in-app in batches every ~2 seconds.');
  console.log(`Watch progress: npm run campaign -- status ${campaign.slug}`);
  console.log('If it is not moving, check: pm2 logs api-gateway --lines 100 --nostream');
}

const run = { list, create, activate: () => setStatus('ACTIVE'), deactivate: () => setStatus('PAUSED'), preview, status, launch, help: async () => {
  console.log('npm run campaign -- list | create [--activate] | activate <slug|id> | deactivate <slug|id> | preview <slug|id> | status <slug|id> | launch <slug|id> [--confirm]');
} }[command];

try {
  if (!run) {
    console.error(`Unknown command "${command}".`);
    console.log('npm run campaign -- list | create [--activate] | activate <slug|id> | deactivate <slug|id> | preview <slug|id> | status <slug|id> | launch <slug|id> [--confirm]');
    process.exitCode = 1;
  } else {
    await run();
  }
} finally {
  await prisma.$disconnect().catch(() => {});
}
