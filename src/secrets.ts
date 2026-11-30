/**
 * Key material at rest: the unwrapped DEK, the authKey (to renew the session) and the session cookies.
 * Default store: the OS credential store through @napi-rs/keyring (MIT, maintained; macOS Keychain,
 * Windows Credential Manager, Linux Secret Service / libsecret). Never the passphrase.
 *
 * Fallback for machines without a credential store (headless Linux, CI): OWNMEM_SECRET_STORE=file keeps
 * the same JSON in <config>/secrets.json with mode 0600 — weaker (any process running as you can read it),
 * so it is opt-in and `ownmem status` says which store is in use.
 */
import fs from "node:fs";
import path from "node:path";
import { configDir, writeFileAtomic, UserError } from "./state.js";

export type Secrets = { dek: string; authKey: string; cookies: Record<string, string> };

const SERVICE = "ownmem-cli";

export function storeKind(): "keychain" | "file" {
  return process.env.OWNMEM_SECRET_STORE === "file" ? "file" : "keychain";
}

const account = (server: string, email: string) => `${new URL(server).origin}|${email.toLowerCase()}`;
const filePath = () => path.join(configDir(), "secrets.json");

async function entry(server: string, email: string) {
  try {
    const { Entry } = await import("@napi-rs/keyring");
    return new Entry(SERVICE, account(server, email));
  } catch (e) {
    throw new UserError(
      `No OS credential store available (${(e as Error).message}). ` +
        "Install/unlock your keychain (macOS Keychain, Windows Credential Manager, or libsecret + a Secret Service on Linux), " +
        "or opt in to a 0600 file with OWNMEM_SECRET_STORE=file.",
    );
  }
}

export async function saveSecrets(server: string, email: string, s: Secrets): Promise<void> {
  const data = JSON.stringify(s);
  if (storeKind() === "file") return writeFileAtomic(filePath(), data);
  (await entry(server, email)).setPassword(data);
}

export async function loadSecrets(server: string, email: string): Promise<Secrets | null> {
  try {
    if (storeKind() === "file") return JSON.parse(fs.readFileSync(filePath(), "utf8")) as Secrets;
    const v = (await entry(server, email)).getPassword();
    return v ? (JSON.parse(v) as Secrets) : null;
  } catch (e) {
    if (e instanceof UserError) throw e;
    return null;
  }
}

export async function deleteSecrets(server: string, email: string): Promise<void> {
  if (storeKind() === "file") return void fs.rmSync(filePath(), { force: true });
  try {
    (await entry(server, email)).deletePassword();
  } catch {
    /* nothing stored */
  }
}
