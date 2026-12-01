/**
 * Login / unlock / key handling. Key derivation is byte-for-byte the web client's
 * (ownmem-app/lib/vault.ts login()): kdf(email) → Argon2id → HKDF → { KEK, authKey };
 * sign in with authKey; GET /api/vault → unwrap DEK with KEK.
 */
import fs from "node:fs";
import { deriveFromPassphrase, deriveVaultProof, unwrapDek, toB64, fromB64, dekKey, WrongKeyError } from "./core/crypto.js";
import { AuthError, HttpError, VaultClient } from "./api.js";
import { saveSecrets, loadSecrets, type Secrets } from "./secrets.js";
import { linkCode, newLinkKeyPair, openDekFromApprover } from "./core/device-link.js";
import { loadState, saveState, shortHost, UserError, type State } from "./state.js";
import { deviceFolder } from "./core/layout.js";
import { randomBytes, toHex } from "./core/crypto.js";

/** `proof` = vault proof (HKDF of the DEK) for vault overwrites; derived locally, the server stores only its hash. */
export type Unlocked = { state: State; secrets: Secrets; client: VaultClient; dek: CryptoKey; proof: string };

/** Register the vault proof after a passphrase login (lazy migration for vaults created before it existed). */
async function registerProof(client: VaultClient, dek: Uint8Array, authKey: string) {
  await client.registerProof(await deriveVaultProof(dek), authKey).catch(() => {}); // best effort; sync retries
}

export async function loginWithPassphrase(p: { server: string; email: string; passphrase: string; root: string }): Promise<{ state: State; secrets: Secrets }> {
  const email = p.email.trim().toLowerCase();
  const client = new VaultClient(p.server);
  const { kdfSalt, kdfParams } = await client.kdf(email);
  const keys = await deriveFromPassphrase(p.passphrase, kdfSalt, kdfParams);
  await client.signIn(email, keys.authKey);
  const cloud = await client.getMeta().catch((e) => {
    if (e instanceof Error && /no_vault|404|No vault/i.test(e.message))
      throw new UserError("This account has no vault yet. Open https://ownmem.ai/chat once to create it (Google accounts: set your vault passphrase there), then run ownmem login again.");
    throw e;
  });
  let dek: Uint8Array;
  try {
    dek = await unwrapDek(keys.kek, cloud.wrappedDek);
  } catch (e) {
    if (e instanceof WrongKeyError) throw new UserError("Signed in, but the passphrase does not decrypt this vault.");
    throw e;
  }
  const prev = loadState();
  const sameAccount = prev && prev.email === email && new URL(prev.server).origin === new URL(p.server).origin;
  const host = shortHost();
  const state: State = {
    v: 1,
    server: new URL(p.server).origin,
    email,
    root: p.root,
    kdfSalt: cloud.kdfSalt,
    kdfParams: cloud.kdfParams,
    wrappedDek: cloud.wrappedDek,
    baseVersion: 0,
    noBase: true,
    host,
    device: sameAccount ? prev!.device : deviceFolder(`cli-${host}`, toHex(randomBytes(4))),
    agents: sameAccount ? prev!.agents : {},
    quotaBytes: cloud.quotaBytes,
    sizeBytes: cloud.sizeBytes,
  };
  await registerProof(client, dek, keys.authKey);
  const secrets: Secrets = { dek: toB64(dek), authKey: keys.authKey, cookies: client.cookies };
  dek.fill(0);
  await saveSecrets(state.server, email, secrets);
  saveState(state);
  return { state, secrets };
}

/**
 * Passphrase-free login (phase 5): the CLI makes an ECDH key pair, a browser where the vault is open approves it
 * (the user types the 6-digit code shown here), and the server relays the sealed DEK plus a new session cookie.
 * The server never sees the DEK. `onPrompt` shows the URL/code (and opens the browser).
 */
export async function loginWithDeviceLink(p: { server: string; root: string; label: string; onPrompt: (x: { url: string; code: string; expiresAt: number }) => void; pollMs?: number }): Promise<{ state: State; secrets: Secrets; email: string }> {
  const client = new VaultClient(p.server);
  const keys = await newLinkKeyPair();
  const poll = toB64(randomBytes(32)).replace(/[+/=]/g, "");
  const pollHash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(poll))));
  const { id, expiresAt } = await client.createCliLink(keys.publicKeyB64, p.label, pollHash);
  p.onPrompt({ url: `${client.origin}/chat/approve?r=${encodeURIComponent(id)}`, code: await linkCode(keys.publicKeyB64), expiresAt });
  let r: Awaited<ReturnType<VaultClient["pollCliLink"]>>;
  for (;;) {
    await new Promise((res) => setTimeout(res, p.pollMs ?? 2000));
    r = await client.pollCliLink(id, poll);
    if (r.status === "approved") break;
    if (r.status === "denied") throw new UserError("The request was denied in the browser.");
    if (r.status === "expired" || Date.now() > expiresAt + 5000) throw new UserError("The request expired. Run ownmem login again.");
  }
  const cookie = r.sessionCookie ?? "";
  const i = cookie.indexOf("=");
  if (i <= 0) throw new UserError("Approval returned no session. Run ownmem login again.");
  client.cookies = { [cookie.slice(0, i)]: cookie.slice(i + 1) };
  const dek = await openDekFromApprover(keys, r.approverPub!, r.ciphertext!, id);
  const email = (await client.sessionEmail())?.toLowerCase();
  if (!email) throw new UserError("Signed in, but the session couldn't be read. Run ownmem login again.");
  const cloud = await client.getMeta();
  // Check the key belongs to this vault: an empty vault confirms the vault proof; otherwise sync decrypts the blob.
  if (cloud.version === 0) await client.registerProof(await deriveVaultProof(dek));
  const prev = loadState();
  const sameAccount = prev && prev.email === email && new URL(prev.server).origin === new URL(p.server).origin;
  const host = shortHost();
  const state: State = {
    v: 1, server: new URL(p.server).origin, email, root: p.root,
    kdfSalt: cloud.kdfSalt, kdfParams: cloud.kdfParams, wrappedDek: cloud.wrappedDek,
    baseVersion: 0, noBase: true, host,
    device: sameAccount ? prev!.device : deviceFolder(`cli-${host}`, toHex(randomBytes(4))),
    agents: sameAccount ? prev!.agents : {},
    quotaBytes: cloud.quotaBytes, sizeBytes: cloud.sizeBytes,
  };
  const secrets: Secrets = { dek: toB64(dek), authKey: "", cookies: client.cookies };
  dek.fill(0);
  await saveSecrets(state.server, email, secrets);
  saveState(state);
  return { state, secrets, email };
}

