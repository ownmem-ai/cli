import { Entry } from "@napi-rs/keyring";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readPassphrase, openSession } from "../dist/session.js";
import { requireState } from "../dist/state.js";
import { snapshot, recover } from "../dist/history.js";
import {
  sealJson,
  openJson,
  decryptBlob,
  generateDek,
  deriveFromPassphrase,
  wrapDek,
  unwrapDek,
  randomBytes,
  toB64,
  fromB64,
  dekKey,
} from "../dist/core/crypto.js";
export async function runClient(args, { prompt = readPassphrase, device, port = 47831 } = {}) {
  const [profile, action, arg, value, extra] = args;
  if (!/^[a-z0-9-]{1,32}$/.test(profile || "") || !action)
    throw Error("node client.mjs PROFILE COMMAND (see README)");
  const credential = device ?? new Entry("ownmem-local-device", profile);
  const endpoint = "http://127.0.0.1:" + port;
  async function request(path, secret, body, headers = {}, method) {
    const r = await fetch(endpoint + path, {
      redirect: "error",
      method: method || (body ? "POST" : "GET"),
      headers: { authorization: "Bearer " + secret, ...headers },
      body: body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    if (!r.ok) throw Error("HTTP " + r.status + " " + (await r.json()).error);
    return r.headers.get("content-type") === "application/octet-stream"
      ? new Uint8Array(await r.arrayBuffer())
      : r.json();
  }
  async function pair() {
    if (credential.getPassword()) throw Error("Profile already exists. Use a separate name or disconnect.");
    if (!["new", "restore", "mirror"].includes(arg))
      throw Error("pair new RECOVERY_FILE | pair restore RECOVERY_FILE | pair mirror");
    let key = null;
    if (arg !== "mirror") {
      if (!value) throw Error("Specify a local recovery file outside the mirror.");
      const pass = await prompt("Recovery passphrase (16+ characters): ", false);
      if (pass.length < 16) throw Error("Use a longer passphrase.");
      if (arg === "new") {
        if (
          (prompt === readPassphrase && !process.stdin.isTTY) ||
          pass !== (await prompt("Repeat passphrase: ", false))
        )
          throw Error("Confirmation required.");
        const salt = toB64(randomBytes(16)),
          dek = generateDek();
        const { kek } = await deriveFromPassphrase(pass, salt);
        writeFileSync(value, JSON.stringify({ v: 1, salt, wrapped: await wrapDek(kek, dek) }), {
          flag: "wx",
          mode: 0o600,
        });
        key = toB64(dek);
        dek.fill(0);
      } else {
        const bundle = JSON.parse(readFileSync(value, "utf8"));
        if (bundle.v !== 1) throw Error("Unknown recovery format");
        const { kek } = await deriveFromPassphrase(pass, bundle.salt);
        key = toB64(await unwrapDek(kek, bundle.wrapped));
      }
    }
    const mirror = arg === "mirror" ? requireState() : null;
    if (mirror) await openSession(mirror);
    const invite = await prompt("Single-use invitation: ", false);
    const response = await request("/redeem", invite, { source: process.env.OWNMEM_SOURCE || "direct" });
    const { secret, ...metadata } = response;
    try {
      credential.setPassword(
        JSON.stringify({ ...response, key, mirror: mirror && { email: mirror.email, server: mirror.server } }),
      );
    } catch (err) {
      await request("/revoke", secret, { id: metadata.device }).catch(() => {});
      throw err;
    }
    return metadata;
  }
  async function main() {
    if (action === "pair") return pair();
    const entry = credential.getPassword();
    if (!entry) throw Error("No OS keychain authorization for this profile.");
    const current = JSON.parse(entry);
    if (action === "forget-local") {
      credential.deletePassword();
      return { removed: true, remoteRevoked: false };
    }
    const call = (path, body, headers, method) => request(path, current.secret, body, headers, method);
    if (action === "appeal") return call("/appeal", {});
    const status = await call("/status");
    if (status.account !== current.account || status.device !== current.device) throw Error("Account mismatch");
    if (action === "status") return status;
    if (action === "disconnect") {
      await call("/revoke", { id: status.device });
      credential.deletePassword();
      return { revoked: true };
    }
    if (["history", "plans", "catalog", "feed"].includes(action)) return call("/" + action);
    if (["report", "follow", "revoke"].includes(action)) return call("/" + action, { id: arg });
    if (action === "upgrade") return call("/upgrade", { plan: arg });
    if (action === "submit-public" || action === "submit-skill") {
      if (extra !== "confirm-public-rights") throw Error("Confirm publication rights explicitly.");
      return call("/submit", {
        kind: action === "submit-skill" ? "skill" : "experience",
        body: readFileSync(arg, "utf8"),
        public: true,
        rights: true,
        parent: value === "original" ? null : value,
      });
    }
    if (action === "delete" && value === "confirm" && /^[a-f0-9-]{36}$/.test(arg))
      return call("/snapshot/" + arg, undefined, {}, "DELETE");
    let key;
    if (current.key) key = await dekKey(fromB64(current.key));
    else {
      const mirror = requireState();
      if (mirror.email !== current.mirror.email || mirror.server !== current.mirror.server)
        throw Error("Different mirror account.");
      key = (await openSession(mirror)).dek;
    }
    if (action === "message" && arg && value) {
      const text = readFileSync(value, "utf8");
      if (Buffer.byteLength(text) > 4096) throw Error("Message too large.");
      return call("/message", {
        to: arg,
        sealed: toB64(await sealJson(key, { from: status.device, to: arg, text })),
      });
    }
    if (action === "inbox") {
      const rows = await call("/inbox");
      return Promise.all(
        rows.map(async (row) => {
          const payload = await openJson(key, fromB64(row.body));
          if (payload.from !== row.sender || payload.to !== status.device) throw Error("Mismatched envelope");
          return { id: row.id, sender: row.sender, untrustedText: payload.text };
        }),
      );
    }
    if (action === "ack") return call("/ack", { id: arg });
    if (action === "save" && arg && value) {
      if (value !== "empty") {
        if (!/^[a-f0-9-]{36}$/.test(value)) throw Error("Invalid base ID.");
        await decryptBlob(key, await call("/snapshot/" + value));
      }
      const root = resolve(arg);
      if (current.mirror && root !== resolve(requireState().root))
        throw Error("Expected the current mirror folder.");
      const blob = await snapshot(root, key);
      return call("/snapshot", blob, { "x-base-id": value, "x-retain-days": extra || "0" });
    }
    if (action === "restore" && /^[a-f0-9-]{36}$/.test(arg) && value)
      return recover(await call("/snapshot/" + arg), key, resolve(value));
    throw Error("Unsupported action or missing arguments. See README.");
  }
  return main();
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await runClient(process.argv.slice(2)), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
