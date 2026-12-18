import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execCommand } from "@blud/computer/exec.js";
import { listDir, readTextFile, writeTextFile } from "@blud/computer/fs.js";

test("exec resolves on exit even if grandchild holds pipes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-"));
  try {
    const started = Date.now();
    const result = await execCommand("setsid sleep 5 & echo done", {
      cwd: dir, timeoutMs: 10000, maxBytes: 65536
    });
    assert.ok(Date.now() - started < 4000, "must not hang on inherited pipes");
    assert.match(result.stdout, /done/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("fs bounded read, list cap shape, atomic write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-fs-"));
  try {
    await writeFile(join(dir, "big.txt"), "x".repeat(100000));
    const read = await readTextFile(dir, "big.txt", 1000);
    assert.equal(read.content.length, 1000);
    assert.equal(read.truncated, true);
    assert.equal(read.bytes, 100000);
    await writeTextFile(dir, "sub/a.txt", "hello");
    const entries = await listDir(dir, "");
    assert.ok(entries.some((e) => e.path === "big.txt"));
    const again = await readTextFile(dir, "sub/a.txt", 100);
    assert.equal(again.content, "hello");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
