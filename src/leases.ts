/** Short local reservations between PreToolUse and PostToolUse. Call only under the sync lock. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { configDir, UserError, writeFileAtomic } from "./state.js";

export type WriteEvent = { phase: "pre" | "post"; owner: string; paths: string[] };
type Lease = { owner: string; until: number };
const key = (s: string) => createHash("sha256").update(s).digest("hex");
const file = () => path.join(configDir(), "writes.json");
const id = (root: string, p: string) => key(root + "\0" + p.normalize("NFC").toLowerCase());

export function reservations(root: string, event: WriteEvent | undefined, now: number) {
  const name = file();
  const active: Record<string, Lease> = fs.existsSync(name) ? JSON.parse(fs.readFileSync(name, "utf8")) : {};
  const save = () => writeFileAtomic(name, JSON.stringify(active));
  let changed = false;
  for (const [k, lease] of Object.entries(active)) {
    if (lease.until <= now) { delete active[k]; changed = true; }
  }
  const owner = event && key(event.owner);
  const keys = event?.paths.map(p => id(root, p)) ?? [];
  for (const k of keys) {
    if (event?.phase === "post" && active[k]?.owner === owner) {
      delete active[k];
      changed = true;
    }
    if (event?.phase === "pre" && active[k])
      throw new UserError("Another write is in progress. Re-read the memory after it finishes.");
  }
  if (changed) save();
  return {
    held: (p: string) => Boolean(active[id(root, p)]),
    any: () => Object.keys(active).length > 0,
    reserve(at: number) {
      if (!owner || event?.phase !== "pre") return;
      for (const k of keys) active[k] = { owner, until: at + 90_000 };
      save();
    },
  };
}
