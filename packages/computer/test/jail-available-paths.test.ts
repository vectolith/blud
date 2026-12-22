/**
 * Coverage for the jail-available path (fake bwrap on PATH, exit 0):
 * logJailModeOnce reports bubblewrap active, and jailedCommand wraps
 * the command with buildJailArgs (jailed: true) instead of the unjailed
 * fallback. No real bubblewrap is needed; the probe cache is reset
 * before/after and PATH is restored in finally.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  detectJail,
  jailedCommand,
  logJailModeOnce,
  resetJailProbeForTests
} from "@blud/computer/jail.js";

test("jail available: logJailModeOnce reports bubblewrap active; jailedCommand wraps the command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-jail-available-"));
  const previousPath = process.env.PATH;
  const previousJail = process.env.BLUD_JAIL;
  const previousNetwork = process.env.BLUD_EXEC_NETWORK;
  const originalError = console.error;
  try {
    const bin = join(dir, "bin");
    await mkdir(bin, { recursive: true });
    const bwrap = join(bin, "bwrap");
    await writeFile(bwrap, "#!/bin/sh\nexit 0\n");
    await chmod(bwrap, 0o755);

    process.env.PATH = bin;
    delete process.env.BLUD_JAIL;
    delete process.env.BLUD_EXEC_NETWORK;
    resetJailProbeForTests();
    assert.equal(detectJail().available, true, "fake bwrap primes the probe cache");

    const logged: string[] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      logJailModeOnce();
    } finally {
      console.error = originalError;
    }
    assert.equal(logged.length, 1, logged.join("\n"));
    assert.match(logged[0] ?? "", /^jail: bubblewrap active \(/);
    assert.match(logged[0] ?? "", /exec network off \(BLUD_EXEC_NETWORK=1 to allow\)/);

    const wrapped = jailedCommand("/bin/echo", ["hi"], {
      workspaceDir: dir,
      network: false
    });
    assert.equal(wrapped.jailed, true);
    assert.equal(wrapped.file, bwrap);
    assert.equal(wrapped.workspaceDir, dir);
    const dashDash = wrapped.args.indexOf("--");
    assert.ok(dashDash > 0, wrapped.args.join(" "));
    assert.deepEqual(wrapped.args.slice(dashDash), ["--", "/bin/echo", "hi"]);
  } finally {
    console.error = originalError;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousJail === undefined) delete process.env.BLUD_JAIL;
    else process.env.BLUD_JAIL = previousJail;
    if (previousNetwork === undefined) delete process.env.BLUD_EXEC_NETWORK;
    else process.env.BLUD_EXEC_NETWORK = previousNetwork;
    resetJailProbeForTests();
    await rm(dir, { recursive: true, force: true });
  }
});
