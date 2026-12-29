/**
 * Updates: `ownmem update` and the once-a-day "a new version is available" notice.
 *
 * Never self-updates silently (a silent self-update is a supply-chain risk and breaks pinned setups): the CLI only
 * tells you, and `ownmem update` runs `npm install -g @ownmem/cli@<version>` when you ask it to.
 *
 * The check is one anonymous GET of https://registry.npmjs.org/@ownmem/cli/latest (no IDs, no telemetry), at most
 * once per 24 h, in a detached background process, cached in <config>/update-check.json. It never runs inside the
 * agent hooks (their stdout goes into the agent's context) and is off with OWNMEM_NO_UPDATE_CHECK=1 or in CI.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configDir, writeFileAtomic } from "./state.js";
import { PACKAGE, VERSION } from "./version.js";

export const LATEST_URL = "https://registry.npmjs.org/@ownmem/cli/latest";
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CMD = `npm install -g ${PACKAGE}@latest`;

// ---------- versions ----------

const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,40}))?$/;
export const isVersion = (v: unknown): v is string => typeof v === "string" && SEMVER.test(v);

/** Semver order (prerelease < release; prerelease parts compared as numbers or strings). NaN-safe: invalid → 0. */
export function compareVersions(a: string, b: string): number {
  const ma = SEMVER.exec(a);
  const mb = SEMVER.exec(b);
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d) return Math.sign(d);
  }
  if (!ma[4] || !mb[4]) return ma[4] ? -1 : mb[4] ? 1 : 0;
  const pa = ma[4].split(".");
  const pb = mb[4].split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb && Number(pa[i]) !== Number(pb[i])) return Math.sign(Number(pa[i]) - Number(pb[i]));
    if (na !== nb) return na ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
export const isNewer = (candidate: string | null | undefined, current = VERSION) =>
  isVersion(candidate) && compareVersions(candidate, current) > 0;

// ---------- opt-out ----------

const truthy = (v: string | undefined) => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
const CI_VARS = ["CI", "CONTINUOUS_INTEGRATION", "BUILD_NUMBER", "RUN_ID", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL", "TEAMCITY_VERSION", "CIRCLECI", "TRAVIS"];

/** OWNMEM_NO_UPDATE_CHECK=1, NO_UPDATE_NOTIFIER=1, or a CI environment. */
export function updateCheckDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthy(env.OWNMEM_NO_UPDATE_CHECK) || truthy(env.NO_UPDATE_NOTIFIER) || CI_VARS.some((k) => truthy(env[k]));
}

// ---------- cache ----------

export type UpdateCache = { checkedAt: number; latest?: string };
const cachePath = () => path.join(configDir(), "update-check.json");

export function readCache(): UpdateCache | null {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(), "utf8")) as UpdateCache;
    if (typeof j.checkedAt !== "number") return null;
    return { checkedAt: j.checkedAt, ...(isVersion(j.latest) ? { latest: j.latest } : {}) };
  } catch {
    return null;
  }
}
export function writeCache(c: UpdateCache) {
  try { writeFileAtomic(cachePath(), JSON.stringify(c) + "\n"); } catch { /* best effort */ }
}
export function clearCache() {
  try { fs.rmSync(cachePath(), { force: true }); } catch { /* ignore */ }
}

/** Due for a check: never checked, older than 24 h, or a clock that went backwards. */
export const isStale = (c: UpdateCache | null, now = Date.now()) => !c || now - c.checkedAt > CHECK_INTERVAL_MS || c.checkedAt > now + 60_000;

