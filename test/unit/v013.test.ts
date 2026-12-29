/**
 * 0.1.3: post-quantum device link (hybrid ECDH P-256 + ML-KEM-768, fingerprint in the URL #fragment), polling that
 * survives rate limits, pid-aware sync lock, symlink-safe and format-preserving install, partial-failure restore.
 * Child-process tests use the built dist (npm test runs tsc first).
 */
import { pathToFileURL } from "node:url";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  newLinkKeyPairV2, sealDekForDeviceV2, sealDekForDevice, openDekFromApproverV2, linkFingerprint, linkCodeV2, linkCode,
  fingerprintFromHash,
} from "../../src/core/device-link";
import { encryptBlob, dekKey, generateDek, toB64 } from "../../src/core/crypto";
import { loginWithDeviceLink, waitForApproval, nextPollDelay, POLL_MS, MAX_POLL_MS } from "../../src/session";
import { HttpError } from "../../src/api";
import { withLock, lockOwnerDead } from "../../src/state";
import { hookCommands, installTool, uninstallTool, toolPaths, cliCommand, upsertBlock, removeBlock, addOwnmemHooksText, stripOwnmemHooksText, instructionsBlock } from "../../src/install";

process.env.OWNMEM_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-013-cfg-"));
process.env.OWNMEM_SECRET_STORE = "file";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-013-"));
const put = (f: string, content: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
const DIST = path.resolve(__dirname, "../../dist");

describe("device link v2 crypto (same code as ownmem-app/lib/device-link.ts)", () => {
  const id = "req-aaaaaaaaaaaaaaaa";
  it("KEM round-trip; wrong keys / id / KEM ciphertext fail", async () => {
    const dev = await newLinkKeyPairV2();
    const other = await newLinkKeyPairV2();
    const dek = generateDek();
    const s = await sealDekForDeviceV2(dev.publicKeyB64, dev.kemPublicKeyB64, dek, id);
    expect(Buffer.from(await openDekFromApproverV2(dev, s.approverPub, s.kemCt, s.ciphertext, id)).equals(Buffer.from(dek))).toBe(true);
    await expect(openDekFromApproverV2(other, s.approverPub, s.kemCt, s.ciphertext, id)).rejects.toThrow();
    await expect(openDekFromApproverV2(dev, s.approverPub, s.kemCt, s.ciphertext, "req-bbbbbbbbbbbbbbbb")).rejects.toThrow();
    const swapped = await sealDekForDeviceV2(dev.publicKeyB64, other.kemPublicKeyB64, dek, id); // relay swapped the KEM key
    await expect(openDekFromApproverV2(dev, swapped.approverPub, swapped.kemCt, swapped.ciphertext, id)).rejects.toThrow();
  });
  it("fixed vectors shared with ownmem-app (v1 code unchanged, v2 fingerprint + code)", async () => {
    expect(await linkCode("BD" + "A".repeat(85) + "=")).toBe("427966");
    const kem = Buffer.alloc(1184, 7).toString("base64");
    expect(await linkFingerprint("BD" + "A".repeat(85) + "=", kem)).toBe("6qkh6a0aPRGxovGJlXZPKkb4CMk9bBcz7L60zWQvp7I");
    expect(await linkCodeV2("BD" + "A".repeat(85) + "=", kem)).toBe("952809");
  });
  it("is byte-identical to the ownmem-app copy when that repo is next to this one", () => {
    const app = path.resolve(__dirname, "../../../ownmem-app/lib/device-link.ts");
    if (!fs.existsSync(app)) return;
    const cli = fs.readFileSync(path.resolve(__dirname, "../../src/core/device-link.ts"), "utf8").split("\n").slice(1).join("\n");
    // only compare when the sibling checkout already has v2 (it may lag behind on a dev machine)
    if (fs.readFileSync(app, "utf8").includes("ml_kem768")) expect(cli).toBe(fs.readFileSync(app, "utf8"));
  });
});

describe("waitForApproval: polling survives 429 / network errors until expiry", () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; }, slept: [] as number[] };
  };
  it("70 s of 429s (well past the old ~40 s abort) → keeps waiting with capped backoff → approved", async () => {
    const c = clock();
    const delays: number[] = [];
    const sleep = async (ms: number) => { delays.push(ms); await c.sleep(ms); };
    const poll = async () => {
      if (c.now() < 70_000) throw new HttpError(429, "Slow down.");
      return { status: "approved" as const, v: 2 };
    };
    const r = await waitForApproval(poll, 300_000, { now: c.now, sleep });
    expect(r.status).toBe("approved");
    expect(c.now()).toBeGreaterThanOrEqual(70_000);
    expect(Math.max(...delays)).toBe(MAX_POLL_MS);
    expect(delays[0]).toBe(POLL_MS);
    expect(delays[1]).toBe(POLL_MS * 2);
  });
  it("network errors and 5xx are retried; success resets the interval", async () => {
    const c = clock();
    const delays: number[] = [];
    const answers: (() => unknown)[] = [
      () => { throw new HttpError(0, "Network error"); }, () => { throw new HttpError(503, "busy"); },
      () => ({ status: "pending" }), () => ({ status: "denied" }),
    ];
    const r = await waitForApproval(async () => answers.shift()!() as never, 300_000, { now: c.now, sleep: async (ms) => { delays.push(ms); await c.sleep(ms); } });
    expect(r.status).toBe("denied");
    expect(delays).toEqual([POLL_MS, POLL_MS * 2, POLL_MS * 4, POLL_MS]);
  });
  it("gives up at expiry (+5 s) with 'expired'; non-transient errors are thrown", async () => {
    const c = clock();
    const r = await waitForApproval(async () => { throw new HttpError(429, "x"); }, 60_000, { now: c.now, sleep: c.sleep });
    expect(r.status).toBe("expired");
    expect(c.now()).toBeLessThanOrEqual(65_000 + MAX_POLL_MS);
    await expect(waitForApproval(async () => { throw new HttpError(404, "Not found."); }, 60_000, { now: clock().now, sleep: async () => {} })).rejects.toThrow("Not found.");
  });
  it("nextPollDelay doubles and caps", () => {
    expect(nextPollDelay(POLL_MS)).toBe(POLL_MS * 2);
    expect(nextPollDelay(MAX_POLL_MS)).toBe(MAX_POLL_MS);
  });
});

