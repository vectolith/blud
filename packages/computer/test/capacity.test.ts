import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, execGateStats } from "@blud/computer/exec.js";
import { readTextFile } from "@blud/computer/fs.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-capacity-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("exec concurrency gate queues excess subprocesses FIFO", async () => {
  await withWorkspace(async (dir) => {
    const order: string[] = [];
    const run = (label: string, ms: number) =>
      execCommand(
        `"${process.execPath}" -e "setTimeout(() => process.stdout.write('${label}'), ${ms})"`,
        { cwd: dir, timeoutMs: 10_000, maxBytes: 4096, maxConcurrent: 1 }
      ).then((result) => {
        order.push(result.stdout);
        return result;
      });
    const first = run("a", 150);
    const second = run("b", 10);
    // Second call is queued, not spawned, while the slot is held.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(execGateStats(), { active: 1, queued: 1 });
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.code, 0);
    assert.equal(b.code, 0);
    assert.deepEqual(order, ["a", "b"], "queued call runs after the holder, not in parallel");
    assert.deepEqual(execGateStats(), { active: 0, queued: 0 });
  });
});

test("exec gate: abort while queued refuses without spawning", async () => {
  await withWorkspace(async (dir) => {
    const holder = execCommand(
      `"${process.execPath}" -e "setTimeout(() => {}, 300)"`,
      { cwd: dir, timeoutMs: 10_000, maxBytes: 4096, maxConcurrent: 1 }
    );
    const controller = new AbortController();
    const queued = execCommand("echo never", {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 4096,
      maxConcurrent: 1,
      signal: controller.signal
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const refused = await queued;
    assert.equal(refused.aborted, true);
    assert.match(refused.stderr, /queued for a shell slot/);
    assert.equal((await holder).code, 0);
    assert.deepEqual(execGateStats(), { active: 0, queued: 0 });
  });
});

test("exec stdin input is fed and closed", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand("cat", {
      cwd: dir,
      timeoutMs: 5000,
      maxBytes: 4096,
      input: "hello stdin\n"
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "hello stdin\n");
  });
});

test("fs_read offset paging reads later slices of a large file", async () => {
  await withWorkspace(async (dir) => {
    await writeFile(join(dir, "big.txt"), "a".repeat(100) + "b".repeat(100));
    const head = await readTextFile(dir, "big.txt", 50);
    assert.equal(head.content, "a".repeat(50));
    assert.equal(head.truncated, true);
    assert.equal(head.offsetBytes, 0);
    const tail = await readTextFile(dir, "big.txt", 50, { offsetBytes: 150 });
    assert.equal(tail.content, "b".repeat(50));
    assert.equal(tail.truncated, false);
    assert.equal(tail.offsetBytes, 150);
    const past = await readTextFile(dir, "big.txt", 50, { offsetBytes: 9999 });
    assert.equal(past.content, "");
    assert.equal(past.offsetBytes, 200, "offset clamps to file size");
  });
});

test("exec gate: pre-aborted signal refuses even with a free slot", async () => {
  await withWorkspace(async (dir) => {
    const controller = new AbortController();
    controller.abort();
    const refused = await execCommand("echo never", {
      cwd: dir,
      timeoutMs: 5000,
      maxBytes: 4096,
      maxConcurrent: 4,
      signal: controller.signal
    });
    assert.equal(refused.aborted, true);
    assert.deepEqual(execGateStats(), { active: 0, queued: 0 });
  });
});
