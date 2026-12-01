/**
 * Local CLI state.
 *   <config>/state.json   non-secret metadata (server, email, KDF params, wrapped DEK, base version, agents)
 *   <config>/base.bin     the last synced vault blob, still encrypted (AES-GCM with the DEK) — the merge base
 *   OS keychain           { dek, authKey, cookies } via @napi-rs/keyring (see secrets.ts)
 * <config> = $OWNMEM_CONFIG_DIR, else $XDG_CONFIG_HOME/ownmem, else ~/.config/ownmem.
 * The passphrase is never stored anywhere.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KdfParams } from "./core/crypto.js";

export type AgentEntry = { tool: string; folder: string; installedAt: number };

export type State = {
  v: 1;
  server: string;
  email: string;
  /** Local mirror root; the vault's /memories/** lives at <root>/memories/**. */
  root: string;
  kdfSalt: string;
  kdfParams: KdfParams;
  wrappedDek: string;
  baseVersion: number;
  /** True right after login into a non-empty folder: first sync merges without a base (keeps both on difference). */
  noBase?: boolean;
  lastSyncAt?: number;
  sizeBytes?: number;
  quotaBytes?: number;
  host: string;
  /** Label for conflict copies made by this machine's CLI. */
  device: string;
  agents: Record<string, AgentEntry>;
};

export const DEFAULT_SERVER = "https://ownmem.ai";

export function configDir(): string {
  if (process.env.OWNMEM_CONFIG_DIR) return process.env.OWNMEM_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "ownmem");
}
export const defaultRoot = () => process.env.OWNMEM_DIR || path.join(os.homedir(), "ownmem");
const statePath = () => path.join(configDir(), "state.json");
export const basePath = () => path.join(configDir(), "base.bin");

export function shortHost(): string {
  return (process.env.OWNMEM_HOST || os.hostname()).split(".")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 24) || "host";
}

function ensureDir(d: string) {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

/** Atomic write; 0600 unless another mode is given (applied exactly, regardless of umask). */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/** Permission bits of an existing file, or `fallback` if it doesn't exist. */
export function fileMode(file: string, fallback: number): number {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return fallback;
  }
}

export function loadState(): State | null {
  try {
    return JSON.parse(fs.readFileSync(statePath(), "utf8")) as State;
  } catch {
    return null;
  }
}

export function requireState(): State {
  const s = loadState();
  if (!s) throw new UserError("Not logged in. Run: ownmem login");
  return s;
}

export function saveState(s: State) {
  writeFileAtomic(statePath(), JSON.stringify(s, null, 2) + "\n");
}

export function clearState() {
  for (const f of [statePath(), basePath()]) fs.rmSync(f, { force: true });
}

export function loadBase(): Uint8Array | null {
  try {
    return new Uint8Array(fs.readFileSync(basePath()));
  } catch {
    return null;
  }
}
export function saveBase(blob: Uint8Array) {
  writeFileAtomic(basePath(), blob);
}

/** An error whose message is meant for the user (printed without a stack trace). */
export class UserError extends Error {
  constructor(msg: string, public exitCode = 1) { super(msg); this.name = "UserError"; }
}

/**
 * Cross-process lock (several agents on one machine may sync at once): an exclusive mkdir,
 * considered stale after `staleMs` (a crashed sync).
 */
export async function withLock<T>(fn: () => Promise<T>, { waitMs = 30_000, staleMs = 120_000 } = {}): Promise<T> {
  const dir = path.join(configDir(), "sync.lock");
  ensureDir(configDir());
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(dir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs > staleMs) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() - start > waitMs) throw new UserError("Another ownmem sync is still running (lock held). Retry in a moment.");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
