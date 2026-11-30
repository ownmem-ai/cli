// Copied verbatim from ownmem-app/lib/layout.ts — keep in sync (format compatibility with the web client).
/**
 * Vault layout (see docs/SYNC-DESIGN.md):
 *   /memories/shared/**            authoritative, merged layer
 *   /memories/devices/<device>/**  per-device areas (only that device writes)
 * Legacy vaults stored everything directly under /memories/ — migrateLayout() moves it to shared/.
 */
import { DEVICES_ROOT, ROOT, SHARED_ROOT } from "./vfs.js";
export function slugify(s) {
    return s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "device";
}
/** Device folder name: "<slug(name)>-<4 chars of id>" so equal names don't collide. */
export function deviceFolder(name, id) {
    return `${slugify(name)}-${id.replace(/[^a-z0-9]/gi, "").slice(0, 4).toLowerCase()}`;
}
export const deviceRoot = (folder) => `${DEVICES_ROOT}/${folder}`;
export function defaultDeviceName(ua) {
    if (/iPhone/.test(ua))
        return "iPhone";
    if (/iPad/.test(ua))
        return "iPad";
    if (/Android/.test(ua))
        return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
    if (/Macintosh|Mac OS X/.test(ua))
        return "Mac";
    if (/Windows/.test(ua))
        return "Windows PC";
    if (/Linux/.test(ua))
        return "Linux";
    return "This device";
}
const isLegacy = (p) => p.startsWith(ROOT + "/") && !p.startsWith(SHARED_ROOT + "/") && !p.startsWith(DEVICES_ROOT + "/");
/** Move legacy /memories/<p> to /memories/shared/<p>. Pure and idempotent; keeps content and mtime. */
export function migrateLayout(s, now = Date.now()) {
    const files = {};
    const tombstones = { ...s.tombstones };
    const moved = [];
    // Non-legacy paths first, so a legacy file is always compared against what is already in shared/.
    for (const [p, f] of Object.entries(s.files))
        if (!isLegacy(p))
            files[p] = { ...f };
    for (const [p, f] of Object.entries(s.files)) {
        if (!isLegacy(p))
            continue;
        const target = SHARED_ROOT + p.slice(ROOT.length);
        const existing = files[target];
        if (!existing)
            files[target] = { ...f };
        else if (existing.content !== f.content) {
            // Both exist with different content: never drop either. Newer stays at the path; the older one is
            // kept next to it under a deterministic name, so devices migrating independently converge.
            const [keep, other] = existing.mtime >= f.mtime ? [existing, f] : [f, existing];
            files[target] = { ...keep };
            const copy = target.replace(/(\.[^./]+)?$/, (ext) => `.legacy${ext || ".md"}`);
            if (!files[copy] || files[copy].content !== other.content)
                files[copy] = { ...other };
        }
        tombstones[p] = Math.max(now, f.mtime + 1);
        delete tombstones[target];
        moved.push(p);
    }
    // Legacy tombstones point at paths that no longer matter; keep them (harmless) so old copies stay deleted.
    return { snapshot: { files, tombstones }, moved };
}
