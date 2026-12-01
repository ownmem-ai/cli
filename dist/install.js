/**
 * `ownmem install claude|codex` / `ownmem uninstall ...`
 *
 * Claude Code (~/.claude/settings.json, hooks docs: code.claude.com/docs/en/hooks):
 *   SessionStart → ownmem hook session-start   (sync, then print the resident bundle as additionalContext)
 *   Stop         → ownmem hook stop            (sync; uploads what the agent wrote this turn)
 *   + a standing-instructions block in ~/.claude/CLAUDE.md
 * Codex CLI ($CODEX_HOME/hooks.json, default ~/.codex/hooks.json — where current Codex discovers user hooks;
 *   `[core] hooksPath` is not a Codex setting and is ignored, docs: learn.chatgpt.com/docs/hooks):
 *   SessionStart / Stop, same commands. Codex skips new or changed hooks until the user trusts them in `/hooks`;
 *   trust is recorded in config.toml as [hooks.state."<file>:<event>:<group>:<handler>"] trusted_hash = <hash>,
 *   which `codexHookHash` reproduces so `ownmem status` can tell whether the ownmem hooks are trusted.
 *   + the same block in ~/.codex/AGENTS.md
 * Re-running is idempotent; other hooks and the rest of each file are kept. Only entries whose command
 * runs this CLI's `hook` subcommand are replaced or removed.
 *
 * Uninstall restores files byte for byte when it can: install records, per file, the sha256 of what it wrote plus
 * the file's original bytes and mode (<config>/installs.json). If the file still has exactly the bytes ownmem
 * wrote, uninstall puts the original back (or deletes the file if there was none). If the user edited it since,
 * only ownmem's entries are cut out of the text (format-preserving minimal edit) and the current mode is kept.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic, fileMode, configDir, UserError } from "./state.js";
import { parseWithOffsets, removeChildren, applyEdits } from "./jsonedit.js";
export const TOOLS = ["claude", "codex"];
export const isTool = (t) => TOOLS.includes(t);
const BEGIN = "<!-- ownmem:begin (managed by `ownmem install`; edit outside these markers) -->";
const END = "<!-- ownmem:end -->";
export function cliCommand() {
    const bin = fs.realpathSync(process.argv[1]);
    const q = (s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
    return `${q(process.execPath)} ${q(bin)}`;
}
export const isOwnmemHook = (cmd) => /ownmem/i.test(cmd) && /\shook\s+(session-start|stop)\b/.test(cmd);
export function hookCommands(cli, tool, agent) {
    return {
        sessionStart: `${cli} hook session-start --tool ${tool} --agent ${agent}`,
        stop: `${cli} hook stop --tool ${tool} --agent ${agent}`,
    };
}
function readJson(file) {
    if (!fs.existsSync(file))
        return {};
    const raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
    if (!raw.trim())
        return {};
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new UserError(`${file} is not valid JSON; fix it first (nothing was changed).`);
    }
}
/** Pre-install copy written next to the hooks file by ownmem 0.1.0/0.1.1; still honored and then removed. */
export const backupPath = (file) => `${file}.ownmem-backup`;
export function stripOwnmemHooks(h) {
    const hooks = { ...(h.hooks ?? {}) };
    for (const [event, entries] of Object.entries(hooks)) {
        const kept = entries
            .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((x) => !isOwnmemHook(x?.command ?? "")) }))
            .filter((e) => e.hooks.length > 0);
        if (kept.length)
            hooks[event] = kept;
        else
            delete hooks[event];
    }
    return { ...h, hooks };
}
export function addOwnmemHooks(h, cmds, tool) {
    const out = stripOwnmemHooks(h);
    const hooks = out.hooks;
    const entry = (command, timeout, extra = {}) => ({
        ...(tool === "claude" ? { matcher: "" } : {}),
        hooks: [{ type: "command", command, timeout, ...extra }],
    });
    // Codex spills additionalContext over ~2,500 tokens to a file by default; the bundle is capped in bytes
    // (DEFAULT_MAX_BYTES), which can exceed that in non-Latin scripts, so raise the threshold for this hook.
    (hooks.SessionStart ??= []).push(entry(cmds.sessionStart, 45, tool === "codex" ? { additionalContextLimit: 4000 } : {}));
    (hooks.Stop ??= []).push(entry(cmds.stop, 60));
    return out;
}
export function instructionsBlock(root, agent) {
    const mem = path.join(root, "memories");
    const own = path.join(mem, "devices", agent);
    return `${BEGIN}
## ownmem memory (nest mode)

- A SessionStart hook syncs the user's end-to-end encrypted ownmem vault to \`${mem}\` and loads the resident layer (owner rules, shared resident, your resident, a file index). If no "ownmem memory" block is in context, run \`ownmem sync --quiet; ownmem context --agent ${agent}\`.
- Read other files under \`${mem}\` on demand (grep / rg first), never all at once.
- Write durable memories — decisions, corrections, conventions, lessons, project state that will matter again, each with a date and source — ONLY under \`${own}/\`. Keep \`resident.md\` there short (about 30 lines max); put topics in \`<topic>.md\` files linked from \`memory.md\`. Extend an existing file before creating a new one.
- Never edit \`${path.join(mem, "shared")}\` (owner rules in \`shared/queen/\`, the distilled shared layer) or another agent's folder. The user merges agent notes into shared/ with Distill in the ownmem app.
- Never write secrets (passwords, API keys, tokens, private keys) or one-off task details into memory.
- The Stop hook uploads changes (encrypted on this machine). On a conflict both versions are kept as \`*.conflict-*.md\`; mention it to the user.
${END}`;
}
export function upsertBlock(text, block) {
    const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`);
    if (re.test(text))
        return text.replace(re, block + "\n");
    const sep = text && !text.endsWith("\n") ? "\n\n" : text ? "\n" : "";
    return text + sep + block + "\n";
}
/** Cut the managed block (and the blank-line separator `upsertBlock` put before it when appending); nothing else changes. */
export function removeBlock(text) {
    const m = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`).exec(text);
    if (!m)
        return text;
    let from = m.index;
    const to = from + m[0].length;
    // the blank line before the block is ours when nothing but a newline (or the end) follows it
    if (text.slice(0, from).endsWith("\n\n") && (to === text.length || text[to] === "\n"))
        from -= 1;
    return text.slice(0, from) + text.slice(to);
}
/**
 * Remove ownmem's hook handlers from hooks-file text with a minimal edit: everything else keeps its exact bytes.
 * A group left without handlers, an event left without groups and a `hooks` object left empty are removed too.
 */
