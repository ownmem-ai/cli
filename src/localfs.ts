/**
 * Local mirror of the vault's /memories tree: <root>/memories/** on disk ⇄ Snapshot paths /memories/**.
 * /chats/** and anything else outside /memories is never written to disk; it is carried over from the
 * (encrypted) base snapshot so a CLI upload never drops the user's chats.
 */
import fs from "node:fs";
import path from "node:path";
import { isMemoryPath, MAX_FILE_BYTES, ROOT, type Snapshot } from "./core/vfs.js";

const TEXT_EXT = /\.(md|markdown|txt|json|csv|yaml|yml|org)$/i;

export type DiskFile = { content: string; mtimeMs: number };
/**
 * `protected`: paths that exist on disk but were not read this run (oversized, unreadable, hidden, non-text,
 * symlink) or sit under a directory that could not be listed. Their previous synced copy must be kept, never
 * turned into a deletion. `root` lets the planner confirm a missing file is really gone before deleting it.
 */
export type Scan = {
  files: Map<string, DiskFile>;
  skipped: string[];
  protected?: Map<string, string>;
  unreadableDirs?: string[];
  root?: string;
};

/** A single sync run never deletes more than this many files (or MASS_DELETE_RATIO of tracked files, once at least MASS_DELETE_MIN would go) without --allow-mass-delete. */
export const MASS_DELETE_MAX = 20;
export const MASS_DELETE_RATIO = 0.2;
export const MASS_DELETE_MIN = 5;

export function diskPath(root: string, vaultPath: string): string {
  return path.join(root, ...vaultPath.split("/").filter(Boolean));
}

/** Walk <root>/memories. Hidden entries, symlinks, non-text and oversized files are skipped (reported) and protected. */
export function scanDisk(root: string): Scan {
  const files = new Map<string, DiskFile>();
  const skipped: string[] = [];
  const prot = new Map<string, string>();
  const unreadableDirs: string[] = [];
  const base = diskPath(root, ROOT);
  const walk = (dir: string, vdir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // A folder that is simply gone holds nothing; any other error (permissions, busy, I/O) means "unknown".
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        unreadableDirs.push(vdir);
        skipped.push(`${vdir}/ (folder could not be read: ${(e as NodeJS.ErrnoException).code ?? "error"}; previous synced copies kept)`);
      }
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const vp = `${vdir}/${e.name}`;
      if (e.name.startsWith(".")) { prot.set(vp, "hidden"); continue; }
      if (e.isDirectory()) { walk(full, vp); continue; }
      if (!e.isFile()) { prot.set(vp, "not a regular file"); continue; }
      if (!TEXT_EXT.test(e.name)) { prot.set(vp, "not a text file type ownmem syncs"); skipped.push(`${vp} (not a text file type ownmem syncs)`); continue; }
      try {
        const st = fs.statSync(full);
        if (st.size > MAX_FILE_BYTES) {
          prot.set(vp, `over ${MAX_FILE_BYTES / 1024} KB`);
          skipped.push(`${vp} (over ${MAX_FILE_BYTES / 1024} KB; not uploaded, previous synced version kept)`);
          continue;
        }
        files.set(vp, { content: fs.readFileSync(full, "utf8"), mtimeMs: Math.round(st.mtimeMs) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "error";
        prot.set(vp, `could not be read: ${code}`);
        skipped.push(`${vp} (could not be read: ${code}; previous synced version kept)`);
      }
    }
  };
  walk(base, ROOT);
  return { files, skipped, protected: prot, unreadableDirs, root };
}

/**
 * True only when the file is confirmed absent: lstat says ENOENT and the nearest existing ancestor folder
 * (inside <root>/memories) can be listed. A missing <root>/memories itself (unmounted drive, moved folder)
 * is never taken as "everything was deleted".
 */
export function confirmAbsent(root: string, vaultPath: string): boolean {
  const stop = diskPath(root, ROOT);
  const code = (p: string): string | null => {
    try {
      fs.lstatSync(p);
      return null;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "error";
    }
  };
  if (code(diskPath(root, vaultPath)) !== "ENOENT") return false;
  let dir = path.dirname(diskPath(root, vaultPath));
  while (dir.startsWith(stop)) {
    const c = code(dir);
    if (c === null) {
      try {
        fs.readdirSync(dir);
        return true;
      } catch {
        return false;
      }
    }
    if (c !== "ENOENT" || dir === stop) return false;
    dir = path.dirname(dir);
  }
  return false;
}

export type LocalPlan = {
  snapshot: Snapshot;
  /** base memory files kept as-is because their absence could not be confirmed (or the mass-delete guard held them) */
  kept: { path: string; reason: string }[];
  /** local deletions that become tombstones this run */
  deleted: string[];
  massDeleteBlocked: boolean;
};

/**
 * Local snapshot = base snapshot with the disk's /memories tree applied:
 *  - unchanged files keep the base mtime (so they hash and pack identically)
 *  - edited / new files take the disk mtime
 *  - memory files in the base but confirmed missing on disk become tombstones (local deletion)
 *  - memory files that were not read (oversized, unreadable, under an unlistable folder) keep the base copy
 *  - more deletions than the mass-delete guard allows are held back unless allowMassDelete
 *  - non-memory paths (chats) are carried over unchanged
 */
