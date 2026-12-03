import { randomBytes } from 'node:crypto';
import { Address, Asset, nativeToScVal, Operation } from '@stellar/stellar-sdk';
import { wasmHash, type EscrowChain } from './chain';
import type { EscrowService } from './service';

/**
 * Puts the contract on Testnet: its code, then one of it, with Wheelers' own accounts and the rules of the SOW (20% when
 * the rider cancels after the driver arrived, three hours). Returns its ID, for ESCROW_CONTRACT_ID.
 */
export async function deployEscrow(service: EscrowService, wasm: Buffer, options: { usdcIssuer: string; networkPassphrase: string; cancelFeeBps?: number; expirySecs?: number }): Promise<{ contractId: string; wasmHash: string; txs: string[] }> {
  const chain: EscrowChain = service.chain;
  await service.prepareAccounts();
  const [operator, admin, treasury] = await Promise.all([service.accounts.operator(), service.accounts.admin(), service.accounts.treasury()]);
  const hash = wasmHash(wasm);
  const txs: string[] = [];
  const run = async (what: string, operation: Parameters<EscrowChain['prepareHost']>[0]) => {
    const prepared = await chain.prepareHost(operation);
    if (!(await service.sendAndSee(prepared))) throw new Error(`${what} did not go through (${prepared.hash})`);
    txs.push(prepared.hash);
    return prepared.returns;
  };
  await run('uploading the code', Operation.uploadContractWasm({ wasm }));
  const token = new Asset('USDC', options.usdcIssuer).contractId(options.networkPassphrase);
  const contractId = await run('creating the contract', Operation.createCustomContract({
    address: new Address(operator.publicKey()), wasmHash: Buffer.from(hash, 'hex'), salt: randomBytes(32),
    constructorArgs: [
      new Address(admin.publicKey()).toScVal(), new Address(operator.publicKey()).toScVal(), new Address(treasury.publicKey()).toScVal(), new Address(token).toScVal(),
      nativeToScVal(options.cancelFeeBps ?? 2_000, { type: 'u32' }), nativeToScVal(BigInt(options.expirySecs ?? 3 * 3600), { type: 'u64' }),
    ],
  }));
  if (!contractId) throw new Error('the contract was created but its ID was not returned');
  return { contractId, wasmHash: hash, txs };
}

/**
 * Puts one of the upgradable contracts on Testnet beside the escrow: `trip-split` (the admin and the escrow's ID) or
 * `driver-reputation` (the admin, the escrow's ID and the split contract's). Returns its ID.
 */
export async function deployBeside(service: EscrowService, wasm: Buffer, contractIds: string[]): Promise<{ contractId: string; wasmHash: string; txs: string[] }> {
  const chain: EscrowChain = service.chain;
  await service.prepareAccounts();
  const [operator, admin] = await Promise.all([service.accounts.operator(), service.accounts.admin()]);
  const hash = wasmHash(wasm);
  const txs: string[] = [];
  const run = async (what: string, operation: Parameters<EscrowChain['prepareHost']>[0]) => {
    const prepared = await chain.prepareHost(operation);
    if (!(await service.sendAndSee(prepared))) throw new Error(`${what} did not go through (${prepared.hash})`);
    txs.push(prepared.hash);
    return prepared.returns;
  };
  await run('uploading the code', Operation.uploadContractWasm({ wasm }));
  const contractId = await run('creating the contract', Operation.createCustomContract({
    address: new Address(operator.publicKey()), wasmHash: Buffer.from(hash, 'hex'), salt: randomBytes(32),
    constructorArgs: [new Address(admin.publicKey()).toScVal(), ...contractIds.map((id) => new Address(id).toScVal())],
  }));
  if (!contractId) throw new Error('the contract was created but its ID was not returned');
  return { contractId, wasmHash: hash, txs };
}

export interface SetupLine { ok: boolean; what: string; detail?: string }

