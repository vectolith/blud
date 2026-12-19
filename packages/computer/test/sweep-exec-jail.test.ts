/**
 * Sweep coverage: exec pipe-grace/abort/clamps, jail fail-closed
 * variants and argv shape, sandbox output cap/abort/spawn failure.
 *
 * Env mutations are scoped to this test process and always restored
 * (with the cached jail probe reset) so sibling tests in this file
 * see the environment they expect.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { execCommand } from "@blud/computer/exec.js";
import {
  buildJailArgs,
  detectJail,
  execMode,
  jailHealth,
  jailedCommand,
  JailUnavailableError,
  resetJailProbeForTests,
  sandboxMode,
  scrubbedPath,
  unjailedAllowed
} from "@blud/computer/jail.js";
import { runInSandbox } from "@blud/computer/sandbox.js";

async function withEnv<T>(
  changes: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(changes)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetJailProbeForTests();
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
  }
}

// Dev-context fallback (ungated): these tests exercise unjailed
// mechanics. The BLUD_ALLOW_UNJAILED=1 operator-only gate has its
// own coverage in egress-operator.test.ts.
const unjailed = <T>(run: () => Promise<T>): Promise<T> =>
  withEnv({ BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: undefined, NODE_ENV: "development" }, run);

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-exec-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("exec pipe grace: setsid grandchild holding stdout cannot hang the turn", async () => {
  await unjailed(() =>
    withWorkspace(async (dir) => {
      const started = Date.now();
      const result = await execCommand("setsid sleep 3 >&1 & echo hi; exit 0", {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 4096
      });
      const elapsed = Date.now() - started;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "hi\n");
      assert.ok(elapsed < 2000, "resolved on exit+grace, took " + elapsed + "ms");
    })
  );
});

test("exec abort: pre-aborted and mid-run abort kill the tree", async () => {
  await unjailed(() =>
    withWorkspace(async (dir) => {
      const pre = new AbortController();
      pre.abort();
      const startedPre = Date.now();
      const preResult = await execCommand("sleep 5", {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 4096,
        signal: pre.signal
      });
      assert.equal(preResult.aborted, true);
      assert.equal(preResult.timedOut, false);
      assert.ok(Date.now() - startedPre < 3000);

      const mid = new AbortController();
      const pending = execCommand("echo started; sleep 5", {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 4096,
        signal: mid.signal
      });
      setTimeout(() => mid.abort(), 150);
      const midResult = await pending;
      assert.equal(midResult.aborted, true);
      assert.match(midResult.stdout, /started/);
    })
  );
});

test("exec clamps: timeout floor, byte cap, env scrub with explicit deletion", async () => {
  await unjailed(() =>
    withWorkspace(async (dir) => {
      const floored = await execCommand("sleep 5", {
        cwd: dir,
        timeoutMs: 1,
        maxBytes: 4096
      });
      assert.equal(floored.timedOut, true);
      assert.ok(floored.durationMs >= 90, "timeout clamped up to the 100ms floor");
      assert.ok(floored.durationMs < 3000);

      const capped = await execCommand("printf 'x%.0s' $(seq 1 5000); printf 'y%.0s' $(seq 1 5000) >&2", {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 100
      });
      assert.equal(capped.stdout.length, 100);
      assert.equal(capped.stderr.length, 100);
      assert.equal(capped.truncated, true);

      process.env.BLUD_SWEEP_SECRET = "must-not-leak";
      try {
        const scrubbed = await execCommand(
          "printf '%s|%s|%s|%s' \"$BLUD_SWEEP_SECRET\" \"$HOME\" \"$EXTRA\" \"$TMPDIR\"",
          {
            cwd: dir,
            timeoutMs: 10_000,
            maxBytes: 4096,
            env: { EXTRA: "deliberate", HOME: undefined }
          }
        );
        assert.equal(scrubbed.code, 0, scrubbed.stderr);
        const [secret, home, extra, tmp] = scrubbed.stdout.split("|");
        assert.equal(secret, "", "runtime env is not inherited");
        assert.equal(home, "", "explicit undefined deletes an allowlisted var");
        assert.equal(extra, "deliberate");
        assert.equal(tmp, join(dir, ".tmp"));
      } finally {
        delete process.env.BLUD_SWEEP_SECRET;
      }

      const signalled = await execCommand("kill -TERM $$", {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 4096
      });
      assert.equal(signalled.signal, "SIGTERM");
    })
  );
});

test("exec spawn failure is a result, never a rejection", async () => {
  await unjailed(() =>
    withWorkspace(async (dir) => {
      const file = join(dir, "not-a-dir");
      await writeFile(file, "x");
      const badCwd = await execCommand("echo hi", {
        cwd: file,
        timeoutMs: 10_000,
        maxBytes: 4096
      });
      assert.equal(badCwd.code, null);
      assert.match(badCwd.stderr, /spawn error/);

      // A merely-missing cwd is created via TMPDIR; a cwd under a
      // regular file cannot be, and spawn must report it.
      const missing = await execCommand("echo hi", {
        cwd: join(file, "does-not-exist"),
        timeoutMs: 10_000,
        maxBytes: 4096
      });
      assert.equal(missing.code, null);
      assert.match(missing.stderr, /spawn error/);
    })
  );
});

test("jail fail-closed: production and multi-account refuse unjailed runs", async () => {
  await withWorkspace(async (dir) => {
    for (const env of [
      { NODE_ENV: "production" },
      { NODE_ENV: "development", BLUD_MULTI_ACCOUNT: "1" },
      { NODE_ENV: "staging" }
    ]) {
      await withEnv(
        {
          BLUD_JAIL: "0",
          BLUD_ALLOW_UNJAILED: undefined,
          NODE_TEST_CONTEXT: undefined,
          BLUD_MULTI_ACCOUNT: undefined,
          ...env
        },
        async () => {
          assert.equal(execMode(), "refused", JSON.stringify(env));
          assert.equal(sandboxMode(), "refused");
          const health = jailHealth();
          assert.equal(health.mode, "refused");
          assert.equal(health.failClosed, true);
          assert.equal(health.unjailedAllowed, false);
          assert.match(health.reason ?? "", /BLUD_JAIL=0/);

          const exec = await execCommand("echo should-not-run", {
            cwd: dir,
            timeoutMs: 5000,
            maxBytes: 4096
          });
          assert.equal(exec.code, null);
          assert.match(exec.stderr, /refusing to run unjailed/);
          assert.ok(!exec.stdout.includes("should-not-run"));

          const sandbox = await runInSandbox({
            code: "return 1;",
            functions: {},
            cwd: dir,
            timeoutMs: 5000
          });
          assert.equal(sandbox.ok, false);
          assert.match(sandbox.error ?? "", /refusing to run unjailed/);

          assert.throws(
            () => jailedCommand("/bin/echo", ["hi"], { workspaceDir: dir, network: false }),
            JailUnavailableError
          );
          // Workspace "/" is never jailed, so it refuses too.
          assert.throws(
            () => jailedCommand("/bin/echo", ["hi"], { workspaceDir: "/", network: false }),
            (error: unknown) => {
              assert.ok(error instanceof JailUnavailableError);
              // User-facing copy stays jargon-free; the raw reason is
              // preserved on .reason for operator logs.
              assert.match(error.message, /refusing to run unjailed/);
              assert.match(error.reason, /workspace is \//);
              return true;
            }
          );
        }
      );
    }

    // Only the exact "1" is an operator allowance.
    assert.equal(unjailedAllowed({ BLUD_ALLOW_UNJAILED: "true" }), false);
    assert.equal(unjailedAllowed({ BLUD_ALLOW_UNJAILED: "0", NODE_ENV: "production" }), false);
    assert.equal(unjailedAllowed({ BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" }), true);

    // In the dev fallback, "/" runs unjailed by operator choice.
    await unjailed(async () => {
      const wrapped = jailedCommand("/bin/echo", ["hi"], {
        workspaceDir: "/",
        network: false
      });
      assert.equal(wrapped.jailed, false);
      assert.equal(wrapped.workspaceDir, "/");
      // A workspace that does not exist yet is passed through unresolved.
      const missing = jailedCommand("/bin/echo", ["hi"], {
        workspaceDir: join(dir, "not-created-yet"),
        network: false
      });
      assert.equal(missing.jailed, false);
      assert.ok(missing.workspaceDir.endsWith("not-created-yet"));
    });
  });
});

test("jail probe: bwrap missing from PATH is reported, not assumed", async () => {
  await withEnv(
    { BLUD_JAIL: undefined, PATH: "/nonexistent-blud-dir" },
    async () => {
      const probe = detectJail();
      assert.equal(probe.available, false);
      assert.match(probe.reason ?? "", /bwrap not found on PATH/);
      assert.equal(probe.proc, false);
    }
  );
});

test("buildJailArgs: network, proc, masks, node prefix, extra binds", async () => {
  await withWorkspace(async (dir) => {
    const accounts = join(dir, "accounts");
    await mkdir(accounts, { recursive: true });
    const prefix = join(dir, "node-prefix");
    await mkdir(join(prefix, "bin"), { recursive: true });
    await writeFile(join(prefix, "bin", "node"), "#!/bin/sh\n");
    const extra = join(dir, "runner.mjs");
    await writeFile(extra, "// runner\n");

    const args = buildJailArgs({
      workspaceDir: dir,
      network: true,
      proc: true,
      extraRoBinds: [extra],
      nodeExecPath: join(prefix, "bin", "node"),
      maskDirs: [accounts, "/etc", join(dir, "missing-mask")]
    });
    const joined = args.join(" ");
    assert.ok(args.includes("--share-net"));
    assert.ok(joined.includes("--proc /proc"));
    assert.ok(joined.includes("--ro-bind " + prefix + " " + prefix), joined);
    assert.ok(joined.includes("--ro-bind " + extra + " " + extra));
    assert.ok(joined.includes("--tmpfs " + accounts), "tenant dir masked");
    assert.ok(!joined.includes("--tmpfs /etc"), "mask outside workspace ignored");
    assert.ok(!joined.includes("missing-mask"), "nonexistent mask ignored");
    assert.ok(joined.endsWith("--chdir " + dir));
    // Workspace bind comes after the system binds so it wins overlaps.
    assert.ok(args.indexOf("--bind") > args.indexOf("--ro-bind"));

    const offline = buildJailArgs({
      workspaceDir: dir,
      network: false,
      proc: false,
      nodeExecPath: "/usr/bin/node"
    });
    assert.ok(!offline.includes("--share-net"));
    assert.ok(!offline.includes("--proc"));
    assert.ok(
      !offline.join(" ").includes("--ro-bind /usr/bin /usr/bin"),
      "node under /usr needs no extra prefix bind"
    );

    assert.ok(
      offline.join(" ").includes("--ro-bind-try /usr/local /usr/local"),
      "jail binds /usr/local (node/npm/npx/corepack) read-only"
    );
    const path = scrubbedPath();
    for (const d of ["/usr/local/bin", "/usr/bin", "/bin"]) {
      assert.ok(path.split(":").includes(d), path);
    }
    assert.ok(path.split(":").includes("/usr/bin"));
    assert.equal(new Set(path.split(":")).size, path.split(":").length, "no duplicate dirs");
  });
});

test("sandbox caps: output ceiling, abort, spawn failure, host fn errors", async () => {
  await unjailed(() =>
    withWorkspace(async (dir) => {
      const huge = await runInSandbox({
        code: "return 'x'.repeat(5000);",
        functions: {},
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 512
      });
      assert.equal(huge.ok, false);
      assert.match(huge.error ?? "", /sandbox output exceeded 512 bytes/);

      const controller = new AbortController();
      controller.abort();
      const aborted = await runInSandbox({
        code: "return 1;",
        functions: {},
        cwd: dir,
        timeoutMs: 10_000,
        signal: controller.signal
      });
      assert.equal(aborted.ok, false);
      assert.match(aborted.error ?? "", /sandbox aborted/);

      const badCwd = await runInSandbox({
        code: "return 1;",
        functions: {},
        cwd: join(dir, "does-not-exist"),
        timeoutMs: 10_000
      });
      assert.equal(badCwd.ok, false);
      assert.match(badCwd.error ?? "", /sandbox spawn failed|sandbox exited/);

      // A host function that throws surfaces as a catchable rejection
      // inside the sandbox, and an unknown function name likewise.
      const handled = await runInSandbox({
        code: [
          "let first = '';",
          "try { await boom(); } catch (error) { first = String(error.message ?? error); }",
          "let second = '';",
          "try { await missing_fn(); } catch (error) { second = String(error.message ?? error); }",
          "return { first, second };"
        ].join("\n"),
        functions: {
          boom: async () => {
            throw new Error("host exploded");
          }
        },
        cwd: dir,
        timeoutMs: 10_000
      });
      // missing_fn is not injected, so referencing it may fail before
      // the call; either way both errors must be reported, not hang.
      if (handled.ok) {
        const value = handled.value as { first: string; second: string };
        assert.match(value.first, /host exploded/);
        assert.ok(value.second.length > 0);
      } else {
        assert.ok((handled.error ?? "").length > 0);
      }
    })
  );
});
