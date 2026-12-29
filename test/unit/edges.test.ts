/**
 * 0.1.2 edge fixes found by a Codex regression run:
 *   1. the context cap covers every byte written to stdout (final newline, JSON escaping) — text and hook modes;
 *   2. uninstall restores untouched files byte for byte (compact / pretty / missing) and makes a minimal,
 *      format-preserving edit when the user changed the file after install;
 *   + friendlier sync network errors, install headline, status checklist.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderContext, DEFAULT_MAX_BYTES } from "../../src/context";
import { installTool, uninstallTool, toolPaths, backupPath, stripOwnmemHooksText, removeBlock, upsertBlock, instructionsBlock } from "../../src/install";

process.env.OWNMEM_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-edge-cfg-"));
delete process.env.CODEX_HOME;

const BIN = path.resolve(__dirname, "../../bin/ownmem.js");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-edge-"));
const put = (root: string, rel: string, content: string) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};
const mode = (f: string) => fs.statSync(f).mode & 0o777;
const bytes = (s: string) => Buffer.byteLength(s);

function run(args: string[], home: string, env: Record<string, string> = {}) {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, OWNMEM_CONFIG_DIR: path.join(home, "cfg"), OWNMEM_SECRET_STORE: "file", ...env },
    });
    return { code: 0, out, err: "" };
  } catch (e) {
    const x = e as { status: number; stdout: string; stderr: string };
    return { code: x.status, out: x.stdout, err: x.stderr };
  }
}

const FILL = {
  ascii: "- a fact worth keeping, plain ASCII text\n",
  cjk: "- 先给结论，再给细节；中文内容填满上限。\n",
  emoji: "- 🧠 memory 😀 émoji 👩‍💻 mix\n",
} as const;

/** A vault whose resident layer is far larger than any cap, so the bundle is cut to (almost) exactly the cap. */
function fullVault(kind: keyof typeof FILL) {
  const home = tmp();
  const root = path.join(home, "ownmem");
  put(root, "memories/shared/queen/rules.md", "# Rules\n" + FILL[kind].repeat(800));
  put(root, "memories/shared/resident.md", "# Resident\n" + FILL[kind].repeat(800));
  for (let i = 0; i < 40; i++) put(root, `memories/shared/topic-${i}.md`, `# Topic ${i} "quoted" \\ backslash\ttab`);
  put(home, "cfg/state.json", JSON.stringify({ v: 1, server: "http://127.0.0.1:9", email: "u@example.com", root, wrappedDek: "", baseVersion: 2, lastSyncAt: Date.now(), host: "h", device: "d", agents: {} }));
  put(home, "cfg/secrets.json", JSON.stringify({ dek: "", authKey: "", cookies: {} }));
  return { home, root };
}

