import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@blud/computer/exec.js";
import { listDir, resolveWithin, readTextFile, writeTextFile } from "@blud/computer/fs.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("exec runs in the workspace and captures output", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand(
      `"${process.execPath}" -e "process.stdout.write(process.cwd() + ' hello')"`,
      { cwd: dir, timeoutMs: 5000, maxBytes: 4096 }
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /hello/);
    assert.ok(result.stdout.includes(dir));
  });
});

test("exec kills a hung process group on timeout", async () => {
  await withWorkspace(async (dir) => {
    const started = Date.now();
    const result = await execCommand(
      `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`,
      { cwd: dir, timeoutMs: 600, maxBytes: 4096 }
    );
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true);
    assert.ok(elapsed < 5000, "should stop near the timeout, took " + elapsed + "ms");
  });
});

test("exec caps output instead of buffering forever", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand(
      `"${process.execPath}" -e "process.stdout.write('a'.repeat(200000))"`,
      { cwd: dir, timeoutMs: 10000, maxBytes: 1000 }
    );
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.length <= 1000);
  });
});

test("fs tools refuse to escape the workspace", async () => {
  await withWorkspace(async (dir) => {
    assert.throws(() => resolveWithin(dir, "../etc/passwd"));
    assert.throws(() => resolveWithin(dir, "/etc/passwd"));

    await writeTextFile(dir, "notes/a.txt", "inside");
    const read = await readTextFile(dir, "notes/a.txt", 1024);
    assert.equal(read.content, "inside");

    await writeFile(join(dir, "outside.txt"), "secret");
    assert.throws(() => resolveWithin(dir, "sub/../../outside.txt"));
  });
});

test("exec does not inherit the runtime environment", async () => {
  await withWorkspace(async (dir) => {
    process.env.BLUD_TEST_SECRET = "should-not-leak";
    try {
      const result = await execCommand(
        `"${process.execPath}" -e "process.stdout.write(JSON.stringify({secret: process.env.BLUD_TEST_SECRET ?? null, home: process.env.HOME, tmp: process.env.TMPDIR, path: typeof process.env.PATH}))"`,
        { cwd: dir, timeoutMs: 5000, maxBytes: 4096 }
      );
      assert.equal(result.code, 0, result.stderr);
      const seen = JSON.parse(result.stdout) as { secret: string | null; home: string; tmp: string; path: string };
      assert.equal(seen.secret, null);
      assert.equal(seen.home, dir);
      assert.equal(seen.tmp, join(dir, ".tmp"));
      assert.equal(seen.path, "string");

      // Explicit additions are the caller's deliberate choice and pass.
      const explicit = await execCommand(
        `"${process.execPath}" -e "process.stdout.write(process.env.BLUD_EXPLICIT ?? 'missing')"`,
        { cwd: dir, timeoutMs: 5000, maxBytes: 4096, env: { BLUD_EXPLICIT: "yes" } }
      );
      assert.equal(explicit.stdout, "yes");
    } finally {
      delete process.env.BLUD_TEST_SECRET;
    }
  });
});

test("fs tools refuse symlink escapes but allow internal symlinks", async () => {
  const outside = await mkdtemp(join(tmpdir(), "blud-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "outside secret");
    await withWorkspace(async (dir) => {
      await writeTextFile(dir, "inside.txt", "inside");
      await symlink(join(outside, "secret.txt"), join(dir, "link-out.txt"));
      await symlink(outside, join(dir, "link-dir"));
      await symlink(join(dir, "inside.txt"), join(dir, "link-in.txt"));

      await assert.rejects(readTextFile(dir, "link-out.txt", 1024), /escapes the workspace/);
      await assert.rejects(readTextFile(dir, "link-dir/secret.txt", 1024), /escapes the workspace/);
      await assert.rejects(writeTextFile(dir, "link-dir/new.txt", "nope"), /escapes the workspace/);
      await assert.rejects(writeTextFile(dir, "link-out.txt", "overwrite"), /escapes the workspace/);
      await assert.rejects(listDir(dir, "link-dir"), /escapes the workspace/);

      const internal = await readTextFile(dir, "link-in.txt", 1024);
      assert.equal(internal.content, "inside");
      const entries = await listDir(dir, ".");
      assert.ok(entries.some((entry) => entry.path === "inside.txt"));
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("exec PATH resolves the toolchain even if caller extras try to hide it", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand(
      "echo PATH=$PATH; for c in node npm npx python3 git; do command -v $c || echo MISSING:$c; done; npm -v",
      {
        cwd: dir,
        timeoutMs: 30000,
        maxBytes: 8192,
        // The "npm isn't available" route: extras applied last used
        // to replace the constructed PATH outright.
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" }
      }
    );
    assert.equal(result.code, 0, result.stderr);
    const pathLine = result.stdout.split("\n")[0] ?? "";
    for (const d of ["/usr/local/bin", "/usr/bin", "/bin"]) {
      assert.ok(pathLine.replace("PATH=", "").split(":").includes(d), pathLine);
    }
    assert.ok(!result.stdout.includes("MISSING:"), result.stdout);
    assert.match(result.stdout, /^\d+\.\d+\.\d+$/m, "npm -v prints a version");
  });
});
