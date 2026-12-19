import { createHash, randomUUID } from 'crypto';
import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { prisma } from '@wheleers/db';
import { origins, rpId } from '../http/passkey.route';
import type { RedisClient } from '../redis/client';
import { isRecord } from '../utils/object';
import { verifyPin, WalletSecurityError } from '../wallet-security/wallet-pin';

/**
 * Every money move on the Stellar wallet is confirmed by its owner: with the
 * passkey they sign in with (Face ID or a fingerprint unlocks it), or, on an
 * app build without passkeys, their wallet PIN.
 *
 * A passkey challenge is made for ONE move: the server keeps what the move
 * is (its "intent", e.g. "send|USDC|3.9|G…|memo") beside the challenge, and
 * the move is refused unless it is exactly that. Two minutes, used once.
 */

export class ApprovalError extends Error {
  constructor(readonly code: string, message: string, readonly status = 403) {
    super(message);
  }
}

export interface Approval {
  challengeId?: string;
  response?: Record<string, unknown>;
  pin?: string;
}

export interface ApprovalDeps {
  redis: Pick<RedisClient, 'get' | 'set' | 'del'>;
  /** Tests replace the two checks. */
  verifyPasskey?: typeof verifyAuthenticationResponse;
  checkPin?: (userId: string, pin: unknown) => Promise<void>;
}

const TTL_SECONDS = 120;
/**
 * Adding a passkey needs only a signed-in session, so a passkey of less than a day confirms no coins:
 * someone holding a stolen session cannot add their own and move coins with it. Until it is a day old the
 * wallet PIN confirms. (A stopgap until adding a passkey asks for the PIN or an existing passkey.)
 */
const PASSKEY_SETTLES_MS = 24 * 60 * 60_000;
/** Settled, and not a crypto-page passkey (those sign the passkey wallet only). */
const settled = () => ({ walletOnly: false, createdAt: { lte: new Date(Date.now() - PASSKEY_SETTLES_MS) } });
const key = (challengeId: string) => `stellar-mainnet:approve:${challengeId}`;
export const intentHash = (intent: string) => createHash('sha256').update(intent).digest('hex');

export function createApprovals(deps: ApprovalDeps) {
  const verifyPasskey = deps.verifyPasskey ?? verifyAuthenticationResponse;
  const checkPin = deps.checkPin ?? verifyPin;

  return {
    /** A challenge for this person and this move. `options` is null when they have no passkey (use the PIN). */
    async start(userId: string, intent: string): Promise<{ challengeId: string | null; options: unknown }> {
      const passkeys = await prisma.passkey.findMany({ where: { userId, ...settled() }, select: { credentialId: true, transports: true } });
      if (passkeys.length === 0) return { challengeId: null, options: null };
      const options = await generateAuthenticationOptions({
        rpID: rpId(),
        userVerification: 'required',
        allowCredentials: passkeys.map((p) => ({ id: p.credentialId, transports: p.transports as never })),
      });
      const challengeId = randomUUID();
      await deps.redis.set(key(challengeId), JSON.stringify({ userId, intent: intentHash(intent), challenge: options.challenge }), TTL_SECONDS);
      return { challengeId, options };
    },

    /** Throws ApprovalError unless this person confirmed exactly this move. */
    async check(userId: string, intent: string, approval: Approval | null | undefined): Promise<'passkey' | 'pin'> {
      if (approval?.challengeId && approval.response) {
        const raw = await deps.redis.get(key(approval.challengeId)).catch(() => null);
        if (raw) await deps.redis.del(key(approval.challengeId)).catch(() => undefined);
        const saved = raw ? JSON.parse(raw) as { userId: string; intent: string; challenge: string } : null;
        if (!saved) throw new ApprovalError('APPROVAL_EXPIRED', 'That took too long. Confirm again.', 400);
        if (saved.userId !== userId || saved.intent !== intentHash(intent)) {
          throw new ApprovalError('APPROVAL_MISMATCH', 'This confirmation was for a different move. Confirm again.');
        }
        const credentialId = approval.response['id'];
        const passkey = typeof credentialId === 'string' ? await prisma.passkey.findUnique({ where: { credentialId } }) : null;
        if (!passkey || passkey.userId !== userId || passkey.walletOnly) throw new ApprovalError('APPROVAL_REFUSED', 'That passkey is not on your account.');
        if (passkey.createdAt.getTime() > Date.now() - PASSKEY_SETTLES_MS) {
          throw new ApprovalError('PASSKEY_TOO_NEW', 'That passkey was added less than a day ago. Confirm with your wallet PIN.');
        }
        const result = await verifyPasskey({
          response: approval.response as never,
          expectedChallenge: saved.challenge,
          expectedOrigin: origins(),
          expectedRPID: rpId(),
          requireUserVerification: true,
          credential: {
            id: passkey.credentialId,
            publicKey: new Uint8Array(passkey.publicKey),
            counter: Number(passkey.counter),
            transports: passkey.transports as never,
          },
        }).catch(() => ({ verified: false as const, authenticationInfo: undefined }));
        if (!result.verified || !result.authenticationInfo) throw new ApprovalError('APPROVAL_REFUSED', 'We could not confirm that with your passkey.');
        await prisma.passkey.update({
          where: { id: passkey.id },
          data: { counter: BigInt(result.authenticationInfo.newCounter), lastUsedAt: new Date() },
        });
        return 'passkey';
      }
      if (approval?.pin !== undefined) {
        // Someone with a passkey confirms with it: the PIN is only for those without one.
        if ((await prisma.passkey.count({ where: { userId, ...settled() } })) > 0) {
          throw new ApprovalError('PASSKEY_NEEDED', 'Confirm with your passkey.', 401);
        }
        try {
          await checkPin(userId, approval.pin);
        } catch (error) {
          if (error instanceof WalletSecurityError) throw new ApprovalError(error.code, error.message, error.code === 'PIN_NOT_SET' ? 409 : 403);
          throw error;
        }
        return 'pin';
      }
      throw new ApprovalError('APPROVAL_NEEDED', 'Confirm with your passkey or wallet PIN.', 401);
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;

/** The approval in a request body ({ challengeId, response } from a passkey, or { pin }), or null. */
export function approvalOf(body: Record<string, unknown>, field = 'approval'): Approval | null {
  const a = body[field];
  if (!isRecord(a)) return null;
  return {
    challengeId: typeof a['challengeId'] === 'string' ? a['challengeId'] : undefined,
    response: isRecord(a['response']) ? a['response'] as Record<string, unknown> : undefined,
    pin: typeof a['pin'] === 'string' ? a['pin'] : undefined,
  };
}
