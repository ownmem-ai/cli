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
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { writeFileAtomic, fileMode, UserError } from "./state.js";

export const TOOLS = ["claude", "codex"] as const;
export type Tool = (typeof TOOLS)[number];
export const isTool = (t: string): t is Tool => (TOOLS as readonly string[]).includes(t);

const BEGIN = "<!-- ownmem:begin (managed by `ownmem install`; edit outside these markers) -->";
const END = "<!-- ownmem:end -->";

type HookHandler = { type: string; command: string; timeout?: number; additionalContextLimit?: number; [k: string]: unknown };
type HookEntry = { matcher?: string; hooks: HookHandler[] };
type HooksFile = { hooks?: Record<string, HookEntry[]>; [k: string]: unknown };

export function cliCommand(): string {
  const bin = fs.realpathSync(process.argv[1]);
  const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  return `${q(process.execPath)} ${q(bin)}`;
}

export const isOwnmemHook = (cmd: string) => /ownmem/i.test(cmd) && /\shook\s+(session-start|stop)\b/.test(cmd);

export function hookCommands(cli: string, tool: Tool, agent: string) {
  return {
    sessionStart: `${cli} hook session-start --tool ${tool} --agent ${agent}`,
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

export const backupPath = (file: string) => `${file}.ownmem-backup`;
/** Keep the pre-install file once (a re-install doesn't overwrite it); removed by a successful uninstall. */
function backup(file: string) {
  if (fs.existsSync(file) && !fs.existsSync(backupPath(file))) fs.copyFileSync(file, backupPath(file));
}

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

export function addOwnmemHooks(h: HooksFile, cmds: { sessionStart: string; stop: string }, tool: Tool): HooksFile {
  const out = stripOwnmemHooks(h);
  const hooks = out.hooks!;
  const entry = (command: string, timeout: number, extra: Partial<HookHandler> = {}): HookEntry => ({
    ...(tool === "claude" ? { matcher: "" } : {}),
    hooks: [{ type: "command", command, timeout, ...extra }],
  });
  // Codex spills additionalContext over ~2,500 tokens to a file by default; the bundle is capped in bytes
  // (DEFAULT_MAX_BYTES), which can exceed that in non-Latin scripts, so raise the threshold for this hook.
  (hooks.SessionStart ??= []).push(entry(cmds.sessionStart, 45, tool === "codex" ? { additionalContextLimit: 4000 } : {}));
  (hooks.Stop ??= []).push(entry(cmds.stop, 60));
  return out;
}

export function instructionsBlock(root: string, agent: string): string {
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

export function upsertBlock(text: string, block: string): string {
  const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`);
  if (re.test(text)) return text.replace(re, block + "\n");
  const sep = text && !text.endsWith("\n") ? "\n\n" : text ? "\n" : "";
  return text + sep + block + "\n";
}
export function removeBlock(text: string): string {
  const re = new RegExp(`\\n?${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`);
  return text.replace(re, "\n").replace(/\n{2,}$/, "\n");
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

export function installTool(tool: Tool, p: { root: string; agent: string; cli?: string; home?: string }): ToolPaths {
  const paths = toolPaths(tool, p.home);
  const cmds = hookCommands(p.cli ?? cliCommand(), tool, p.agent);
  const current = readJson(paths.hooks);
  const hooksMode = fileMode(paths.hooks, 0o644);
  backup(paths.hooks);
  writeFileAtomic(paths.hooks, JSON.stringify(addOwnmemHooks(current, cmds, tool), null, 2) + "\n", hooksMode);
  const text = fs.existsSync(paths.instructions) ? fs.readFileSync(paths.instructions, "utf8") : "";
  writeFileAtomic(paths.instructions, upsertBlock(text, instructionsBlock(p.root, p.agent)), fileMode(paths.instructions, 0o644));
  return paths;
}

export function uninstallTool(tool: Tool, home?: string): ToolPaths {
  const paths = toolPaths(tool, home);
  if (fs.existsSync(paths.hooks)) {
    const stripped = stripOwnmemHooks(readJson(paths.hooks));
    if (stripped.hooks && !Object.keys(stripped.hooks).length) delete stripped.hooks;
    // The backup has the pre-install permissions (also repairs files that ownmem 0.1.0 left at 0600).
    const mode = fileMode(backupPath(paths.hooks), fileMode(paths.hooks, 0o644));
    writeFileAtomic(paths.hooks, JSON.stringify(stripped, null, 2) + "\n", mode);
    fs.rmSync(backupPath(paths.hooks), { force: true });
  }
  if (fs.existsSync(paths.instructions))
    writeFileAtomic(paths.instructions, removeBlock(fs.readFileSync(paths.instructions, "utf8")), fileMode(paths.instructions, 0o644));
  return paths;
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
  for (const event of ["SessionStart", "Stop"]) {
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
  st.configured = ["SessionStart", "Stop"].every((e) => st.hooks.some((h) => h.event === e));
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
    "  2. Type /hooks, review the two ownmem hooks (SessionStart and Stop) and trust them.",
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
