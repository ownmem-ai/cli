#!/usr/bin/env node
/**
 * End-to-end (LOCAL ownmem-app dev server only): `ownmem login` without a passphrase. The CLI prints an approval
 * URL (key fingerprint in its #fragment) + 6-digit fallback code; a browser where the vault is open verifies the
 * fingerprint and approves (device link v2: ECDH P-256 + ML-KEM-768); the CLI receives the sealed vault key + a
 * session, decrypts the vault, and can sync (uploads carry the vault proof).
 *
 *   OWNMEM_APP_DIR=../ownmem-app  BASE=http://localhost:3101  node test/e2e/device-link.mjs
 */
import { spawn, execFileSync } from "node:child_process";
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
const EMAIL = `cli-link-${Date.now()}@example.com`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-link-"));
const env = { ...process.env, NO_PROXY: "*", OWNMEM_SECRET_STORE: "file", OWNMEM_HOST: "linkbox", OWNMEM_CONFIG_DIR: path.join(work, "config"), OWNMEM_DIR: path.join(work, "ownmem"), HOME: path.join(work, "home") };
fs.mkdirSync(env.HOME, { recursive: true });
const step = (s) => console.log(`\n▶ ${s}`);

const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 }, locale: "en-US" });
const page = await ctx.newPage();
let failed = false;
try {
  step(`web: sign up ${EMAIL} and remember a fact, sync`);
  await page.goto("/chat/signup");
  await page.getByTestId("use-passphrase").or(page.getByTestId("pass1")).first().waitFor();
  if (await page.getByTestId("use-passphrase").isVisible()) await page.getByTestId("use-passphrase").click();
  await page.getByTestId("pass2").waitFor();
  await page.getByTestId("email").fill(EMAIL);
  await page.getByTestId("pass1").fill(PASS);
  await page.getByTestId("pass2").fill(PASS);
  await page.getByTestId("create-next").click();
  const words = await page.getByTestId("recovery-phrase").locator("li").allTextContents();
  const checks = page.locator("[data-testid^=phrase-check-]");
  for (let i = 0; i < 3; i++) {
    const idx = Number((await checks.nth(i).getAttribute("data-testid")).split("-").pop());
    await checks.nth(i).fill(words[idx]);
  }
  await page.getByTestId("create-finish").click();
  await page.getByTestId("composer").or(page.getByTestId("verify-later")).first().waitFor({ timeout: 60_000 });
  if (await page.getByTestId("verify-later").isVisible()) await page.getByTestId("verify-later").click();
  await page.getByTestId("composer").fill("remember I drink oolong tea every morning");
  await page.getByTestId("send").click();
  await page.locator(".msg.assistant .text").last().filter({ hasText: "Got it" }).waitFor({ timeout: 30_000 });
  await page.getByTestId("sync-btn").click();
  await page.locator(".banner.info").filter({ hasText: "Synced" }).last().waitFor({ timeout: 30_000 });

  step("cli: ownmem login (no passphrase) → prints URL + code, waits");
  const child = spawn(process.execPath, [CLI, "login", "--server", BASE, "--no-browser"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((res) => child.on("exit", res));
  for (let i = 0; i < 100 && !/Code: \d{6}/.test(out); i++) await new Promise((r) => setTimeout(r, 200));
  const url = out.match(/(http:\/\/\S+\/chat\/approve\?r=\S+)/)[1];
  const code = out.match(/Code: (\d{6})/)[1];
  assert.match(url, /#k=[A-Za-z0-9_-]{43}$/, "v2 link carries the key fingerprint in the #fragment");
  console.log(`  url ${url}  code ${code}`);

  step("web: typed URL (no fingerprint) needs the code and refuses a wrong one; the full link verifies and approves");
  const [bare, frag] = url.split("#");
  await page.goto(bare);
  await page.getByTestId("approve-warn").waitFor();
  assert.match(await page.getByTestId("approve-warn").innerText(), /ownmem login/);
  await page.getByTestId("approve-manual").waitFor();
  await page.getByTestId("approve-code").fill(code === "000000" ? "111111" : "000000");
  await page.getByTestId("approve-submit").click();
  await page.getByText("doesn't match").waitFor();
  await page.goto(`${bare}#${frag}`);
  await page.reload();
  await page.getByTestId("approve-fp-ok").waitFor();
  assert.match(await page.getByTestId("approve-fp-ok").innerText(), new RegExp(code));
  await page.getByTestId("approve-submit").click();
  await page.getByTestId("approve-done").waitFor({ timeout: 30_000 });
  const code0 = await exited;
  console.log(out.split("\n").slice(-6).join("\n"));
  assert.equal(code0, 0, "ownmem login exited 0");

  step("cli: the web memory is on disk; status shows no passphrase needed; a CLI write syncs (vault proof)");
  const memDir = path.join(work, "ownmem", "memories");
  const files = execFileSync("find", [memDir, "-name", "profile.md"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(files[0], "utf8"), /oolong/);
  const st = JSON.parse(execFileSync(process.execPath, [CLI, "status", "--json"], { env, encoding: "utf8" }));
  assert.equal(st.email ?? st.account, EMAIL);
  fs.mkdirSync(path.join(memDir, "shared"), { recursive: true });
  fs.writeFileSync(path.join(memDir, "shared", "from-cli.md"), "# From the CLI\n\nmarker heron-4410\n");
  console.log(execFileSync(process.execPath, [CLI, "sync"], { env, encoding: "utf8" }).trim());
  await page.goto("/chat");
  await page.getByTestId("sync-btn").click();
  await page.locator(".banner.info").filter({ hasText: "Synced" }).last().waitFor({ timeout: 30_000 });
  await page.getByTestId("file-tree").locator('[data-path$="/from-cli.md"]').waitFor({ timeout: 15_000 });
  console.log("  ✓ web shows the CLI file");
  console.log("\nALL DEVICE-LINK CHECKS PASSED");
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  try {
    await page.goto("/chat");
    await page.getByTestId("settings-btn").click();
    await page.getByTestId("settings-delete-account").click();
    await page.getByTestId("delete-account-email").fill(EMAIL);
    await page.getByTestId("delete-account-confirm").click();
    await page.waitForURL(/\/chat\/signup$/, { timeout: 30_000 });
    console.log(`cleanup: deleted ${EMAIL}`);
  } catch (e) { console.error("cleanup failed", e.message); }
  await browser.close();
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
