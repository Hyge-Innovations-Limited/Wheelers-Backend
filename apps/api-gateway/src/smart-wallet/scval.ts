import { createHash } from 'crypto';
import { Address, xdr } from '@stellar/stellar-sdk';

/**
 * The wallet contract's types as Soroban values, exactly as the Rust
 * `#[contracttype]`s encode them: a struct is a map keyed by field name in
 * sorted order, an enum variant is a vec [Symbol(name), ...fields].
 * contracts/smart-wallet and OpenZeppelin stellar-accounts 0.8.0.
 */

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const i128 = (v: bigint) => {
  const lo = v & 0xffffffffffffffffn;
  const hi = v >> 64n;
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString(hi.toString()), lo: xdr.Uint64.fromString(lo.toString()) }));
};
/** A struct: fields sorted by name, as Soroban requires. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();

/** The most key data a signer may carry (OpenZeppelin MAX_EXTERNAL_KEY_SIZE). */
const MAX_KEY_DATA = 256;

/**
 * What the wallet stores for one passkey: the 65-byte P-256 public key, then
 * the credential id (so the app knows which passkey to ask for). A long
 * credential id is left off; the key alone still verifies.
 */
export function keyData(publicKey65: Uint8Array, credentialId: Uint8Array): Buffer {
  if (publicKey65.length !== 65 || publicKey65[0] !== 0x04) throw new Error('not an uncompressed P-256 key');
  const withId = Buffer.concat([Buffer.from(publicKey65), Buffer.from(credentialId)]);
  return withId.length <= MAX_KEY_DATA ? withId : Buffer.from(publicKey65);
}

/** Signer::External(verifier, key_data). */
export const signerVal = (verifierId: string, key: Uint8Array) =>
  xdr.ScVal.scvVec([sym('External'), new Address(verifierId).toScVal(), bytes(key)]);

/** CoinLimit { token, daily }. */
export const coinLimitVal = (token: string, daily: bigint) => struct({ daily: i128(daily), token: new Address(token).toScVal() });

export const addressVal = (a: string) => new Address(a).toScVal();
export const u32Val = u32;
export const i128Val = i128;
export const boolVal = (b: boolean) => xdr.ScVal.scvBool(b);
export const bytesNVal = (b: Uint8Array) => bytes(b);

/**
 * What a passkey signs (AuthDigestPreimage::digest): sha256 of the XDR of
 * { account, context_rule_ids, signature_payload }. Used as the WebAuthn challenge.
 */
export function authDigest(wallet: string, signaturePayload: Uint8Array, ruleIds: number[]): Buffer {
  const preimage = struct({
    account: new Address(wallet).toScVal(),
    context_rule_ids: xdr.ScVal.scvVec(ruleIds.map(u32)),
    signature_payload: bytes(signaturePayload),
  });
  return sha256(preimage.toXDR());
}

/** WebAuthnSigData { signature, authenticator_data, client_data }, as XDR bytes (the verifier reads it with from_xdr). */
export function webauthnSigData(signature64: Uint8Array, authenticatorData: Uint8Array, clientData: Uint8Array): Buffer {
  return struct({
    authenticator_data: bytes(authenticatorData),
    client_data: bytes(clientData),
    signature: bytes(signature64),
  }).toXDR();
}

/** AuthPayload { signers: Map<Signer, Bytes>, context_rule_ids }. */
export function authPayloadVal(signer: xdr.ScVal, sigData: Uint8Array, ruleIds: number[]): xdr.ScVal {
  return struct({
    context_rule_ids: xdr.ScVal.scvVec(ruleIds.map(u32)),
    signers: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signer, val: bytes(sigData) })]),
  });
}

// ── Passkey formats ──

const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/** A DER ECDSA signature (what phones return) as raw r‖s with low S (what Soroban's secp256r1_verify takes). */
export function derToRawLowS(der: Uint8Array): Buffer {
  const d = Buffer.from(der);
  if (d[0] !== 0x30) throw new Error('not a DER signature');
  let i = 2;
  if (d[1] & 0x80) i = 2 + (d[1] & 0x7f);
  const readInt = () => {
    if (d[i] !== 0x02) throw new Error('bad DER integer');
    const len = d[i + 1];
    const v = d.subarray(i + 2, i + 2 + len);
    i += 2 + len;
    return BigInt('0x' + (v.toString('hex') || '0'));
  };
  const r = readInt();
  let s = readInt();
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) throw new Error('signature out of range');
  if (s > P256_N / 2n) s = P256_N - s;
  const hex = (v: bigint) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
  return Buffer.concat([hex(r), hex(s)]);
}

/**
 * A COSE_Key (as @simplewebauthn stores in Passkey.publicKey) as an
 * uncompressed P-256 key, or null when it is not ES256 on P-256 (such a
 * passkey cannot sign for the wallet).
 */
export function coseToRawP256(cose: Uint8Array): Buffer | null {
  const map = decodeCborMap(Buffer.from(cose));
  if (!map) return null;
  const kty = map.get(1);
  const alg = map.get(3);
  const crv = map.get(-1);
  const x = map.get(-2);
  const y = map.get(-3);
  if (kty !== 2 || alg !== -7 || crv !== 1) return null;
  if (!(x instanceof Buffer) || !(y instanceof Buffer) || x.length !== 32 || y.length !== 32) return null;
  return Buffer.concat([Buffer.from([0x04]), x, y]);
}

/** Just enough CBOR for a COSE key: one map of small int keys to ints or byte strings. */
function decodeCborMap(b: Buffer): Map<number, number | Buffer> | null {
  let i = 0;
  const head = () => {
    const ib = b[i++];
    const major = ib >> 5;
    const info = ib & 0x1f;
    let val: number;
    if (info < 24) val = info;
    else if (info === 24) val = b[i++];
    else if (info === 25) {
      val = b.readUInt16BE(i);
      i += 2;
    } else if (info === 26) {
      val = b.readUInt32BE(i);
      i += 4;
    } else throw new Error('cbor: unsupported length');
    return { major, val };
  };
  const item = (): number | Buffer => {
    const { major, val } = head();
    if (major === 0) return val;
    if (major === 1) return -1 - val;
    if (major === 2) {
      const out = b.subarray(i, i + val);
      i += val;
      return Buffer.from(out);
    }
    throw new Error('cbor: unsupported item');
  };
  try {
    const { major, val } = head();
    if (major !== 5) return null;
    const out = new Map<number, number | Buffer>();
    for (let n = 0; n < val; n++) {
      const k = item();
      const v = item();
      if (typeof k !== 'number') return null;
      out.set(k, v);
    }
    return out;
  } catch {
    return null;
  }
}
