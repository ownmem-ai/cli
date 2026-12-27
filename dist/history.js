import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { configDir, requireState, withLock, UserError } from "./state.js";
import { openSession } from "./session.js";
import { scanDisk, writeSnapshot } from "./localfs.js";
import { encryptBlob, decryptBlob } from "./core/crypto.js";
import { packSnapshot, unpackSnapshot } from "./core/pack.js";
import { assertFilePath, normalizePath } from "./core/vfs.js";
export function historyDir(server, email) {
    const scope = createHash("sha256")
        .update(JSON.stringify([server, email.toLowerCase()]))
        .digest("hex");
    return path.join(configDir(), "history", scope);
}
export async function snapshot(root, key) {
    const scan = scanDisk(root);
    if (scan.skipped.length || scan.unreadableDirs?.length || scan.protected?.size)
        throw new UserError("Incomplete scan. Resolve skipped or unreadable notes first.");
    const files = Object.fromEntries(Array.from(scan.files, ([p, f]) => [p, { content: f.content, mtime: f.mtimeMs }]));
    if (!scan.files.size)
        throw new UserError("No memory files to archive.");
    return encryptBlob(key, packSnapshot({ files, tombstones: {} }));
}
export async function recover(blob, key, dest) {
    const data = unpackSnapshot(await decryptBlob(key, blob));
    const paths = Object.keys(data.files);
    const unique = new Set();
    for (const p of paths) {
        assertFilePath(p);
        const folded = p.normalize("NFC").toLowerCase();
        if (p
            .split("/")
            .some((s) => s.startsWith(".") || /[. ]$/.test(s) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) ||
            normalizePath(p) !== p ||
            !p.startsWith("/memories/") ||
            unique.has(folded) ||
            /[:\x00-\x1f]/.test(p))
            throw new UserError("Invalid or colliding archive paths.");
        unique.add(folded);
    }
    if (!paths.length)
        throw new UserError("Empty archive.");
    fs.mkdirSync(dest, { mode: 0o700 }); // Never merge over a live mirror.
    const report = writeSnapshot(dest, { files: data.files, tombstones: {} }, scanDisk(dest), () => {
        throw new UserError("Unexpected destination conflict.");
    });
    if (report.written.length !== paths.length)
        throw new UserError("Incomplete export. Inspect destination.");
    return { recovered: paths.length, destination: dest };
}
const idPattern = /^\d{13}-[0-9a-f-]{36}\.omv$/;
export async function history([action, id, target, extra]) {
    return withLock(async () => {
        const state = requireState();
        const dir = historyDir(state.server, state.email);
        const entries = fs.existsSync(dir)
            ? fs
                .readdirSync(dir)
                .filter((n) => idPattern.test(n))
                .sort()
            : [];
        if (action === "list" && !id)
            return entries;
        const { dek } = await openSession(state);
        if (action === "save" && !id) {
            const name = Date.now() + "-" + randomUUID() + ".omv";
            const bytes = await snapshot(state.root, dek);
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(dir, name), bytes, { flag: "wx", mode: 0o600 });
            return { name, bytes: bytes.length, dir };
        }
        if (action === "restore" && id && target && !extra && entries.includes(id))
            return recover(fs.readFileSync(path.join(dir, id)), dek, path.resolve(target));
        if (action === "import" && id && target && !extra)
            return recover(fs.readFileSync(id), dek, path.resolve(target));
        throw new UserError("Use ownmem help history");
    });
}
