#!/usr/bin/env node
/**
 * The trip escrow on Stellar TESTNET (contracts/trip-escrow).
 *
 *   npm run escrow -- deploy            puts the contract on testnet; prints the line for .env
 *   npm run escrow -- deploy-split      the split contract (contracts/trip-split) beside it; needs ESCROW_CONTRACT_ID
 *   npm run escrow -- deploy-reputation the rating contract (contracts/driver-reputation); needs both IDs above
 *   npm run escrow -- status            Wheelers' accounts, the testers, what the contract holds
 *   npm run escrow -- relayer           the paymaster: its account, its XLM, what it has paid today
 *   npm run escrow -- check             before going live: do the contracts in .env belong together and to this server's keys
 *   npm run escrow -- fund 10           sends 10 test USDC from the treasury to each listed rider short of it
 *   npm run escrow -- sweep             drivers' test USDC back to the treasury, to go round again
 *
 * Test USDC comes from https://faucet.circle.com (Stellar Testnet), to the treasury address `status` prints.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { prisma } = require('@wheleers/db');
const { stellarConfigFromEnv } = require('../apps/api-gateway/dist/stellar/config.js');
const { createHorizonNetwork } = require('../apps/api-gateway/dist/stellar/network.js');
const { buildEscrow, TESTNET_USDC_ISSUER, usdcText } = require('../apps/api-gateway/dist/stellar/escrow/service.js');
const { deployEscrow, deployBeside, checkSetup } = require('../apps/api-gateway/dist/stellar/escrow/deploy.js');

const say = (...words) => console.log(...words);

async function main() {
  const [what = 'status', amount] = process.argv.slice(2);
  const stellar = stellarConfigFromEnv();
  if (!stellar) throw new Error('STELLAR_ENABLED is not true in .env.');
  const network = createHorizonNetwork(stellar);
  // Before the first deploy there is no contract yet: any ID will do to reach the accounts.
  const env = { ...process.env, ESCROW_ENABLED: 'true', ESCROW_CONTRACT_ID: process.env.ESCROW_CONTRACT_ID || 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' };
  const escrow = buildEscrow(stellar, (key) => network.fund(key), env);
  if (!escrow) throw new Error('The escrow settings in .env are not right (see above).');

  if (what === 'deploy') {
    const wasm = readFileSync(new URL('../contracts/wasm/trip_escrow.wasm', import.meta.url));
    say('Putting the contract on testnet (about a minute)…');
    const done = await deployEscrow(escrow, wasm, { usdcIssuer: process.env.ESCROW_USDC_ISSUER || TESTNET_USDC_ISSUER, networkPassphrase: stellar.networkPassphrase });
    say(`Code hash  ${done.wasmHash}`);
    for (const tx of done.txs) say(`           https://stellar.expert/explorer/testnet/tx/${tx}`);
    say(`Contract   https://stellar.expert/explorer/testnet/contract/${done.contractId}`);
    say('\nPut this in .env:\n');
    say(`ESCROW_CONTRACT_ID=${done.contractId}`);
    return;
  }

  if (what === 'deploy-split' || what === 'deploy-reputation') {
    const split = what === 'deploy-split';
    const [escrowId, splitId] = [process.env.ESCROW_CONTRACT_ID, process.env.ESCROW_SPLIT_CONTRACT_ID];
    if (!escrowId) throw new Error('ESCROW_CONTRACT_ID is not in .env: the escrow comes first.');
    if (!split && !splitId) throw new Error('ESCROW_SPLIT_CONTRACT_ID is not in .env: the split contract comes first.');
    const wasm = readFileSync(new URL(`../contracts/wasm/${split ? 'trip_split' : 'driver_reputation'}.wasm`, import.meta.url));
    say(`Putting the ${split ? 'split' : 'rating'} contract on testnet (about a minute)…`);
    const done = await deployBeside(escrow, wasm, split ? [escrowId] : [escrowId, splitId]);
    say(`Code hash  ${done.wasmHash}`);
    for (const tx of done.txs) say(`           https://stellar.expert/explorer/testnet/tx/${tx}`);
    say(`Contract   https://stellar.expert/explorer/testnet/contract/${done.contractId}`);
    say('\nPut this in .env:\n');
    say(`${split ? 'ESCROW_SPLIT_CONTRACT_ID' : 'REPUTATION_CONTRACT_ID'}=${done.contractId}`);
    return;
  }

  if (what === 'check') {
    if (!process.env.ESCROW_CONTRACT_ID) throw new Error('ESCROW_CONTRACT_ID is not in .env.');
    const lines = await checkSetup(escrow, stellar.networkPassphrase);
    for (const l of lines) say(`${l.ok ? 'ok   ' : 'WRONG'} ${l.what}${l.detail ? `: ${l.detail}` : ''}`);
    const wrong = lines.filter((l) => !l.ok).length;
    say(wrong ? `\n${wrong} to put right before any fare goes through it.` : '\nAll as it should be.');
    if (wrong) process.exitCode = 1;
    return;
  }
  if (what === 'relayer') {
    if (!escrow.config.relayer) throw new Error('RELAYER_URL is not in .env: the operator pays the fees.');
    const { escrowClient } = require('@wheleers/db');
    const address = await escrow.chain.payer();
    if (!address) throw new Error(`The relayer at ${escrow.config.relayer.url} did not answer. Is it running, and is RELAYER_API_KEY its key?`);
    const balance = await escrow.chain.xlm(address);
    say(`relayer    ${address}`);
    say(balance === null ? 'its account is not open on testnet yet: fund it (Friendbot), then restart the relayer' : `holds      ${Number(balance) / 1e7} XLM`);
    const day = new Date(); day.setUTCHours(0, 0, 0, 0);
    for (const r of await escrowClient.feeTotals(day)) say(`today      ${r.kind.padEnd(18)} ${String(r.count).padStart(4)} ${r.status === 'PAID' ? `${Number(r.feeStroops) / 1e7} XLM` : 'refused'}`);
    say(`rules      at most ${escrow.config.maxFeeStroops / 1e7} XLM a transaction, ${escrow.config.dailyPerAccount} a day for one rider or driver`);
    return;
  }

  await escrow.prepareAccounts();
  const treasury = await escrow.accounts.treasury();
  const line = async (key) => usdcText((await escrow.chain.usdc(key)) ?? 0n);
  if (what === 'status') {
    for (const role of ['operator', 'admin', 'treasury']) say(role.padEnd(9), (await escrow.accounts[role]()).publicKey());
    say(`treasury holds ${await line(treasury.publicKey())} USDC`);
    if (process.env.ESCROW_CONTRACT_ID) say(`contract holds ${usdcText(await escrow.chain.contractUsdc())} USDC · ${process.env.ESCROW_CONTRACT_ID}`);
    for (const t of await escrow.testers()) say(`${(t.name ?? '').padEnd(24)} ${t.role.padEnd(7)} ${t.usdc === null ? 'not ready yet' : `${usdcText(t.usdc)} USDC`}  ${t.publicKey ?? ''}`);
    return;
  }
  if (what === 'fund') {
    const each = BigInt(Math.round(Number(amount) * 1e7) || 0);
    if (each <= 0n) throw new Error('Say how much: npm run escrow -- fund 10');
    for (const t of (await escrow.testers()).filter((x) => x.role === 'RIDER' && x.usdc !== null && x.usdc < each)) {
      const ok = await escrow.sendAndSee(await escrow.chain.prepareUsdc(treasury, t.publicKey, each - t.usdc));
      say(`${t.name ?? t.publicKey}: ${ok ? `now ${usdcText(each)} USDC` : 'not sent'}`);
    }
    return;
  }
  if (what === 'sweep') {
    for (const t of (await escrow.testers()).filter((x) => x.role === 'DRIVER' && x.usdc)) {
      const ok = await escrow.sendAndSee(await escrow.chain.prepareUsdc(await escrow.signerFor(t.publicKey), treasury.publicKey(), t.usdc));
      say(`${t.name ?? t.publicKey}: ${ok ? `${usdcText(t.usdc)} USDC back` : 'not sent'}`);
    }
    return;
  }
  throw new Error('Use: deploy, deploy-split, deploy-reputation, status, relayer, check, fund or sweep.');
}

main()
  .catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
