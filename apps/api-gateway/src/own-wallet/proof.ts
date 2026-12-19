import { createHash, createPublicKey, verify as verifySignature } from 'crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { getAddress, verifyMessage } from 'ethers';
import type { ChainName, OwnNetwork } from './config';

/**
 * Proving an address is the rider's: the phone signs a one-time message with
 * that chain's key, the server checks it. Nobody can link someone else's
 * address to their account, and the message itself says it cannot move coins.
 *
 *   Stellar: ed25519 over SEP-53 (sha256("Stellar Signed Message:\n" + message)), as Freighter signs
 *   Solana:  ed25519 over the message bytes, as Phantom's signMessage
 *   Base:    EIP-191 personal_sign, as MetaMask
 */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Decode(text: string): Uint8Array | null {
  if (!text || text.length > 120) return null;
  let n = 0n;
  for (const c of text) {
    const v = INDEX.get(c);
    if (v === undefined) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of text) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

/** An address written the one way we store it, or null when it is not an address on that chain. */
export function normalAddress(chain: ChainName, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (chain === 'stellar') return StrKey.isValidEd25519PublicKey(text) ? text : null;
  if (chain === 'solana') {
    const bytes = base58Decode(text);
    return bytes && bytes.length === 32 && base58Encode(bytes) === text ? text : null;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) return null;
  try {
    // A mixed-case address must carry a correct checksum; all one case is taken as written.
    return getAddress(text);
  } catch {
    return null;
  }
}

const CHAIN_LABEL: Record<ChainName, string> = { stellar: 'Stellar', solana: 'Solana', base: 'Base' };

/** The text the phone signs. The app writes exactly the same. */
export function proofMessage(chain: ChainName, network: OwnNetwork, address: string, code: string): string {
  return [
    'Wheelers wallet',
    `I own this ${CHAIN_LABEL[chain]} address. This does not move any coins.`,
    `Address: ${address}`,
    `Network: ${network}`,
    `Code: ${code}`,
  ].join('\n');
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

export function ed25519Verify(publicKey: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(publicKey)]), format: 'der', type: 'spki' });
    return verifySignature(null, Buffer.from(data), key, Buffer.from(signature));
  } catch {
    return false;
  }
}

/** SEP-53: what a Stellar wallet signs for a message. */
export function stellarMessageHash(message: string): Buffer {
  return createHash('sha256').update(Buffer.concat([Buffer.from('Stellar Signed Message:\n'), Buffer.from(message, 'utf8')])).digest();
}

function fromBase64(text: unknown): Uint8Array | null {
  if (typeof text !== 'string' || text.length > 200 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  return Uint8Array.from(Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

/** True when `signature` is `address`'s key signing `message` (Stellar/Solana: base64; Base: 0x hex). */
export function proves(chain: ChainName, address: string, message: string, signature: unknown): boolean {
  if (chain === 'base') {
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
    try {
      return verifyMessage(message, signature).toLowerCase() === address.toLowerCase();
    } catch {
      return false;
    }
  }
  const sig = fromBase64(signature);
  if (!sig) return false;
  if (chain === 'stellar') return ed25519Verify(StrKey.decodeEd25519PublicKey(address), stellarMessageHash(message), sig);
  const key = base58Decode(address);
  return Boolean(key) && ed25519Verify(key!, Buffer.from(message, 'utf8'), sig);
}
