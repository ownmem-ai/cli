/** Copied byte-for-byte (below this line) from ownmem-app/lib/device-link.ts — keep in sync. */
/**
 * Device link (fast sign-up phases 4–5): a device that already holds the vault hands its DEK to a new device
 * (browser or the ownmem CLI) through the server, which only relays public keys and ciphertext.
 *
 * v2 (current) — hybrid post-quantum KEM:
 *   new device:  ECDH P-256 key pair (WebCrypto) + ML-KEM-768 key pair (FIPS 203, @noble/post-quantum); sends both
 *                public keys. fingerprint = SHA-256("ownmem/device-link/v2|fingerprint|" ‖ ecdhPub ‖ kemPub), put
 *                in the approval URL's #fragment (QR code / auto-opened link), which browsers never send to a server.
 *   approver:    checks the full fingerprint against the keys the server relayed (so a server that swapped keys is
 *                caught). Only a hand-typed URL (no fragment) falls back to the 6-digit code derived from it.
 *                ephemeral ECDH + ML-KEM encapsulation → HKDF-SHA256(ikm = ss_ecdh ‖ ss_mlkem,
 *                salt = SHA-256(transcript: id, both new-device keys, approver key, KEM ciphertext),
 *                info = "ownmem/device-link/v2|<id>") → AES-256-GCM(DEK), AAD = "ownmem/device-link/v2|<id>".
 *   new device:  same ECDH + ML-KEM decapsulation + HKDF → opens the DEK, then checks it against the vault.
 *   The DEK stays secret unless BOTH ECDH P-256 and ML-KEM-768 are broken ("harvest now, decrypt later" safe as
 *   long as ML-KEM holds; still classically safe if the young ML-KEM implementation had a flaw).
 *
 * v1 (DEPRECATED, accepted only for ownmem CLI ≤ 0.1.2): ECDH P-256 only; code = 6 digits of SHA-256(label ‖ pub),
 *   typed on the approver; HKDF("ownmem/device-link/v1|<id>") → AES-256-GCM(DEK), AAD = id. A 6-digit code alone
 *   can be matched by a malicious relay grinding key pairs, so remove v1 once 0.1.2 is gone.
 *
 * WebCrypto + @noble/post-quantum only (no custom primitives). Also copied into ownmem-cli (src/core/device-link.ts)
 * byte-for-byte.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export const ECDH_PUB_BYTES = 65;
export const KEM_PUB_BYTES = 1184;
export const KEM_CT_BYTES = 1088;

function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64url = (b: Uint8Array) => toB64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** 4-byte big-endian length prefix, so transcript fields can't be shifted into each other. */
function lp(b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 + b.length);
  new DataView(out.buffer).setUint32(0, b.length);
  out.set(b, 4);
  return out;
}
const sha256 = async (b: Uint8Array<ArrayBuffer>) => new Uint8Array(await subtle().digest("SHA-256", b));
function bytesOf(b64: unknown, len: number, what: string): Uint8Array<ArrayBuffer> {
  let raw: Uint8Array<ArrayBuffer>;
  try { raw = fromB64(String(b64)); } catch { throw new Error(`Invalid ${what}.`); }
  if (raw.length !== len) throw new Error(`Invalid ${what}.`);
  return raw;
}
function sixDigits(h: Uint8Array): string {
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, "0");
}

export type LinkKeyPair = { privateKey: CryptoKey; publicKeyB64: string };
export type LinkKeyPairV2 = LinkKeyPair & { kemPublicKeyB64: string; kemSecretKey: Uint8Array };

/** ECDH P-256 key pair (v1 request key; also the approver's ephemeral key in both versions). */
export async function newLinkKeyPair(): Promise<LinkKeyPair> {
  const kp = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicKeyB64: toB64(raw) };
}

/** v2 request keys: ECDH P-256 + ML-KEM-768. */
export async function newLinkKeyPairV2(): Promise<LinkKeyPairV2> {
  const ec = await newLinkKeyPair();
  const kem = ml_kem768.keygen();
  return { ...ec, kemPublicKeyB64: toB64(kem.publicKey), kemSecretKey: kem.secretKey };
}

/** @deprecated v1 only (CLI ≤ 0.1.2). 6-digit comparison code for a P-256 public key. */
export async function linkCode(publicKeyB64: string): Promise<string> {
  return sixDigits(await sha256(concat(enc.encode("ownmem/device-link/v1|"), fromB64(publicKeyB64))));
}

/** v2: full SHA-256 fingerprint (base64url, 43 chars) of BOTH public keys of the new device. Goes in the URL #fragment. */
export async function linkFingerprint(publicKeyB64: string, kemPublicKeyB64: string): Promise<string> {
  return b64url(await fingerprintBytes(publicKeyB64, kemPublicKeyB64));
}
async function fingerprintBytes(publicKeyB64: string, kemPublicKeyB64: string) {
  return sha256(concat(enc.encode("ownmem/device-link/v2|fingerprint|"), bytesOf(publicKeyB64, ECDH_PUB_BYTES, "device key"), bytesOf(kemPublicKeyB64, KEM_PUB_BYTES, "device key")));
}

/** v2: 6-digit code from the fingerprint — the weaker fallback check when the approval URL was typed without its #fragment. */
export async function linkCodeV2(publicKeyB64: string, kemPublicKeyB64: string): Promise<string> {
  return sixDigits(await fingerprintBytes(publicKeyB64, kemPublicKeyB64));
}

