/**
 * `ownmem install claude|codex` / `ownmem uninstall ...`
 *
 * Claude Code (~/.claude/settings.json, hooks docs: code.claude.com/docs/en/hooks):
 *   SessionStart → ownmem hook session-start   (sync, then print the resident bundle as additionalContext)
 *   PreToolUse / PostToolUse → refresh and sync targeted memory edits
 *   Stop         → ownmem hook stop            (sync; uploads what the agent wrote this turn)
 *   + a standing-instructions block in ~/.claude/CLAUDE.md
 * Codex CLI ($CODEX_HOME/hooks.json, default ~/.codex/hooks.json — where current Codex discovers user hooks;
 *   `[core] hooksPath` is not a Codex setting and is ignored, docs: learn.chatgpt.com/docs/hooks):
 *   SessionStart / PreToolUse / PostToolUse / Stop, same commands. Codex skips new or changed hooks until the user trusts them in `/hooks`;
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
import { events } from "./nest.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic, fileMode, configDir, UserError } from "./state.js";
import { parseWithOffsets, removeChildren, applyEdits, appendChild, jsonStyle, type Edit, type JNode } from "./jsonedit.js";

export const TOOLS = ["claude", "codex"] as const;
export type Tool = (typeof TOOLS)[number];
export const isTool = (t: string): t is Tool => (TOOLS as readonly string[]).includes(t);

const BEGIN = "<!-- ownmem:begin (managed by `ownmem install`; edit outside these markers) -->";
const END = "<!-- ownmem:end -->";

type HookHandler = { type: string; command: string; timeout?: number; additionalContextLimit?: number; [k: string]: unknown };
type HookEntry = { matcher?: string; hooks: HookHandler[] };
type HooksFile = { hooks?: Record<string, HookEntry[]>; [k: string]: unknown };

/** Hook command for this CLI: both paths always quoted; forward slashes on Windows (shells there accept them). */
export function cliCommand(execPath = process.execPath, script = fs.realpathSync(process.argv[1]), platform = process.platform): string {
  const norm = (s: string) => (platform === "win32" ? s.replace(/\\/g, "/") : s);
  const q = (s: string) => `"${norm(s).replace(/"/g, '\\"')}"`;
  return `${q(execPath)} ${q(script)}`;
}

export const isOwnmemHook = (cmd: string) => /ownmem/i.test(cmd) && /\shook\s+(session-start|pre-write|post-write|stop)\b/.test(cmd);

export function hookCommands(cli: string, tool: Tool, agent: string) {
  return {
    sessionStart: `${cli} hook session-start --tool ${tool} --agent ${agent}`,
    pre: `${cli} hook pre-write --tool ${tool} --agent ${agent}`,
    post: `${cli} hook post-write --tool ${tool} --agent ${agent}`,
    stop: `${cli} hook stop --tool ${tool} --agent ${agent}`,
  };
}

function readJson(file: string): HooksFile {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as HooksFile;
  } catch {
    throw new UserError(`${file} is not valid JSON; fix it first (nothing was changed).`);
  }
}

/** Pre-install copy written next to the hooks file by ownmem 0.1.0/0.1.1; still honored and then removed. */
export const backupPath = (file: string) => `${file}.ownmem-backup`;

export function stripOwnmemHooks(h: HooksFile): HooksFile {
  const hooks = { ...(h.hooks ?? {}) };
  for (const [event, entries] of Object.entries(hooks)) {
    const kept = entries
      .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((x) => !isOwnmemHook(x?.command ?? "")) }))
      .filter((e) => e.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return { ...h, hooks };
}

/** ownmem's hook groups, per event. */
function ownmemEntries(cmds: ReturnType<typeof hookCommands>, tool: Tool): [string, HookEntry][] {
  const entry = (command: string, timeout: number, extra: Partial<HookHandler> = {}): HookEntry => ({
    ...(tool === "claude" ? { matcher: "" } : {}),
    hooks: [{ type: "command", command, timeout, ...extra }],
  });
  // Codex spills additionalContext over ~2,500 tokens to a file by default; the bundle is capped in bytes
  // (DEFAULT_MAX_BYTES), which can exceed that in non-Latin scripts, so raise the threshold for this hook.
  const matcher = tool === "claude" ? "^(Write|Edit|MultiEdit)$" : "^(apply_patch|Edit|Write)$";
  return [
    ["SessionStart", entry(cmds.sessionStart, 45, tool === "codex" ? { additionalContextLimit: 4000 } : {})],
    ["PreToolUse", { ...entry(cmds.pre, 35), matcher }],
    ["PostToolUse", { ...entry(cmds.post, 55), matcher }],
    ["Stop", entry(cmds.stop, 60)],
  ];
}

