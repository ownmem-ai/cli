/**
 * pull / push / sync — the web client's doSync (ownmem-app/lib/vault.ts) with the local folder as the
 * working copy:
 *   local  = base snapshot + edits found on disk (localfs.localSnapshot)
 *   remote = decrypt(download(cloud version)) → migrateLayout (legacy flat vaults)
 *   merged = merge3(local, remote, hashes(base))   per-file 3-way merge, conflict copies, chat union
 *   upload = encryptBlob(DEK, packSnapshot(merged)) with X-Base-Version; 409 → re-pull, merge, retry
 * The base (last synced snapshot) is kept on disk as the encrypted blob it came from.
 */
import { decryptBlob, encryptBlob } from "./core/crypto.js";
import { packSnapshot, unpackSnapshot } from "./core/pack.js";
import { merge3, snapshotHashes, conflictPath } from "./core/merge3.js";
import { migrateLayout } from "./core/layout.js";
import { isMemoryPath, type Snapshot } from "./core/vfs.js";
import { ConflictError, QuotaError } from "./api.js";
import { planLocal, scanDisk, writeSnapshot, MASS_DELETE_MAX, type WriteReport } from "./localfs.js";
import { loadBase, saveBase, saveState, withLock, UserError, requireState } from "./state.js";
import { openSession, withAuth, persistCookies, uploadWithProof, type Unlocked } from "./session.js";

export type SyncMode = "sync" | "pull" | "push";

export type SyncResult = {
  version: number;
  pulled: boolean;
  pushed: boolean;
  fromCloud: string[];
  uploaded: string[];
  conflicts: { path: string; copyPath: string }[];
  chatMerges: string[];
  disk: WriteReport;
  skipped: string[];
  dirty: boolean;
  sizeBytes?: number;
  quotaBytes?: number;
  /** Totals after this sync: memory files mirrored to <root>/memories, and other vault records (chats) that stay encrypted. */
  totals: { memoryFiles: number; chatRecords: number };
  /** `fromCloud` split: memory files written to disk, chat records merged into the vault, deletions applied. */
  fromCloudMemories: number;
  fromCloudChats: number;
  deletedFromCloud: number;
  /** Memory files whose previous synced copy was kept because their deletion could not be confirmed (or was held by the mass-delete guard). */
  kept: { path: string; reason: string }[];
  /** Local deletions in this run were held back by the mass-delete guard (rerun with --allow-mass-delete to apply them). */
  massDeleteBlocked: boolean;
};

const EMPTY: Snapshot = { files: {}, tombstones: {} };
const sameHashes = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
};

async function decryptSnapshot(u: Unlocked, blob: Uint8Array): Promise<Snapshot> {
  return unpackSnapshot(await decryptBlob(u.dek, blob));
}

export async function runSync(mode: SyncMode, opts: { now?: () => number; allowMassDelete?: boolean; postHook?: boolean } = {}): Promise<SyncResult> {
  const now = opts.now ?? Date.now;
  return withLock(async () => {
    const state = requireState();
    const u = await openSession(state);
    try {
      return await syncLocked(u, mode, now, Boolean(opts.allowMassDelete), opts.postHook);
    } finally {
      await persistCookies(u).catch(() => {});
    }
  });
}

