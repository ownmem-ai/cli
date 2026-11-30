/**
 * `ownmem install claude|codex` / `ownmem uninstall ...`
 *
 * Claude Code (~/.claude/settings.json, hooks docs: code.claude.com/docs/en/hooks):
 *   SessionStart → ownmem hook session-start   (sync, then print the resident bundle as additionalContext)
 *   Stop         → ownmem hook stop            (sync; uploads what the agent wrote this turn)
 *   + a standing-instructions block in ~/.claude/CLAUDE.md
 * Codex CLI (~/.codex/hooks.json, or the file named by `[core] hooksPath` in ~/.codex/config.toml):
 *   SessionStart / Stop, same commands; Codex asks the user to review and trust new hooks on next start.
 *   + the same block in ~/.codex/AGENTS.md
 * Re-running is idempotent; other hooks and the rest of each file are kept. Only entries whose command
 * runs this CLI's `hook` subcommand are replaced or removed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic, UserError } from "./state.js";

export const TOOLS = ["claude", "codex"] as const;
export type Tool = (typeof TOOLS)[number];
export const isTool = (t: string): t is Tool => (TOOLS as readonly string[]).includes(t);

const BEGIN = "<!-- ownmem:begin (managed by `ownmem install`; edit outside these markers) -->";
const END = "<!-- ownmem:end -->";

type HookEntry = { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] };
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

function backup(file: string) {
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.ownmem-backup`);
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
  const entry = (command: string, timeout: number): HookEntry => ({
    ...(tool === "claude" ? { matcher: "" } : {}),
    hooks: [{ type: "command", command, timeout }],
  });
  (hooks.SessionStart ??= []).push(entry(cmds.sessionStart, 45));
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

export type ToolPaths = { hooks: string; instructions: string; label: string };

export function toolPaths(tool: Tool, home = os.homedir()): ToolPaths {
  if (tool === "claude") {
    return { hooks: path.join(home, ".claude", "settings.json"), instructions: path.join(home, ".claude", "CLAUDE.md"), label: "Claude Code" };
  }
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  let hooks = path.join(codexHome, "hooks.json");
  try {
    const cfg = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    const m = cfg.match(/^\[core\][\s\S]*?^\s*hooksPath\s*=\s*"([^"]+)"/m);
    if (m) hooks = m[1];
  } catch {
    /* no config.toml */
  }
  return { hooks, instructions: path.join(codexHome, "AGENTS.md"), label: "Codex CLI" };
}

export function installTool(tool: Tool, p: { root: string; agent: string; cli?: string; home?: string }): ToolPaths {
  const paths = toolPaths(tool, p.home);
  const cmds = hookCommands(p.cli ?? cliCommand(), tool, p.agent);
  const current = readJson(paths.hooks);
  backup(paths.hooks);
  writeFileAtomic(paths.hooks, JSON.stringify(addOwnmemHooks(current, cmds, tool), null, 2) + "\n");
  const text = fs.existsSync(paths.instructions) ? fs.readFileSync(paths.instructions, "utf8") : "";
  writeFileAtomic(paths.instructions, upsertBlock(text, instructionsBlock(p.root, p.agent)));
  return paths;
}

export function uninstallTool(tool: Tool, home?: string): ToolPaths {
  const paths = toolPaths(tool, home);
  if (fs.existsSync(paths.hooks)) {
    const stripped = stripOwnmemHooks(readJson(paths.hooks));
    if (stripped.hooks && !Object.keys(stripped.hooks).length) delete stripped.hooks;
    writeFileAtomic(paths.hooks, JSON.stringify(stripped, null, 2) + "\n");
  }
  if (fs.existsSync(paths.instructions)) writeFileAtomic(paths.instructions, removeBlock(fs.readFileSync(paths.instructions, "utf8")));
  return paths;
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
