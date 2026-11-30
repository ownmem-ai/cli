/**
 * Copied from ownmem-app/lib/crypto.ts (recovery-phrase helpers removed: the CLI never handles the
 * recovery phrase). Keep byte-compatible with the web client: same KDF, HKDF labels, AAD and blob format.
 *
 * Client-side key hierarchy (runs in the browser; also in Node for tests).
 *
 *   passphrase --Argon2id(salt)--> master --HKDF--> KEK (AES-256-GCM, wraps DEK)
 *                                         \-HKDF--> authKey (hex; Better Auth "password")
 *   BIP39 phrase entropy --HKDF--> recovery KEK (wraps DEK, second copy)
 *                         \-HKDF--> recovery auth key (proves possession to server)
 *   DEK = 32 random bytes, generated here, never leaves the browser unwrapped.
 *
 * The passphrase, recovery phrase, KEKs and DEK never leave this module's callers
 * in the browser. Only wrapped DEKs, the salt/params and auth keys go to the server.
 */
import { argon2id } from "hash-wasm";

export type KdfParams = { alg: "argon2id"; m: number; t: number; p: number };

/** 64 MiB, 3 passes. Tests pass cheaper params explicitly. */
export const DEFAULT_KDF: KdfParams = { alg: "argon2id", m: 65536, t: 3, p: 1 };

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
  return b;
}

export function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return toHex(new Uint8Array(await subtle().digest("SHA-256", bytes as BufferSource)));
}

async function hkdfBits(ikm: Uint8Array, info: string, bits = 256): Promise<Uint8Array<ArrayBuffer>> {
  const base = await subtle().importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const out = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(info) },
    base,
    bits,
  );
  return new Uint8Array(out);
}

async function importAesKey(raw: Uint8Array, usages: KeyUsage[] = ["encrypt", "decrypt"]): Promise<CryptoKey> {
  return subtle().importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, usages);
}

export type DerivedKeys = { kek: CryptoKey; authKey: string };

export async function deriveFromPassphrase(
  passphrase: string,
  saltB64: string,
  params: KdfParams = DEFAULT_KDF,
): Promise<DerivedKeys> {
  if (params.alg !== "argon2id") throw new Error(`Unsupported KDF: ${params.alg}`);
  const master = await argon2id({
    password: passphrase,
    salt: fromB64(saltB64),
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength: 32,
    outputType: "binary",
  });
  const kek = await importAesKey(await hkdfBits(master, "ownmem/kek/v1"));
  const authKey = toHex(await hkdfBits(master, "ownmem/auth/v1"));
  master.fill(0);
  return { kek, authKey };
}

// ---------- vault proof ----------

/**
 * Proof of holding the DEK, for sensitive server calls (account deletion, MCP consent/token, key-slot and
 * blob writes). One-way (HKDF) so it can't decrypt anything; the server stores only SHA-256 of it.
 * Every device that can unlock the vault derives the same value.
 */
export async function deriveVaultProof(dek: Uint8Array): Promise<string> {
  return toHex(await hkdfBits(dek, "ownmem/vault-proof/v1"));
}

// ---------- DEK ----------

export function generateDek(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

export async function dekKey(dek: Uint8Array): Promise<CryptoKey> {
  return importAesKey(dek);
}

/** AES-256-GCM: base64(iv(12) || ciphertext+tag). */
export async function wrapDek(kek: CryptoKey, dek: Uint8Array): Promise<string> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("ownmem/dek/v1") }, kek, dek as BufferSource),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return toB64(out);
}

export class WrongKeyError extends Error {
  constructor(msg = "Wrong passphrase or recovery phrase.") {
    super(msg);
    this.name = "WrongKeyError";
  }
}

export async function unwrapDek(kek: CryptoKey, wrappedB64: string): Promise<Uint8Array<ArrayBuffer>> {
  const raw = fromB64(wrappedB64);
  try {
    const pt = await subtle().decrypt(
      { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode("ownmem/dek/v1") },
      kek,
      raw.subarray(12),
    );
    return new Uint8Array(pt);
  } catch {
    throw new WrongKeyError();
  }
}

// ---------- generic sealed records (local IndexedDB copies) ----------

export async function sealJson(key: CryptoKey, value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  return sealBytes(key, enc.encode(JSON.stringify(value)));
}
export async function openJson<T>(key: CryptoKey, sealed: Uint8Array): Promise<T> {
  return JSON.parse(dec.decode(await openBytes(key, sealed))) as T;
}

export async function sealBytes(key: CryptoKey, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, plaintext as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}
export async function openBytes(key: CryptoKey, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(
      await subtle().decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12) as BufferSource }, key, sealed.subarray(12) as BufferSource),
    );
  } catch {
    throw new WrongKeyError("Decryption failed (wrong key or corrupted data).");
  }
}

// ---------- padded vault blob ----------

export const BLOB_MAGIC = enc.encode("OMV1");
export const PAD_BUCKET = 64 * 1024;
const HEADER = 4 + 12; // magic + iv
const TAG = 16;
const LEN = 4;

/** Ciphertext size for a payload of n bytes, rounded up to the next 64 KiB bucket. */
export function paddedBlobSize(n: number, bucket = PAD_BUCKET): number {
  const min = HEADER + LEN + n + TAG;
  return Math.ceil(min / bucket) * bucket;
}

/** Encrypt payload into "OMV1" || iv || AES-GCM(len(4,BE) || payload || zero padding), total size a multiple of 64 KiB. */
export async function encryptBlob(key: CryptoKey, payload: Uint8Array, bucket = PAD_BUCKET): Promise<Uint8Array<ArrayBuffer>> {
  const total = paddedBlobSize(payload.length, bucket);
  const inner = new Uint8Array(total - HEADER - TAG);
  new DataView(inner.buffer).setUint32(0, payload.length, false);
  inner.set(payload, LEN);
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv, additionalData: BLOB_MAGIC }, key, inner as BufferSource),
  );
  const out = new Uint8Array(HEADER + ct.length);
  out.set(BLOB_MAGIC);
  out.set(iv, 4);
  out.set(ct, HEADER);
  return out;
}

export async function decryptBlob(key: CryptoKey, blob: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  for (let i = 0; i < 4; i++) if (blob[i] !== BLOB_MAGIC[i]) throw new Error("Not an ownmem vault blob (bad magic).");
  let inner: Uint8Array;
  try {
    inner = new Uint8Array(
      await subtle().decrypt({ name: "AES-GCM", iv: blob.subarray(4, 16) as BufferSource, additionalData: BLOB_MAGIC }, key, blob.subarray(HEADER) as BufferSource),
    );
  } catch {
    throw new WrongKeyError("Vault blob decryption failed (wrong key or corrupted data).");
  }
  const len = new DataView(inner.buffer, inner.byteOffset).getUint32(0, false);
  if (len > inner.length - LEN) throw new Error("Corrupted vault blob (length field out of range).");
  return inner.slice(LEN, LEN + len);
}
