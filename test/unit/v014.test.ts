/**
 * 0.1.4: `ownmem update`, the daily update notice (cached, opt-out, never in hooks/context), install-method detection,
 * and the server's minimum-version gate (HTTP 426 + x-ownmem-min-cli). Child-process tests use the built dist.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareVersions, isNewer, updateCheckDisabled, readCache, writeCache, isStale, refreshCache, afterCommand, noticeText,
  detectInstall, runUpdate, statusUpdateInfo, CHECK_INTERVAL_MS, LATEST_URL, type InstallInfo,
} from "../../src/update";
import { VaultClient, CliTooOldError, HttpError } from "../../src/api";
import { VERSION } from "../../src/version";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-014-"));
const DIST = path.resolve(__dirname, "../../dist");
const BIN = path.resolve(__dirname, "../../bin/ownmem.js");
const NO_CI = Object.fromEntries(["CI", "CONTINUOUS_INTEGRATION", "BUILD_NUMBER", "RUN_ID", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL", "TEAMCITY_VERSION", "CIRCLECI", "TRAVIS", "OWNMEM_NO_UPDATE_CHECK", "NO_UPDATE_NOTIFIER"].map((k) => [k, undefined]));
const cleanEnv = (extra: Record<string, string> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...NO_CI, ...extra };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
};
const fakeFetch = (body: unknown, status = 200) =>
  vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
const failingFetch = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;

let cfg: string;
beforeEach(() => { cfg = tmp(); process.env.OWNMEM_CONFIG_DIR = cfg; });
afterEach(() => { fs.rmSync(cfg, { recursive: true, force: true }); });

describe("versions", () => {
  it("orders semver, prereleases below releases; package.json matches VERSION", () => {
    expect(compareVersions("0.1.4", "0.1.3")).toBe(1);
    expect(compareVersions("0.1.10", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0", "0.99.99")).toBe(1);
    expect(compareVersions("0.1.3", "0.1.3")).toBe(0);
    expect(compareVersions("0.0.0-stage", "0.1.2")).toBe(-1);
    expect(compareVersions("0.2.0-beta.1", "0.2.0")).toBe(-1);
    expect(compareVersions("0.2.0-beta.2", "0.2.0-beta.10")).toBe(-1);
    expect(isNewer("0.1.5", "0.1.4")).toBe(true);
    expect(isNewer("0.1.4", "0.1.4")).toBe(false);
    expect(isNewer("latest; rm -rf /", "0.1.4")).toBe(false);
    expect(isNewer(null)).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    expect(pkg.version).toBe(VERSION);
  });
});

describe("update check opt-out", () => {
  it("OWNMEM_NO_UPDATE_CHECK, NO_UPDATE_NOTIFIER and CI turn it off; 0/false/empty don't", () => {
    expect(updateCheckDisabled({})).toBe(false);
    expect(updateCheckDisabled({ OWNMEM_NO_UPDATE_CHECK: "1" })).toBe(true);
    expect(updateCheckDisabled({ OWNMEM_NO_UPDATE_CHECK: "0" })).toBe(false);
    expect(updateCheckDisabled({ NO_UPDATE_NOTIFIER: "1" })).toBe(true);
    expect(updateCheckDisabled({ CI: "true" })).toBe(true);
    expect(updateCheckDisabled({ CI: "false" })).toBe(false);
    expect(updateCheckDisabled({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(updateCheckDisabled({ CI: "" })).toBe(false);
  });
});

describe("update cache", () => {
  it("stale after 24 h, when missing, or when the clock went backwards", () => {
    const now = 1_000_000_000_000;
    expect(isStale(null, now)).toBe(true);
    expect(isStale({ checkedAt: now - 1000 }, now)).toBe(false);
    expect(isStale({ checkedAt: now - CHECK_INTERVAL_MS - 1 }, now)).toBe(true);
    expect(isStale({ checkedAt: now + 3_600_000 }, now)).toBe(true);
  });
  it("refreshCache asks the registry's /latest only, stores a valid version, ignores garbage, keeps the old answer offline", async () => {
    const f = fakeFetch({ name: "@ownmem/cli", version: "9.9.9" });
    const c = await refreshCache(1000, f);
    expect(c.latest).toBe("9.9.9");
    expect((f as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0]).toBe(LATEST_URL);
    const init = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(["accept"]); // no IDs, no tokens, no cookies
    expect(readCache()?.latest).toBe("9.9.9");
    await refreshCache(1000, failingFetch);
    expect(readCache()?.latest).toBe("9.9.9");
    await refreshCache(1000, fakeFetch({ version: "--registry=http://evil" }));
    expect(readCache()?.latest).toBe("9.9.9");
    fs.writeFileSync(path.join(cfg, "update-check.json"), "{not json");
    expect(readCache()).toBeNull();
  });
});

describe("afterCommand: the notice", () => {
  const run = (cmd: string, opts: { quiet?: boolean; env?: NodeJS.ProcessEnv } = {}) => {
    const out: string[] = [];
    const spawnCheck = vi.fn();
    const line = afterCommand(cmd, { env: {}, ...opts, write: (s) => out.push(s), spawnCheck });
    return { line, out: out.join(""), spawned: spawnCheck.mock.calls.length };
  };
  it("prints one stderr line on interactive commands when the cache knows a newer version", () => {
    writeCache({ checkedAt: Date.now(), latest: "99.0.0" });
    for (const c of ["sync", "pull", "push", "login", "help", "install"]) {
      const r = run(c);
      expect(r.line).toBe(noticeText("99.0.0"));
      expect(r.out).toBe(`\n${noticeText("99.0.0")}\n`);
      expect(r.spawned).toBe(0); // fresh cache: no network
    }
  });
  it("never in hook / context / update / version, never with --quiet, never when opted out or in CI", () => {
    writeCache({ checkedAt: Date.now() - 2 * CHECK_INTERVAL_MS, latest: "99.0.0" });
    for (const c of ["hook", "context", "update", "version", "--version"]) expect(run(c)).toEqual({ line: null, out: "", spawned: 0 });
    expect(run("sync", { env: { OWNMEM_NO_UPDATE_CHECK: "1" } })).toEqual({ line: null, out: "", spawned: 0 });
    expect(run("sync", { env: { CI: "1" } })).toEqual({ line: null, out: "", spawned: 0 });
    expect(run("sync", { quiet: true }).out).toBe("");
  });
  it("status prints nothing extra (it has its own line); no notice when up to date", () => {
    writeCache({ checkedAt: Date.now(), latest: "99.0.0" });
    expect(run("status").out).toBe("");
    writeCache({ checkedAt: Date.now(), latest: VERSION });
    expect(run("sync").out).toBe("");
  });
  it("a stale cache starts one background check, then not again for 24 h", () => {
    expect(run("sync").spawned).toBe(1);
    expect(run("sync").spawned).toBe(0);
    expect(run("help").spawned).toBe(0);
    expect(isStale(readCache())).toBe(false);
  });
});

describe("statusUpdateInfo", () => {
  it("uses a fresh cache without the network, checks when stale, reports off when disabled", async () => {
    writeCache({ checkedAt: Date.now(), latest: "99.0.0" });
    expect(await statusUpdateInfo({ env: {}, fetchImpl: failingFetch })).toEqual({ checked: true, disabled: false, latest: "99.0.0", updateAvailable: true });
    writeCache({ checkedAt: 1 });
    expect(await statusUpdateInfo({ env: {}, fetchImpl: fakeFetch({ version: VERSION }) })).toEqual({ checked: true, disabled: false, latest: VERSION, updateAvailable: false });
    expect((await statusUpdateInfo({ env: { CI: "1" }, fetchImpl: failingFetch })).disabled).toBe(true);
    fs.rmSync(path.join(cfg, "update-check.json"));
    expect(await statusUpdateInfo({ env: {}, fetchImpl: failingFetch })).toEqual({ checked: false, disabled: false, latest: null, updateAvailable: false });
  });
});

describe("CLI processes: notice on stderr for interactive commands, never in hook/context output", () => {
  const home = () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latest: "99.0.0" }));
    return d;
  };
  const sh = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [BIN, ...args], { env: cleanEnv(env), encoding: "utf8" });
  it("help: stdout unchanged, the notice is the last stderr line", () => {
    const d = home();
    const r = sh(["help"], { OWNMEM_CONFIG_DIR: d });
    expect(r.stdout).not.toContain("is available");
    expect(r.stderr.trim()).toBe(noticeText("99.0.0"));
    const off = sh(["help"], { OWNMEM_CONFIG_DIR: d, OWNMEM_NO_UPDATE_CHECK: "1" });
    expect(off.stderr).toBe("");
    expect(off.stdout).toBe(r.stdout);
  });
  it("hook stop / session-start and context print no notice anywhere", () => {
    const d = home();
    const root = tmp();
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ v: 1, server: "http://127.0.0.1:9", email: "a@b.c", root, kdfSalt: "", kdfParams: {}, wrappedDek: "", baseVersion: 0, host: "h", device: "d", agents: {} }));
    for (const args of [["hook", "stop", "--timeout", "2"], ["hook", "session-start", "--agent", "x", "--timeout", "2"], ["context"]]) {
      const r = sh(args, { OWNMEM_CONFIG_DIR: d, OWNMEM_SECRET_STORE: "file" });
      expect(r.stdout + r.stderr).not.toContain("is available");
      expect(r.stdout + r.stderr).not.toContain("ownmem update");
    }
    expect(fs.existsSync(path.join(DIST, "update-check.js"))).toBe(true);
  });
  it("status --json reports the version and whether an update is available", () => {
    const d = home();
    const r = sh(["status", "--json"], { OWNMEM_CONFIG_DIR: d });
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ version: VERSION, latestVersion: "99.0.0", updateAvailable: true, loggedIn: false });
    expect(r.stderr).toBe("");
  });
});

describe("detectInstall", () => {
  const mk = (rel: string, extra: string[] = []) => {
    const d = path.join(tmp(), rel);
    fs.mkdirSync(path.join(d, "dist"), { recursive: true });
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "@ownmem/cli", version: "0.1.3" }));
    for (const e of extra) fs.mkdirSync(path.join(d, e), { recursive: true });
    return fs.realpathSync(d);
  };
  it("npm global install → runnable, with its prefix", () => {
    const d = mk("nvm/v24/lib/node_modules/@ownmem/cli");
    const i = detectInstall(d, "darwin");
    expect(i).toMatchObject({ method: "npm", canRun: true, command: "npm install -g @ownmem/cli@latest" });
    expect(i.prefix).toBe(path.resolve(d, "../../../..").split(path.sep).join("/"));
  });
  it("GitHub tarball install (whole repo unpacked) → tarball, still runnable", () => {
    expect(detectInstall(mk("p/lib/node_modules/@ownmem/cli", ["src"]), "linux")).toMatchObject({ method: "tarball", canRun: true });
  });
  it("Windows global layout (<prefix>/node_modules)", () => {
    expect(detectInstall(mk("AppData/Roaming/npm/node_modules/@ownmem/cli"), "win32")).toMatchObject({ method: "npm", canRun: true });
  });
  it("npx, pnpm, bun, yarn, a source checkout and anything else → print the command, don't run it", () => {
    expect(detectInstall(mk(".npm/_npx/ab12/node_modules/@ownmem/cli"), "darwin")).toMatchObject({ method: "npx", canRun: false });
    expect(detectInstall(mk("Library/pnpm/global/5/node_modules/@ownmem/cli"), "darwin")).toMatchObject({ method: "pnpm", canRun: false, command: "pnpm add -g @ownmem/cli@latest" });
    expect(detectInstall(mk(".bun/install/global/node_modules/@ownmem/cli"), "darwin")).toMatchObject({ method: "bun", canRun: false });
    expect(detectInstall(mk(".config/yarn/global/node_modules/@ownmem/cli"), "darwin")).toMatchObject({ method: "yarn", canRun: false });
    expect(detectInstall(mk("code/ownmem-cli", [".git"]), "darwin")).toMatchObject({ method: "source", canRun: false });
    expect(detectInstall(mk("somewhere/node_modules/@ownmem/cli"), "darwin")).toMatchObject({ method: "unknown", canRun: false });
  });
});

describe("runUpdate", () => {
  const prefixWith = (version = "0.1.3") => {
    const prefix = fs.realpathSync(tmp());
    const pkgRoot = path.join(prefix, process.platform === "win32" ? "node_modules/@ownmem/cli" : "lib/node_modules/@ownmem/cli");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.join(prefix, "bin"));
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ version }));
    return { prefix, pkgRoot };
  };
  const go = async (o: { body?: unknown; fetchImpl?: typeof fetch; info?: InstallInfo; check?: boolean; exit?: number; onRun?: () => void }) => {
    const log: string[] = [];
    const calls: [string, string[]][] = [];
    const code = await runUpdate({
      check: o.check, log: (s) => log.push(s), fetchImpl: o.fetchImpl ?? fakeFetch(o.body ?? { version: "99.0.0" }), info: o.info,
      run: (cmd, args) => { calls.push([cmd, args]); o.onRun?.(); return o.exit ?? 0; },
    });
    return { code, log: log.join("\n"), calls };
  };
  it("already up to date → says so, runs nothing", async () => {
    const r = await go({ body: { version: VERSION } });
    expect(r.code).toBe(0);
    expect(r.log).toContain("is up to date");
    expect(r.calls).toEqual([]);
  });
  it("--check only reports", async () => {
    const r = await go({ check: true });
    expect(r.log).toBe(noticeText("99.0.0"));
    expect(r.calls).toEqual([]);
  });
  it("npm global: runs exactly `npm install --global @ownmem/cli@<latest> --prefix <prefix>` and shows old → new", async () => {
    const { prefix, pkgRoot } = prefixWith();
    const info = { ...detectInstall(pkgRoot), prefix };
    const r = await go({ info, onRun: () => fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ version: "99.0.0" })) });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    if (process.platform === "win32") {
      expect(r.calls[0][0]).toBe(process.execPath);
      expect(path.basename(r.calls[0][1][0])).toBe("npm-cli.js");
    } else expect(path.basename(r.calls[0][0])).toBe("npm");
    expect(r.calls[0][1].slice(process.platform === "win32" ? 1 : 0)).toEqual(["install", "--global", "@ownmem/cli@99.0.0", "--prefix", prefix]);
    expect(r.log).toContain(`${VERSION} → 99.0.0`);
    expect(r.log).toContain("/hooks");
    expect(readCache()).toBeNull(); // cleared: no stale notice after updating
  });
  it("registry unreachable → installs @latest (npm decides), still one command", async () => {
    const { prefix, pkgRoot } = prefixWith();
    const r = await go({ fetchImpl: failingFetch, info: { method: "npm", pkgRoot, prefix, command: "", canRun: true } });
    expect(r.calls[0][1].slice(process.platform === "win32" ? 1 : 0)).toEqual(["install", "--global", "@ownmem/cli@latest", "--prefix", prefix]);
  });
  it("npm fails → its exit code, and the manual command", async () => {
    const { prefix, pkgRoot } = prefixWith();
    const r = await go({ exit: 243, info: { method: "npm", pkgRoot, prefix, command: "", canRun: true } });
    expect(r.code).toBe(243);
    expect(r.log).toContain("npm install -g @ownmem/cli@latest");
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("global folder not writable → no npm run, sudo-less options", async () => {
    const { prefix, pkgRoot } = prefixWith();
    fs.chmodSync(path.join(prefix, "lib/node_modules"), 0o555);
    try {
      const r = await go({ info: { method: "npm", pkgRoot, prefix, command: "", canRun: true } });
      expect(r.code).toBe(1);
      expect(r.calls).toEqual([]);
      expect(r.log).toMatch(/nvm/);
      expect(r.log).toContain("npm config set prefix ~/.npm-global");
    } finally {
      fs.chmodSync(path.join(prefix, "lib/node_modules"), 0o755);
    }
  });
  it("npx / source checkout → prints the command, runs nothing", async () => {
    const npx = await go({ info: { method: "npx", pkgRoot: "/x/_npx/1/node_modules/@ownmem/cli", command: "npm install -g @ownmem/cli@latest", canRun: false } });
    expect(npx.code).toBe(1);
    expect(npx.calls).toEqual([]);
    expect(npx.log).toContain("npm install -g @ownmem/cli@latest");
    const src = await go({ info: { method: "source", pkgRoot: "/code/ownmem-cli", command: "git pull && npm install && npm run build", canRun: false } });
    expect(src.calls).toEqual([]);
    expect(src.log).toContain("git pull");
  });
});

describe("minimum-version gate (HTTP 426)", () => {
  const orig = globalThis.fetch;
  afterEach(() => { globalThis.fetch = orig; });
  const serve = (res: () => Response) => {
    const seen: Record<string, string>[] = [];
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => { seen.push(init?.headers as Record<string, string>); return res(); }) as typeof fetch;
    return seen;
  };
  it("sends its full version (user agent + x-ownmem-cli-version)", async () => {
    const seen = serve(() => new Response(JSON.stringify({ version: 3 }), { status: 200 }));
    expect(await new VaultClient("https://ownmem.ai").getVersion()).toBe(3);
    expect(seen[0]["user-agent"]).toBe(`ownmem-cli/${VERSION}`);
    expect(seen[0]["x-ownmem-cli-version"]).toBe(VERSION);
  });
  it("426 → CliTooOldError naming the minimum (header first, JSON body as fallback) and how to update", async () => {
    serve(() => new Response(JSON.stringify({ error: { code: "cli_too_old", message: "x", minVersion: "0.1.9" } }), { status: 426, headers: { "x-ownmem-min-cli": "0.2.0" } }));
    const e = await new VaultClient("https://ownmem.ai").getVersion().catch((x) => x);
    expect(e).toBeInstanceOf(CliTooOldError);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(426);
    expect(e.minVersion).toBe("0.2.0");
    expect(e.message).toContain("needs 0.2.0 or newer");
    expect(e.message).toContain("ownmem update");
    expect(e.message).not.toContain("\n");
    serve(() => new Response(JSON.stringify({ error: { code: "cli_too_old", message: "x", minVersion: "0.1.9" } }), { status: 426 }));
    expect((await new VaultClient("https://ownmem.ai").download(1).catch((x) => x)).minVersion).toBe("0.1.9");
    serve(() => new Response("upgrade required", { status: 426 }));
    const bare = await new VaultClient("https://ownmem.ai").createCliLink("p", "k", "l", "h").catch((x) => x);
    expect(bare).toBeInstanceOf(CliTooOldError);
    expect(bare.minVersion).toBeNull();
  });
});
