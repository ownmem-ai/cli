import path from "node:path";
import fs from "node:fs";
import { MAX_FILE_BYTES, ROOT, DEVICES_ROOT } from "./core/vfs.js";
import { diskPath } from "./localfs.js";
export const events = ["SessionStart", "PreToolUse", "PostToolUse", "Stop"];
export function targets(input, root) {
    const t = input.tool_input;
    const patch = typeof t === "string" ? t : t?.command ?? t?.input ?? t?.patch ?? "";
    const paths = [typeof t === "object" ? t?.file_path ?? t?.path : undefined];
    if (typeof patch === "string")
        for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm))
            paths.push(m[1].trim());
    const base = path.resolve(root, "memories");
    const result = new Set();
    for (const p of paths) {
        if (!p || typeof p !== "string")
            continue;
        const rel = path.relative(base, path.resolve(input.cwd || process.cwd(), p));
        if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
            continue;
        result.add(ROOT + "/" + rel.split(path.sep).join("/"));
    }
    return [...result];
}
export function unsafeWrite(root, agent, files) {
    for (const p of files) {
        if (!agent || !p.startsWith(DEVICES_ROOT + "/" + agent + "/"))
            return "Write only to your own device folder: " + p;
        const parts = p.split("/").slice(1);
        let dir = root;
        for (const part of parts) {
            dir = path.join(dir, part);
            if (part.startsWith(".") || fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
                return "Hidden or symlinked memory path: " + p;
        }
    }
}
export function checkNest(scan, agent) {
    const prefix = DEVICES_ROOT + "/" + agent + "/";
    const issues = [];
    const links = new Map();
    for (const [p, f] of scan.files) {
        if (!p.startsWith(prefix) || !p.endsWith(".md") || /\/(?:archive|inbox|outbox|comms|local|_[^/]+)\//.test(p))
            continue;
        const { content } = f, bytes = Buffer.byteLength(content);
        const name = path.posix.basename(p);
        if (bytes > 32768 || content.replace(/\n$/, "").split("\n").length > 300)
            issues.push(p + ": split (>300 lines or 32 KiB)");
        if (name === "resident.md" && bytes > 4096)
            issues.push(p + ": shorten resident to 4096 bytes");
        const refs = new Set();
        links.set(p, refs);
        for (const m of content.replace(/^```[^]*?^```/gm, "").replace(/`[^`\n]+`/g, "").matchAll(/\]\(\s*(<[^>]+>|[^)\s]+)/g)) {
            const href = m[1].replace(/^<|>$/g, "").split(/[?#]/)[0];
            if (!href || /^(?:[a-z]+:|\/\/)/i.test(href))
                continue;
            let target;
            try {
                target = path.posix.resolve(path.posix.dirname(p), decodeURIComponent(href));
            }
            catch {
                continue;
            }
            refs.add(target);
            if (target.startsWith(ROOT + "/") && target.endsWith(".md") && !scan.files.has(target))
                issues.push(p + ": missing " + target);
        }
    }
    for (const p of links.keys()) {
        if (["memory.md", "resident.md", "config.md"].includes(path.posix.basename(p)) || p.includes(".conflict-"))
            continue;
        const fm = scan.files.get(p).content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (!fm || !/^description:[ \t]*\S/m.test(fm[1]))
            issues.push(p + ": add front matter description");
        const dir = path.posix.dirname(p);
        const index = dir + "/" === prefix ? prefix + "memory.md" : dir + ".md";
        if (!links.get(index)?.has(p))
            issues.push(p + ": link from " + index);
    }
    return issues;
}
export function recent(files, now = Date.now()) {
    const items = [...files].filter(([p, f]) => p.endsWith(".md") && f.mtimeMs >= now - 7 * 86400000 && f.mtimeMs <= now)
        .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs || a[0].localeCompare(b[0])).slice(0, 6);
    if (!items.length)
        return "";
    const lines = items.map(([p, f]) => {
        const fm = f.content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        const hint = fm?.[1].match(/^description:[ \t]*(.+)$/m)?.[1].trim().slice(0, 90);
        const label = JSON.stringify(p.slice(ROOT.length + 1)).slice(0, 120);
        return "- " + new Date(f.mtimeMs).toISOString().slice(0, 10) + " " + label + (hint ? " — " + JSON.stringify(hint) : "");
    });
    return "## Recent edits (7 days, UTC, context only)\n" + lines.join("\n") + "\n";
}
export function writeSize(input, root, paths) {
    const t = input.tool_input;
    const limit = "File exceeds 512 KiB. Split it before writing.";
    if (!t)
        return;
    if (typeof t === "object") {
        if (typeof t.content === "string" && Buffer.byteLength(t.content) > MAX_FILE_BYTES)
            return limit;
        if (typeof t.old_string === "string" && t.old_string && typeof t.new_string === "string" && paths.length === 1) {
            const file = diskPath(root, paths[0]);
            if (fs.existsSync(file)) {
                if (fs.statSync(file).size > MAX_FILE_BYTES)
                    return limit;
                const before = fs.readFileSync(file, "utf8");
                const after = t.replace_all ? before.replaceAll(t.old_string, () => t.new_string) : before.replace(t.old_string, () => t.new_string);
                if (Buffer.byteLength(after) > MAX_FILE_BYTES)
                    return limit;
            }
        }
    }
    const patch = typeof t === "string" ? t : t.command ?? t.input ?? t.patch;
    if (typeof patch !== "string")
        return;
    // Only additions can be measured exactly without reimplementing the patch engine.
    for (const block of patch.split(/^\*\*\* /m)) {
        if (!block.startsWith("Add File: "))
            continue;
        const lines = block.split(/\r?\n/).slice(1).filter(line => line.startsWith("+"));
        if (Buffer.byteLength(lines.map(line => line.slice(1)).join("\n")) > MAX_FILE_BYTES)
            return limit;
    }
}