export function addOwnmemHooks(h: HooksFile, cmds: ReturnType<typeof hookCommands>, tool: Tool): HooksFile {
  const out = stripOwnmemHooks(h);
  const hooks = out.hooks!;
  for (const [event, e] of ownmemEntries(cmds, tool)) (hooks[event] ??= []).push(e);
  return out;
}

/**
 * Text version of addOwnmemHooks for an existing file: strip old ownmem handlers and append the new groups as minimal
 * insertions, so the user's formatting (indent, key order, line endings, compact layout) stays byte for byte.
 * Falls back to re-serializing only if the result isn't exactly the intended JSON.
 */
export function addOwnmemHooksText(text: string, cmds: ReturnType<typeof hookCommands>, tool: Tool): string {
  const stripped = stripOwnmemHooksText(text);
  const raw = stripped.replace(/^\uFEFF/, "");
  if (!raw.trim()) return JSON.stringify(addOwnmemHooks({}, cmds, tool), null, 2) + "\n";
  const base = JSON.parse(raw) as HooksFile;
  const entries = ownmemEntries(cmds, tool);
  const want: HooksFile = { ...base, hooks: { ...(base.hooks ?? {}) } };
  for (const [event, e] of entries) want.hooks![event] = [...(want.hooks![event] ?? []), e];
  const st = jsonStyle(text); // style of the file as the user has it (stripping may have emptied it)
  try {
    let out = stripped;
    const root = () => parseWithOffsets(out) as Extract<JNode, { kind: "object" }>;
    if (root().kind !== "object") throw new Error("not an object");
    if (!root().members.some((m) => m.key === "hooks")) {
      out = appendChild(out, root(), Object.fromEntries(entries.map(([ev, e]) => [ev, [e]])), "hooks", st);
    } else {
      for (const [event, e] of entries) {
        const hooks = root().members.find((m) => m.key === "hooks")!.value;
        if (hooks.kind !== "object") throw new Error("hooks is not an object");
        const ev = hooks.members.find((m) => m.key === event)?.value;
        if (ev && ev.kind !== "array") throw new Error("event is not an array");
        out = ev ? appendChild(out, ev, e, undefined, st) : appendChild(out, hooks, [e], event, st);
      }
    }
    if (isDeepStrictEqual(JSON.parse(out.replace(/^\uFEFF/, "")), want)) return out;
  } catch { /* fall through */ }
  return JSON.stringify(want, null, st.unit || (st.multiline ? "  " : "")).split("\n").join(st.eol) + (/\r?\n$/.test(stripped) ? st.eol : "");
}

export function instructionsBlock(root: string, agent: string): string {
  const mem = path.join(root, "memories").split(path.sep).join("/");
  const own = path.posix.join(mem, "devices", agent);
  return `${BEGIN}
## ownmem memory (nest mode)

- A SessionStart hook syncs the user's end-to-end encrypted ownmem vault to \`${mem}\` and loads the resident layer (owner rules, shared resident, your resident, a file index). If no "ownmem memory" block is in context, run \`ownmem sync --quiet; ownmem context --agent ${agent}\`.
- Read other files under \`${mem}\` on demand (grep / rg first), never all at once.
- Write durable memories — decisions, corrections, conventions, lessons, project state that will matter again, each with a date and source — ONLY under \`${own}/\`. Keep \`resident.md\` there short (about 30 lines max); put topics in \`<topic>.md\` files linked from \`memory.md\`. Start topic files with YAML front matter containing a description. Split at 300 lines or 32 KiB. Extend an existing file before creating a new one.
- Never edit \`${path.posix.join(mem, "shared")}\` (owner rules in \`shared/queen/\`, the distilled shared layer) or another agent's folder. The user merges agent notes into shared/ with Distill in the ownmem app.
- Never write secrets (passwords, API keys, tokens, private keys) or one-off task details into memory.
- PreToolUse refreshes memory targets. PostToolUse syncs edits. Stop checks layout and uploads remaining changes (encrypted on this machine). On a conflict both versions are kept as \`*.conflict-*.md\`; mention it to the user.
${END}`;
}