/** Latest published version from the npm registry, or null (offline, timeout, bad answer). Sends no identifiers. */
export async function fetchLatest(timeoutMs = 3000, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  try {
    const r = await fetchImpl(LATEST_URL, { headers: { accept: "application/json" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const j = (await r.json()) as { version?: unknown };
    return isVersion(j.version) ? j.version : null;
  } catch {
    return null;
  }
}

/** Fetch and cache. A failed check still records the attempt (so an offline machine doesn't retry every command). */
export async function refreshCache(timeoutMs = 3000, fetchImpl: typeof fetch = fetch): Promise<UpdateCache> {
  const prev = readCache();
  const latest = await fetchLatest(timeoutMs, fetchImpl);
  const next: UpdateCache = { checkedAt: Date.now(), ...(latest ? { latest } : prev?.latest ? { latest: prev.latest } : {}) };
  writeCache(next);
  return next;
}

// ---------- notice ----------

export const noticeText = (latest: string, current = VERSION) =>
  `ownmem ${latest} is available (you have ${current}). Run: ownmem update`;

/** Commands that may print the notice (on stderr). Never: hook, context (their output feeds an agent), update itself. */
export const NOTICE_COMMANDS = new Set(["help", "status", "sync", "pull", "push", "login", "install"]);

/**
 * After an interactive command: print the notice if the cache knows a newer version, and start a detached
 * background check when the cache is stale. Returns the notice it printed (for tests).
 */
export function afterCommand(cmd: string, opts: { quiet?: boolean; env?: NodeJS.ProcessEnv; write?: (s: string) => void; spawnCheck?: () => void } = {}): string | null {
  const env = opts.env ?? process.env;
  if (!NOTICE_COMMANDS.has(cmd) || updateCheckDisabled(env)) return null;
  const cache = readCache();
  if (isStale(cache)) {
    writeCache({ checkedAt: Date.now(), ...(cache?.latest ? { latest: cache.latest } : {}) }); // claim the slot: one check per day
    (opts.spawnCheck ?? spawnBackgroundCheck)();
  }
  if (opts.quiet || cmd === "status" || !isNewer(cache?.latest)) return null; // status prints its own line
  const line = noticeText(cache!.latest!);
  (opts.write ?? ((s) => process.stderr.write(s)))(`\n${line}\n`);
  return line;
}

function spawnBackgroundCheck() {
  try {
    const script = fileURLToPath(new URL("./update-check.js", import.meta.url));
    spawn(process.execPath, [script], { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  } catch { /* no background check this time */ }
}

/** For `ownmem status`: the cached answer when fresh, else a quick foreground check. */
export async function statusUpdateInfo(opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; fetchImpl?: typeof fetch } = {}):
  Promise<{ checked: boolean; disabled: boolean; latest: string | null; updateAvailable: boolean }> {
  if (updateCheckDisabled(opts.env ?? process.env)) return { checked: false, disabled: true, latest: null, updateAvailable: false };
  let cache = readCache();
  let checked = Boolean(cache?.latest);
  if (isStale(cache) || !cache?.latest) {
    const latest = await fetchLatest(opts.timeoutMs ?? 1500, opts.fetchImpl);
    if (latest) { cache = { checkedAt: Date.now(), latest }; writeCache(cache); checked = true; }
  }
  const latest = cache?.latest ?? null;
  return { checked, disabled: false, latest, updateAvailable: isNewer(latest) };
}

// ---------- install method ----------

export type InstallMethod = "npm" | "tarball" | "npx" | "pnpm" | "yarn" | "bun" | "source" | "unknown";
export type InstallInfo = {
  method: InstallMethod;
  /** Package folder (…/node_modules/@ownmem/cli or a source checkout). */
  pkgRoot: string;
  /** npm global prefix, when this is an npm global install. */
  prefix?: string;
  /** The command that updates this install. */
  command: string;
  /** Whether `ownmem update` may run `command` itself (npm global installs only). */
  canRun: boolean;
};

export const packageRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** How this copy of ownmem was installed, from where its files live. */
export function detectInstall(pkgRoot = packageRoot(), platform: NodeJS.Platform = process.platform): InstallInfo {
  let real = pkgRoot;
  try { real = fs.realpathSync(pkgRoot); } catch { /* keep as is */ }
  const p = real.replace(/\\/g, "/");
  const base = { pkgRoot: real, canRun: false };
  if (/\/_npx\//.test(p)) return { ...base, method: "npx", command: UPDATE_CMD };
  if (/\/(\.pnpm|pnpm)\//.test(p) || /\/pnpm-global\//.test(p)) return { ...base, method: "pnpm", command: `pnpm add -g ${PACKAGE}@latest` };
  if (/\/\.bun\/install\/global\//.test(p)) return { ...base, method: "bun", command: `bun add -g ${PACKAGE}@latest` };
  if (/\/yarn\/global\//.test(p) || /\/\.yarn\//.test(p)) return { ...base, method: "yarn", command: `yarn global add ${PACKAGE}@latest` };
  if (fs.existsSync(path.join(real, ".git"))) return { ...base, method: "source", command: "git pull && npm install && npm run build" };
  const m = platform === "win32"
    ? /^(.*)\/node_modules\/@ownmem\/cli$/.exec(p)
    : /^(.*)\/lib\/node_modules\/@ownmem\/cli$/.exec(p);
  if (m) {
    // A GitHub tarball install unpacks the whole repo (src/, tsconfig.json); the npm package has only bin/ and dist/.
    const tarball = fs.existsSync(path.join(real, "tsconfig.json")) || fs.existsSync(path.join(real, "src"));
    const prefix = platform === "win32" ? m[1].replace(/\//g, "\\") : m[1];
    return { ...base, method: tarball ? "tarball" : "npm", prefix, command: UPDATE_CMD, canRun: true };
  }
  return { ...base, method: "unknown", command: UPDATE_CMD };
}

/** Can this user write where npm puts global packages (and their bin links)? */
export function prefixWritable(prefix: string, platform: NodeJS.Platform = process.platform): boolean {
  const dirs = platform === "win32" ? [prefix, path.join(prefix, "node_modules")] : [path.join(prefix, "lib", "node_modules"), path.join(prefix, "bin")];
  return dirs.every((d) => {
    try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; }
  });
}

/** Text for an install that `ownmem update` can't (or shouldn't) update itself. */
export function manualInstructions(info: InstallInfo, target: string): string[] {
  switch (info.method) {
    case "npx":
      return [`You're running ownmem through npx, so there is nothing installed to update: npx ${PACKAGE}@latest always runs ${target === "latest" ? "the latest version" : target}.`,
        `To install it for good: ${UPDATE_CMD}`];
    case "source":
      return [`This ownmem runs from a source checkout (${info.pkgRoot}). Update it with: ${info.command}`];
    case "pnpm": case "yarn": case "bun":
      return [`ownmem was installed with ${info.method}. Update it with: ${info.command}`];
    default:
      return [`Couldn't tell how ownmem was installed (${info.pkgRoot}). Update it with: ${UPDATE_CMD}`];
  }
}

export function noPermissionInstructions(prefix: string): string[] {
  return [
    `Your npm global folder (${prefix}) isn't writable by you, so ownmem won't run npm for you.`,
    "Options:",
    `  - install a user-owned Node with a version manager (nvm, fnm, Volta), then: ${UPDATE_CMD}`,
    `  - or give npm a folder you own: npm config set prefix ~/.npm-global  (add ~/.npm-global/bin to PATH), then: ${UPDATE_CMD}`,
    `  - or, if you installed it with sudo before: sudo ${UPDATE_CMD}`,
  ];
}

/** npm that belongs to the running Node (nvm keeps one per version), else whatever is on PATH. */
function npmCommand(platform = process.platform): { cmd: string; shell: boolean } {
  if (platform === "win32") return { cmd: process.execPath, shell: false };
  const sibling = path.join(path.dirname(process.execPath), "npm");
  return { cmd: fs.existsSync(sibling) ? sibling : "npm", shell: false };
}

export function installedVersion(pkgRoot: string): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as { version?: unknown }).version;
    return isVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * `ownmem update [--check]`. Runs exactly one thing: `npm install -g @ownmem/cli@<version> --prefix <its prefix>`.
 * Returns the exit code; `log` gets stdout lines.
 */
export async function runUpdate(opts: { check?: boolean; log?: (s: string) => void; fetchImpl?: typeof fetch; info?: InstallInfo; run?: (cmd: string, args: string[], shell: boolean) => number } = {}): Promise<number> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const latest = await fetchLatest(10_000, opts.fetchImpl);
  if (latest) writeCache({ checkedAt: Date.now(), latest });
  if (latest && !isNewer(latest)) {
    log(`ownmem ${VERSION} is up to date (latest on npm: ${latest}).`);
    return 0;
  }
  if (opts.check) {
    log(latest ? `ownmem ${latest} is available (you have ${VERSION}). Run: ownmem update` : `Couldn't reach registry.npmjs.org to check. You have ${VERSION}.`);
    return latest ? 0 : 1;
  }
  const target = latest ?? "latest";
  if (!latest) log(`Couldn't reach registry.npmjs.org to check the latest version; asking npm to install ${PACKAGE}@latest.`);
  const info = opts.info ?? detectInstall();
  if (!info.canRun || !info.prefix) {
    for (const l of manualInstructions(info, target)) log(l);
    return 1;
  }
  if (!prefixWritable(info.prefix)) {
    for (const l of noPermissionInstructions(info.prefix)) log(l);
    return 1;
  }
  if (info.method === "tarball") log("This copy was installed from a GitHub tarball; switching to the npm package (same code, signed releases on npm).");
  const npm = npmCommand();
  const args = ["install", "--global", `${PACKAGE}@${target}`, "--prefix", info.prefix];
  // Run the npm JS entry directly so spaces and shell characters in the prefix remain literal.
  if (process.platform === "win32") {
    const entry = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    if (!fs.existsSync(entry) && !opts.run) {
      log("Cannot locate npm beside Node. Run manually: " + UPDATE_CMD);
      return 1;
    }
    args.unshift(entry);
  }
  log(`Updating ownmem ${VERSION} → ${target}: npm ${args.join(" ")}`);
  const code = opts.run
    ? opts.run(npm.cmd, args, npm.shell)
    : spawnSync(npm.cmd, args, { stdio: "inherit", shell: npm.shell }).status ?? 1;
  if (code !== 0) {
    log(`npm exited with code ${code}. Nothing else was changed. Retry, or run it yourself: ${UPDATE_CMD}`);
    return code || 1;
  }
  clearCache();
  const now = installedVersion(info.pkgRoot);
  log(now && now !== VERSION ? `✅ ownmem updated: ${VERSION} → ${now}` : `✅ npm finished (installed version: ${now ?? "unknown"}).`);
  log("The hooks run this same installation, so Claude Code and Codex use the new version from their next session.");
  log("If you re-run `ownmem install codex` (or ownmem now lives elsewhere, e.g. another Node version), Codex asks you to");
  log("trust the changed hooks again: open Codex, type /hooks and trust them. `ownmem status` shows whether they are trusted.");
  return 0;
}
