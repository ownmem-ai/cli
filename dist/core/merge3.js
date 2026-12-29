import { CHATS_ROOT } from "./vfs.js";
import { contentHash, TOMB_HASH } from "./hash.js";
const stateOf = (s, p) => s.files[p] ? { kind: "file", entry: s.files[p] } : s.tombstones[p] !== undefined ? { kind: "tomb", mtime: s.tombstones[p] } : undefined;
const hashOf = (st) => (!st ? undefined : st.kind === "tomb" ? TOMB_HASH : contentHash(st.entry.content));
export function snapshotHashes(s) {
    const out = {};
    for (const [p, f] of Object.entries(s.files))
        out[p] = contentHash(f.content);
    for (const p of Object.keys(s.tombstones))
        if (!s.files[p])
            out[p] = TOMB_HASH;
    return out;
}
export function conflictPath(p, device, now) {
    const d = new Date(now);
    const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
    const m = p.match(/^(.*?)(\.[^./]+)?$/);
    return `${m[1]}.conflict-${device}-${stamp}${m[2] ?? ""}`;
}
/** Union of messages by id: remote order first, then local-only messages; same id → the newer file's copy. */
export function mergeChatJson(localJson, remoteJson) {
    let l, r;
    try {
        l = JSON.parse(localJson);
        r = JSON.parse(remoteJson);
    }
    catch {
        return remoteJson;
    }
    const newerIsLocal = (l.updatedAt ?? 0) >= (r.updatedAt ?? 0);
    const byId = new Map();
    const order = [];
    for (const m of r.messages ?? []) {
        byId.set(m.id, m);
        order.push(m.id);
    }
    for (const m of l.messages ?? []) {
        if (!byId.has(m.id))
            order.push(m.id);
        if (!byId.has(m.id) || newerIsLocal)
            byId.set(m.id, m);
    }
    const base = newerIsLocal ? l : r;
    return JSON.stringify({ ...base, createdAt: Math.min(l.createdAt ?? Infinity, r.createdAt ?? Infinity), updatedAt: Math.max(l.updatedAt ?? 0, r.updatedAt ?? 0), messages: order.map((id) => byId.get(id)) });
}
export function merge3(local, remote, synced, device, now = Date.now()) {
    const merged = { files: {}, tombstones: {} };
    const res = { merged, conflicts: [], chatMerges: [], remoteWins: [], localWins: [], overwrittenLocal: [] };
    const put = (p, st) => {
        if (st?.kind === "file")
            merged.files[p] = { ...st.entry };
        else if (st?.kind === "tomb")
            merged.tombstones[p] = st.mtime;
    };
    const paths = new Set([...Object.keys(local.files), ...Object.keys(local.tombstones), ...Object.keys(remote.files), ...Object.keys(remote.tombstones)]);
    for (const p of paths) {
        const l = stateOf(local, p), r = stateOf(remote, p);
        const hl = hashOf(l), hr = hashOf(r), base = synced[p];
        if (hl === hr) {
            put(p, l ?? r);
            continue;
        }
        const localChanged = hl !== base;
        const remoteChanged = hr !== base;
        if (!localChanged) {
            put(p, r);
            res.remoteWins.push(p);
            if (l?.kind === "file")
                res.overwrittenLocal.push({ path: p, entry: l.entry });
            continue;
        }
        if (!remoteChanged) {
            put(p, l);
            res.localWins.push(p);
            continue;
        }
        // both changed
        if (l?.kind === "tomb" && r?.kind === "file") {
            put(p, r);
            res.remoteWins.push(p);
            continue;
        } // edit beats deletion
        if (r?.kind === "tomb" && l?.kind === "file") {
            put(p, l);
            res.localWins.push(p);
            continue;
        }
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
            for (let i = 2; paths.has(copy) || merged.files[copy]; i++)
                copy = conflictPath(p, device + "-" + i, now);
            merged.files[copy] = { content: l.entry.content, mtime: now };
            res.conflicts.push({ path: p, copyPath: copy });
            res.localWins.push(copy);
            continue;
        }
        put(p, (l ? (r ? (mtimeOf(l) >= mtimeOf(r) ? l : r) : l) : r)); // both tombstoned / undefined edge cases
    }
    for (const k of ["remoteWins", "localWins", "chatMerges"])
        res[k].sort();
    return res;
}
const mtimeOf = (st) => (!st ? -Infinity : st.kind === "file" ? st.entry.mtime : st.mtime);
