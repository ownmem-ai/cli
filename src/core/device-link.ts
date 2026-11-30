/** Copied byte-for-byte (below this line) from ownmem-app/lib/device-link.ts — keep in sync. */
/**
 * Device link (fast sign-up phases 4–5): a device that already holds the vault hands its DEK to a new device
 * (browser or the ownmem CLI) through the server, which only relays ciphertext.
 *
 *   new device:  ECDH P-256 key pair; sends its public key; shows code = 6 digits of SHA-256(label ‖ pub)
 *   approver:    user types that code (proves both screens see the SAME public key, so a server that swapped
 *                keys is caught); ephemeral ECDH → HKDF("ownmem/device-link/v1|<id>") → AES-256-GCM(DEK), AAD = id
 *   new device:  same ECDH + HKDF → opens the DEK, then checks it against the vault (blob or vault proof)
 *
 * WebCrypto only (no custom crypto). Also copied into ownmem-cli (src/core/device-link.ts) byte-for-byte.
 */
const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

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

export type LinkKeyPair = { privateKey: CryptoKey; publicKeyB64: string };

export async function newLinkKeyPair(): Promise<LinkKeyPair> {
  const kp = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicKeyB64: toB64(raw) };
}

/** 6-digit comparison code for a public key (shown on the new device, typed on the approver). */
export async function linkCode(publicKeyB64: string): Promise<string> {
  const h = new Uint8Array(await subtle().digest("SHA-256", new Uint8Array([...enc.encode("ownmem/device-link/v1|"), ...fromB64(publicKeyB64)])));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, "0");
}

async function importPub(b64: string): Promise<CryptoKey> {
  const raw = fromB64(b64);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("Invalid device key.");
  return subtle().importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []);
}

async function aesKey(privateKey: CryptoKey, peerPubB64: string, id: string): Promise<CryptoKey> {
  const shared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: await importPub(peerPubB64) }, privateKey, 256));
  const base = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  shared.fill(0);
  return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(`ownmem/device-link/v1|${id}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Approver: encrypt the DEK for the new device's public key. */
export async function sealDekForDevice(newDevicePubB64: string, dek: Uint8Array, id: string): Promise<{ approverPub: string; ciphertext: string }> {
  const eph = await newLinkKeyPair();
  const key = await aesKey(eph.privateKey, newDevicePubB64, id);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, key, dek as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return { approverPub: eph.publicKeyB64, ciphertext: toB64(out) };
}

/** New device: open the DEK the approver sealed. Throws on any mismatch. */
export async function openDekFromApprover(own: LinkKeyPair, approverPubB64: string, ciphertextB64: string, id: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await aesKey(own.privateKey, approverPubB64, id);
  const raw = fromB64(ciphertextB64);
  const pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(id) }, key, raw.subarray(12)));
  if (pt.length !== 32) throw new Error("Unexpected key length.");
  return pt;
}
