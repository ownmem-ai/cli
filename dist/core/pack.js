// Copied verbatim from ownmem-app/lib/pack.ts — keep in sync (format compatibility with the web client).
/**
 * Pack the whole /memories tree into ONE zip (fflate, MIT) before encryption, so the server
 * never learns file names, count or structure. Per-file mtimes and tombstones live in a
 * manifest inside the zip (zip timestamps are only 2-second DOS precision).
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
const MANIFEST = ".ownmem/manifest.json";
export function packSnapshot(s) {
    const z = {};
    const mtimes = {};
    for (const [p, f] of Object.entries(s.files)) {
        z[p.replace(/^\//, "")] = strToU8(f.content);
        mtimes[p] = f.mtime;
    }
    const manifest = { v: 1, mtimes, tombstones: s.tombstones };
    z[MANIFEST] = strToU8(JSON.stringify(manifest));
    return zipSync(z, { level: 6, mtime: new Date("2000-01-01T00:00:00Z") });
}
export function unpackSnapshot(zip) {
    const entries = unzipSync(zip);
    const manifestBytes = entries[MANIFEST];
    const manifest = manifestBytes ? JSON.parse(strFromU8(manifestBytes)) : { v: 1, mtimes: {}, tombstones: {} };
    const files = {};
    for (const [name, bytes] of Object.entries(entries)) {
        if (name === MANIFEST || name.endsWith("/"))
            continue;
        const p = "/" + name;
        files[p] = { content: strFromU8(bytes), mtime: manifest.mtimes[p] ?? 0 };
    }
    return { files, tombstones: manifest.tombstones ?? {} };
}