describe("1. context cap includes every byte written to stdout", () => {
  it.each(Object.keys(FILL) as (keyof typeof FILL)[])("%s: text mode, sweep of caps — never over, ends with a newline, no split characters", (kind) => {
    const { root } = fullVault(kind);
    for (let max = 1000; max <= 1040; max++) {
      const out = renderContext({ root, maxBytes: max }, "text");
      expect(bytes(out), `max ${max}`).toBeLessThanOrEqual(max);
      expect(bytes(out)).toBeGreaterThanOrEqual(max - 4); // content fills the cap
      expect(out.endsWith("\n")).toBe(true);
      expect(out).not.toContain("�");
    }
  });
  it.each(Object.keys(FILL) as (keyof typeof FILL)[])("%s: hook mode — the whole JSON line (escapes + newline) fits, and parses", (kind) => {
    const { root } = fullVault(kind);
    for (const max of [1000, 1001, 1500, 4000, DEFAULT_MAX_BYTES]) {
      const line = renderContext({ root, maxBytes: max, offline: 'a "quoted"\nerror' }, "hook");
      expect(bytes(line), `max ${max}`).toBeLessThanOrEqual(max);
      expect(line.endsWith("}\n")).toBe(true);
      const ctx = JSON.parse(line).hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain("# ownmem memory");
      expect(bytes(line)).toBeGreaterThan(max * 0.85);
    }
  });
  it.each([["default", [] as string[], DEFAULT_MAX_BYTES], ["--max-bytes 1000", ["--max-bytes", "1000"], 1000]] as const)(
    "`ownmem context` (%s) with exactly-full ASCII content prints exactly the cap, final newline included",
    (_n, extra, max) => {
      const { home } = fullVault("ascii");
      const r = run(["context", ...extra], home);
      expect(r.code).toBe(0);
      expect(bytes(r.out)).toBe(max);
      expect(r.out.endsWith("\n")).toBe(true);
    },
  );
  it.each(["cjk", "emoji"] as const)("`ownmem context` with exactly-full %s content stays within 9000 / 1000 bytes", (kind) => {
    const { home } = fullVault(kind);
    expect(bytes(run(["context"], home).out)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(bytes(run(["context", "--max-bytes", "1000"], home).out)).toBeLessThanOrEqual(1000);
  });
  it.each(["ascii", "cjk", "emoji"] as const)("`ownmem hook session-start` stdout (%s) is one JSON line within 9000 bytes", (kind) => {
    const { home } = fullVault(kind);
    const r = run(["hook", "session-start", "--agent", "codex-h-ab12", "--timeout", "2"], home);
    expect(r.code).toBe(0);
    expect(bytes(r.out)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(r.out.split("\n").length).toBe(2);
    expect(JSON.parse(r.out).hookSpecificOutput.hookEventName).toBe("SessionStart");
  });
});

describe("2. uninstall: byte-exact restore, or a minimal edit after user changes", () => {
  const CLI = "/node /ownmem.js";
  const compact = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"bash nest.sh stop","timeout":60}]}]},"theme":"dark"}';
  const pretty = '{\n    "hooks": {\n        "Stop": [\n            {\n                "hooks": [\n                    { "type": "command", "command": "bash nest.sh stop", "timeout": 60 }\n                ]\n            }\n        ]\n    }\n}\n';
  let home: string;
  beforeEach(() => { home = tmp(); });

  it.each(["codex", "claude"] as const)("%s: compact JSON (no trailing newline) and its mode come back byte for byte", (tool) => {
    const p = toolPaths(tool, home);
    put(home, path.relative(home, p.hooks), compact);
    put(home, path.relative(home, p.instructions), "# mine, no trailing newline");
    fs.chmodSync(p.hooks, 0o640);
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: CLI, home });
    expect(fs.readFileSync(p.hooks, "utf8")).not.toBe(compact);
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: CLI, home }); // re-install: original is kept
    uninstallTool(tool, home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe(compact);
    expect(mode(p.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o640);
    expect(fs.readFileSync(p.instructions, "utf8")).toBe("# mine, no trailing newline");
    expect(fs.existsSync(backupPath(p.hooks))).toBe(false);
  });

  it.each(["codex", "claude"] as const)("%s: pretty JSON (4-space, inline handler) comes back byte for byte", (tool) => {
    const p = toolPaths(tool, home);
    put(home, path.relative(home, p.hooks), pretty);
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: CLI, home });
    uninstallTool(tool, home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe(pretty);
  });

  it("files ownmem created are deleted again on uninstall", () => {
    const p = toolPaths("codex", home);
    installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: CLI, home });
    expect(fs.existsSync(p.hooks) && fs.existsSync(p.instructions)).toBe(true);
    uninstallTool("codex", home);
    expect(fs.existsSync(p.hooks)).toBe(false);
    expect(fs.existsSync(p.instructions)).toBe(false);
  });

  it.each(["codex", "claude"] as const)("%s: edited after install → only ownmem's entries go; user's edits, formatting and mode stay", (tool) => {
    const p = toolPaths(tool, home);
    put(home, path.relative(home, p.hooks), compact);
    put(home, path.relative(home, p.instructions), "# mine\n");
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: CLI, home });
    // user edits: an odd-spaced new key at the top, and a note after the ownmem block
    const installed = fs.readFileSync(p.hooks, "utf8");
    const edited = installed.replace(/^\{/, '{"mine":   [1,2,   3],');
    fs.writeFileSync(p.hooks, edited);
    fs.chmodSync(p.hooks, 0o600);
    fs.appendFileSync(p.instructions, "\n## my later note\n");
    uninstallTool(tool, home);
    const after = fs.readFileSync(p.hooks, "utf8");
    expect(after).toContain('"mine":   [1,2,   3],'); // untouched bytes
    expect(after).not.toMatch(/ownmem/);
    expect(JSON.parse(after)).toEqual({ mine: [1, 2, 3], ...JSON.parse(compact) });
    expect(mode(p.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o600);
    expect(fs.readFileSync(p.instructions, "utf8")).toBe("# mine\n\n## my later note\n");
  });

  it("0.1.1 install (legacy .ownmem-backup, no install record): untouched → exact backup bytes; backup removed", () => {
    const p = toolPaths("codex", home);
    put(home, ".codex/hooks.json", compact);
    installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: CLI, home });
    // forget the record and recreate the 0.1.1 layout
    fs.rmSync(path.join(process.env.OWNMEM_CONFIG_DIR!, "installs.json"), { force: true });
    fs.writeFileSync(backupPath(p.hooks), compact);
    uninstallTool("codex", home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe(compact);
    expect(fs.existsSync(backupPath(p.hooks))).toBe(false);
  });

  it("stripOwnmemHooksText: exact minimal edits for compact and pretty text, mixed groups", () => {
    const own = "/n/ownmem.js hook stop --tool codex --agent a";
    const c = `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x stop"},{"type":"command","command":"${own}"}]},{"hooks":[{"type":"command","command":"${own}"}]}],"SessionStart":[{"hooks":[{"command":"/n/ownmem.js hook session-start --agent a"}]}]},"z":1}`;
    expect(stripOwnmemHooksText(c)).toBe('{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x stop"}]}]},"z":1}');
    const p = `{\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [\n          { "command": "${own}" },\n          { "command": "keep me" }\n        ]\n      }\n    ]\n  }\n}\n`;
    expect(stripOwnmemHooksText(p)).toBe(`{\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [\n          { "command": "keep me" }\n        ]\n      }\n    ]\n  }\n}\n`);
    expect(stripOwnmemHooksText(`{"hooks":{"Stop":[{"hooks":[{"command":"${own}"}]}]}}\n`)).toBe("{}\n");
    expect(stripOwnmemHooksText(compact)).toBe(compact); // nothing of ours: identical
  });

  it("removeBlock undoes upsertBlock exactly for files ending in a newline or empty", () => {
    const block = instructionsBlock("/r", "codex-h-ab12");
    for (const orig of ["", "# mine\n", "# a\n\n# b\n"]) expect(removeBlock(upsertBlock(orig, block))).toBe(orig);
    expect(removeBlock("# a\n\n" + block + "\n# later\n")).toBe("# a\n\n# later\n");
  });
});

