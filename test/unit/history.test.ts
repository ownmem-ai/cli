import { test, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyDir, recover, snapshot } from "../../src/history.js";
import { generateDek, dekKey } from "../../src/core/crypto.js";
test("authorized cross-device recovery only into a fresh tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownmem-test-"));
  try {
    const note = "memories/devices/alpha/demo.md";
    mkdirSync(join(root, "memories/devices/alpha"), { recursive: true });
    writeFileSync(join(root, note), "synthetic decision: teal");
    const key = await dekKey(generateDek());
    const blob = await snapshot(root, key);
    expect(Buffer.from(blob).includes("synthetic decision")).toBe(false);
    const dest = join(root, "recovered");
    await expect(recover(blob, await dekKey(generateDek()), dest)).rejects.toThrow();
    expect((await recover(blob, key, dest)).recovered).toBe(1);
    expect(readFileSync(join(dest, note), "utf8")).toBe("synthetic decision: teal");
    await expect(recover(blob, key, dest)).rejects.toThrow();
    expect(historyDir("https://ownmem.ai", "a")).not.toBe(historyDir("https://ownmem.ai", "b"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
