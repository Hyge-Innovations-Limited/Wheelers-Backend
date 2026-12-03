#!/usr/bin/env node
/**
 * Makes the relayer's key and secrets, once (infra/relayer/.env and infra/relayer/config/keys/, neither committed).
 * Testnet only. Run again: it changes nothing and prints the same address.
 *
 *   npm run relayer:setup
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { ethers } = require('ethers');
const { Keypair } = require('../apps/api-gateway/node_modules/@stellar/stellar-sdk');

const dir = fileURLToPath(new URL('../infra/relayer/', import.meta.url));
const envFile = `${dir}.env`;
const keyFile = `${dir}config/keys/local-signer.json`;
const say = (...words) => console.log(...words);

async function main() {
  if (existsSync(envFile) !== existsSync(keyFile)) throw new Error('infra/relayer has a key without its secrets, or the other way round. Remove both (infra/relayer/.env and infra/relayer/config/keys) and run this again.');
  if (!existsSync(envFile)) {
    const seed = randomBytes(32);
    // The relayer's rule: 12 or more characters, upper and lower case, a number and a special character.
    const passphrase = `Wh-${randomBytes(18).toString('hex')}-A1!`;
    // The relayer reads an Ethereum-style keystore whose field is lowercase "crypto"; the 32 bytes inside are the Stellar seed.
    const made = JSON.parse(await new ethers.Wallet(`0x${seed.toString('hex')}`).encrypt(passphrase));
    const keystore = { address: made.address, id: made.id, version: made.version, crypto: made.Crypto ?? made.crypto };
    mkdirSync(`${dir}config/keys`, { recursive: true });
    writeFileSync(keyFile, JSON.stringify(keystore), { mode: 0o600 });
    writeFileSync(envFile, [
      `API_KEY=${randomUUID()}${randomUUID().slice(0, 8)}`,
      `WEBHOOK_SIGNING_KEY=${randomUUID()}${randomUUID().slice(0, 8)}`,
      `KEYSTORE_PASSPHRASE=${passphrase}`,
      // Not a secret: the account these keys are for, so this script can say it again without the passphrase.
      `RELAYER_ADDRESS=${Keypair.fromRawEd25519Seed(seed).publicKey()}`,
      '',
    ].join('\n'), { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    say('Made infra/relayer/.env and infra/relayer/config/keys/local-signer.json (neither is committed).');
  } else {
    say('Already set up: nothing changed.');
  }
  const env = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  say(`\nThe relayer's account (testnet):\n  ${env.RELAYER_ADDRESS}`);
  say('\nNext:');
  say(`  1. Open it with Friendbot:  curl "https://friendbot.stellar.org?addr=${env.RELAYER_ADDRESS}"`);
  say('  2. Start it:                npm run relayer:up');
  say('  3. In the gateway\'s .env, add RELAYER_URL=http://127.0.0.1:8087 and RELAYER_API_KEY= the API_KEY line of infra/relayer/.env');
  say('  4. Check it:                npm run escrow -- relayer');
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
