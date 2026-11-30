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
import { RESIDENT_PATH, SHARED_ROOT, DEVICES_ROOT } from "./core/vfs.js";

export const QUEEN_ROOT = `${SHARED_ROOT}/queen`;
export const RULES_PATH = `${QUEEN_ROOT}/rules.md`;
export const STRATEGY_PATH = `${QUEEN_ROOT}/strategy.md`;
export const agentRoot = (folder: string) => `${DEVICES_ROOT}/${folder}`;
export const DEFAULT_MAX_BYTES = 12_000;

export function describe(content: string): string {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const d = fm[1].match(/^description:\s*(.+)$/m);
    if (d) return d[1].trim().replace(/^["']|["']$/g, "").slice(0, 120);
  }
  const body = fm ? content.slice(fm[0].length) : content;
  const line = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("<!--"));
  return (line ?? "").replace(/^#+\s*/, "").slice(0, 100);
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

export type ContextOptions = { root: string; agent?: string; maxBytes?: number; lastSyncAt?: number; version?: number; offline?: string };

export function buildContext(o: ContextOptions): string {
  const max = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const { files } = scanDisk(o.root);
  const mem = diskPath(o.root, "/memories");
  const agentDir = o.agent ? agentRoot(o.agent) : null;
  const head: string[] = [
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

  const layer = (title: string, p: string) => {
    const f = files.get(p);
    return f && f.content.trim() ? `## ${title} (${p})\n\n${f.content.trim()}\n` : "";
  };
  const layers = [
    layer("Owner rules — highest priority", RULES_PATH),
    layer("Shared resident memory", RESIDENT_PATH),
    agentDir ? layer("Your resident memory", `${agentDir}/resident.md`) : "",
  ].filter(Boolean);

  const shown = new Set([RULES_PATH, RESIDENT_PATH, agentDir ? `${agentDir}/resident.md` : ""]);
  const rank = (p: string) =>
    p.startsWith(QUEEN_ROOT + "/") ? 0 : p.startsWith(SHARED_ROOT + "/") ? 1 : agentDir && p.startsWith(agentDir + "/") ? 2 : 3;
  const indexLines = [...files.keys()]
    .filter((p) => !shown.has(p))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((p) => {
      const f = files.get(p)!;
      const d = describe(f.content);
      return `- ${p.slice("/memories/".length)} (${fmtSize(Buffer.byteLength(f.content))})${d ? ` — ${d}` : ""}`;
    });

  const enc = (s: string) => Buffer.byteLength(s);
  let out = head.join("\n") + "\n\n";
  for (const l of layers) {
    if (enc(out + l) > max) {
      const room = Math.max(0, max - enc(out) - 200);
      out += l.slice(0, room) + `\n… (truncated; read the full file from ${mem})\n`;
      break;
    }
    out += l + "\n";
  }
  if (indexLines.length) {
    let idx = `## Index (paths under ${mem}/)\n\n`;
    let n = 0;
    for (const line of indexLines) {
      if (enc(out + idx + line + "\n") > max - 120) break;
      idx += line + "\n";
      n++;
    }
    if (n < indexLines.length) idx += `- … ${indexLines.length - n} more file(s); list ${mem} to see them\n`;
    out += idx;
  }
  return out;
}

export function readIfExists(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}