/** Approval URL; v2 carries the fingerprint in the #fragment (never sent to the server). */
export function approvalUrl(origin: string, id: string, fingerprint?: string): string {
  return `${origin}/chat/approve?r=${encodeURIComponent(id)}${fingerprint ? `#k=${fingerprint}` : ""}`;
}
/** The fingerprint from an approval URL's fragment ("#k=…"), or null. */
export function fingerprintFromHash(hash: string): string | null {
  const m = /(?:^#|&)k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(hash);
  return m ? m[1] : null;
}

async function importPub(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (raw.length !== ECDH_PUB_BYTES || raw[0] !== 4) throw new Error("Invalid device key.");
  return subtle().importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
}
async function ecdh(privateKey: CryptoKey, peerPubB64: string): Promise<Uint8Array<ArrayBuffer>> {
  let raw: Uint8Array<ArrayBuffer>;
  try { raw = fromB64(peerPubB64); } catch { throw new Error("Invalid device key."); }
  return new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: await importPub(raw) }, privateKey, 256));
}

/** @deprecated v1 key schedule. */
async function aesKey(privateKey: CryptoKey, peerPubB64: string, id: string): Promise<CryptoKey> {
  const shared = await ecdh(privateKey, peerPubB64);
  const base = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  shared.fill(0);
  return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(`ownmem/device-link/v1|${id}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** @deprecated v1 (CLI ≤ 0.1.2). Approver: encrypt the DEK for the new device's P-256 public key. */
export async function sealDekForDevice(newDevicePubB64: string, dek: Uint8Array, id: string): Promise<{ approverPub: string; ciphertext: string }> {
  const eph = await newLinkKeyPair();
  const key = await aesKey(eph.privateKey, newDevicePubB64, id);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, key, dek as BufferSource));
  return { approverPub: eph.publicKeyB64, ciphertext: toB64(concat(iv, ct)) };
}

/** @deprecated v1. New device: open the DEK the approver sealed. Throws on any mismatch. */
export async function openDekFromApprover(own: LinkKeyPair, approverPubB64: string, ciphertextB64: string, id: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await aesKey(own.privateKey, approverPubB64, id);
  const raw = fromB64(ciphertextB64);
  const pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(id) }, key, raw.subarray(12)));
  if (pt.length !== 32) throw new Error("Unexpected key length.");
  return pt;
}

/** v2 key schedule: both shared secrets into HKDF, salted with a hash of everything both sides exchanged. */
async function aesKeyV2(ssEcdh: Uint8Array, ssKem: Uint8Array, t: { id: string; newPub: string; newKemPub: string; approverPub: string; kemCt: Uint8Array }): Promise<CryptoKey> {
  const transcript = await sha256(concat(
    enc.encode("ownmem/device-link/v2|transcript"),
    lp(enc.encode(t.id)),
    lp(bytesOf(t.newPub, ECDH_PUB_BYTES, "device key")),
    lp(bytesOf(t.newKemPub, KEM_PUB_BYTES, "device key")),
    lp(bytesOf(t.approverPub, ECDH_PUB_BYTES, "approver key")),
    lp(t.kemCt),
  ));
  const ikm = concat(ssEcdh, ssKem);
  const base = await subtle().importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  ikm.fill(0);
  return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: transcript, info: enc.encode(`ownmem/device-link/v2|${t.id}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export type SealedV2 = { v: 2; approverPub: string; kemCt: string; ciphertext: string };

/** v2 approver: encrypt the DEK for the new device's ECDH + ML-KEM public keys. */
export async function sealDekForDeviceV2(newPubB64: string, newKemPubB64: string, dek: Uint8Array, id: string): Promise<SealedV2> {
  const kemPub = bytesOf(newKemPubB64, KEM_PUB_BYTES, "device key");
  const eph = await newLinkKeyPair();
  const ssEcdh = await ecdh(eph.privateKey, newPubB64);
  let kem: { cipherText: Uint8Array; sharedSecret: Uint8Array };
  try { kem = ml_kem768.encapsulate(kemPub); } catch { throw new Error("Invalid device key."); }
  const kemCt = concat(kem.cipherText);
  const key = await aesKeyV2(ssEcdh, kem.sharedSecret, { id, newPub: newPubB64, newKemPub: newKemPubB64, approverPub: eph.publicKeyB64, kemCt });
  ssEcdh.fill(0);
  kem.sharedSecret.fill(0);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`ownmem/device-link/v2|${id}`) }, key, dek as BufferSource));
  return { v: 2, approverPub: eph.publicKeyB64, kemCt: toB64(kemCt), ciphertext: toB64(concat(iv, ct)) };
}

/** v2 new device: open the DEK the approver sealed. Throws on any mismatch. */
export async function openDekFromApproverV2(own: LinkKeyPairV2, approverPubB64: string, kemCtB64: string, ciphertextB64: string, id: string): Promise<Uint8Array<ArrayBuffer>> {
  const kemCt = bytesOf(kemCtB64, KEM_CT_BYTES, "approval");
  const ssEcdh = await ecdh(own.privateKey, approverPubB64);
  const ssKem = ml_kem768.decapsulate(kemCt, own.kemSecretKey); // implicit rejection: a bad ciphertext gives a wrong key
  const key = await aesKeyV2(ssEcdh, ssKem, { id, newPub: own.publicKeyB64, newKemPub: own.kemPublicKeyB64, approverPub: approverPubB64, kemCt });
  ssEcdh.fill(0);
  ssKem.fill(0);
  const raw = fromB64(ciphertextB64);
  const pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(`ownmem/device-link/v2|${id}`) }, key, raw.subarray(12)));
  if (pt.length !== 32) throw new Error("Unexpected key length.");
  return pt;
}