/**
 * Before going live: do the contracts named in .env belong together, and to THIS server's keys? Read-only. A contract
 * deployed from another machine (another master seed) has another operator, and every lock would be refused; a split or
 * rating contract deployed against another escrow would follow the wrong one. Each line says what was checked.
 */
export async function checkSetup(service: EscrowService, networkPassphrase: string): Promise<SetupLine[]> {
  const { chain, config } = service;
  const lines: SetupLine[] = [];
  const say = (ok: boolean, what: string, detail?: string) => { lines.push({ ok, what, ...(detail ? { detail } : {}) }); };
  const [operator, admin, treasury] = (await Promise.all([service.accounts.operator(), service.accounts.admin(), service.accounts.treasury()])).map((k) => k.publicKey());
  // Why a contract could not be read is said as it is: "no such contract" would be a guess.
  let why = '';
  const record = async (id: string, fn = 'config') => { try { why = ''; return (await chain.read(id, fn)) as Record<string, unknown> | null; } catch (error) { why = (error instanceof Error ? error.message : String(error)).slice(0, 160); return null; } };
  const xlm = async (key: string) => { try { return await chain.xlm(key); } catch { return null; } };
  // The operator first: every read is made in its name, so without it nothing below can be told.
  const held = await xlm(operator!);
  say(held !== null && held >= 100_000_000n, 'the operator account is open with 10 XLM or more (it carries the reserves)', held === null ? `${operator} is not open on this network` : `${Number(held) / 1e7} XLM`);
  if (held === null) { say(false, 'the contracts can be read', 'not until the operator account is open: run npm run escrow -- status once, then check again'); return lines; }
  const same = (what: string, has: unknown, wants: string) => say(has === wants, what, has === wants ? undefined : `the contract has ${String(has)}, this server has ${wants}`);

  const escrow = await record(config.contractId);
  if (!escrow) say(false, 'the escrow answers at ESCROW_CONTRACT_ID', why || 'it returned nothing');
  else {
    say(true, 'the escrow answers at ESCROW_CONTRACT_ID');
    same('the escrow\'s operator is this server\'s', escrow.operator, operator!);
    same('the escrow\'s admin is this server\'s', escrow.admin, admin!);
    same('the escrow\'s commission account is this server\'s treasury', escrow.treasury, treasury!);
    same('the escrow is paid in the USDC this server uses', escrow.token, new Asset('USDC', config.usdcIssuer).contractId(networkPassphrase));
    say(escrow.paused !== true, 'the escrow is not paused');
  }
  if (config.splitContractId) {
    const split = await record(config.splitContractId);
    if (!split) say(false, 'the split contract answers at ESCROW_SPLIT_CONTRACT_ID', why || 'it returned nothing');
    else {
      same('the split contract stands in front of THIS escrow', split.escrow, config.contractId);
      same('the split contract\'s admin is this server\'s', split.admin, admin!);
    }
  }
  if (config.reputationContractId) {
    const rep = await record(config.reputationContractId);
    if (!rep) say(false, 'the rating contract answers at REPUTATION_CONTRACT_ID', why || 'it returned nothing');
    else {
      same('the rating contract reads THIS escrow', rep.escrow, config.contractId);
      if (config.splitContractId) same('the rating contract reads THIS split contract', rep.split, config.splitContractId);
      else say(false, 'the rating contract has a split contract to read', 'ESCROW_SPLIT_CONTRACT_ID is not set');
    }
  }
  // Who pays the fees: there, open, and with something to pay with.
  if (config.relayer) {
    const payer = await chain.payer().catch(() => null);
    if (!payer) say(false, 'the relayer answers', `nothing at ${config.relayer.url}, or RELAYER_API_KEY is not its key`);
    else {
      const has = await xlm(payer);
      say(has !== null && has >= 50_000_000n, 'the relayer\'s account is open with 5 XLM or more', has === null ? `${payer} is not open: fund it, then restart the relayer` : `${Number(has) / 1e7} XLM`);
    }
  }
  return lines;
}