/** Re-derive keys from the passphrase for the stored account (after `ownmem lock`). */
export async function unlockWithPassphrase(state: State, passphrase: string): Promise<void> {
  const keys = await deriveFromPassphrase(passphrase, state.kdfSalt, state.kdfParams);
  let dek: Uint8Array;
  let authKey = keys.authKey;
  const client = new VaultClient(state.server);
  try {
    dek = await unwrapDek(keys.kek, state.wrappedDek);
  } catch {
    // Passphrase may have changed on another device: use the server's current wrapping.
    const { kdfSalt, kdfParams } = await client.kdf(state.email);
    const k2 = await deriveFromPassphrase(passphrase, kdfSalt, kdfParams);
    await client.signIn(state.email, k2.authKey).catch(() => { throw new UserError("Wrong passphrase."); });
    const cloud = await client.getMeta();
    dek = await unwrapDek(k2.kek, cloud.wrappedDek).catch(() => { throw new UserError("Wrong passphrase."); });
    Object.assign(state, { kdfSalt, kdfParams, wrappedDek: cloud.wrappedDek });
    saveState(state);
    authKey = k2.authKey;
  }
  await saveSecrets(state.server, state.email, { dek: toB64(dek), authKey, cookies: client.cookies });
  dek.fill(0);
}

/** Upload with the vault proof; if the server doesn't know it yet, register it (needs the authKey) and retry once. */
export async function uploadWithProof<T>(u: Unlocked, fn: (proof: string) => Promise<T>): Promise<T> {
  try {
    return await withAuth(u, () => fn(u.proof));
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 403 || e.code !== "vault_proof_unregistered") throw e;
    await withAuth(u, () => u.client.registerProof(u.proof, u.secrets.authKey));
    return withAuth(u, () => fn(u.proof));
  }
}

/** Accounts with a vault passphrase can `unlock`; passphrase-less ones (email code / Google / passkey) re-approve from a browser. */
export const hasPassphrase = (state: State) => Boolean(state.wrappedDek);

/** The one instruction to get the vault key back onto this machine. */
export function unlockHint(state: State): string {
  return hasPassphrase(state)
    ? "Run: ownmem unlock   (asks for your vault passphrase)"
    : "Run: ownmem login   and approve this computer in your browser (your account has no vault passphrase, so `ownmem unlock` can't be used)";
}

export async function openSession(state: State): Promise<Unlocked> {
  const secrets = await loadSecrets(state.server, state.email);
  if (!secrets) throw new UserError(`ownmem is locked on this machine (the vault key isn't here). ${unlockHint(state)}`);
  const client = new VaultClient(state.server, secrets.cookies);
  const raw = fromB64(secrets.dek);
  const dek = await dekKey(raw);
  const proof = await deriveVaultProof(raw);
  raw.fill(0);
  return { state, secrets, client, dek, proof };
}

/** Run an API call; on 401 sign in again with the stored authKey (like the web client) and retry once. */
export async function withAuth<T>(u: Unlocked, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    // Approved from a browser (no passphrase): the session can't be renewed silently.
    if (!u.secrets.authKey) throw new UserError("Your session expired. Run: ownmem login");
    try {
      await u.client.signIn(u.state.email, u.secrets.authKey);
    } catch (e2) {
      if (e2 instanceof AuthError)
        throw new UserError("The stored sign-in key was rejected (passphrase changed elsewhere?). Run: ownmem login");
      throw e2;
    }
    await persistCookies(u);
    return fn();
  }
}

export async function persistCookies(u: Unlocked) {
  if (JSON.stringify(u.client.cookies) === JSON.stringify(u.secrets.cookies)) return;
  u.secrets = { ...u.secrets, cookies: u.client.cookies };
  await saveSecrets(u.state.server, u.state.email, u.secrets);
}

/** Read a passphrase without echo (TTY), or one line from stdin with --passphrase-stdin. */
export async function readPassphrase(prompt: string, fromStdin: boolean): Promise<string> {
  if (fromStdin || !process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const line = Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0];
    if (!line) throw new UserError("No passphrase on stdin.");
    return line;
  }
  const { createInterface } = await import("node:readline");
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let muted = false;
    out._writeToOutput = (s: string) => {
      if (!muted) process.stdout.write(s);
      else if (s.includes("\n") || s.includes("\r")) process.stdout.write("\n");
    };
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

export async function readLine(prompt: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

export const exists = (p: string) => fs.existsSync(p);