export function upsertBlock(text: string, block: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const b = block.replace(/\r?\n/g, eol);
  const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}(?:\\r?\\n)?`);
  // function replacement: the block contains user paths, and "$&" / "$1" in a string replacement would be expanded
  if (re.test(text)) return text.replace(re, () => b + eol);
  const sep = text && !text.endsWith("\n") ? eol + eol : text ? eol : "";
  return text + sep + b + eol;
}
/** Cut the managed block (and the blank-line separator `upsertBlock` put before it when appending); nothing else changes. */
export function removeBlock(text: string): string {
  const m = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}(?:\\r?\\n)?`).exec(text);
  if (!m) return text;
  let from = m.index;
  const to = from + m[0].length;
  // the blank line before the block is ours when nothing but a newline (or the end) follows it
  const before = text.slice(0, from);
  const nl = before.endsWith("\r\n\r\n") ? 2 : before.endsWith("\n\n") ? 1 : 0;
  if (nl && (to === text.length || text[to] === "\n" || text.startsWith("\r\n", to))) from -= nl;
  return text.slice(0, from) + text.slice(to);
}

/**
 * Remove ownmem's hook handlers from hooks-file text with a minimal edit: everything else keeps its exact bytes.
 * A group left without handlers, an event left without groups and a `hooks` object left empty are removed too.
 */
export function stripOwnmemHooksText(text: string): string {
  if (!text.trim()) return text;
  const root = parseWithOffsets(text);
  if (root.kind !== "object") return text;
  const member = (o: JNode, key: string) => (o.kind === "object" ? o.members.find((m) => m.key === key)?.value : undefined);
  const memberSpans = (o: Extract<JNode, { kind: "object" }>) => o.members.map((m) => ({ start: m.keyStart, end: m.value.end }));
  const hooksIdx = root.members.findIndex((m) => m.key === "hooks");
  const hooks = hooksIdx >= 0 ? root.members[hooksIdx].value : undefined;
  if (!hooks || hooks.kind !== "object") return text;
  const edits: Edit[] = [];
  const emptiedEvents = new Set<number>();
  hooks.members.forEach((ev, e) => {
    const groups = ev.value;
    if (groups.kind !== "array") return;
    const emptiedGroups = new Set<number>();
    const inner: Edit[] = [];
    groups.items.forEach((g, gi) => {
      const handlers = member(g, "hooks");
      if (!handlers || handlers.kind !== "array") return;
      const drop = new Set<number>();
      handlers.items.forEach((h, hi) => {
        const c = member(h, "command");
        if (c?.kind === "scalar" && typeof c.value === "string" && isOwnmemHook(c.value)) drop.add(hi);
      });
      if (drop.size && drop.size === handlers.items.length) emptiedGroups.add(gi);
      else inner.push(...removeChildren(handlers.items, drop, handlers.start, handlers.end));
    });
    if (emptiedGroups.size && emptiedGroups.size === groups.items.length) emptiedEvents.add(e);
    else edits.push(...inner, ...removeChildren(groups.items, emptiedGroups, groups.start, groups.end));
  });
  const out = emptiedEvents.size && emptiedEvents.size === hooks.members.length
    ? applyEdits(text, removeChildren(memberSpans(root), new Set([hooksIdx]), root.start, root.end))
    : applyEdits(text, [...edits, ...removeChildren(memberSpans(hooks), emptiedEvents, hooks.start, hooks.end)]);
  // Belt and braces: the edit must leave valid JSON without ownmem hooks; otherwise fall back to re-serializing.
  try {
    const parsed = JSON.parse(out.replace(/^\uFEFF/, "")) as HooksFile;
    if (isDeepStrictEqual(parsed, semanticStrip(JSON.parse(text.replace(/^\uFEFF/, "")) as HooksFile))) return out;
  } catch { /* fall through */ }
  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? (text.includes("\n") ? "  " : "");
  return JSON.stringify(semanticStrip(JSON.parse(text.replace(/^\uFEFF/, "")) as HooksFile), null, indent) + (text.endsWith("\n") ? "\n" : "");
}

