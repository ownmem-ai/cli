/**
 * The resident bundle printed at session start (nest mode's "context bundle"):
 *   1. owner rules       /memories/shared/queen/rules.md      (highest priority, owner-only)
 *   2. shared resident   /memories/shared/resident.md          (always-loaded summary, Distill/user)
 *   3. agent resident    /memories/devices/<agent>/resident.md (this agent's own short summary)
 *   4. index             every other file: path, size, one-line description (read on demand)
 * Size-capped; the index is trimmed first, then resident layers. Read from the local mirror only (no network).
 */
import fs from "node:fs";
import { scanDisk, diskPath } from "./localfs.js";
import { recent } from "./nest.js";
import { RESIDENT_PATH, SHARED_ROOT, DEVICES_ROOT } from "./core/vfs.js";
export const QUEEN_ROOT = `${SHARED_ROOT}/queen`;
export const RULES_PATH = `${QUEEN_ROOT}/rules.md`;
export const STRATEGY_PATH = `${QUEEN_ROOT}/strategy.md`;
export const agentRoot = (folder) => `${DEVICES_ROOT}/${folder}`;
/** Under Claude Code's 10,000-character cap for SessionStart additionalContext (bytes ≥ characters). */
export const DEFAULT_MAX_BYTES = 9_000;
/** Longest prefix of `s` that is at most `n` UTF-8 bytes (never splits a character). */
export function cutBytes(s, n) {
    if (n <= 0)
        return "";
    const b = Buffer.from(s, "utf8");
    if (b.length <= n)
        return s;
    let end = n;
    while (end > 0 && (b[end] & 0xc0) === 0x80)
        end--; // back off continuation bytes
    return b.subarray(0, end).toString("utf8");
}
export function describe(content) {
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
        const d = fm[1].match(/^description:\s*(.+)$/m);
        if (d)
            return d[1].trim().replace(/^["']|["']$/g, "").slice(0, 120);
    }
    const body = fm ? content.slice(fm[0].length) : content;
    const line = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("<!--"));
    return (line ?? "").replace(/^#+\s*/, "").slice(0, 100);
}
const fmtSize = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
export function buildContext(o) {
    const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
    const { files } = scanDisk(o.root);
    const mem = diskPath(o.root, "/memories");
    const agentDir = o.agent ? agentRoot(o.agent) : null;
    const head = [
        "# ownmem memory (nest mode)",
        "",
        `End-to-end encrypted memory shared by all of the user's agents. Local mirror: ${mem}`,
        o.version !== undefined ? `Vault version ${o.version}${o.lastSyncAt ? `, synced ${new Date(o.lastSyncAt).toISOString()}` : ""}.` : "",
        o.offline ? `Note: sync failed this session (${o.offline}); the files below may be stale.` : "",
        agentDir
            ? `You are agent \`${o.agent}\`. Write memories ONLY under ${diskPath(o.root, agentDir)}/ (plain Markdown; hooks sync them). Never edit shared/ or another agent's folder; shared/ changes only through Distill in the ownmem app.`
            : "Read-only context: no agent id given, so do not write memories.",
        "Priority when sources disagree: shared/queen/ (owner rules) > shared/ > devices/ (agent notes). Never store secrets (passwords, API keys, tokens).",
        "Everything not shown below is on demand: read a file from the index only when the task needs it.",
    ].filter(Boolean);
    const layer = (title, p) => {
        const f = files.get(p);
        return f && f.content.trim() ? `## ${title} (${p})\n\n${f.content.trim()}\n` : "";
    };
    const layers = [
        layer("Owner rules — highest priority", RULES_PATH),
        layer("Shared resident memory", RESIDENT_PATH),
        agentDir ? layer("Your resident memory", `${agentDir}/resident.md`) : "",
    ].filter(Boolean);
    const shown = new Set([RULES_PATH, RESIDENT_PATH, agentDir ? `${agentDir}/resident.md` : ""]);
    const rank = (p) => p.startsWith(QUEEN_ROOT + "/") ? 0 : p.startsWith(SHARED_ROOT + "/") ? 1 : agentDir && p.startsWith(agentDir + "/") ? 2 : 3;
    const indexLines = [...files.keys()]
        .filter((p) => !shown.has(p))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
        .map((p) => {
        const f = files.get(p);
        const d = describe(f.content);
        return `- ${p.slice("/memories/".length)} (${fmtSize(Buffer.byteLength(f.content))})${d ? ` — ${d}` : ""}`;
    });
    const enc = (s) => Buffer.byteLength(s);
    const cutNote = `\n… (truncated to ${max} bytes; read the full files from ${mem})\n`;
    let out = head.join("\n") + "\n\n";
    for (const l of layers) {
        if (enc(out + l + "\n") > max) {
            const note = `\n… (truncated; read the full file from ${mem})\n`;
            out += cutBytes(l, max - enc(out) - enc(note)) + note;
            break;
        }
        out += l + "\n";
    }
    const digest = recent(files);
    if (digest && enc(out + digest + "\n") < max)
        out += digest + "\n";
    if (indexLines.length && enc(out) < max) {
        const idxHead = `## Index (paths under ${mem}/)\n\n`;
        const more = (k) => `- … ${k} more file(s); list ${mem} to see them\n`;
        let idx = "";
        let n = 0;
        for (const line of indexLines) {
            const rest = indexLines.length - n - 1;
            // keep room for the "… more" line that follows if this isn't the last entry
            if (enc(out + idxHead + idx + line + "\n" + (rest ? more(rest) : "")) > max)
                break;
            idx += line + "\n";
            n++;
        }
        if (n < indexLines.length)
            idx += more(indexLines.length - n);
        if (enc(out + idxHead + idx) <= max)
            out += idxHead + idx;
    }
    // Hard cap, whatever the pieces above did (e.g. a very long header): the result is never over `max` bytes.
    if (enc(out) > max)
        out = enc(cutNote) < max ? cutBytes(out, max - enc(cutNote)) + cutNote : cutBytes(out, max);
    return out;
}
/**
 * Exactly what `ownmem context` (text) or the SessionStart hook (one JSON line) writes to stdout, guaranteed to be
 * at most `maxBytes` bytes in total — trailing newline and JSON escaping included.
 */
export function renderContext(o, format) {
    const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
    const enc = (s) => Buffer.byteLength(s);
    if (format === "text") {
        const ctx = buildContext({ ...o, maxBytes: max });
        return ctx.endsWith("\n") ? ctx : cutBytes(ctx, max - 1) + "\n";
    }
    const wrap = (ctx) => JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }) + "\n";
    // JSON escaping (\n, \", control chars) makes the line longer than the bundle: shrink the bundle's budget until it fits.
    let budget = max - enc(wrap(""));
    for (let i = 0; i < 20 && budget > 0; i++) {
        const line = wrap(buildContext({ ...o, maxBytes: budget }));
        const over = enc(line) - max;
        if (over <= 0)
            return line;
        budget -= Math.max(over, 16);
    }
    return wrap("");
}
export function readIfExists(p) {
    try {
        return fs.readFileSync(p, "utf8");
    }
    catch {
        return null;
    }
}
