/**
 * Lane A exec hardening at the tool layer: under BLUD_ALLOW_UNJAILED=1
 * with no bubblewrap jail, the exec tool, code-tool subprocesses
 * (diagnostics/test_run/git_*) and run_code are operator/owner-only.
 * A signed-in non-owner account (ctx.accountId set, no ctx.owner)
 * gets a 403-style ToolError / refused result; the operator scope
 * (no accountId) and the owner account (ctx.owner) still run, the
 * owner in its own account workspace scope.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetJailProbeForTests } from "@blud/computer/jail.js";
import { loadConfig } from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { registerCodeTools } from "@blud/core/tools/code.js";
import { registerSkillTools } from "@blud/core/tools/skills-tools.js";
import { SkillRegistry } from "@blud/skills";

test("exec + code + run_code: non-owner refused unjailed (403), operator and owner run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-gate-"));
  const workspaceDir = join(dir, "ws");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    join(workspaceDir, "package.json"),
    JSON.stringify({ name: "demo", scripts: { test: "true" } })
  );
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const registry = new ToolRegistry();
  registerComputerTools(registry);
  registerCodeTools(registry);
  registerSkillTools(registry, new SkillRegistry([]));
  const base: ToolContext = {
    workspaceDir,
    store,
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: workspaceDir })
  };
  const accountCtx: ToolContext = { ...base, accountId: "acct-1" };
  const ownerCtx: ToolContext = { ...base, accountId: "acct-owner", owner: true };

  const names = ["BLUD_JAIL", "BLUD_ALLOW_UNJAILED", "NODE_ENV"] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.BLUD_JAIL = "0";
  process.env.BLUD_ALLOW_UNJAILED = "1";
  process.env.NODE_ENV = "production";
  resetJailProbeForTests();
  try {
    await assert.rejects(
      () => registry.call("exec", { command: "echo should-not-run" }, accountCtx),
      /only available to this blud's owner/
    );
    await assert.rejects(
      () => registry.call("git_status", {}, accountCtx),
      /only available to this blud's owner/
    );
    await assert.rejects(
      () => registry.call("test_run", {}, accountCtx),
      /only available to this blud's owner/
    );
    // run_code refuses as a result object (sandbox contract), not a throw.
    const refusedCode = (await registry.call(
      "run_code",
      { code: "return 1 + 1;" },
      accountCtx
    )) as { ok: boolean; error?: string };
    assert.equal(refusedCode.ok, false);
    assert.match(refusedCode.error ?? "", /only available to this blud's owner/);

    // Owner account: same unjailed privilege, account scope intact.
    const ownerResult = (await registry.call(
      "exec",
      { command: "echo owner-ok" },
      ownerCtx
    )) as { code: number | null; stdout: string; stderr: string };
    assert.equal(ownerResult.code, 0, ownerResult.stderr);
    assert.match(ownerResult.stdout, /owner-ok/);
    const ownerTestRun = (await registry.call("test_run", {}, ownerCtx)) as {
      ok?: boolean;
      exitCode?: number | null;
      code?: number | null;
    };
    assert.ok(
      ownerTestRun.ok === true || ownerTestRun.exitCode === 0 || ownerTestRun.code === 0,
      JSON.stringify(ownerTestRun)
    );
    const ownerCode = (await registry.call(
      "run_code",
      { code: "return 1 + 1;" },
      ownerCtx
    )) as { ok: boolean; value?: unknown; error?: string };
    assert.equal(ownerCode.ok, true, ownerCode.error);
    assert.equal(ownerCode.value, 2);

    const operatorResult = (await registry.call(
      "exec",
      { command: "echo operator-ok" },
      base
    )) as { code: number | null; stdout: string; stderr: string };
    assert.equal(operatorResult.code, 0, operatorResult.stderr);
    assert.match(operatorResult.stdout, /operator-ok/);
    const operatorCode = (await registry.call(
      "run_code",
      { code: "return 2 + 2;" },
      base
    )) as { ok: boolean; value?: unknown; error?: string };
    assert.equal(operatorCode.ok, true, operatorCode.error);
    assert.equal(operatorCode.value, 4);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