export function planLocal(
  base: Snapshot,
  scan: Scan,
  now = Date.now(),
  opts: { allowMassDelete?: boolean; absent?: (vaultPath: string) => boolean } = {},
): LocalPlan {
  const files: Snapshot["files"] = {};
  const tombstones: Snapshot["tombstones"] = { ...base.tombstones };
  const kept: LocalPlan["kept"] = [];
  for (const [p, f] of Object.entries(base.files)) if (!isMemoryPath(p)) files[p] = { ...f };
  for (const [p, d] of scan.files) {
    const b = base.files[p];
    if (b && b.content === d.content) files[p] = { ...b };
    else files[p] = { content: d.content, mtime: Math.max(d.mtimeMs, (b?.mtime ?? 0) + 1) };
    delete tombstones[p];
  }
  const underUnreadable = (p: string) => (scan.unreadableDirs ?? []).some((d) => p === d || p.startsWith(`${d}/`));
  const absent = opts.absent ?? ((p: string) => (scan.root ? confirmAbsent(scan.root, p) : true));
  const candidates: string[] = [];
  for (const p of Object.keys(base.files)) {
    if (!isMemoryPath(p) || scan.files.has(p)) continue;
    const reason = scan.protected?.get(p) ?? (underUnreadable(p) ? "folder could not be read" : !absent(p) ? "could not confirm it was deleted" : null);
    if (reason) {
      files[p] = { ...base.files[p] };
      kept.push({ path: p, reason });
    } else candidates.push(p);
  }
  const tracked = Object.keys(base.files).filter(isMemoryPath).length;
  const massDeleteBlocked = !opts.allowMassDelete && (candidates.length > MASS_DELETE_MAX ||
    (candidates.length >= MASS_DELETE_MIN && tracked > 0 && candidates.length / tracked > MASS_DELETE_RATIO));
  const deleted: string[] = [];
  for (const p of candidates) {
    if (massDeleteBlocked) {
      files[p] = { ...base.files[p] };
      kept.push({ path: p, reason: "mass-delete guard" });
    } else {
      tombstones[p] = now;
      deleted.push(p);
    }
  }
  return { snapshot: { files, tombstones }, kept, deleted, massDeleteBlocked };
}

/** planLocal(...).snapshot, for callers that only need the snapshot. */
export function localSnapshot(base: Snapshot, scan: Scan, now = Date.now(), opts: { allowMassDelete?: boolean } = {}): Snapshot {
  return planLocal(base, scan, now, opts).snapshot;
}

export type WriteReport = { written: string[]; deleted: string[]; deferred: { path: string; copyPath: string }[] };

/**
 * Bring the disk in line with `merged`. A file that changed on disk while we were syncing is left alone;
 * the merged version is written next to it as a conflict copy instead, so neither side is lost.
 */
export function writeSnapshot(
  root: string,
  merged: Snapshot,
  scan: Scan,
  conflictName: (p: string) => string,
  keep: ReadonlySet<string> = new Set(),
): WriteReport {
  const rep: WriteReport = { written: [], deleted: [], deferred: [] };
  const current = (p: string): string | null => {
    try {
      return fs.readFileSync(diskPath(root, p), "utf8");
    } catch {
      return null;
    }
  };
  const write = (p: string, content: string) => {
    const full = diskPath(root, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  for (const [p, f] of Object.entries(merged.files)) {
    if (!isMemoryPath(p)) continue;
    if (keep.has(p)) continue; // not read this run (oversized / unreadable): leave the disk file alone
    const scanned = scan.files.get(p)?.content ?? null;
    if (scanned === f.content) continue;
    const now = current(p);
    if (now !== scanned) {
      const first = conflictName(p);
      let copy = first;
      for (let n = 2; ; n++) {
        if (!merged.files[copy] && !merged.tombstones[copy]) {
          const file = diskPath(root, copy);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          try { fs.writeFileSync(file, f.content, {flag: "wx"}); break; }
          catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            if (current(copy) === f.content && !scan.files.has(copy)) break;
          }
        }
        const ext = path.extname(first);
        copy = first.slice(0, first.length - ext.length) + "-" + n + ext;
      }
      rep.deferred.push({ path: p, copyPath: copy });
      continue;
    }
    write(p, f.content);
    // Preserve remote edit time so first download does not look like a day of edits.
    if (f.mtime > 0 && f.mtime <= Date.now()) {
      try { fs.utimesSync(diskPath(root, p), new Date(), new Date(f.mtime)); } catch { /* optional metadata */ }
    }
    rep.written.push(p);
  }
  for (const [p, d] of scan.files) {
    if (merged.files[p]) continue;
    if (current(p) !== d.content) continue; // edited meanwhile: keep it, next sync uploads it
    fs.rmSync(diskPath(root, p), { force: true });
    rep.deleted.push(p);
    // prune now-empty folders up to <root>/memories
    let dir = path.dirname(diskPath(root, p));
    const stop = diskPath(root, ROOT);
    while (dir.startsWith(stop) && dir !== stop) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }
  return rep;
}
