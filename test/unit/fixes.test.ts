/**
 * Regression tests for the 0.1.1 fixes from the first real new-user test:
 * per-command --help, Codex hook trust detection + status, lock/unlock guidance, cloud counts,
 * strict context cap, install/uninstall file modes + backup cleanup, Codex hooks location.
 * CLI-level tests run the built bin (npm test runs tsc first).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildContext, cutBytes } from "../../src/context";
import { formatResult, type SyncResult } from "../../src/sync";
import {
  installTool, uninstallTool, toolStatus, nextSteps, codexHookHash, parseCodexConfig, ignoredCodexHooksPath, toolPaths, backupPath,
} from "../../src/install";
import { COMMAND_NAMES } from "../../src/help";

const BIN = path.resolve(__dirname, "../../bin/ownmem.js");
// install records go to <config>/installs.json: never touch the real ~/.config/ownmem from tests
process.env.OWNMEM_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-fix-cfg-"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-fix-"));
const put = (root: string, rel: string, content: string) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};
const mode = (f: string) => fs.statSync(f).mode & 0o777;

function run(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const home = env.HOME ?? tmp();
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

describe("1. help for every subcommand", () => {
  it("has all 14 subcommands", () => {
    expect(COMMAND_NAMES.sort()).toEqual(["context", "history", "hook", "install", "lock", "login", "logout", "pull", "push", "status", "sync", "uninstall", "unlock", "update"]);
  });
  it.each(COMMAND_NAMES)("ownmem %s --help / -h / help <cmd> print usage, options and examples", (cmd) => {
    for (const args of [[cmd, "--help"], [cmd, "-h"], ["help", cmd]]) {
      const r = run(args);
      expect(r.code, `${args.join(" ")}: ${r.err}`).toBe(0);
      expect(r.out).toContain(`Usage: ownmem ${cmd}`);
      expect(r.out).toContain("Options:");
      expect(r.out).toContain("Examples:");
    }
  });
  it("install codex --help works with a positional and mentions trusting hooks", () => {
    const r = run(["install", "codex", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("/hooks");
  });
  it("an unknown option points at the command's help; unknown help topic is an error", () => {
    const r = run(["sync", "--bogus"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown option '--bogus'");
    expect(r.err).toContain("Run: ownmem sync --help");
    expect(run(["help", "nope"]).code).toBe(1);
    expect(run([]).out).toContain("ownmem <command> --help");
  });
});

describe("2 + 7. Codex hooks: location, trust detection, status, next steps", () => {
  let home: string;
  const savedCodexHome = process.env.CODEX_HOME;
  beforeEach(() => { home = tmp(); delete process.env.CODEX_HOME; });
  afterEach(() => { if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome; });

  it("codexHookHash reproduces Codex 0.172's trusted_hash (vectors taken from a real ~/.codex/config.toml)", () => {
    expect(codexHookHash("Stop", undefined, { type: "command", command: "bash /Users/3th/Desktop/code/github/mynestwork/scripts/hooks/agent-nest.sh stop 3th codex", timeout: 60 }))
      .toBe("sha256:de211a4502194373f5d8e7a56b7a53756eb0dd0e2c8f365265736988a46ba529");
    expect(codexHookHash("PreToolUse", "^(apply_patch|Edit|Write)$", { type: "command", command: "bash /Users/3th/Desktop/code/github/mynestwork/scripts/hooks/agent-nest.sh pre 3th codex", timeout: 30 }))
      .toBe("sha256:8a124ecd99348b25ffd106ea5b06d613b5fec1367019e5a8be09faeff9af875c");
  });

  it("parses [hooks.state] tables, inline tables and the hooks feature flag", () => {
    const toml = [
      "[features]", "hooks = false", "",
      '[hooks.state]', '"/a:stop:0:0" = { trusted_hash = "sha256:x", enabled = false }', "",
      '[hooks.state."/a:session_start:1:0"]', 'trusted_hash = "sha256:y"',
    ].join("\n");
    const c = parseCodexConfig(toml);
    expect(c.hooksDisabled).toBe(true);
    expect(c.states["/a:stop:0:0"]).toEqual({ trusted_hash: "sha256:x", enabled: false });
    expect(c.states["/a:session_start:1:0"]).toEqual({ trusted_hash: "sha256:y" });
  });

  it("writes to $CODEX_HOME/hooks.json even if config.toml has an (ignored) [core] hooksPath, and warns about it", () => {
    const codex = path.join(home, ".codex");
    put(home, ".codex/config.toml", '[core]\nhooksPath = "/elsewhere/hooks.json"\n');
    expect(ignoredCodexHooksPath(fs.readFileSync(path.join(codex, "config.toml"), "utf8"))).toBe("/elsewhere/hooks.json");
    const p = installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: "/node /ownmem.js", home });
    expect(p.hooks).toBe(path.join(codex, "hooks.json"));
    expect(fs.existsSync(p.hooks)).toBe(true);
    const st = toolStatus("codex", home);
    expect(st.warnings.join(" ")).toMatch(/hooksPath.*ignores it/);
  });

  it("status: untrusted after install → trusted once Codex records the hashes → modified → disabled", () => {
    const p = installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: "/node /ownmem.js", home });
    let st = toolStatus("codex", home);
    expect(st.configured).toBe(true);
    expect(st.trusted).toBe(false);
    expect(st.hooks.map((h) => [h.event, h.trust, h.agent])).toEqual([["SessionStart", "untrusted", "codex-h-ab12"], ["PreToolUse", "untrusted", "codex-h-ab12"], ["PostToolUse", "untrusted", "codex-h-ab12"], ["Stop", "untrusted", "codex-h-ab12"]]);
    expect(nextSteps(st).join("\n")).toMatch(/\/hooks[\s\S]*trust[\s\S]*new Codex session/);

    // What Codex writes when the user trusts them in /hooks:
    const file = JSON.parse(fs.readFileSync(p.hooks, "utf8"));
    const ss = file.hooks.SessionStart[0].hooks[0];
    const stop = file.hooks.Stop[0].hooks[0];
    expect(ss.additionalContextLimit).toBe(4000);
    const cfg = path.join(home, ".codex", "config.toml");
    fs.writeFileSync(cfg, [
      "[hooks.state]", "",
      `[hooks.state.${JSON.stringify(`${p.hooks}:session_start:0:0`)}]`, `trusted_hash = "${codexHookHash("SessionStart", undefined, ss)}"`, "",
      ...["PreToolUse","PostToolUse"].flatMap(event => {
        const group = file.hooks[event][0];
        const key = event === "PreToolUse" ? "pre_tool_use" : "post_tool_use";
        return [`[hooks.state.${JSON.stringify(`${p.hooks}:${key}:0:0`)}]`, `trusted_hash = "${codexHookHash(event, group.matcher, group.hooks[0])}"`, ""];
      }),
      `[hooks.state.${JSON.stringify(`${p.hooks}:stop:0:0`)}]`, `trusted_hash = "${codexHookHash("Stop", undefined, stop)}"`, "",
    ].join("\n"));
    st = toolStatus("codex", home);
    expect(st.trusted).toBe(true);
    expect(nextSteps(st).join(" ")).toContain("Start a new Codex session");

    // re-install with a different agent id changes the command → Codex sees a modified hook
    installTool("codex", { root: "/r", agent: "codex-h-zz99", cli: "/node /ownmem.js", home });
    st = toolStatus("codex", home);
    expect(st.hooks.map((h) => h.trust)).toEqual(Array(4).fill("modified"));

    fs.appendFileSync(cfg, `[hooks.state.${JSON.stringify(`${p.hooks}:stop:0:0`)}]\nenabled = false\n`);
    expect(toolStatus("codex", home).hooks.find((h) => h.event === "Stop")!.trust).toBe("disabled");
  });

  it("Claude Code: configured status without a trust step", () => {
    expect(toolStatus("claude", home).configured).toBe(false);
    installTool("claude", { root: "/r", agent: "claude-h-ab12", cli: "/node /ownmem.js", home });
    const st = toolStatus("claude", home);
    expect(st.configured).toBe(true);
    expect(st.trusted).toBeUndefined();
    expect(nextSteps(st).join(" ")).toContain("new Claude Code session");
  });

  it("`ownmem status` reports hooks + Codex trust even when not logged in", () => {
    put(home, ".codex/hooks.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node /x/ownmem.js hook session-start --tool codex --agent codex-a", timeout: 45 }] }], Stop: [{ hooks: [{ type: "command", command: "node /x/ownmem.js hook stop --tool codex --agent codex-a", timeout: 60 }] }] } }));
    const r = run(["status"], { HOME: home });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Logged in:    no");
    expect(r.out).toMatch(/Codex CLI\s+hooks in .*hooks\.json \(agent codex-a\)/);
    expect(r.out).toContain("trust: NOT TRUSTED (SessionStart: untrusted, Stop: untrusted)");
    expect(r.out).toMatch(/Claude Code\s+not installed/);
    const j = JSON.parse(run(["status", "--json"], { HOME: home }).out);
    expect(j.tools.find((t: { tool: string }) => t.tool === "codex").trusted).toBe(false);
  });
});

describe("3. lock / unlock guidance", () => {
  const state = (wrappedDek: string) => ({
    v: 1, server: "http://127.0.0.1:9", email: "u@example.com", root: "/tmp/ownmem-nowhere", kdfSalt: "", kdfParams: { alg: "argon2id", m: 1024, t: 1, p: 1 },
    wrappedDek, baseVersion: 1, host: "h", device: "cli-h-0000", agents: {},
  });
  const setup = (wrappedDek: string) => {
    const home = tmp();
    put(home, "cfg/state.json", JSON.stringify(state(wrappedDek)));
    put(home, "cfg/secrets.json", JSON.stringify({ dek: "", authKey: "", cookies: {} }));
    return home;
  };
  it("passphrase-less account: lock, unlock and a locked sync all say `ownmem login` + approve in the browser", () => {
    const home = setup("");
    const lock = run(["lock"], { HOME: home });
    expect(lock.code).toBe(0);
    expect(lock.out).toMatch(/To unlock: ownmem login\s+and approve this computer in your browser/);
    for (const args of [["unlock"], ["sync"], ["pull"]]) {
      const r = run(args, { HOME: home });
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/Run: ownmem login\s+and approve this computer in your browser/);
      expect(r.err).not.toContain("Run: ownmem unlock");
    }
  });
  it("passphrase account: lock and a locked sync say `ownmem unlock`", () => {
    const home = setup("d3JhcHBlZA==");
    expect(run(["lock"], { HOME: home }).out).toContain("To unlock: ownmem unlock");
    const r = run(["sync"], { HOME: home });
    expect(r.err).toContain("ownmem is locked on this machine");
    expect(r.err).toContain("Run: ownmem unlock");
    expect(run(["status"], { HOME: home }).out).toContain("Key:          LOCKED — Run: ownmem unlock");
  });
});

describe("4. cloud counts: memory files vs chat records", () => {
  it("first login separates memory files written to disk from chats kept in the vault", () => {
    const r: SyncResult = {
      version: 7, pulled: true, pushed: false, fromCloud: new Array(95).fill("x"), uploaded: [], conflicts: [], chatMerges: [],
      disk: { written: [], deleted: [], deferred: [] }, skipped: [], dirty: false,
      totals: { memoryFiles: 39, chatRecords: 56 }, fromCloudMemories: 39, fromCloudChats: 56, deletedFromCloud: 0,
    };
    const out = formatResult(r, "sync");
    expect(out).toContain("from cloud: 39 memory file(s) written to disk; 56 chat record(s) merged (chats stay encrypted in the vault, not on disk)");
    expect(out).toContain("now: 39 memory file(s) on disk, 56 chat record(s) kept in the vault only");
    expect(out).not.toContain("95");
  });
});

describe("5. context --max-bytes is a hard cap", () => {
  it.each([1000, 1037, 1500, 2500, 4000])("never exceeds %i bytes (long paths, multibyte text, many files)", (max) => {
    const root = path.join(tmp(), "a-rather-long-folder-name-to-make-every-index-line-and-notice-longer", "ownmem");
    put(root, "memories/shared/queen/rules.md", "# 规则\n" + "- 先给结论，再给细节。\n".repeat(200));
    put(root, "memories/shared/resident.md", "# Resident\n" + "- é ü 中文 😀 ".repeat(300));
    for (let i = 0; i < 80; i++) put(root, `memories/devices/claude-h-ab12/topic-${i}.md`, `# 话题 ${i} ${"x".repeat(50)}`);
    const ctx = buildContext({ root, agent: "claude-h-ab12", maxBytes: max, lastSyncAt: Date.now(), version: 3, offline: "network down" });
    expect(Buffer.byteLength(ctx)).toBeLessThanOrEqual(max);
    expect(ctx).toContain("# ownmem memory");
    expect(ctx).toMatch(/truncated/);
    expect(ctx).not.toContain("�"); // no split characters
  });
  it("cutBytes never splits a UTF-8 character", () => {
    expect(cutBytes("中文", 4)).toBe("中");
    expect(cutBytes("abc", 10)).toBe("abc");
  });
  it("`ownmem context --max-bytes 1000` prints at most 1000 bytes", () => {
    const home = tmp();
    const root = path.join(home, "ownmem");
    for (let i = 0; i < 60; i++) put(root, `memories/shared/topic-${i}.md`, `# Topic number ${i} with a fairly long description line`);
    put(root, "memories/shared/resident.md", "# Resident\n" + "- a fact worth keeping\n".repeat(30));
    put(home, "cfg/state.json", JSON.stringify({ v: 1, server: "http://127.0.0.1:9", email: "u@example.com", root, wrappedDek: "", baseVersion: 2, lastSyncAt: Date.now(), host: "h", device: "d", agents: {} }));
    const r = run(["context", "--max-bytes", "1000"], { HOME: home });
    expect(r.code).toBe(0);
    expect(Buffer.byteLength(r.out)).toBeLessThanOrEqual(1000); // every byte on stdout, final newline included
  });
});

describe("6. install/uninstall keep file modes and clean up the backup", () => {
  const savedCodexHome = process.env.CODEX_HOME;
  beforeEach(() => { delete process.env.CODEX_HOME; });
  afterEach(() => { if (savedCodexHome !== undefined) process.env.CODEX_HOME = savedCodexHome; });

  it.each(["codex", "claude"] as const)("%s: 0644 stays 0644 through install and uninstall; content restored; no backup file", (tool) => {
    const home = tmp();
    const paths = toolPaths(tool, home);
    const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "bash nest.sh stop", timeout: 60 }] }] } }, null, 2) + "\n";
    put(home, path.relative(home, paths.hooks), original);
    put(home, path.relative(home, paths.instructions), "# mine\n");
    fs.chmodSync(paths.hooks, 0o644);
    fs.chmodSync(paths.instructions, 0o644);
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: "/node /ownmem.js", home });
    expect(mode(paths.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(mode(paths.instructions)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(fs.existsSync(backupPath(paths.hooks))).toBe(false);
    installTool(tool, { root: "/r", agent: `${tool}-h-ab12`, cli: "/node /ownmem.js", home }); // re-install keeps the original
    uninstallTool(tool, home);
    expect(fs.readFileSync(paths.hooks, "utf8")).toBe(original);
    expect(mode(paths.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(mode(paths.instructions)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(fs.readFileSync(paths.instructions, "utf8")).toBe("# mine\n");
  });

  it("a file left at 0600 by 0.1.0 gets its original mode back from the backup", () => {
    const home = tmp();
    const paths = toolPaths("codex", home);
    put(home, ".codex/hooks.json", "{}\n");
    fs.copyFileSync(paths.hooks, backupPath(paths.hooks));
    fs.chmodSync(backupPath(paths.hooks), 0o644);
    fs.chmodSync(paths.hooks, 0o600);
    uninstallTool("codex", home);
    expect(mode(paths.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(fs.existsSync(backupPath(paths.hooks))).toBe(false);
  });

  it("new hook files are created 0644 (not secrets)", () => {
    const home = tmp();
    const p = installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: "/node /ownmem.js", home });
    expect(mode(p.hooks)).toBe(process.platform === "win32" ? 0o666 : 0o644);
    expect(mode(p.instructions)).toBe(process.platform === "win32" ? 0o666 : 0o644);
  });
});
