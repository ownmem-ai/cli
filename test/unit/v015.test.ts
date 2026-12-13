/**
 * 0.1.5: a synced note is only deleted from the cloud when it is confirmed gone from disk. Oversized files,
 * unreadable folders/files and transient errors keep the previous synced copy; a mass-delete guard holds back
 * unusually large local deletions unless --allow-mass-delete. Temp mock folders only.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planLocal, localSnapshot, scanDisk, writeSnapshot, confirmAbsent, MASS_DELETE_MAX } from "../../src/localfs";
import { MAX_FILE_BYTES, type Snapshot } from "../../src/core/vfs";
import { formatResult, type SyncResult } from "../../src/sync";
import { VERSION } from "../../src/version";

const roots: string[] = [];
const tmp = () => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "ownmem-015-"));
  roots.push(r);
  return r;
};
const put = (root: string, rel: string, content: string) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};
const snap = (paths: Record<string, string>): Snapshot => ({
  files: Object.fromEntries(Object.entries(paths).map(([p, c], i) => [p, { content: c, mtime: 10 + i }])),
  tombstones: {},
});
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

afterEach(() => {
  for (const r of roots.splice(0)) {
    try {
      fs.chmodSync(path.join(r, "memories/locked"), 0o755);
    } catch { /* not created */ }
    fs.rmSync(r, { recursive: true, force: true });
  }
});

