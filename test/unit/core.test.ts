import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveFromPassphrase, encryptBlob, decryptBlob, generateDek, dekKey, wrapDek, unwrapDek, toB64, randomBytes, PAD_BUCKET } from "../../src/core/crypto";
import { packSnapshot, unpackSnapshot } from "../../src/core/pack";
import { merge3, snapshotHashes } from "../../src/core/merge3";
import { localSnapshot, scanDisk, writeSnapshot } from "../../src/localfs";
import { buildContext, describe as describeFile } from "../../src/context";
import { addOwnmemHooks, stripOwnmemHooks, upsertBlock, removeBlock, instructionsBlock, hookCommands, isOwnmemHook } from "../../src/install";
import { applySetCookies } from "../../src/api";

const FAST = { alg: "argon2id" as const, m: 1024, t: 1, p: 1 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-cli-"));
const put = (root: string, rel: string, content: string) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
};

describe("crypto + pack (web-client format)", () => {
  it("authKey is deterministic hex and the DEK round-trips through the passphrase KEK", async () => {
    const salt = toB64(randomBytes(16));
    const a = await deriveFromPassphrase("correct horse battery staple", salt, FAST);
    const b = await deriveFromPassphrase("correct horse battery staple", salt, FAST);
    expect(a.authKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.authKey).toBe(b.authKey);
    const dek = generateDek();
    expect(await unwrapDek(b.kek, await wrapDek(a.kek, dek))).toEqual(dek);
  });

  it("vault proof matches the web client (fixed vector, HKDF 'ownmem/vault-proof/v1')", async () => {
    const { deriveVaultProof } = await import("../../src/core/crypto");
    expect(await deriveVaultProof(new Uint8Array(32).fill(7))).toBe("cee48f5af3ee194c1d44d5fc02bc02f609846150ef993a1853387a322ffc9762");
  });

  it("device-link code + seal/open match the web client (fixed vector)", async () => {
    const dl = await import("../../src/core/device-link");
    expect(await dl.linkCode("BD" + "A".repeat(85) + "=")).toBe("427966");
    const kp = await dl.newLinkKeyPair();
    const dek = new Uint8Array(32).fill(9);
    const s = await dl.sealDekForDevice(kp.publicKeyB64, dek, "req-aaaaaaaaaaaaaaaa");
    expect([...(await dl.openDekFromApprover(kp, s.approverPub, s.ciphertext, "req-aaaaaaaaaaaaaaaa"))]).toEqual([...dek]);
  });

  it("blob is OMV1, padded to 64 KiB, and decrypts to the packed snapshot", async () => {
    const key = await dekKey(generateDek());
    const snap = { files: { "/memories/shared/resident.md": { content: "# hi\n中文", mtime: 5 }, "/chats/a.json": { content: "{}", mtime: 6 } }, tombstones: { "/memories/x.md": 7 } };
    const blob = await encryptBlob(key, packSnapshot(snap));
    expect(new TextDecoder().decode(blob.subarray(0, 4))).toBe("OMV1");
    expect(blob.length % PAD_BUCKET).toBe(0);
    expect(unpackSnapshot(await decryptBlob(key, blob))).toEqual(snap);
  });
});

describe("local folder ⇄ snapshot", () => {
  it("unchanged files keep base mtimes; edits, new files and deletions are detected; chats are carried", () => {
    const root = tmp();
    const base = {
      files: {
        "/memories/shared/resident.md": { content: "r", mtime: 10 },
        "/memories/devices/a/x.md": { content: "x", mtime: 11 },
        "/memories/devices/a/gone.md": { content: "g", mtime: 12 },
        "/chats/c1.json": { content: "{}", mtime: 13 },
      },
      tombstones: {},
    };
    put(root, "memories/shared/resident.md", "r");
    put(root, "memories/devices/a/x.md", "x2");
    put(root, "memories/devices/a/new.md", "n");
    put(root, "memories/.DS_Store", "junk");
    put(root, "memories/devices/a/pic.png", "bin");
    const scan = scanDisk(root);
    expect(scan.skipped.join()).toContain("pic.png");
    const local = localSnapshot(base, scan, 1000);
    expect(local.files["/memories/shared/resident.md"]).toEqual({ content: "r", mtime: 10 });
    expect(local.files["/memories/devices/a/x.md"].content).toBe("x2");
    expect(local.files["/memories/devices/a/new.md"].content).toBe("n");
    expect(local.files["/chats/c1.json"]).toEqual({ content: "{}", mtime: 13 });
    expect(local.tombstones["/memories/devices/a/gone.md"]).toBe(1000);
    expect(snapshotHashes(local)).not.toEqual(snapshotHashes(base));
  });

  it("3-way merge: remote-only change is applied to disk, both-changed keeps a conflict copy, nothing lost", () => {
    const root = tmp();
    const base = { files: { "/memories/a.md": { content: "a", mtime: 1 }, "/memories/b.md": { content: "b", mtime: 1 } }, tombstones: {} };
    put(root, "memories/a.md", "a");        // unchanged locally
    put(root, "memories/b.md", "b-local");  // changed locally
    const remote = { files: { "/memories/a.md": { content: "a-remote", mtime: 2 }, "/memories/b.md": { content: "b-remote", mtime: 2 } }, tombstones: {} };
    const scan = scanDisk(root);
    const r = merge3(localSnapshot(base, scan), remote, snapshotHashes(base), "cli-test-0000", Date.UTC(2026, 10, 30, 12, 0));
    expect(r.conflicts).toEqual([{ path: "/memories/b.md", copyPath: "/memories/b.conflict-cli-test-0000-20261130-1200.md" }]);
    const w = writeSnapshot(root, r.merged, scan, (p) => p + ".x");
    expect(fs.readFileSync(path.join(root, "memories/a.md"), "utf8")).toBe("a-remote");
    expect(fs.readFileSync(path.join(root, "memories/b.md"), "utf8")).toBe("b-remote");
    expect(fs.readFileSync(path.join(root, "memories/b.conflict-cli-test-0000-20261130-1200.md"), "utf8")).toBe("b-local");
    expect(w.deferred).toEqual([]);
  });

  it("a file edited on disk during sync is not overwritten: the merged version goes to a conflict copy", () => {
    const root = tmp();
    put(root, "memories/a.md", "v1");
    const scan = scanDisk(root);
    put(root, "memories/a.md", "v1-edited-meanwhile");
    const w = writeSnapshot(root, { files: { "/memories/a.md": { content: "remote", mtime: 3 } }, tombstones: {} }, scan, () => "/memories/a.conflict-x.md");
    expect(fs.readFileSync(path.join(root, "memories/a.md"), "utf8")).toBe("v1-edited-meanwhile");
    expect(fs.readFileSync(path.join(root, "memories/a.conflict-x.md"), "utf8")).toBe("remote");
    expect(w.deferred).toHaveLength(1);
  });

  it("remote deletions remove the file and prune empty folders", () => {
    const root = tmp();
    put(root, "memories/devices/z/only.md", "o");
    const scan = scanDisk(root);
    writeSnapshot(root, { files: {}, tombstones: { "/memories/devices/z/only.md": 5 } }, scan, (p) => p);
    expect(fs.existsSync(path.join(root, "memories/devices/z"))).toBe(false);
    expect(fs.existsSync(path.join(root, "memories"))).toBe(true);
  });
});