/** A fake ownmem server (fetch stub) for loginWithDeviceLink. */
function fakeServer(o: { echoV?: boolean; approve: (k: { id: string; pub: string; kemPub: string }) => Promise<Record<string, unknown>>; blobDek?: Uint8Array; rateLimitFirst?: number }) {
  const real = globalThis.fetch;
  let req: { id: string; pub: string; kemPub: string } | null = null;
  let polls = 0;
  const dek = o.blobDek;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (u.pathname === "/chat/api/devices/link" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      req = { id: "abcdefghijklmnopqrstuv", pub: body.pub, kemPub: body.kemPub };
      return j({ id: req.id, expiresAt: Date.now() + 300_000, ...(o.echoV === false ? {} : { v: body.v }) });
    }
    if (u.pathname.startsWith("/chat/api/devices/link/")) {
      polls++;
      if (polls <= (o.rateLimitFirst ?? 0)) return j({ error: { code: "rate_limited", message: "Slow down." } }, 429);
      if (polls === (o.rateLimitFirst ?? 0) + 1) return j({ status: "pending" });
      return j({ status: "approved", sessionCookie: "better-auth.session_token=tok.sig", ...(await o.approve(req!)) });
    }
    if (u.pathname === "/chat/api/auth/get-session") return j({ user: { email: "u@example.com" } });
    if (u.pathname === "/chat/api/vault") return j({ version: 1, sizeBytes: 10, quotaBytes: 100, wrappedDek: "", kdfSalt: "", kdfParams: { alg: "argon2id", m: 8, t: 1, p: 1 } });
    if (u.pathname === "/chat/api/vault/blob") return new Response(await encryptBlob(await dekKey(dek!), new Uint8Array([1, 2, 3])), { status: 200 });
    return j({ error: { code: "nf", message: "nf" } }, 404);
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = real; }, get req() { return req; }, get polls() { return polls; } };
}