describe("0.1.5 safe deletion", () => {
  it("version is 0.1.5", () => expect(VERSION).toBe("0.1.5"));

  it("an oversized synced note is kept (not tombstoned) and its disk copy is left alone", () => {
    const root = tmp();
    const base = snap({ "/memories/big.md": "old small version", "/memories/a.md": "a" });
    put(root, "memories/a.md", "a");
    const big = "x".repeat(MAX_FILE_BYTES + 1);
    put(root, "memories/big.md", big);
    const scan = scanDisk(root);
    const plan = planLocal(base, scan, 1000);
    expect(plan.snapshot.tombstones["/memories/big.md"]).toBeUndefined();
    expect(plan.snapshot.files["/memories/big.md"]).toEqual(base.files["/memories/big.md"]);
    expect(plan.kept).toEqual([{ path: "/memories/big.md", reason: `over ${MAX_FILE_BYTES / 1024} KB` }]);
    expect(plan.deleted).toEqual([]);
    expect(scan.skipped.join()).toContain("previous synced version kept");
    // writing the merged snapshot must not overwrite the big file nor create a conflict copy
    const w = writeSnapshot(root, plan.snapshot, scan, (p) => p + ".conflict", new Set(plan.kept.map((k) => k.path)));
    expect(w.deferred).toEqual([]);
    expect(fs.readFileSync(path.join(root, "memories/big.md"), "utf8")).toBe(big);
    expect(fs.existsSync(path.join(root, "memories/big.md.conflict"))).toBe(false);
  });

  it.skipIf(isRoot || process.platform === "win32")("notes under a folder that can't be listed are kept, not deleted", () => {
    const root = tmp();
    const base = snap({ "/memories/locked/n1.md": "1", "/memories/locked/n2.md": "2", "/memories/ok.md": "ok" });
    put(root, "memories/ok.md", "ok");
    put(root, "memories/locked/n1.md", "1");
    put(root, "memories/locked/n2.md", "2");
    fs.chmodSync(path.join(root, "memories/locked"), 0o000);
    const scan = scanDisk(root);
    expect(scan.unreadableDirs).toEqual(["/memories/locked"]);
    const plan = planLocal(base, scan, 1000);
    expect(plan.snapshot.tombstones).toEqual({});
    expect(plan.kept.map((k) => k.path).sort()).toEqual(["/memories/locked/n1.md", "/memories/locked/n2.md"]);
    expect(plan.snapshot.files["/memories/locked/n1.md"].content).toBe("1");
    // writing must not throw into the unreadable folder
    expect(() => writeSnapshot(root, plan.snapshot, scan, (p) => p + ".c", new Set(plan.kept.map((k) => k.path)))).not.toThrow();
  });

  it("a transient error (absence can't be confirmed) keeps the previous copy", () => {
    const root = tmp();
    const base = snap({ "/memories/a.md": "a", "/memories/flaky.md": "f" });
    put(root, "memories/a.md", "a");
    const scan = scanDisk(root);
    const plan = planLocal(base, scan, 1000, { absent: () => false });
    expect(plan.snapshot.tombstones["/memories/flaky.md"]).toBeUndefined();
    expect(plan.kept).toEqual([{ path: "/memories/flaky.md", reason: "could not confirm it was deleted" }]);
  });

  it("a file that is really gone becomes a tombstone", () => {
    const root = tmp();
    const base = snap({ "/memories/a.md": "a", "/memories/sub/gone.md": "g", "/memories/sub/stay.md": "s" });
    put(root, "memories/a.md", "a");
    put(root, "memories/sub/stay.md", "s");
    const plan = planLocal(base, scanDisk(root), 1000);
    expect(plan.deleted).toEqual(["/memories/sub/gone.md"]);
    expect(plan.snapshot.tombstones["/memories/sub/gone.md"]).toBe(1000);
    expect(plan.kept).toEqual([]);
    expect(confirmAbsent(root, "/memories/sub/gone.md")).toBe(true);
    expect(confirmAbsent(root, "/memories/a.md")).toBe(false);
  });

  it("a missing <root>/memories folder is never read as 'everything was deleted'", () => {
    const root = tmp();
    const base = snap({ "/memories/a.md": "a", "/memories/b.md": "b" });
    const plan = planLocal(base, scanDisk(root), 1000);
    expect(plan.snapshot.tombstones).toEqual({});
    expect(plan.kept.map((k) => k.path).sort()).toEqual(["/memories/a.md", "/memories/b.md"]);
  });

  it("hidden and non-text files that exist in the vault are kept, not deleted", () => {
    const root = tmp();
    const base = snap({ "/memories/a.md": "a", "/memories/pic.png": "bin" });
    put(root, "memories/a.md", "a");
    put(root, "memories/pic.png", "bin");
    const plan = planLocal(base, scanDisk(root), 1000);
    expect(plan.snapshot.tombstones["/memories/pic.png"]).toBeUndefined();
    expect(plan.kept[0].path).toBe("/memories/pic.png");
  });

  it("mass-delete guard: more than the limit is held back unless allowed", () => {
    const root = tmp();
    const paths: Record<string, string> = { "/memories/keep.md": "k" };
    for (let i = 0; i < MASS_DELETE_MAX + 1; i++) paths[`/memories/n${i}.md`] = String(i);
    put(root, "memories/keep.md", "k");
    const base = snap(paths);
    const held = planLocal(base, scanDisk(root), 1000);
    expect(held.massDeleteBlocked).toBe(true);
    expect(held.deleted).toEqual([]);
    expect(Object.keys(held.snapshot.tombstones)).toEqual([]);
    expect(held.kept.every((k) => k.reason === "mass-delete guard")).toBe(true);
    const allowed = planLocal(base, scanDisk(root), 1000, { allowMassDelete: true });
    expect(allowed.massDeleteBlocked).toBe(false);
    expect(allowed.deleted).toHaveLength(MASS_DELETE_MAX + 1);
  });

  it("mass-delete guard: over 20% of tracked files (at least 5) is held back; small normal deletions pass", () => {
    const root = tmp();
    const paths: Record<string, string> = {};
    for (let i = 0; i < 20; i++) paths[`/memories/f${i}.md`] = String(i);
    for (let i = 5; i < 20; i++) put(root, `memories/f${i}.md`, String(i)); // 5 of 20 missing = 25%
    expect(planLocal(snap(paths), scanDisk(root), 1000).massDeleteBlocked).toBe(true);
    const root2 = tmp();
    put(root2, "memories/a.md", "a");
    const small = planLocal(snap({ "/memories/a.md": "a", "/memories/b.md": "b" }), scanDisk(root2), 1000); // 1 of 2
    expect(small.massDeleteBlocked).toBe(false);
    expect(small.deleted).toEqual(["/memories/b.md"]);
    expect(localSnapshot(snap({ "/memories/a.md": "a", "/memories/b.md": "b" }), scanDisk(root2), 7).tombstones["/memories/b.md"]).toBe(7);
  });

  it("the sync summary explains a held-back mass delete", () => {
    const r = {
      version: 3, pulled: false, pushed: false, fromCloud: [], uploaded: [], conflicts: [], chatMerges: [],
      disk: { written: [], deleted: [], deferred: [] }, skipped: [], dirty: false,
      totals: { memoryFiles: 1, chatRecords: 0 }, fromCloudMemories: 0, fromCloudChats: 0, deletedFromCloud: 0,
      kept: [{ path: "/memories/x.md", reason: "mass-delete guard" }], massDeleteBlocked: true,
    } satisfies SyncResult;
    expect(formatResult(r, "sync")).toContain("ownmem sync --allow-mass-delete");
  });
});