export function stripOwnmemHooksText(text) {
    if (!text.trim())
        return text;
    const root = parseWithOffsets(text);
    if (root.kind !== "object")
        return text;
    const member = (o, key) => (o.kind === "object" ? o.members.find((m) => m.key === key)?.value : undefined);
    const memberSpans = (o) => o.members.map((m) => ({ start: m.keyStart, end: m.value.end }));
    const hooksIdx = root.members.findIndex((m) => m.key === "hooks");
    const hooks = hooksIdx >= 0 ? root.members[hooksIdx].value : undefined;
    if (!hooks || hooks.kind !== "object")
        return text;
    const edits = [];
    const emptiedEvents = new Set();
    hooks.members.forEach((ev, e) => {
        const groups = ev.value;
        if (groups.kind !== "array")
            return;
        const emptiedGroups = new Set();
        const inner = [];
        groups.items.forEach((g, gi) => {
            const handlers = member(g, "hooks");
            if (!handlers || handlers.kind !== "array")
                return;
            const drop = new Set();
            handlers.items.forEach((h, hi) => {
                const c = member(h, "command");
                if (c?.kind === "scalar" && typeof c.value === "string" && isOwnmemHook(c.value))
                    drop.add(hi);
            });
            if (drop.size && drop.size === handlers.items.length)
                emptiedGroups.add(gi);
            else
                inner.push(...removeChildren(handlers.items, drop, handlers.start, handlers.end));
        });
        if (emptiedGroups.size && emptiedGroups.size === groups.items.length)
            emptiedEvents.add(e);
        else
            edits.push(...inner, ...removeChildren(groups.items, emptiedGroups, groups.start, groups.end));
    });
    const out = emptiedEvents.size && emptiedEvents.size === hooks.members.length
        ? applyEdits(text, removeChildren(memberSpans(root), new Set([hooksIdx]), root.start, root.end))
        : applyEdits(text, [...edits, ...removeChildren(memberSpans(hooks), emptiedEvents, hooks.start, hooks.end)]);
    // Belt and braces: the edit must leave valid JSON without ownmem hooks; otherwise fall back to re-serializing.
    try {
        const parsed = JSON.parse(out.replace(/^\uFEFF/, ""));
        if (isDeepStrictEqual(parsed, semanticStrip(JSON.parse(text.replace(/^\uFEFF/, "")))))
            return out;
    }
    catch { /* fall through */ }
    const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? (text.includes("\n") ? "  " : "");
    return JSON.stringify(semanticStrip(JSON.parse(text.replace(/^\uFEFF/, ""))), null, indent) + (text.endsWith("\n") ? "\n" : "");
}
/** What `stripOwnmemHooksText` must produce, as data (only containers emptied by the removal are dropped). */
function semanticStrip(h) {
    if (!h || typeof h !== "object" || Array.isArray(h) || !h.hooks || typeof h.hooks !== "object")
        return h;
    const hooks = {};
    let removedEvents = 0;
    for (const [event, groups] of Object.entries(h.hooks)) {
        if (!Array.isArray(groups)) {
            hooks[event] = groups;
            continue;
        }
        const kept = groups.flatMap((g) => {
            if (!g || !Array.isArray(g.hooks))
                return [g];
            const left = g.hooks.filter((x) => !isOwnmemHook(typeof x?.command === "string" ? x.command : ""));
            return left.length === g.hooks.length ? [g] : left.length ? [{ ...g, hooks: left }] : [];
        });
        if (kept.length || !groups.length)
            hooks[event] = kept;
        else
            removedEvents++;
    }
    const out = { ...h, hooks };
    if (removedEvents && !Object.keys(hooks).length)
        delete out.hooks;
    return out;
}
function escape(s) {
    return s.replace(/[.*+?^${}()|[\]\\`]/g, "\\$&");
}
export function toolPaths(tool, home = os.homedir()) {
    if (tool === "claude") {
        return { hooks: path.join(home, ".claude", "settings.json"), instructions: path.join(home, ".claude", "CLAUDE.md"), label: "Claude Code" };
    }
    const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
    return { hooks: path.join(codexHome, "hooks.json"), instructions: path.join(codexHome, "AGENTS.md"), label: "Codex CLI", config: path.join(codexHome, "config.toml") };
}
/** `[core] hooksPath` in Codex's config.toml (written by older ownmem/nest setups): Codex ignores it ("core is ignored"). */
export function ignoredCodexHooksPath(configToml) {
    const m = configToml.match(/^\[core\][^\[]*?^\s*hooksPath\s*=\s*"([^"]+)"/m);
    return m ? m[1] : null;
}
export const manifestPath = () => path.join(configDir(), "installs.json");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
function loadManifest() {
    try {
        const m = JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
        if (m && m.v === 1 && m.files)
            return m;
    }
    catch { /* none yet */ }
    return { v: 1, files: {} };
}
function saveManifest(m) {
    if (!Object.keys(m.files).length)
        fs.rmSync(manifestPath(), { force: true });
    else
        writeFileAtomic(manifestPath(), JSON.stringify(m, null, 2) + "\n");
}
const readBytes = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);
/** Same hooks once ownmem's entries and empty containers are ignored (legacy-backup check only; no install hash there). */
const sameJson = (a, b) => {
    const norm = (t) => {
        const raw = t.replace(/^\uFEFF/, "");
        const h = stripOwnmemHooks(raw.trim() ? JSON.parse(raw) : {});
        if (h.hooks && !Object.keys(h.hooks).length)
            delete h.hooks;
        return h;
    };
    try {
        return isDeepStrictEqual(norm(a), norm(b));
    }
    catch {
        return false;
    }
};
/**
 * Write ownmem's version of `file` and remember how to undo it. `strip` removes ownmem's part from a text with a
 * minimal edit (it's how the "original" is derived when the file already had ownmem content or was edited since).
 */
function installFile(m, file, render, strip, json) {
    const cur = readBytes(file);
    const curText = cur ? cur.toString("utf8") : "";
    const mode = fileMode(file, 0o644);
    const rec = m.files[file];
    const legacy = readBytes(backupPath(file));
    let original;
    let originalMode = cur ? mode : null;
    if (rec && cur && sha256(cur) === rec.installedSha256) {
        // untouched since ownmem wrote it: keep the original from the first install
        original = rec.original === null ? null : Buffer.from(rec.original, "base64");
        originalMode = rec.originalMode;
    }
    else if (!rec && legacy && cur && json && sameJson(strip(curText), legacy.toString("utf8"))) {
        original = legacy; // 0.1.x install, untouched since: its backup is the exact original
        originalMode = fileMode(backupPath(file), mode);
    }
    else {
        original = cur ? Buffer.from(strip(curText), "utf8") : null;
    }
    const out = render(curText);
    writeFileAtomic(file, out, mode);
    m.files[file] = { installedSha256: sha256(out), original: original ? original.toString("base64") : null, originalMode };
    fs.rmSync(backupPath(file), { force: true });
}
/** Undo `installFile`: exact original bytes if untouched since install, otherwise a minimal edit. */
function uninstallFile(m, file, strip, json) {
    const cur = readBytes(file);
    const rec = m.files[file];
    const legacy = readBytes(backupPath(file));
    if (cur) {
        const curText = cur.toString("utf8");
        if (rec && sha256(cur) === rec.installedSha256) {
            if (rec.original === null)
                fs.rmSync(file, { force: true });
            else
                writeFileAtomic(file, Buffer.from(rec.original, "base64"), rec.originalMode ?? fileMode(file, 0o644));
        }
        else if (!rec && legacy && json && sameJson(strip(curText), legacy.toString("utf8"))) {
            writeFileAtomic(file, legacy, fileMode(backupPath(file), fileMode(file, 0o644)));
        }
        else {
            const out = strip(curText);
            if (out !== curText)
                writeFileAtomic(file, out, fileMode(file, 0o644));
        }
    }
    delete m.files[file];
    fs.rmSync(backupPath(file), { force: true });
}
export function installTool(tool, p) {
    const paths = toolPaths(tool, p.home);
    const cmds = hookCommands(p.cli ?? cliCommand(), tool, p.agent);
    readJson(paths.hooks); // refuse invalid JSON before touching anything
    const m = loadManifest();
    installFile(m, paths.hooks, (cur) => JSON.stringify(addOwnmemHooks(parseHooks(paths.hooks, cur), cmds, tool), null, 2) + "\n", stripOwnmemHooksText, true);
    installFile(m, paths.instructions, (cur) => upsertBlock(cur, instructionsBlock(p.root, p.agent)), removeBlock, false);
    saveManifest(m);
    return paths;
}
export function uninstallTool(tool, home) {
    const paths = toolPaths(tool, home);
    readJson(paths.hooks);
    const m = loadManifest();
    uninstallFile(m, paths.hooks, stripOwnmemHooksText, true);
    uninstallFile(m, paths.instructions, removeBlock, false);
    saveManifest(m);
    return paths;
}
function parseHooks(file, text) {
    const raw = text.replace(/^\uFEFF/, "");
    if (!raw.trim())
        return {};
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new UserError(`${file} is not valid JSON; fix it first (nothing was changed).`);
    }
}
// ---------- status: are the hooks configured, and (Codex) trusted? ----------
/** Codex's event label in hashes and [hooks.state] keys: SessionStart → session_start. */
const eventKey = (event) => event.replace(/(?<=[a-z])([A-Z])/g, "_$1").toLowerCase();
const MATCHER_EVENTS = new Set(["PreToolUse", "PermissionRequest", "PostToolUse", "SessionStart", "SessionEnd", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact"]);
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
    : v;
/**
 * Codex's trust hash for one command hook (codex-rs hooks/src/engine/discovery.rs `hook_hash` +
 * config/src/fingerprint.rs `version_for_toml`): sha256 of the key-sorted JSON of the normalized identity
 * { event_name, matcher?, hooks: [ { type, command, timeout (default 600), async, statusMessage?, onFailure?,
 * additionalContextLimit? (omitted when 2500) } ] }.
 */
export function codexHookHash(event, matcher, h) {
    const handler = { type: "command", command: h.command, timeout: Math.max(1, h.timeout ?? 600), async: Boolean(h.async) };
    if (typeof h.statusMessage === "string")
        handler.statusMessage = h.statusMessage;
    if (typeof h.onFailure === "string")
        handler.onFailure = h.onFailure;
    if (typeof h.additionalContextLimit === "number" && h.additionalContextLimit !== 2500)
        handler.additionalContextLimit = h.additionalContextLimit;
    const identity = { event_name: eventKey(event), hooks: [handler] };
    if (matcher != null && MATCHER_EVENTS.has(event))
        identity.matcher = matcher;
    return "sha256:" + crypto.createHash("sha256").update(JSON.stringify(sortKeys(identity))).digest("hex");
}
/** The [hooks.state] entries and the hooks feature flag from Codex's config.toml (just enough TOML for these keys). */
export function parseCodexConfig(toml) {
    const states = {};
    let hooksDisabled = false;
    const str = (q) => (q.startsWith('"') ? JSON.parse(q) : q.slice(1, -1));
    const KEY = `("(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
    const fields = (body, st) => {
        const h = body.match(/(?:^|[\s,{])trusted_hash\s*=\s*"([^"]*)"/);
        if (h)
            st.trusted_hash = h[1];
        const e = body.match(/(?:^|[\s,{])enabled\s*=\s*(true|false)/);
        if (e)
            st.enabled = e[1] === "true";
    };
    let table = "";
    for (const raw of toml.split(/\r?\n/)) {
        const line = raw.replace(/^\s+/, "");
        if (!line || line.startsWith("#"))
            continue;
        const t = line.match(/^\[\s*([^\]]*?)\s*\]\s*(#.*)?$/);
        if (t) {
            table = t[1];
            continue;
        }
        const inState = table.match(new RegExp(`^hooks\\.state\\.${KEY}$`));
        if (inState) {
            fields(line, (states[str(inState[1])] ??= {}));
            continue;
        }
        if (table === "hooks.state") {
            const m = line.match(new RegExp(`^${KEY}\\s*=\\s*\\{(.*)\\}`));
            if (m)
                fields(m[2], (states[str(m[1])] ??= {}));
            continue;
        }
        const dotted = line.match(new RegExp(`^(?:hooks\\.)?state\\.${KEY}\\.(trusted_hash|enabled)\\s*=\\s*(.+)$`));
        if (dotted && (table === "hooks" || (table === "" && line.startsWith("hooks.")))) {
            fields(`${dotted[2]} = ${dotted[3]}`, (states[str(dotted[1])] ??= {}));
            continue;
        }
        if (table === "features" && /^(hooks|codex_hooks)\s*=\s*false\b/.test(line))
            hooksDisabled = true;
        if (table === "" && /^features\.(hooks|codex_hooks)\s*=\s*false\b/.test(line))
            hooksDisabled = true;
    }
    return { states, hooksDisabled };
}
export function toolStatus(tool, home) {
    const paths = toolPaths(tool, home);
    const st = { tool, label: paths.label, hooksFile: paths.hooks, instructions: paths.instructions, configured: false, hooks: [], warnings: [] };
    let file = {};
    try {
        file = readJson(paths.hooks);
    }
    catch (e) {
        st.warnings.push(e.message);
    }
    let cfg = { states: {}, hooksDisabled: false };
    if (paths.config) {
        try {
            const toml = fs.readFileSync(paths.config, "utf8");
            cfg = parseCodexConfig(toml);
            const ignored = ignoredCodexHooksPath(toml);
            if (ignored && path.resolve(ignored) !== path.resolve(paths.hooks))
                st.warnings.push(`${paths.config} has [core] hooksPath = "${ignored}"; Codex ignores it and reads ${paths.hooks}.`);
        }
        catch { /* no config.toml */ }
    }
    for (const event of ["SessionStart", "Stop"]) {
        (file.hooks?.[event] ?? []).forEach((group, g) => {
            (group.hooks ?? []).forEach((h, i) => {
                if (!isOwnmemHook(h?.command ?? ""))
                    return;
                const info = { event, command: h.command, agent: h.command.match(/--agent\s+(\S+)/)?.[1] };
                if (tool === "codex") {
                    info.key = `${paths.hooks}:${eventKey(event)}:${g}:${i}`;
                    const state = cfg.states[info.key];
                    const hash = codexHookHash(event, group.matcher, h);
                    info.trust = state?.enabled === false ? "disabled" : !state?.trusted_hash ? "untrusted" : state.trusted_hash === hash ? "trusted" : "modified";
                }
                st.hooks.push(info);
            });
        });
    }
    st.configured = ["SessionStart", "Stop"].every((e) => st.hooks.some((h) => h.event === e));
    if (tool === "codex" && st.hooks.length)
        st.trusted = st.hooks.every((h) => h.trust === "trusted");
    if (tool === "codex" && cfg.hooksDisabled)
        st.warnings.push(`Hooks are turned off in ${paths.config} ([features] hooks = false).`);
    if (tool === "claude" && file.disableAllHooks === true)
        st.warnings.push(`"disableAllHooks": true in ${paths.hooks} turns every hook off.`);
    return st;
}
/** What the user has to do so the agent actually loads ownmem (shown by install and status). */
export function nextSteps(st) {
    if (!st.configured)
        return [`Run: ownmem install ${st.tool}`];
    if (st.tool === "claude")
        return ["Start a new Claude Code session: it begins with an \"ownmem memory\" block (no trust step needed for hooks in ~/.claude/settings.json)."];
    if (st.trusted)
        return ["Start a new Codex session: it begins with an \"ownmem memory\" block."];
    return [
        "Codex skips new hooks until you trust them, so your memory is NOT loaded yet:",
        "  1. Start Codex:  codex",
        "  2. Type /hooks, review the two ownmem hooks (SessionStart and Stop) and trust them.",
        "  3. Start a new Codex session (/new or restart codex); it begins with an \"ownmem memory\" block.",
        "  Check with: ownmem status   (Codex desktop app: Settings → Hooks.)",
    ];
}
/** First files of a new agent folder (nest layout: resident.md + memory.md index). */
export function seedAgentFolder(root, folder, tool, host) {
    const dir = path.join(root, "memories", "devices", folder);
    fs.mkdirSync(dir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const files = {
        "resident.md": `# ${folder} — resident\n\nShort, always-loaded notes for ${tool} on ${host} (keep under ~30 lines).\nCreated ${today} by \`ownmem install ${tool}\`.\n`,
        "memory.md": `# ${folder} — memory index\n\nOne line per topic file in this folder: \`- [topic](topic.md) — when to read it\`.\n\n_No topics yet._\n`,
    };
    for (const [name, content] of Object.entries(files)) {
        const f = path.join(dir, name);
        if (!fs.existsSync(f))
            fs.writeFileSync(f, content);
    }
    return dir;
}