describe("ownmem login (device link v2) against a fake server", () => {
  let cfg: string;
  beforeEach(() => { cfg = tmp(); process.env.OWNMEM_CONFIG_DIR = cfg; });
  const secretsSaved = () => fs.existsSync(path.join(cfg, "secrets.json")) || fs.existsSync(path.join(cfg, "state.json"));
  const login = (onUrl?: (u: string, code: string) => void) => loginWithDeviceLink({ server: "https://ownmem.test", root: path.join(cfg, "root"), label: "t", pollMs: 1, onPrompt: ({ url, code }) => onUrl?.(url, code) });

  it("URL #fragment = full fingerprint of BOTH keys; rate-limited polls are survived; DEK verified on the vault blob, then stored", async () => {
    const dek = generateDek();
    const srv = fakeServer({ blobDek: dek, rateLimitFirst: 3, approve: async (k) => sealDekForDeviceV2(k.pub, k.kemPub, dek, k.id) });
    let url = "";
    let code = "";
    try {
      const r = await login((u, c) => { url = u; code = c; });
      expect(r.email).toBe("u@example.com");
    } finally { srv.restore(); }
    const u = new URL(url);
    expect(u.pathname).toBe("/chat/approve");
    expect(fingerprintFromHash(u.hash)).toBe(await linkFingerprint(srv.req!.pub, srv.req!.kemPub));
    expect(code).toBe(await linkCodeV2(srv.req!.pub, srv.req!.kemPub));
    expect(srv.polls).toBe(5);
    const saved = JSON.parse(fs.readFileSync(path.join(cfg, "secrets.json"), "utf8"));
    expect(saved.dek).toBe(toB64(dek));
  });
  it("a downgraded (v1, ECDH-only) approval is refused; nothing saved", async () => {
    const dek = generateDek();
    const srv = fakeServer({ blobDek: dek, approve: async (k) => sealDekForDevice(k.pub, dek, k.id) });
    try { await expect(login()).rejects.toThrow(/outdated protocol/); } finally { srv.restore(); }
    expect(secretsSaved()).toBe(false);
  });
  it("a server that doesn't echo v: 2 is refused (no silent fallback to v1)", async () => {
    const srv = fakeServer({ echoV: false, approve: async () => ({}) });
    try { await expect(login()).rejects.toThrow(/doesn't support post-quantum/); } finally { srv.restore(); }
    expect(srv.polls).toBe(0);
  });
  it("keys swapped by the relay (sealed for another ML-KEM key) → can't decrypt; nothing saved", async () => {
    const dek = generateDek();
    const evil = await newLinkKeyPairV2();
    const srv = fakeServer({ blobDek: dek, approve: async (k) => sealDekForDeviceV2(k.pub, evil.kemPublicKeyB64, dek, k.id) });
    try { await expect(login()).rejects.toThrow(/couldn't be decrypted/); } finally { srv.restore(); }
    expect(secretsSaved()).toBe(false);
  });
  it("a key that doesn't open the vault is never stored", async () => {
    const srv = fakeServer({ blobDek: generateDek(), approve: async (k) => sealDekForDeviceV2(k.pub, k.kemPub, generateDek(), k.id) });
    try { await expect(login()).rejects.toThrow(/doesn't open this account's vault/); } finally { srv.restore(); }
    expect(secretsSaved()).toBe(false);
  });
});

describe("sync lock: pid owner, dead owner = stale, released on exit", () => {
  let cfg: string;
  beforeEach(() => { cfg = tmp(); process.env.OWNMEM_CONFIG_DIR = cfg; });
  const deadPid = () => { const r = spawnSync(process.execPath, ["-e", "0"]); return r.pid!; };

  it("a lock left by a dead process is taken over at once (not after 120 s)", async () => {
    const dir = path.join(cfg, "sync.lock");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner"), JSON.stringify({ pid: deadPid(), host: os.hostname(), at: Date.now() }));
    expect(lockOwnerDead(dir)).toBe(true);
    const t0 = Date.now();
    expect(await withLock(async () => "ran", { waitMs: 5000 })).toBe("ran");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(fs.existsSync(dir)).toBe(false);
  });
  it("a lock held by a live process is respected", async () => {
    const dir = path.join(cfg, "sync.lock");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner"), JSON.stringify({ pid: process.ppid, host: os.hostname(), at: Date.now() }));
    fs.utimesSync(dir, new Date(0), new Date(0)); // a long-running owner must keep the lock
    expect(lockOwnerDead(dir)).toBe(false);
    await expect(withLock(async () => "ran", { waitMs: 300 })).rejects.toThrow(/lock held/);
  });
  it("the lock records this process and is removed afterwards", async () => {
    const owner = await withLock(async () => JSON.parse(fs.readFileSync(path.join(cfg, "sync.lock", "owner"), "utf8")));
    expect(owner.pid).toBe(process.pid);
    expect(fs.existsSync(path.join(cfg, "sync.lock"))).toBe(false);
  });
  it("a process that exits mid-sync (hook timeout → process.exit) leaves no lock behind", () => {
    const script = `import { withLock } from ${JSON.stringify(pathToFileURL(path.join(DIST, "state.js")).href)};
      await withLock(async () => { setTimeout(() => process.exit(0), 10); await new Promise(() => {}); });`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, OWNMEM_CONFIG_DIR: cfg } });
    expect(fs.existsSync(path.join(cfg, "sync.lock"))).toBe(false);
  });
});

describe("install: symlinks, formatting, partial failure", () => {
  const CLI = '"/node" "/ownmem.js"';
  let home: string;
  beforeEach(() => { home = tmp(); process.env.OWNMEM_CONFIG_DIR = path.join(home, "cfg"); });
  afterEach(() => { try { fs.chmodSync(path.join(home, "ro"), 0o700); } catch { /* none */ } });

  afterEach(() => { vi.restoreAllMocks(); });
  function denyInstructionWrite(file: string) {
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
      if (dst === file) throw Object.assign(new Error("access denied"), {code:"EACCES"});
      return rename(src, dst);
    });
  }
  it("symlinked CLAUDE.md and settings.json stay symlinks; the targets get the changes and are restored exactly", (ctx) => {
    const p = toolPaths("claude", home);
    const dot = path.join(home, "dotfiles");
    put(path.join(dot, "settings.json"), '{\n  "theme": "dark"\n}\n');
    put(path.join(dot, "CLAUDE.md"), "# rules\n");
    fs.mkdirSync(path.dirname(p.hooks), { recursive: true });
    try { fs.symlinkSync(path.join(dot, "settings.json"), p.hooks); }
    catch (e) {
      if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return ctx.skip("File symlink privilege unavailable");
      throw e;
    }
    fs.symlinkSync("../dotfiles/CLAUDE.md", p.instructions); // relative link
    installTool("claude", { root: "/r", agent: "claude-h-ab12", cli: CLI, home });
    expect(fs.lstatSync(p.hooks).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(p.instructions).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(dot, "settings.json"), "utf8")).toContain("hook session-start");
    expect(fs.readFileSync(path.join(dot, "CLAUDE.md"), "utf8")).toContain("ownmem:begin");
    uninstallTool("claude", home);
    expect(fs.lstatSync(p.hooks).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(p.instructions).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(dot, "settings.json"), "utf8")).toBe('{\n  "theme": "dark"\n}\n');
    expect(fs.readFileSync(path.join(dot, "CLAUDE.md"), "utf8")).toBe("# rules\n");
  });

  it("partial failure (hooks written, CLAUDE.md write fails) still uninstalls to the exact originals", () => {
    const p = toolPaths("claude", home);
    const original = '{\n    "theme": "dark",\n    "hooks": {}\n}\n';
    put(p.hooks, original);
    const ro = path.join(home, "ro");
    put(path.join(ro, "CLAUDE.md"), "# mine\n");
    if (process.platform === "win32" || process.getuid?.() === 0) {
      fs.copyFileSync(path.join(ro, "CLAUDE.md"), p.instructions);
      denyInstructionWrite(p.instructions);
    } else fs.symlinkSync(path.join(ro, "CLAUDE.md"), p.instructions);
    fs.chmodSync(ro, 0o500); // the temp file for the atomic write can't be created there
    expect(() => installTool("claude", { root: "/r", agent: "claude-h-ab12", cli: CLI, home })).toThrow();
    expect(fs.readFileSync(p.hooks, "utf8")).toContain("hook session-start"); // first file did get written
    expect(fs.existsSync(path.join(home, "cfg", "installs.json"))).toBe(true); // ...and the manifest came first
    vi.restoreAllMocks();
    fs.chmodSync(ro, 0o700);
    uninstallTool("claude", home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe(original);
    expect(fs.readFileSync(p.instructions, "utf8")).toBe("# mine\n");
    // and a retry after fixing it, then uninstall, also round-trips exactly
    installTool("claude", { root: "/r", agent: "claude-h-ab12", cli: CLI, home });
    uninstallTool("claude", home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe(original);
    expect(fs.readFileSync(p.instructions, "utf8")).toBe("# mine\n");
  });

  it("partial failure after a retry: a re-install whose earlier attempt never wrote a file keeps the true original", () => {
    const p = toolPaths("codex", home);
    const ro = path.join(home, "ro");
    put(p.hooks, '{"theme":"x"}');
    put(path.join(ro, "AGENTS.md"), "# a\n");
    if (process.platform === "win32" || process.getuid?.() === 0) {
      fs.copyFileSync(path.join(ro, "AGENTS.md"), p.instructions);
      denyInstructionWrite(p.instructions);
    } else fs.symlinkSync(path.join(ro, "AGENTS.md"), p.instructions);
    fs.chmodSync(ro, 0o500);
    expect(() => installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: CLI, home })).toThrow();
    vi.restoreAllMocks();
    fs.chmodSync(ro, 0o700);
    installTool("codex", { root: "/r", agent: "codex-h-ab12", cli: CLI, home });
    uninstallTool("codex", home);
    expect(fs.readFileSync(p.hooks, "utf8")).toBe('{"theme":"x"}');
    expect(fs.readFileSync(p.instructions, "utf8")).toBe("# a\n");
  });

  const cmds = hookCommands(CLI, "claude", "a");
  it.each([
    ["4-space + CRLF", '{\r\n    "theme": "dark",\r\n    "hooks": {\r\n        "Stop": [\r\n            { "hooks": [ { "type": "command", "command": "x" } ] }\r\n        ]\r\n    }\r\n}\r\n'],
    ["tabs, no hooks key", '{\n\t"theme": "dark",\n\t"permissions": { "allow": ["Bash(ls)"] }\n}\n'],
    ["compact one-liner", '{"theme":"dark","hooks":{"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}}'],
    ["empty hooks object", '{\n  "hooks": {}\n}\n'],
    ["BOM + 2-space", '\uFEFF{\n  "a": 1\n}\n'],
  ])("JSON formatting is preserved (%s): only text is inserted, stripping gives the original back", (_n, text) => {
    const out = addOwnmemHooksText(text, cmds, "claude");
    const parsed = JSON.parse(out.replace(/^\uFEFF/, ""));
    expect(parsed.hooks.SessionStart.at(-1).hooks[0].command).toBe(cmds.sessionStart);
    expect(parsed.hooks.Stop.at(-1).hooks[0].command).toBe(cmds.stop);
    // (an originally empty "hooks": {} is dropped by the text strip; uninstall restores it from the manifest's bytes)
    if (_n !== "empty hooks object") expect(stripOwnmemHooksText(out)).toBe(text);
    else expect(out.startsWith('{\n  "hooks": {\n    "SessionStart": [\n      {\n')).toBe(true);
    if (text.includes("\r\n")) expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    if (text.includes("\t")) expect(out).toMatch(/\n\t\t"SessionStart"/);
    if (!text.includes("\n")) expect(out).not.toContain("\n");
    // idempotent
    expect(addOwnmemHooksText(out, cmds, "claude")).toBe(out);
  });

  it("install keeps the user's formatting in the real file (no reformatting to 2-space)", () => {
    const p = toolPaths("claude", home);
    const text = '{\n    "theme": "dark",\n    "hooks": {\n        "Stop": [\n            { "hooks": [ { "type": "command", "command": "x" } ] }\n        ]\n    }\n}\n';
    put(p.hooks, text);
    installTool("claude", { root: "/r", agent: "claude-h-ab12", cli: CLI, home });
    const out = fs.readFileSync(p.hooks, "utf8");
    expect(out.startsWith('{\n    "theme": "dark",\n    "hooks": {\n        "Stop": [\n            { "hooks": [ { "type": "command", "command": "x" } ] },')).toBe(true);
  });
});

