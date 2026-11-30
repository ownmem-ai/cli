// Copied verbatim from ownmem-app/lib/pack.ts — keep in sync (format compatibility with the web client).
/**
 * Pack the whole /memories tree into ONE zip (fflate, MIT) before encryption, so the server
 * never learns file names, count or structure. Per-file mtimes and tombstones live in a
 * manifest inside the zip (zip timestamps are only 2-second DOS precision).
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import type { Snapshot } from "./vfs.js";

const MANIFEST = ".ownmem/manifest.json";

type Manifest = { v: 1; mtimes: Record<string, number>; tombstones: Record<string, number> };

export function packSnapshot(s: Snapshot): Uint8Array {
  const z: Zippable = {};
  const mtimes: Record<string, number> = {};
  for (const [p, f] of Object.entries(s.files)) {
    z[p.replace(/^\//, "")] = strToU8(f.content);
    mtimes[p] = f.mtime;
  }
  const manifest: Manifest = { v: 1, mtimes, tombstones: s.tombstones };
  z[MANIFEST] = strToU8(JSON.stringify(manifest));
  return zipSync(z, { level: 6, mtime: new Date("2000-01-01T00:00:00Z") });
}

export function unpackSnapshot(zip: Uint8Array): Snapshot {
  const entries = unzipSync(zip);
  const manifestBytes = entries[MANIFEST];
  const manifest: Manifest = manifestBytes ? JSON.parse(strFromU8(manifestBytes)) : { v: 1, mtimes: {}, tombstones: {} };
  const files: Snapshot["files"] = {};
  for (const [name, bytes] of Object.entries(entries)) {
    if (name === MANIFEST || name.endsWith("/")) continue;
    const p = "/" + name;
    files[p] = { content: strFromU8(bytes), mtime: manifest.mtimes[p] ?? 0 };
  }
  return { files, tombstones: manifest.tombstones ?? {} };
}