describe("context bundle", () => {
  it("rules first, then shared and agent resident, then an index; respects the byte cap", () => {
    const root = tmp();
    put(root, "memories/shared/queen/rules.md", "# Rules\n- lead with the conclusion");
    put(root, "memories/shared/resident.md", "# Resident\n- Name: Test");
    put(root, "memories/devices/claude-h-ab12/resident.md", "# Agent resident\n- uses pnpm");
    put(root, "memories/shared/topics/stack.md", "---\ndescription: Tech stack choices; read before changing deps\n---\nbody");
    for (let i = 0; i < 300; i++) put(root, `memories/devices/other/n${i}.md`, `# note ${i}`);
    const ctx = buildContext({ root, agent: "claude-h-ab12", maxBytes: 4000 });
    expect(ctx.indexOf("Owner rules")).toBeLessThan(ctx.indexOf("Shared resident"));
    expect(ctx.indexOf("Shared resident")).toBeLessThan(ctx.indexOf("Your resident"));
    expect(ctx).toContain("shared/topics/stack.md");
    expect(ctx).toContain("Tech stack choices");
    expect(ctx).toMatch(/more file\(s\)/);
    expect(Buffer.byteLength(ctx)).toBeLessThanOrEqual(4000);
    expect(ctx).toContain("devices/claude-h-ab12/");
  });
  it("describe() prefers front matter, then the first heading", () => {
    expect(describeFile("---\ndescription: when to read\n---\n# T")).toBe("when to read");
    expect(describeFile("\n# Title here\ntext")).toBe("Title here");
  });
});

describe("install helpers", () => {
  const cmds = hookCommands("/usr/bin/node /opt/ownmem/bin/ownmem.js", "claude", "claude-h-ab12");
  it("adds SessionStart + Stop, keeps foreign hooks, and is idempotent", () => {
    const existing = { model: "x", hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "bash nest.sh stop" }] }] } };
    const once = addOwnmemHooks(existing, cmds, "claude");
    const twice = addOwnmemHooks(once, cmds, "claude");
    expect(twice).toEqual(once);
    expect(once.model).toBe("x");
    expect(once.hooks!.Stop).toHaveLength(2);
    expect(once.hooks!.SessionStart[0].hooks[0].command).toContain("hook session-start --tool claude --agent claude-h-ab12");
    const stripped = stripOwnmemHooks(once);
    expect(stripped.hooks).toEqual(existing.hooks);
    expect(isOwnmemHook("bash /x/agent-nest.sh stop")).toBe(false);
  });
  it("instruction block is upserted once and removed cleanly", () => {
    const orig = "# My rules\n\nkeep this\n";
    const block = instructionsBlock("/home/u/ownmem", "codex-h-ab12");
    const a = upsertBlock(orig, block);
    expect(upsertBlock(a, block)).toBe(a);
    expect(a).toContain("/home/u/ownmem/memories/devices/codex-h-ab12/");
    expect(removeBlock(a)).toBe(orig);
  });
});

describe("cookie jar", () => {
  it("stores, replaces and expires cookies", () => {
    let jar = applySetCookies({}, ["better-auth.session_token=abc.sig; Path=/; HttpOnly", "other=1"]);
    expect(jar).toEqual({ "better-auth.session_token": "abc.sig", other: "1" });
    jar = applySetCookies(jar, ["other=; Max-Age=0"]);
    expect(jar).toEqual({ "better-auth.session_token": "abc.sig" });
  });
});