describe("small install fixes", () => {
  it("hook command paths are always quoted; forward slashes on Windows", () => {
    expect(cliCommand("/usr/local/bin/node", "/opt/ownmem/bin/ownmem.js", "darwin")).toBe('"/usr/local/bin/node" "/opt/ownmem/bin/ownmem.js"');
    expect(cliCommand("C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\a b\\ownmem.js", "win32")).toBe('"C:/Program Files/nodejs/node.exe" "C:/Users/a b/ownmem.js"');
  });
  it("upsertBlock: '$&' / '$1' in paths are not expanded; re-insert replaces the block", () => {
    const b1 = instructionsBlock("/home/a$&b$1", "x");
    const t1 = upsertBlock("# mine\n", b1);
    expect(t1).toContain("/home/a$&b$1/memories");
    const t2 = upsertBlock(t1, instructionsBlock("/home/c$'d", "x"));
    expect(t2).toContain("/home/c$'d/memories");
    expect(t2).not.toContain("a$&b");
    expect(removeBlock(t2)).toBe("# mine\n");
  });
  it("CRLF files: the block is appended with CRLF and removed cleanly", () => {
    const text = "# mine\r\nline\r\n";
    const t = upsertBlock(text, instructionsBlock("/r", "x"));
    expect(t.replace(/\r\n/g, "")).not.toContain("\n");
    expect(upsertBlock(t, instructionsBlock("/r", "x"))).toBe(t);
    expect(removeBlock(t)).toBe(text);
  });
});
