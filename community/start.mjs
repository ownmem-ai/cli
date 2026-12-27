import { hub } from "./hub.mjs";
import { randomBytes } from "node:crypto";
import { Entry } from "@napi-rs/keyring";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
process.umask(0o077);
const file = resolve(process.env.OWNMEM_HUB_DB || "hub.sqlite");
const entry = new Entry("ownmem-local-admin", createHash("sha256").update(file).digest("hex"));
const cmd = process.argv[2];
if (cmd && !["init", "rotate", "copy"].includes(cmd)) throw Error("Unknown command");
if (cmd === "init" || cmd === "rotate") {
  if (cmd === "init" && entry.getPassword())
    throw Error("Already configured. Use rotate only after stopping the server.");
  entry.setPassword(randomBytes(32).toString("base64url"));
  console.log("Stored local administrator credential in the OS keychain.");
} else if (cmd === "copy") {
  if (process.platform !== "win32") throw Error("Use your OS credential manager.");
  const { execFileSync } = await import("node:child_process");
  const secret = entry.getPassword();
  if (!secret) throw Error("Initialize first");
  if (!process.stdout.isTTY) throw Error("Run interactively to copy the credential.");
  execFileSync("clip.exe", [], { input: secret });
  console.log("Admin credential copied. Paste locally and clear clipboard history.");
} else {
  const key = entry.getPassword();
  if (!key) throw Error("Use node start.mjs init to authorize keychain storage.");
  hub(file, key).listen(47831, "127.0.0.1", () => console.log("http://127.0.0.1:47831"));
}
