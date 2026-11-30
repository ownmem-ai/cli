/**
 * Local mirror of the vault's /memories tree: <root>/memories/** on disk ⇄ Snapshot paths /memories/**.
 * /chats/** and anything else outside /memories is never written to disk; it is carried over from the
 * (encrypted) base snapshot so a CLI upload never drops the user's chats.
 */
import fs from "node:fs";
import path from "node:path";
import { isMemoryPath, MAX_FILE_BYTES, ROOT } from "./core/vfs.js";
const TEXT_EXT = /\.(md|markdown|txt|json|csv|yaml|yml|org)$/i;
export function diskPath(root, vaultPath) {
    return path.join(root, ...vaultPath.split("/").filter(Boolean));
}
/** Walk <root>/memories. Hidden entries, symlinks, non-text and oversized files are skipped (reported). */
export function scanDisk(root) {
    const files = new Map();
    const skipped = [];
    const base = diskPath(root, ROOT);
    const walk = (dir, vdir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of entries) {
            if (e.name.startsWith("."))
                continue;
            const full = path.join(dir, e.name);
            const vp = `${vdir}/${e.name}`;
            if (e.isDirectory())
                walk(full, vp);
            else if (e.isFile()) {
                if (!TEXT_EXT.test(e.name)) {
                    skipped.push(`${vp} (not a text file type ownmem syncs)`);
                    continue;
                }
                const st = fs.statSync(full);
                if (st.size > MAX_FILE_BYTES) {
                    skipped.push(`${vp} (over ${MAX_FILE_BYTES / 1024} KB)`);
                    continue;
                }
                files.set(vp, { content: fs.readFileSync(full, "utf8"), mtimeMs: Math.round(st.mtimeMs) });
            }
        }
    };
    walk(base, ROOT);
    return { files, skipped };
}
/**
 * Local snapshot = base snapshot with the disk's /memories tree applied:
 *  - unchanged files keep the base mtime (so they hash and pack identically)
 *  - edited / new files take the disk mtime
 *  - memory files in the base but missing on disk become tombstones (local deletion)
 *  - non-memory paths (chats) are carried over unchanged
 */
export function localSnapshot(base, scan, now = Date.now()) {
    const files = {};
    const tombstones = { ...base.tombstones };
    for (const [p, f] of Object.entries(base.files))
        if (!isMemoryPath(p))
            files[p] = { ...f };
    for (const [p, d] of scan.files) {
        const b = base.files[p];
        if (b && b.content === d.content)
            files[p] = { ...b };
        else
            files[p] = { content: d.content, mtime: Math.max(d.mtimeMs, (b?.mtime ?? 0) + 1) };
        delete tombstones[p];
    }
    for (const p of Object.keys(base.files))
        if (isMemoryPath(p) && !scan.files.has(p))
            tombstones[p] = now;
    return { files, tombstones };
}
/**
 * Bring the disk in line with `merged`. A file that changed on disk while we were syncing is left alone;
 * the merged version is written next to it as a conflict copy instead, so neither side is lost.
 */
export function writeSnapshot(root, merged, scan, conflictName) {
    const rep = { written: [], deleted: [], deferred: [] };
    const current = (p) => {
        try {
            return fs.readFileSync(diskPath(root, p), "utf8");
        }
        catch {
            return null;
        }
    };
    const write = (p, content) => {
        const full = diskPath(root, p);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    for (const [p, f] of Object.entries(merged.files)) {
        if (!isMemoryPath(p))
            continue;
        const scanned = scan.files.get(p)?.content ?? null;
        if (scanned === f.content)
            continue;
        const now = current(p);
        if (now !== scanned) {
            const copy = conflictName(p);
            write(copy, f.content);
            rep.deferred.push({ path: p, copyPath: copy });
            continue;
        }
        write(p, f.content);
        rep.written.push(p);
    }
    for (const [p, d] of scan.files) {
        if (merged.files[p])
            continue;
        if (current(p) !== d.content)
            continue; // edited meanwhile: keep it, next sync uploads it
        fs.rmSync(diskPath(root, p), { force: true });
        rep.deleted.push(p);
        // prune now-empty folders up to <root>/memories
        let dir = path.dirname(diskPath(root, p));
        const stop = diskPath(root, ROOT);
        while (dir.startsWith(stop) && dir !== stop) {
            try {
                fs.rmdirSync(dir);
            }
            catch {
                break;
            }
            dir = path.dirname(dir);
        }
    }
    return rep;
}
