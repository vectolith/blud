/**
 * Fail-closed behaviour when the egress-filtering proxy cannot start:
 * exec and run_code must refuse to spawn a child rather than run it
 * with unfiltered network access. The proxy start is failed by making
 * net.Server.prototype.listen emit "error" for the duration of each
 * call (the shared-proxy cache is reset around the patch), so no real
 * socket is ever opened.
 *
 * Scoped like egress-operator.test.ts: env mutations + jail probe reset
 * are always restored, and the listen stub is removed in finally.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "node:net";

import { resetSharedEgressProxyForTests } from "@blud/computer/egress.js";
import { execCommand } from "@blud/computer/exec.js";
import { resetJailProbeForTests } from "@blud/computer/jail.js";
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

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-egress-unavailable-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Make every server.listen() in this process fail asynchronously. */
function failListen(): () => void {
  const original = Server.prototype.listen;
  (Server.prototype as unknown as { listen: (...args: unknown[]) => Server }).listen =
    function (this: Server, ..._args: unknown[]): Server {
      process.nextTick(() => this.emit("error", new Error("listen stub: no sockets")));
      return this;
    };
  return () => {
    Server.prototype.listen = original;
  };
}

test("egress proxy unavailable: exec refuses to spawn (fail closed)", async () => {
  await withEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" },
    () =>
      withWorkspace(async (dir) => {
        resetSharedEgressProxyForTests();
        const restore = failListen();
        try {
          const result = await execCommand("echo should-not-run", {
            cwd: dir,
            timeoutMs: 5000,
            maxBytes: 4096,
            operator: true
          });
          assert.equal(result.code, null);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /network safety filter isn't available right now/);
          assert.ok(!result.stdout.includes("should-not-run"));
        } finally {
          restore();
          resetSharedEgressProxyForTests();
        }
      })
  );
});

test("egress proxy unavailable: run_code refuses to spawn (fail closed)", async () => {
  await withEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" },
    () =>
      withWorkspace(async (dir) => {
        resetSharedEgressProxyForTests();
        const restore = failListen();
        try {
          const result = await runInSandbox({
            code: "return 1;",
            functions: {},
            cwd: dir,
            timeoutMs: 5000,
            operator: true
          });
          assert.equal(result.ok, false);
          assert.match(result.error ?? "", /egress filtering proxy unavailable/);
          assert.match(result.error ?? "", /not spawning with unfiltered network access/);
          assert.equal("value" in result, false);
        } finally {
          restore();
          resetSharedEgressProxyForTests();
        }
      })
  );
});
