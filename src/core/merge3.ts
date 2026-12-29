// Same merge rules as the web client. CLI retries also check existing conflict siblings.
/**
 * Per-file three-way merge (see docs/SYNC-DESIGN.md). `synced` holds each path's content hash at the
 * last successful sync, so we know which side changed:
 *  - only one side changed → take it
 *  - both changed: chats merge by message id; everything else keeps BOTH (remote at the path, local
 *    as a visible "<name>.conflict-<device>-<time>" sibling) — never a silent overwrite
 *  - a deletion only wins over an unchanged file; an edit beats a concurrent deletion
 */
import type { Snapshot, FileEntry } from "./vfs.js";
import { CHATS_ROOT } from "./vfs.js";
import { contentHash, TOMB_HASH } from "./hash.js";

export type Merge3Result = {
  merged: Snapshot;
  conflicts: { path: string; copyPath: string }[];
  chatMerges: string[];
  remoteWins: string[];
  localWins: string[];
  /** Local files replaced by the remote version (for encrypted local backups). */
  overwrittenLocal: { path: string; entry: FileEntry }[];
};

type State = { kind: "file"; entry: FileEntry } | { kind: "tomb"; mtime: number } | undefined;
const stateOf = (s: Snapshot, p: string): State =>
  s.files[p] ? { kind: "file", entry: s.files[p] } : s.tombstones[p] !== undefined ? { kind: "tomb", mtime: s.tombstones[p] } : undefined;
const hashOf = (st: State) => (!st ? undefined : st.kind === "tomb" ? TOMB_HASH : contentHash(st.entry.content));

export function snapshotHashes(s: Snapshot): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, f] of Object.entries(s.files)) out[p] = contentHash(f.content);
  for (const p of Object.keys(s.tombstones)) if (!s.files[p]) out[p] = TOMB_HASH;
  return out;
}

export function conflictPath(p: string, device: string, now: number): string {
  const d = new Date(now);
  const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const m = p.match(/^(.*?)(\.[^./]+)?$/)!;
  return `${m[1]}.conflict-${device}-${stamp}${m[2] ?? ""}`;
}

type ChatLike = { messages?: { id: string }[]; updatedAt?: number; createdAt?: number; title?: string; titleEdited?: boolean };

/** Union of messages by id: remote order first, then local-only messages; same id → the newer file's copy. */
export function mergeChatJson(localJson: string, remoteJson: string): string {
  let l: ChatLike, r: ChatLike;
  try { l = JSON.parse(localJson); r = JSON.parse(remoteJson); } catch { return remoteJson; }
  const newerIsLocal = (l.updatedAt ?? 0) >= (r.updatedAt ?? 0);
  const byId = new Map<string, { id: string }>();
  const order: string[] = [];
  for (const m of r.messages ?? []) { byId.set(m.id, m); order.push(m.id); }
  for (const m of l.messages ?? []) {
    if (!byId.has(m.id)) order.push(m.id);
    if (!byId.has(m.id) || newerIsLocal) byId.set(m.id, m);
  }
  const base = newerIsLocal ? l : r;
  return JSON.stringify({ ...base, createdAt: Math.min(l.createdAt ?? Infinity, r.createdAt ?? Infinity), updatedAt: Math.max(l.updatedAt ?? 0, r.updatedAt ?? 0), messages: order.map((id) => byId.get(id)) });
}

export function merge3(local: Snapshot, remote: Snapshot, synced: Record<string, string>, device: string, now = Date.now()): Merge3Result {
  const merged: Snapshot = { files: {}, tombstones: {} };
  const res: Merge3Result = { merged, conflicts: [], chatMerges: [], remoteWins: [], localWins: [], overwrittenLocal: [] };
  const put = (p: string, st: State) => {
    if (st?.kind === "file") merged.files[p] = { ...st.entry };
    else if (st?.kind === "tomb") merged.tombstones[p] = st.mtime;
  };
  const paths = new Set([...Object.keys(local.files), ...Object.keys(local.tombstones), ...Object.keys(remote.files), ...Object.keys(remote.tombstones)]);
  for (const p of paths) {
    const l = stateOf(local, p), r = stateOf(remote, p);
    const hl = hashOf(l), hr = hashOf(r), base = synced[p];
    if (hl === hr) { put(p, l ?? r); continue; }
    const localChanged = hl !== base;
    const remoteChanged = hr !== base;
    if (!localChanged) { put(p, r); res.remoteWins.push(p); if (l?.kind === "file") res.overwrittenLocal.push({ path: p, entry: l.entry }); continue; }
    if (!remoteChanged) { put(p, l); res.localWins.push(p); continue; }
    // both changed
    if (l?.kind === "tomb" && r?.kind === "file") { put(p, r); res.remoteWins.push(p); continue; } // edit beats deletion
    if (r?.kind === "tomb" && l?.kind === "file") { put(p, l); res.localWins.push(p); continue; }
    if (l?.kind === "file" && r?.kind === "file") {
      if (p.startsWith(CHATS_ROOT + "/")) {
        merged.files[p] = { content: mergeChatJson(l.entry.content, r.entry.content), mtime: Math.max(l.entry.mtime, r.entry.mtime, now) };
        res.chatMerges.push(p);
        res.localWins.push(p); // merged result must be uploaded
        continue;
      }
      put(p, r);
      // A retry after an interrupted sync can already have published this exact copy.
      // Different devices can replay the same edit. Match only siblings of this exact path.
      const dot = p.lastIndexOf(".");
      const ext = dot > p.lastIndexOf("/") ? p.slice(dot) : "";
      const prefix = p.slice(0, p.length - ext.length) + ".conflict-";
      const existing = Object.keys(remote.files).find(k => k.startsWith(prefix) && k.endsWith(ext) &&
        /^[a-z0-9_-]+-\d{8}-\d{4}$/i.test(k.slice(prefix.length, k.length - ext.length)) &&
        remote.files[k].content === l.entry.content &&
        !local.tombstones[k] && (!local.files[k] || local.files[k].content === l.entry.content));
      if (existing) {
        res.remoteWins.push(p);
        res.conflicts.push({ path: p, copyPath: existing });
        continue;
      }
      let copy = conflictPath(p, device, now);
      for (let i = 2; paths.has(copy) || merged.files[copy]; i++) copy = conflictPath(p, device + "-" + i, now);
      merged.files[copy] = { content: l.entry.content, mtime: now };
      res.conflicts.push({ path: p, copyPath: copy });
      res.localWins.push(copy);
      continue;
    }
    put(p, (l ? (r ? (mtimeOf(l) >= mtimeOf(r) ? l : r) : l) : r)); // both tombstoned / undefined edge cases
  }
  for (const k of ["remoteWins", "localWins", "chatMerges"] as const) res[k].sort();
  return res;
}
const mtimeOf = (st: State) => (!st ? -Infinity : st.kind === "file" ? st.entry.mtime : st.mtime);