/** What `stripOwnmemHooksText` must produce, as data (only containers emptied by the removal are dropped). */
function semanticStrip(h: HooksFile): HooksFile {
  if (!h || typeof h !== "object" || Array.isArray(h) || !h.hooks || typeof h.hooks !== "object") return h;
  const hooks: Record<string, HookEntry[]> = {};
  let removedEvents = 0;
  for (const [event, groups] of Object.entries(h.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups.flatMap((g) => {
      if (!g || !Array.isArray(g.hooks)) return [g];
      const left = g.hooks.filter((x) => !isOwnmemHook(typeof x?.command === "string" ? x.command : ""));
      return left.length === g.hooks.length ? [g] : left.length ? [{ ...g, hooks: left }] : [];
    });
    if (kept.length || !groups.length) hooks[event] = kept;
    else removedEvents++;
  }
  const out: HooksFile = { ...h, hooks };
  if (removedEvents && !Object.keys(hooks).length) delete out.hooks;
  return out;
}
function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\`]/g, "\\$&");
}

export type ToolPaths = { hooks: string; instructions: string; label: string; config?: string };

export function toolPaths(tool: Tool, home = os.homedir()): ToolPaths {
  if (tool === "claude") {
    return { hooks: path.join(home, ".claude", "settings.json"), instructions: path.join(home, ".claude", "CLAUDE.md"), label: "Claude Code" };
  }
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  return { hooks: path.join(codexHome, "hooks.json"), instructions: path.join(codexHome, "AGENTS.md"), label: "Codex CLI", config: path.join(codexHome, "config.toml") };
}

/** `[core] hooksPath` in Codex's config.toml (written by older ownmem/nest setups): Codex ignores it ("core is ignored"). */
export function ignoredCodexHooksPath(configToml: string): string | null {
  const m = configToml.match(/^\[core\][^\[]*?^\s*hooksPath\s*=\s*"([^"]+)"/m);
  return m ? m[1] : null;
}

type InstallRecord = { installedSha256: string; original: string | null; originalMode: number | null };
type InstallManifest = { v: 1; files: Record<string, InstallRecord> };

export const manifestPath = () => path.join(configDir(), "installs.json");
const sha256 = (b: string | Buffer) => crypto.createHash("sha256").update(b).digest("hex");
function loadManifest(): InstallManifest {
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath(), "utf8")) as InstallManifest;
    if (m && m.v === 1 && m.files) return m;
  } catch { /* none yet */ }
  return { v: 1, files: {} };
}
function saveManifest(m: InstallManifest) {
  if (!Object.keys(m.files).length) fs.rmSync(manifestPath(), { force: true });
  else writeFileAtomic(manifestPath(), JSON.stringify(m, null, 2) + "\n");
}
const readBytes = (f: string): Buffer | null => (fs.existsSync(f) ? fs.readFileSync(f) : null);
/** Same hooks once ownmem's entries and empty containers are ignored (legacy-backup check only; no install hash there). */
const sameJson = (a: string, b: string) => {
  const norm = (t: string) => {
    const raw = t.replace(/^\uFEFF/, "");
    const h = stripOwnmemHooks(raw.trim() ? (JSON.parse(raw) as HooksFile) : {});
    if (h.hooks && !Object.keys(h.hooks).length) delete h.hooks;
    return h;
  };
  try { return isDeepStrictEqual(norm(a), norm(b)); } catch { return false; }
};

/**
 * Where writes to `file` must go: a symlinked CLAUDE.md / settings.json (dotfiles repos) is followed to its target, so
 * the link itself stays a link. Missing files (or dangling links) resolve to where the file would be created.
 */
export function writeTarget(file: string): string {
  let p = file;
  for (let i = 0; i < 40; i++) {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return p; }
    if (!st.isSymbolicLink()) return p;
    p = path.resolve(path.dirname(p), fs.readlinkSync(p));
  }
  throw new UserError(`${file}: too many levels of symbolic links.`);
}
const writeThrough = (file: string, data: string | Uint8Array, mode: number) => writeFileAtomic(writeTarget(file), data, mode);

type Planned = { file: string; out: string; mode: number; rec: InstallRecord };

/**
 * Work out ownmem's version of `file` and how to undo it, without writing anything. `strip` removes ownmem's part
 * from a text with a minimal edit (it's how the "original" is derived when the file already had ownmem content or
 * was edited since).
 */
function planInstall(m: InstallManifest, file: string, render: (current: string) => string, strip: (s: string) => string, json: boolean): Planned {
  const cur = readBytes(file);
  const curText = cur ? cur.toString("utf8") : "";
  const mode = fileMode(file, 0o644);
  const rec = m.files[file];
  const legacy = readBytes(backupPath(file));
  let original: Buffer | null;
  let originalMode: number | null = cur ? mode : null;
  if (rec && cur && sha256(cur) === rec.installedSha256) {
    // untouched since ownmem wrote it: keep the original from the first install
    original = rec.original === null ? null : Buffer.from(rec.original, "base64");
    originalMode = rec.originalMode;
  } else if (!rec && legacy && cur && json && sameJson(strip(curText), legacy.toString("utf8"))) {
    original = legacy; // 0.1.x install, untouched since: its backup is the exact original
    originalMode = fileMode(backupPath(file), mode);
  } else if (rec && cur && rec.original !== null && sha256(Buffer.from(rec.original, "base64")) === sha256(cur)) {
    original = cur; // an earlier install that failed before writing this file: it's still the original
  } else {
    original = cur ? Buffer.from(strip(curText), "utf8") : null;
  }
  const out = render(curText);
  return { file, out, mode, rec: { installedSha256: sha256(out), original: original ? original.toString("base64") : null, originalMode } };
}

/**
 * Apply planned installs. The manifest (with every file's original bytes) is saved BEFORE any file is written and
 * legacy backups are removed only AFTER all writes, so a failure half-way (disk full, permissions) still uninstalls
 * back to the exact originals.
 */
function commitInstall(m: InstallManifest, plans: Planned[]) {
  for (const p of plans) m.files[p.file] = p.rec;
  saveManifest(m);
  for (const p of plans) writeThrough(p.file, p.out, p.mode);
  for (const p of plans) fs.rmSync(backupPath(p.file), { force: true });
}

/** Undo an install: exact original bytes if untouched since install, otherwise a minimal edit. */
function uninstallFile(m: InstallManifest, file: string, strip: (s: string) => string, json: boolean) {
  const cur = readBytes(file);
  const rec = m.files[file];
  const legacy = readBytes(backupPath(file));
  if (cur) {
    const curText = cur.toString("utf8");
    if (rec && sha256(cur) === rec.installedSha256) {
      if (rec.original === null) fs.rmSync(file, { force: true });
      else writeThrough(file, Buffer.from(rec.original, "base64"), rec.originalMode ?? fileMode(file, 0o644));
    } else if (!rec && legacy && json && sameJson(strip(curText), legacy.toString("utf8"))) {
      writeThrough(file, legacy, fileMode(backupPath(file), fileMode(file, 0o644)));
    } else {
      const out = strip(curText);
      if (out !== curText) writeThrough(file, out, fileMode(file, 0o644));
    }
  }
  delete m.files[file];
  fs.rmSync(backupPath(file), { force: true });
}

export function installTool(tool: Tool, p: { root: string; agent: string; cli?: string; home?: string }): ToolPaths {
  const paths = toolPaths(tool, p.home);
  const cmds = hookCommands(p.cli ?? cliCommand(), tool, p.agent);
  readJson(paths.hooks); // refuse invalid JSON before touching anything
  const m = loadManifest();
  // Everything is computed first; nothing is written if any step fails.
  const plans = [
    planInstall(m, paths.hooks, (cur) => addOwnmemHooksText(cur, cmds, tool), stripOwnmemHooksText, true),
    planInstall(m, paths.instructions, (cur) => upsertBlock(cur, instructionsBlock(p.root, p.agent)), removeBlock, false),
  ];
  commitInstall(m, plans);
  return paths;
}

export function uninstallTool(tool: Tool, home?: string): ToolPaths {
  const paths = toolPaths(tool, home);
  readJson(paths.hooks);
  const m = loadManifest();
  uninstallFile(m, paths.hooks, stripOwnmemHooksText, true);
  uninstallFile(m, paths.instructions, removeBlock, false);
  saveManifest(m);
  return paths;
}

function parseHooks(file: string, text: string): HooksFile {
  const raw = text.replace(/^\uFEFF/, "");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as HooksFile;
  } catch {
    throw new UserError(`${file} is not valid JSON; fix it first (nothing was changed).`);
  }
}

// ---------- status: are the hooks configured, and (Codex) trusted? ----------

/** Codex's event label in hashes and [hooks.state] keys: SessionStart → session_start. */
const eventKey = (event: string) => event.replace(/(?<=[a-z])([A-Z])/g, "_$1").toLowerCase();
const MATCHER_EVENTS = new Set(["PreToolUse", "PermissionRequest", "PostToolUse", "SessionStart", "SessionEnd", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact"]);
const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]))
    : v;

/**
 * Codex's trust hash for one command hook (codex-rs hooks/src/engine/discovery.rs `hook_hash` +
 * config/src/fingerprint.rs `version_for_toml`): sha256 of the key-sorted JSON of the normalized identity
 * { event_name, matcher?, hooks: [ { type, command, timeout (default 600), async, statusMessage?, onFailure?,
 * additionalContextLimit? (omitted when 2500) } ] }.
 */
export function codexHookHash(event: string, matcher: string | undefined, h: HookHandler): string {
  const handler: Record<string, unknown> = { type: "command", command: h.command, timeout: Math.max(1, h.timeout ?? 600), async: Boolean(h.async) };
  if (typeof h.statusMessage === "string") handler.statusMessage = h.statusMessage;
  if (typeof h.onFailure === "string") handler.onFailure = h.onFailure;
  if (typeof h.additionalContextLimit === "number" && h.additionalContextLimit !== 2500) handler.additionalContextLimit = h.additionalContextLimit;
  const identity: Record<string, unknown> = { event_name: eventKey(event), hooks: [handler] };
  if (matcher != null && MATCHER_EVENTS.has(event)) identity.matcher = matcher;
  return "sha256:" + crypto.createHash("sha256").update(JSON.stringify(sortKeys(identity))).digest("hex");
}

type HookState = { trusted_hash?: string; enabled?: boolean };

/** The [hooks.state] entries and the hooks feature flag from Codex's config.toml (just enough TOML for these keys). */
export function parseCodexConfig(toml: string): { states: Record<string, HookState>; hooksDisabled: boolean } {
  const states: Record<string, HookState> = {};
  let hooksDisabled = false;
  const str = (q: string) => (q.startsWith('"') ? (JSON.parse(q) as string) : q.slice(1, -1));
  const KEY = `("(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
  const fields = (body: string, st: HookState) => {
    const h = body.match(/(?:^|[\s,{])trusted_hash\s*=\s*"([^"]*)"/);
    if (h) st.trusted_hash = h[1];
    const e = body.match(/(?:^|[\s,{])enabled\s*=\s*(true|false)/);
    if (e) st.enabled = e[1] === "true";
  };
  let table = "";
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const t = line.match(/^\[\s*([^\]]*?)\s*\]\s*(#.*)?$/);
    if (t) { table = t[1]; continue; }
    const inState = table.match(new RegExp(`^hooks\\.state\\.${KEY}$`));
    if (inState) { fields(line, (states[str(inState[1])] ??= {})); continue; }
    if (table === "hooks.state") {
      const m = line.match(new RegExp(`^${KEY}\\s*=\\s*\\{(.*)\\}`));
      if (m) fields(m[2], (states[str(m[1])] ??= {}));
      continue;
    }
    const dotted = line.match(new RegExp(`^(?:hooks\\.)?state\\.${KEY}\\.(trusted_hash|enabled)\\s*=\\s*(.+)$`));
    if (dotted && (table === "hooks" || (table === "" && line.startsWith("hooks.")))) {
      fields(`${dotted[2]} = ${dotted[3]}`, (states[str(dotted[1])] ??= {}));
      continue;
    }
    if (table === "features" && /^(hooks|codex_hooks)\s*=\s*false\b/.test(line)) hooksDisabled = true;
    if (table === "" && /^features\.(hooks|codex_hooks)\s*=\s*false\b/.test(line)) hooksDisabled = true;
  }
  return { states, hooksDisabled };
}

export type Trust = "trusted" | "untrusted" | "modified" | "disabled";
export type HookInfo = { event: string; command: string; agent?: string; key?: string; trust?: Trust };
export type ToolStatus = {
  tool: Tool; label: string; hooksFile: string; instructions: string;
  configured: boolean; hooks: HookInfo[];
  /** Codex only: all ownmem hooks trusted? (undefined for Claude Code, which has no trust step for user settings). */
  trusted?: boolean;
  warnings: string[];
};

export function toolStatus(tool: Tool, home?: string): ToolStatus {
  const paths = toolPaths(tool, home);
  const st: ToolStatus = { tool, label: paths.label, hooksFile: paths.hooks, instructions: paths.instructions, configured: false, hooks: [], warnings: [] };
  let file: HooksFile = {};
  try {
    file = readJson(paths.hooks);
  } catch (e) {
    st.warnings.push((e as Error).message);
  }
  let cfg = { states: {} as Record<string, HookState>, hooksDisabled: false };
  if (paths.config) {
    try {
      const toml = fs.readFileSync(paths.config, "utf8");
      cfg = parseCodexConfig(toml);
      const ignored = ignoredCodexHooksPath(toml);
      if (ignored && path.resolve(ignored) !== path.resolve(paths.hooks))
        st.warnings.push(`${paths.config} has [core] hooksPath = "${ignored}"; Codex ignores it and reads ${paths.hooks}.`);
    } catch { /* no config.toml */ }
  }
  for (const event of events) {
    (file.hooks?.[event] ?? []).forEach((group, g) => {
      (group.hooks ?? []).forEach((h, i) => {
        if (!isOwnmemHook(h?.command ?? "")) return;
        const info: HookInfo = { event, command: h.command, agent: h.command.match(/--agent\s+(\S+)/)?.[1] };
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
  st.configured = events.every((e) => st.hooks.some((h) => h.event === e));
  if (tool === "codex" && st.hooks.length) st.trusted = st.hooks.every((h) => h.trust === "trusted");
  if (tool === "codex" && cfg.hooksDisabled) st.warnings.push(`Hooks are turned off in ${paths.config} ([features] hooks = false).`);
  if (tool === "claude" && (file as { disableAllHooks?: unknown }).disableAllHooks === true)
    st.warnings.push(`"disableAllHooks": true in ${paths.hooks} turns every hook off.`);
  return st;
}

/** What the user has to do so the agent actually loads ownmem (shown by install and status). */
export function nextSteps(st: ToolStatus): string[] {
  if (!st.configured) return [`Run: ownmem install ${st.tool}`];
  if (st.tool === "claude") return ["Start a new Claude Code session: it begins with an \"ownmem memory\" block (no trust step needed for hooks in ~/.claude/settings.json)."];
  if (st.trusted) return ["Start a new Codex session: it begins with an \"ownmem memory\" block."];
  return [
    "Codex skips new hooks until you trust them, so your memory is NOT loaded yet:",
    "  1. Start Codex:  codex",
    "  2. Type /hooks, review the four ownmem hooks (SessionStart, PreToolUse, PostToolUse and Stop) and trust them.",
    "  3. Start a new Codex session (/new or restart codex); it begins with an \"ownmem memory\" block.",
    "  Check with: ownmem status   (Codex desktop app: Settings → Hooks.)",
  ];
}

/** First files of a new agent folder (nest layout: resident.md + memory.md index). */
export function seedAgentFolder(root: string, folder: string, tool: Tool, host: string) {
  const dir = path.join(root, "memories", "devices", folder);
  fs.mkdirSync(dir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const files: Record<string, string> = {
    "resident.md": `# ${folder} — resident\n\nShort, always-loaded notes for ${tool} on ${host} (keep under ~30 lines).\nCreated ${today} by \`ownmem install ${tool}\`.\n`,
    "memory.md": `# ${folder} — memory index\n\nOne line per topic file in this folder: \`- [topic](topic.md) — when to read it\`.\n\n_No topics yet._\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) fs.writeFileSync(f, content);
  }
  return dir;
}
