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