describe("3. messages: sync offline, install headline, status checklist", () => {
  const state = (root: string) => ({ v: 1, server: "http://127.0.0.1:9", email: "u@example.com", root, kdfSalt: "", kdfParams: { alg: "argon2id", m: 1024, t: 1, p: 1 }, wrappedDek: "", baseVersion: 1, host: "h", device: "cli-h-0000", agents: {} });
  it("manual sync reports an unconfirmed result when offline", () => {
    const home = tmp();
    put(home, "cfg/state.json", JSON.stringify(state(path.join(home, "ownmem"))));
    put(home, "cfg/secrets.json", JSON.stringify({ dek: Buffer.alloc(32).toString("base64"), authKey: "", cookies: { "better-auth.session_token": "x" } }));
    for (const cmd of ["sync", "pull", "push"]) {
      const r = run([cmd], home);
      expect(r.code).toBe(1);
      expect(r.err).toContain("couldn't reach 127.0.0.1:9");
      expect(r.err).toContain("unconfirmed");
      expect(r.err).toContain("ownmem sync --verify");
      expect(r.err).toMatch(/Retry later \(ownmem (sync|pull|push)\)/);
      expect(r.err).toMatch(/proxy/);
    }
  });
  it("install codex leads with the trust line; status is a ✅/⚠️ checklist", () => {
    const home = tmp();
    const root = path.join(home, "ownmem");
    put(home, "cfg/state.json", JSON.stringify(state(root)));
    put(home, "cfg/secrets.json", JSON.stringify({ dek: Buffer.alloc(32).toString("base64"), authKey: "", cookies: {} }));
    const env = { CODEX_HOME: path.join(home, ".codex") };
    const r = run(["install", "codex", "--agent-id", "codex-h-ab12"], home, env);
    expect(r.code).toBe(0);
    const first = r.out.split("\n").find((l) => l.trim())!;
    expect(first).toBe("⚠️  Installed — waiting for you to trust the hooks in Codex (/hooks)");
    expect(r.out).toContain("couldn't reach");
    const st = run(["status"], home, env).out;
    expect(st).toMatch(/^✅ Logged in: {4}yes/m);
    expect(st).toMatch(/^✅ Key: {10}unlocked/m);
    expect(st).toMatch(/^⚠️ {2}Last sync: {4}never/m);
    expect(st).toMatch(/^⚠️ {2}Codex CLI\s+hooks in/m);
    expect(st).toMatch(/^– {2}Claude Code\s+not installed/m);
    expect(st).toMatch(/item\(s\) need attention/);
    run(["uninstall", "codex"], home, env);
    expect(fs.existsSync(path.join(home, ".codex", "hooks.json"))).toBe(false);
  });
});
