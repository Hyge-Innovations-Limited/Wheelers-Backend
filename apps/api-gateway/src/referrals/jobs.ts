import { referralClient } from '@wheleers/db';
import { endingNotice, tellRewards, tellUser } from './rewards';

const DEFAULT_REFERRAL_JOB_INTERVAL_MS = 5 * 60 * 1000;

export interface ReferralJobsHandle {
  shutdown: () => void;
}

function parseIntervalMs(): number {
  const raw = process.env['REFERRAL_JOBS_INTERVAL_MS'];
  if (!raw) return DEFAULT_REFERRAL_JOB_INTERVAL_MS;

  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 30_000
    ? parsed
    : DEFAULT_REFERRAL_JOB_INTERVAL_MS;
}

/**
 * One run (referral rewards, Timi 14 Dec 2026): ride credit past its 40 days ends; riders whose credit ends within 3
 * days are told (once); waiting invitations whose person has a paid, ended ride are completed and the inviter told
 * (the safety net under the reward given when a ride ends).
 */
export async function runReferralJobs(now = new Date()) {
  const expired = await referralClient.expireRideCredits(now);
  const ending = await referralClient.claimRideCreditReminders(now);
  for (const row of ending) await tellUser(row.userId, endingNotice(row), 'referral_credit_ending');
  const granted = await referralClient.rewardWaitingReferrals(now);
  if (granted.length) await tellRewards(granted, now);
  return { expired, reminded: ending.length, rewarded: granted.length };
}

export function startReferralJobs(shouldRun?: () => Promise<boolean>): ReferralJobsHandle {
  let running = false;
  let stopped = false;
  const intervalMs = parseIntervalMs();

  const run = async () => {
    if (running || stopped) return;
    running = true;

    try {
      // With more than one gateway process, one of them settles; the rest skip.
      if (shouldRun && !(await shouldRun())) return;
      const done = await runReferralJobs(new Date());
      if (done.expired > 0 || done.reminded > 0 || done.rewarded > 0) {
        console.info('[referrals] jobs settled', done);
      }
    } catch (error) {
      console.warn('[referrals] jobs failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(() => void run(), intervalMs);

  return {
    shutdown: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
