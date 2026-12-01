#!/usr/bin/env node
/**
 * End-to-end compatibility test against a LOCAL ownmem-app dev server (never production):
 *   web writes → CLI pulls (decrypts) it; CLI writes → web shows it; a new web device sees the CLI file
 *   and the chats the CLI carried; a web-vs-CLI edit of the same file keeps both (conflict copy);
 *   two CLI machines editing the same file → 409 → merge → conflict copy; hooks output.
 *
 *   OWNMEM_APP_DIR=../ownmem-app  BASE=http://localhost:3101  node test/e2e/web-compat.mjs
 * Needs: the app dev server running with OWNMEM_TEST_MOCK_MODEL=1 (scripted test model), and
 * Playwright + Chrome from the app's own devDependencies. The throwaway account is deleted at the end.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const BASE = process.env.BASE ?? "http://localhost:3101";
if (!/^http:\/\/(localhost|127\.0\.0\.1)/.test(BASE)) throw new Error("e2e runs against a local dev server only");
const APP = path.resolve(process.env.OWNMEM_APP_DIR ?? "../ownmem-app");
const { chromium } = createRequire(path.join(APP, "package.json"))("@playwright/test");
const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../bin/ownmem.js");
const PASS = "correct horse battery staple 42";
const EMAIL = `cli-e2e-${Date.now()}@example.com`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-e2e-"));

function cli(machine, args, input) {
  const env = {
    ...process.env, NO_PROXY: "*", OWNMEM_SECRET_STORE: "file", OWNMEM_HOST: machine,
    OWNMEM_CONFIG_DIR: path.join(work, machine, "config"), OWNMEM_DIR: path.join(work, machine, "ownmem"), HOME: path.join(work, machine, "home"),
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  return execFileSync(process.execPath, [CLI, ...args], { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}
const mem = (machine, rel) => path.join(work, machine, "ownmem", "memories", rel);
const read = (f) => fs.readFileSync(f, "utf8");
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const findFile = (dir, re) => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : re.test(p) && out.push(p); } };
  walk(dir);
  return out;
};
const step = (s) => console.log(`\n▶ ${s}`);

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
const ctxA = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 }, locale: "en-US" });
const a = await ctxA.newPage();

async function signup(page) {
  await page.goto("/chat/signup");
  // The default may be the email-code form; this test uses a passphrase account.
  await page.getByTestId("use-passphrase").or(page.getByTestId("pass1")).first().waitFor();
  if (await page.getByTestId("use-passphrase").isVisible()) await page.getByTestId("use-passphrase").click();
  await page.getByTestId("email").fill(EMAIL);
  await page.getByTestId("pass1").fill(PASS);
  await page.getByTestId("pass2").fill(PASS);
  if (await page.getByTestId("consent").count()) await page.getByTestId("consent").check(); // older sign-up form
  await page.getByTestId("create-next").click();
  const words = await page.getByTestId("recovery-phrase").locator("li").allTextContents();
  const checks = page.locator("[data-testid^=phrase-check-]");
  for (let i = 0; i < 3; i++) {
    const idx = Number((await checks.nth(i).getAttribute("data-testid")).split("-").pop());
    await checks.nth(i).fill(words[idx]);
  }
  await page.getByTestId("create-finish").click();
  await page.getByTestId("composer").waitFor({ timeout: 60_000 });
}
async function remember(page, fact) {
  await page.getByTestId("history").getByTestId("new-chat").click();
  await page.getByTestId("composer").fill(`remember ${fact}`);
  await page.getByTestId("send").click();
  await page.locator(".msg.assistant .text").last().filter({ hasText: "Got it" }).waitFor({ timeout: 30_000 });
}
async function sync(page) {
  await page.getByTestId("sync-btn").click();
  await page.locator(".banner.info").filter({ hasText: "Synced" }).last().waitFor({ timeout: 30_000 });
}
async function openFile(page, suffix) {
  const item = page.getByTestId("file-tree").locator(`[data-path$="${suffix}"]`).first();
  await item.waitFor({ timeout: 15_000 });
  await item.click();
  return page.getByTestId("file-viewer").innerText();
}

let failed = false;
try {
  step(`web: sign up ${EMAIL} on ${BASE} and remember a fact (scripted test model), sync`);
  await signup(a);
  await remember(a, "I drink oolong tea every morning");
  await sync(a);

  step("cli (machine m1): login → download + decrypt; the web-written memory is on disk");
  const login = cli("m1", ["login", "--server", BASE, "--email", EMAIL, "--passphrase-stdin"], PASS + "\n");
  console.log(login.trim());
  const profiles = findFile(path.join(work, "m1", "ownmem", "memories"), /profile\.md$/);
  assert.equal(profiles.length, 1, "web profile.md pulled");
  assert.match(read(profiles[0]), /oolong tea/);
  const onDisk = findFile(path.join(work, "m1", "ownmem", "memories"), /\.md$/).length;
  const counts = login.match(/from cloud: (\d+) memory file\(s\) written to disk(?:; (\d+) chat record\(s\))?/);
  assert.ok(counts, "login reports memory files and chat records separately");
  assert.equal(Number(counts[1]), onDisk, "reported memory file count = files on disk");
  assert.ok(Number(counts[2] ?? 0) >= 1, "the web chat is counted as a chat record, not a memory file");
  assert.match(login, new RegExp(`now: ${onDisk} memory file\\(s\\) on disk`));
  console.log(`  ✓ counts: ${counts[1]} memory file(s) on disk, ${counts[2]} chat record(s) in the vault`);
  const webProfileRel = path.relative(path.join(work, "m1", "ownmem", "memories"), profiles[0]);
  console.log(`  ✓ ${webProfileRel}: ${read(profiles[0]).split("\n").find((l) => /oolong/.test(l))}`);

  step("cli: install claude into a temp HOME (hooks + CLAUDE.md + agent folder), write a memory, sync");
  const inst = cli("m1", ["install", "claude", "--agent-id", "claude-m1-e2e1"]);
  console.log(inst.trim());
  const settings = JSON.parse(read(path.join(work, "m1", "home", ".claude", "settings.json")));
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /hook session-start --tool claude --agent claude-m1-e2e1/);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /hook stop/);
  assert.match(read(path.join(work, "m1", "home", ".claude", "CLAUDE.md")), /ownmem:begin/);
  assert.match(inst, /Next step:[\s\S]*new Claude Code session/);

  step("cli: install codex → next step tells the user to trust the hooks in /hooks; status shows NOT TRUSTED; modes kept");
  const codexHooks = path.join(work, "m1", "home", ".codex", "hooks.json");
  const codexOriginal = '{"hooks":{},"note":"compact, no trailing newline"}';
  write(codexHooks, codexOriginal);
  fs.chmodSync(codexHooks, 0o644);
  const instCodex = cli("m1", ["install", "codex", "--agent-id", "codex-m1-e2e1"]);
  console.log(instCodex.trim());
  assert.match(instCodex, /Type \/hooks, review the two ownmem hooks/);
  assert.equal(instCodex.split("\n").find((l) => l.trim()), "⚠️  Installed — waiting for you to trust the hooks in Codex (/hooks)");
  assert.equal(fs.statSync(codexHooks).mode & 0o777, 0o644);
  const status = cli("m1", ["status"]);
  console.log(status.trim());
  assert.match(status, /Key:\s+unlocked/);
  assert.match(status, /Claude Code\s+hooks in .*settings\.json \(agent claude-m1-e2e1\)/);
  assert.match(status, /trust: NOT TRUSTED \(SessionStart: untrusted, Stop: untrusted\)/);
  assert.match(cli("m1", ["install", "codex", "--help"]), /Usage: ownmem install/);
  assert.ok(Buffer.byteLength(cli("m1", ["context", "--max-bytes", "1000"])) <= 1000, "context cap holds (final newline included)");
  cli("m1", ["uninstall", "codex"]);
  assert.equal(read(codexHooks), codexOriginal, "untouched hooks.json restored byte for byte");
  assert.equal(fs.statSync(codexHooks).mode & 0o777, 0o644, "uninstall keeps 0644");
  assert.equal(fs.existsSync(codexHooks + ".ownmem-backup"), false, "backup removed");
  console.log("  ✓ codex install/status/uninstall");

  write(mem("m1", "devices/claude-m1-e2e1/notes.md"), "# Notes\n\n- 2026-11-30: CLI marker zebra-7781 (written by the ownmem CLI)\n");
  console.log(cli("m1", ["sync"]).trim());

  step("web: sync → the CLI file appears in the memory tree with the same content");
  await sync(a);
  const shown = await openFile(a, "/devices/claude-m1-e2e1/notes.md");
  assert.match(shown, /zebra-7781/);
  console.log("  ✓ web shows /memories/devices/claude-m1-e2e1/notes.md");

  step("new web device (fresh browser profile): log in → sees CLI file and the chats survived the CLI upload");
  const ctxB = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 }, locale: "en-US" });
  const b = await ctxB.newPage();
  await b.goto("/chat/login");
  await b.getByTestId("use-passphrase").or(b.getByTestId("signin-pass")).first().waitFor();
  if (await b.getByTestId("use-passphrase").isVisible()) await b.getByTestId("use-passphrase").click();
  await b.getByTestId("signin-email").fill(EMAIL);
  await b.getByTestId("signin-pass").fill(PASS);
  await b.getByTestId("signin-submit").click();
  await b.getByTestId("composer").waitFor({ timeout: 60_000 });
  assert.match(await openFile(b, "/devices/claude-m1-e2e1/notes.md"), /zebra-7781/);
  const chats = await b.getByTestId("history").locator("[data-chat-id], li").count();
  assert.ok(chats >= 1, "chat history present on the new device");
  console.log(`  ✓ new device: CLI file present, ${chats} chat item(s) in history`);
  await ctxB.close();

  step("conflict web vs CLI: both edit the web profile.md; web syncs first; CLI keeps both");
  write(profiles[0], read(profiles[0]) + "- edited from the CLI: likes hiking\n");
  await remember(a, "I live in Lisbon");
  await sync(a);
  const out = cli("m1", ["sync"]);
  console.log(out.trim());
  assert.match(out, /CONFLICT .*profile\.md/);
  assert.match(read(profiles[0]), /Lisbon/, "remote (web) version stays at the path");
  const copies = findFile(path.dirname(profiles[0]), /profile\.conflict-.*\.md$/);
  assert.equal(copies.length, 1);
  assert.match(read(copies[0]), /hiking/, "CLI version kept as conflict copy");
  await sync(a);
  await a.getByTestId("file-tree").locator(`[data-path*="profile.conflict-"]`).first().waitFor({ timeout: 15_000 });
  console.log(`  ✓ ${path.basename(copies[0])} kept and visible in the web app`);

  step("two CLI machines edit the same file: m2 uploads first, m1 gets 409 → merge → conflict copy");
  cli("m2", ["login", "--server", BASE, "--email", EMAIL, "--passphrase-stdin"], PASS + "\n");
  const shared = "shared/resident.md";
  write(mem("m2", shared), read(mem("m2", shared)) + "- Language: from m2\n");
  write(mem("m1", shared), read(mem("m1", shared)) + "- Language: from m1\n");
  cli("m2", ["sync", "--quiet"]);
  const o1 = cli("m1", ["sync"]);
  assert.match(o1, /CONFLICT \/memories\/shared\/resident\.md/);
  assert.match(read(mem("m1", shared)), /from m2/);
  assert.match(read(findFile(path.dirname(mem("m1", shared)), /resident\.conflict-.*\.md$/)[0]), /from m1/);
  console.log("  ✓ m1: remote kept at the path, local edit kept as resident.conflict-*.md");
  cli("m2", ["pull", "--quiet"]);
  assert.ok(findFile(path.dirname(mem("m2", shared)), /resident\.conflict-.*\.md$/).length === 1, "m2 receives the conflict copy");

  step("delete propagates: m1 deletes its notes file → m2 pulls → gone");
  fs.rmSync(mem("m1", "devices/claude-m1-e2e1/notes.md"));
  cli("m1", ["sync", "--quiet"]);
  cli("m2", ["pull", "--quiet"]);
  assert.equal(fs.existsSync(mem("m2", "devices/claude-m1-e2e1/notes.md")), false);
  console.log("  ✓ deletion synced");

  step("hooks: session-start prints Claude/Codex hookSpecificOutput JSON with the resident bundle; stop is silent");
  const hookOut = cli("m1", ["hook", "session-start", "--tool", "claude", "--agent", "claude-m1-e2e1"]);
  const parsed = JSON.parse(hookOut);
  assert.equal(parsed.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(parsed.hookSpecificOutput.additionalContext, /Shared resident memory/);
  assert.match(parsed.hookSpecificOutput.additionalContext, /devices\/claude-m1-e2e1/);
  assert.equal(cli("m1", ["hook", "stop", "--agent", "claude-m1-e2e1"]), "");
  console.log(`  ✓ additionalContext ${Buffer.byteLength(parsed.hookSpecificOutput.additionalContext)} bytes`);

  step("ciphertext only: the locally cached base is an OMV1 blob, no plaintext marker inside");
  const baseBin = fs.readFileSync(path.join(work, "m1", "config", "base.bin"));
  assert.equal(baseBin.subarray(0, 4).toString(), "OMV1");
  assert.equal(baseBin.includes(Buffer.from("Lisbon")), false);
  console.log(`  ✓ base.bin ${baseBin.length} bytes (multiple of 65536: ${baseBin.length % 65536 === 0})`);

  step("lock → told to run `ownmem unlock` (passphrase account); sync while locked says the same; unlock restores");
  assert.match(cli("m1", ["lock"]), /To unlock: ownmem unlock/);
  let lockedErr = "";
  try { cli("m1", ["sync"]); } catch (e) { lockedErr = String(e.stderr); }
  assert.match(lockedErr, /locked on this machine.*Run: ownmem unlock/);
  cli("m1", ["unlock", "--passphrase-stdin"], PASS + "\n");
  assert.match(cli("m1", ["sync"]), /sync: vault version/);
  console.log("  ✓ lock/unlock guidance");

  step("uninstall restores the temp HOME config");
  cli("m1", ["uninstall", "claude"]);
  // ownmem created settings.json + CLAUDE.md in this temp HOME and nobody edited them: uninstall deletes them again
  assert.equal(fs.existsSync(path.join(work, "m1", "home", ".claude", "settings.json")), false, "settings.json created by ownmem removed");
  assert.equal(fs.existsSync(path.join(work, "m1", "home", ".claude", "CLAUDE.md")), false, "CLAUDE.md created by ownmem removed");
  console.log("\nALL E2E CHECKS PASSED");
} catch (e) {
  failed = true;
  console.error("\nE2E FAILED:", e);
  await a.screenshot({ path: path.join(work, "failure.png") }).catch(() => {});
  console.error(`artifacts: ${work}`);
} finally {
  try {
    await a.getByTestId("settings-btn").click();
    await a.getByTestId("settings-delete-account").click();
    await a.getByTestId("delete-account-email").fill(EMAIL);
    await a.getByTestId("delete-account-confirm").click();
    await a.waitForURL(/\/chat\/signup$/, { timeout: 20_000 });
    console.log(`cleanup: deleted throwaway account ${EMAIL}`);
  } catch (e) {
    console.error(`cleanup: could not delete ${EMAIL} via the UI: ${e.message}`);
  }
  await browser.close();
}
process.exit(failed ? 1 : 0);