async function syncLocked(u: Unlocked, mode: SyncMode, now: () => number, allowMassDelete = false, postHook = false): Promise<SyncResult> {
  const st = u.state;
  const baseBlob = loadBase();
  let base: Snapshot = baseBlob && st.baseVersion > 0 ? await decryptSnapshot(u, baseBlob) : EMPTY;
  // No base on disk although we synced before (cache wiped): merge without a base → differences kept both ways.
  let noBase = Boolean(st.noBase) || (st.baseVersion > 0 && !baseBlob);
  const scan = scanDisk(st.root);
  const plan = planLocal(base, scan, now(), { allowMassDelete });
  let working = plan.snapshot;
  const keep = new Set(plan.kept.map((k) => k.path));
  const res: SyncResult = {
    version: st.baseVersion, pulled: false, pushed: false, fromCloud: [], uploaded: [], conflicts: [], chatMerges: [],
    disk: { written: [], deleted: [], deferred: [] }, skipped: scan.skipped, dirty: false,
    totals: { memoryFiles: 0, chatRecords: 0 }, fromCloudMemories: 0, fromCloudChats: 0, deletedFromCloud: 0,
    kept: plan.kept, massDeleteBlocked: plan.massDeleteBlocked,
  };
  // Coalesce a burst under the cross-process lock. Stop and manual sync always flush.
  const elapsed = now() - (st.lastPostPushAt ?? 0);
  if (postHook && st.lastPostPushAt && elapsed >= 0 && elapsed < 2000) {
    res.dirty = true;
    return res;
  }
  let dirty = !sameHashes(snapshotHashes(working), snapshotHashes(base)) || noBase;
  const conflictName = (p: string) => conflictPath(p, st.device, now());

  let pendingBase: Uint8Array | undefined;
  let cloudVersion = await withAuth(u, () => u.client.getVersion());
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cloudVersion > st.baseVersion || (noBase && cloudVersion > 0)) {
      const blob = await withAuth(u, () => u.client.download(cloudVersion));
      const remote = migrateLayout(await decryptSnapshot(u, blob)).snapshot;
      const synced = noBase ? {} : snapshotHashes(base);
      const r = merge3(working, remote, synced, st.device, now());
      res.fromCloud.push(...r.remoteWins);
      res.conflicts.push(...r.conflicts);
      res.chatMerges.push(...r.chatMerges);
      working = r.merged;
      base = remote;
      pendingBase = blob;
      st.baseVersion = cloudVersion;
      st.noBase = false;
      noBase = false;
      dirty = r.localWins.length > 0;
      res.pulled = true;
      res.version = cloudVersion;
    } else if (noBase && cloudVersion === 0) {
      noBase = false;
      st.noBase = false;
      dirty = Object.keys(working.files).length > 0;
    }
    if (!dirty || mode === "pull") break;

    const payload = packSnapshot(working);
    const blob = await encryptBlob(u.dek, payload);
    if (st.quotaBytes && blob.length > Math.max(st.quotaBytes, st.sizeBytes ?? 0))
      throw new UserError(`Encrypted vault would be ${blob.length} bytes, over your storage (${st.quotaBytes} bytes). Delete some memories or add storage in the web app.`);
    try {
      const up = await uploadWithProof(u, (proof) => u.client.upload(blob, st.baseVersion, proof));
      const before = snapshotHashes(base);
      for (const [p, h] of Object.entries(snapshotHashes(working))) if (before[p] !== h) res.uploaded.push(p);
      base = working;
      pendingBase = blob;
      Object.assign(st, { baseVersion: up.version, sizeBytes: up.sizeBytes, quotaBytes: up.quotaBytes });
      if (postHook) st.lastPostPushAt = now();
      res.pushed = true;
      res.version = up.version;
      dirty = false;
      break;
    } catch (e) {
      if (e instanceof ConflictError && attempt < 2) {
        cloudVersion = await withAuth(u, () => u.client.getVersion());
        continue;
      }
      if (e instanceof QuotaError) throw new UserError(e.message);
      throw e;
    }
  }
  res.disk = writeSnapshot(st.root, working, scan, conflictName, keep);
  for (const d of res.disk.deferred) res.conflicts.push(d);
  res.dirty = dirty || res.disk.deferred.length > 0;
  // Advance the merge base only after the local write succeeds, including after a retry.
  if (pendingBase) saveBase(pendingBase);
  st.lastSyncAt = now();
  saveState(st);
  res.sizeBytes = st.sizeBytes;
  res.quotaBytes = st.quotaBytes;
  res.uploaded.sort();
  const paths = Object.keys(working.files);
  res.totals = { memoryFiles: paths.filter(isMemoryPath).length, chatRecords: paths.filter((p) => !isMemoryPath(p)).length };
  const cloud = [...new Set(res.fromCloud)];
  res.fromCloudMemories = cloud.filter((p) => working.files[p] && isMemoryPath(p)).length;
  res.fromCloudChats = cloud.filter((p) => working.files[p] && !isMemoryPath(p)).length;
  res.deletedFromCloud = cloud.filter((p) => !working.files[p]).length;
  return res;
}

export function formatResult(r: SyncResult, mode: SyncMode): string {
  const lines: string[] = [];
  lines.push(`${mode}: vault version ${r.version}${r.pushed ? " (uploaded)" : ""}${r.pulled ? " (pulled)" : ""}`);
  if (r.fromCloud.length) {
    const parts = [
      r.fromCloudMemories ? `${r.fromCloudMemories} memory file(s) written to disk` : "",
      r.fromCloudChats ? `${r.fromCloudChats} chat record(s) merged (chats stay encrypted in the vault, not on disk)` : "",
      r.deletedFromCloud ? `${r.deletedFromCloud} deletion(s) applied` : "",
    ].filter(Boolean);
    lines.push(`  from cloud: ${parts.join("; ")}`);
  }
  if (r.uploaded.length) lines.push(`  uploaded changes: ${r.uploaded.length} file(s)`);
  for (const c of r.conflicts) lines.push(`  CONFLICT ${c.path}: your copy kept as ${c.copyPath}`);
  for (const c of r.chatMerges) lines.push(`  merged chat ${c}`);
  for (const s of r.skipped) lines.push(`  skipped ${s}`);
  if (r.massDeleteBlocked) {
    const n = (r.kept ?? []).filter((k) => k.reason === "mass-delete guard").length;
    lines.push(`  WARNING: ${n} file(s) are missing locally, more than one sync deletes on its own (>${MASS_DELETE_MAX} or >20%). Their cloud copies were kept.`);
    lines.push("  If you really deleted them, run: ownmem sync --allow-mass-delete");
  }
  if (r.dirty && mode === "pull") lines.push("  local edits not uploaded yet (run ownmem push)");
  if (!r.pulled && !r.pushed && !r.fromCloud.length) lines.push("  already up to date");
  if (r.totals) lines.push(`  now: ${r.totals.memoryFiles} memory file(s) on disk, ${r.totals.chatRecords} chat record(s) kept in the vault only`);
  return lines.join("\n");
}
