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
const SERVICE = "ownmem-cli";
export function storeKind() {
    return process.env.OWNMEM_SECRET_STORE === "file" ? "file" : "keychain";
}
const account = (server, email) => `${new URL(server).origin}|${email.toLowerCase()}`;
const filePath = () => path.join(configDir(), "secrets.json");
async function entry(server, email) {
    try {
        const { Entry } = await import("@napi-rs/keyring");
        return new Entry(SERVICE, account(server, email));
    }
    catch (e) {
        throw new UserError(`No OS credential store available (${e.message}). ` +
            "Install/unlock your keychain (macOS Keychain, Windows Credential Manager, or libsecret + a Secret Service on Linux), " +
            "or opt in to a 0600 file with OWNMEM_SECRET_STORE=file.");
    }
}
export async function saveSecrets(server, email, s) {
    const data = JSON.stringify(s);
    if (storeKind() === "file")
        return writeFileAtomic(filePath(), data);
    (await entry(server, email)).setPassword(data);
}
export async function loadSecrets(server, email) {
    try {
        if (storeKind() === "file")
            return JSON.parse(fs.readFileSync(filePath(), "utf8"));
        const v = (await entry(server, email)).getPassword();
        return v ? JSON.parse(v) : null;
    }
    catch (e) {
        if (e instanceof UserError)
            throw e;
        return null;
    }
}
export async function deleteSecrets(server, email) {
    if (storeKind() === "file")
        return void fs.rmSync(filePath(), { force: true });
    try {
        (await entry(server, email)).deletePassword();
    }
    catch {
        /* nothing stored */
    }
}
