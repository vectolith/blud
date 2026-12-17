import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@blud/computer/exec.js";
import { runInSandbox } from "@blud/computer/sandbox.js";

test("exec abort signal kills the process tree promptly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-abort-"));
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = execCommand("sleep 30", {
      cwd: dir,
      timeoutMs: 60000,
      maxBytes: 4096,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.aborted, true);
    assert.ok(Date.now() - started < 5000, "abort killed sleep promptly");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sandbox abort signal kills the child promptly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sandbox-abort-"));
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runInSandbox({
      code: "await new Promise((r) => setTimeout(r, 30000)); return 1;",
      functions: {},
      cwd: dir,
      timeoutMs: 60000,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /aborted/);
    assert.ok(Date.now() - started < 5000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
