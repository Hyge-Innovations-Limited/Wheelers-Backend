import { randomBytes } from 'crypto';
import {
  Account,
  Address,
  Contract,
  hash,
  Operation,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import type { SmartWalletConfig } from './config';
import { RpcError, type SorobanRpc } from './rpc';
import { authDigest, authPayloadVal } from './scval';

/**
 * Building, preparing and sending the wallet's transactions. The relayer is
 * the transaction's source and pays the fee; a move out of a wallet carries
 * the wallet's own authorization, signed by a passkey on the rider's phone.
 */

/** A send prepared for a passkey: what the phone must sign, and what we keep to finish it. */
export interface Prepared {
  /** The transaction, unsigned, with the wallet's auth entry still unsigned. */
  txXdr: string;
  /** The wallet's auth entry (credentials without signature yet). */
  authXdr: string;
  /** The WebAuthn challenge: the wallet's auth digest. */
  challenge: Buffer;
  ruleIds: number[];
  /** The ledger after which the signature is no longer accepted. */
  expiresAtLedger: number;
}

export interface Sent {
  hash: string;
}

export class ChainError extends Error {
  constructor(message: string, readonly refused = false) {
    super(message);
  }
}

/** How long a passkey has to sign a prepared move, in ledgers (~5 minutes). */
const SIGN_WINDOW_LEDGERS = 60;
const INCLUSION_FEE = 10_000;

export interface Chain {
  /** The address a wallet made from this salt will have (it can be known before it exists). */
  walletAddress(salt: Buffer): string;
  deployWallet(salt: Buffer, constructorArgs: xdr.ScVal[]): Promise<Sent>;
  /** A call that needs no wallet signature (apply_signer_change, apply_upgrade, extend_ttl). */
  callAsRelayer(contractId: string, fn: string, args: xdr.ScVal[]): Promise<Sent>;
  /** A call that needs the wallet's passkey (a transfer out, or a settings call on the wallet). */
  prepare(wallet: string, contractId: string, fn: string, args: xdr.ScVal[], ruleIds: number[]): Promise<Prepared>;
  /** Puts the passkey's signature in and sends. The network checks it again. */
  finish(prepared: Pick<Prepared, 'txXdr' | 'authXdr' | 'ruleIds'>, signer: xdr.ScVal, sigData: Buffer): Promise<Sent>;
  /** A read-only call's result. */
  read<T = unknown>(contractId: string, fn: string, args: xdr.ScVal[]): Promise<T>;
  status(hash: string): Promise<{ status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND'; feeStroops: number | null }>;
}

export interface ChainDeps {
  config: SmartWalletConfig;
  rpc: SorobanRpc;
  /** The relayer's next sequence number (shared across gateway processes; called under the relayer lock). */
  nextSequence(current: () => Promise<string>): Promise<string>;
  /** A transaction with this sequence was accepted: the next one must be above it. */
  usedSequence(sequence: string): Promise<void>;
  horizonUrl: string;
  fetchImpl?: typeof fetch;
}

export function createChain(deps: ChainDeps): Chain {
  const { config, rpc } = deps;
  const relayer = config.relayer;
  const relayerId = relayer.publicKey();
  const networkId = hash(Buffer.from(config.passphrase));
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function horizonSequence(): Promise<string> {
    const res = await fetchImpl(`${deps.horizonUrl}/accounts/${relayerId}`);
    if (!res.ok) throw new ChainError(`relayer account not readable (${res.status})`);
    const body = (await res.json()) as { sequence?: string };
    if (!body.sequence) throw new ChainError('relayer account has no sequence');
    return body.sequence;
  }

  async function build(op: xdr.Operation, fee = INCLUSION_FEE): Promise<Transaction> {
    // TransactionBuilder adds 1 to the account's sequence: give it the one before ours.
    const next = BigInt(await deps.nextSequence(horizonSequence));
    const account = new Account(relayerId, (next - 1n).toString());
    return new TransactionBuilder(account, { fee: String(fee), networkPassphrase: config.passphrase })
      .addOperation(op)
      .setTimeout(120)
      .build();
  }

  /** Simulates, sets resources and fee from the simulation, signs as relayer and sends. */
  async function simulateSignSend(tx: Transaction, enforce: boolean): Promise<Sent> {
    const sim = await rpc.simulate(tx.toXDR(), enforce);
    if (sim.error) throw new ChainError(firstLine(sim.error), true);
    if (!sim.transactionData || sim.minResourceFee === undefined) throw new ChainError('simulation gave no resources');
    const resourceFee = Number(sim.minResourceFee);
    const fee = resourceFee + INCLUSION_FEE;
    if (!Number.isFinite(fee) || fee > config.maxFeeStroops) throw new ChainError(`fee too high (${fee} stroops)`, true);
    const env = xdr.TransactionEnvelope.fromXDR(tx.toXDR(), 'base64');
    const body = env.v1().tx();
    body.ext(new xdr.TransactionExt(1, xdr.SorobanTransactionData.fromXDR(sim.transactionData, 'base64')));
    body.fee(fee);
    if (!enforce) {
      // A call with no wallet signature: take the auth the simulation recorded (the relayer's own, if any).
      const op = body.operations()[0].body().invokeHostFunctionOp();
      const recorded = (sim.results?.[0]?.auth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64'));
      for (const entry of recorded) {
        if (entry.credentials().switch().name !== 'sorobanCredentialsSourceAccount') {
          throw new ChainError('this call needs a signature other than the relayer', true);
        }
      }
      op.auth(recorded);
    }
    const ready = TransactionBuilder.fromXDR(env, config.passphrase) as Transaction;
    ready.sign(relayer);
    const sent = await rpc.send(ready.toXDR());
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      throw new ChainError(`not accepted (${sent.status})`, sent.status === 'ERROR');
    }
    await deps.usedSequence(ready.sequence);
    return { hash: sent.hash };
  }

  return {
    walletAddress(salt) {
      const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId,
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({ address: new Address(relayerId).toScAddress(), salt }),
          ),
        }),
      );
      return StrKey.encodeContract(hash(preimage.toXDR()));
    },

    async deployWallet(salt, constructorArgs) {
      const op = Operation.createCustomContract({
        address: new Address(relayerId),
        wasmHash: config.wasmHash,
        salt,
        constructorArgs,
      });
      return simulateSignSend(await build(op), false);
    },

    async callAsRelayer(contractId, fn, args) {
      return simulateSignSend(await build(new Contract(contractId).call(fn, ...args)), false);
    },

    async prepare(wallet, contractId, fn, args, ruleIds) {
      const tx = await build(new Contract(contractId).call(fn, ...args));
      const sim = await rpc.simulate(tx.toXDR());
      if (sim.error) throw new ChainError(firstLine(sim.error), true);
      const entries = (sim.results?.[0]?.auth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64'));
      const mine = entries.filter((e) => e.credentials().switch().name === 'sorobanCredentialsAddress'
        && Address.fromScAddress(e.credentials().address().address()).toString() === wallet);
      if (mine.length !== 1 || entries.length !== 1) throw new ChainError('unexpected signatures needed', true);
      const entry = mine[0];
      const creds = entry.credentials().address();
      const expiresAtLedger = sim.latestLedger + SIGN_WINDOW_LEDGERS;
      creds.signatureExpirationLedger(expiresAtLedger);
      const payload = hash(
        xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId,
            nonce: creds.nonce(),
            signatureExpirationLedger: expiresAtLedger,
            invocation: entry.rootInvocation(),
          }),
        ).toXDR(),
      );
      return {
        txXdr: tx.toXDR(),
        authXdr: entry.toXDR('base64'),
        challenge: authDigest(wallet, payload, ruleIds),
        ruleIds,
        expiresAtLedger,
      };
    },

    async finish(prepared, signer, sigData) {
      const entry = xdr.SorobanAuthorizationEntry.fromXDR(prepared.authXdr, 'base64');
      entry.credentials().address().signature(authPayloadVal(signer, sigData, prepared.ruleIds));
      const old = xdr.TransactionEnvelope.fromXDR(prepared.txXdr, 'base64');
      const func = old.v1().tx().operations()[0].body().invokeHostFunctionOp().hostFunction();
      // A fresh transaction (sequence and time limit) around the same call and the signed auth.
      const tx = await build(Operation.invokeHostFunction({ func, auth: [entry] }));
      return simulateSignSend(tx, true);
    },

    async read(contractId, fn, args) {
      const account = new Account(relayerId, '0');
      const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: config.passphrase })
        .addOperation(new Contract(contractId).call(fn, ...args))
        .setTimeout(60)
        .build();
      const sim = await rpc.simulate(tx.toXDR());
      if (sim.error) throw new ChainError(firstLine(sim.error), true);
      const out = sim.results?.[0]?.xdr;
      if (!out) throw new ChainError('no result');
      return scValToNative(xdr.ScVal.fromXDR(out, 'base64')) as never;
    },

    async status(txHash) {
      try {
        const s = await rpc.status(txHash);
        let feeStroops: number | null = null;
        if (s.resultXdr) {
          try {
            feeStroops = Number(xdr.TransactionResult.fromXDR(s.resultXdr, 'base64').feeCharged().toString());
          } catch {
            feeStroops = null;
          }
        }
        return { status: s.status, feeStroops };
      } catch (error) {
        if (error instanceof RpcError) return { status: 'NOT_FOUND', feeStroops: null };
        throw error;
      }
    },
  };
}

/** A new random salt for a wallet (kept with it, so a retry deploys at the same address). */
export const newSalt = () => randomBytes(32);

const firstLine = (s: string) => s.split('\n')[0].slice(0, 300);
