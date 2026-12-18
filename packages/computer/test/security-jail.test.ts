import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@blud/computer/exec.js";
import { readTextFile } from "@blud/computer/fs.js";
import {
  jailHealth,
  resetJailProbeForTests,
  unjailedAllowed
} from "@blud/computer/jail.js";
import { runInSandbox } from "@blud/computer/sandbox.js";

test("unjailedAllowed: explicit allowance only, production/multi-account fail closed", () => {
  assert.equal(unjailedAllowed({ BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" }), true);
  assert.equal(unjailedAllowed({ NODE_ENV: "production" }), false);
  assert.equal(unjailedAllowed({ NODE_ENV: "production", NODE_TEST_CONTEXT: "child" }), false);
  assert.equal(unjailedAllowed({ BLUD_MULTI_ACCOUNT: "1", NODE_ENV: "development" }), false);
  assert.equal(unjailedAllowed({ NODE_ENV: "development" }), true);
  assert.equal(unjailedAllowed({ NODE_ENV: "test" }), true);
  assert.equal(unjailedAllowed({ NODE_TEST_CONTEXT: "child-v8" }), true);
  assert.equal(unjailedAllowed({}), false);
  assert.equal(unjailedAllowed({ NODE_ENV: "staging" }), false);
});

test("jailHealth reports mode and fail-closed state", () => {
  const health = jailHealth({ NODE_ENV: "production" });
  assert.equal(health.failClosed, true);
  assert.equal(health.unjailedAllowed, false);
  assert.ok(["bubblewrap", "refused"].includes(health.mode));
  const dev = jailHealth({ NODE_ENV: "development" });
  assert.equal(dev.failClosed, false);
});

test("production without bubblewrap: exec and run_code refuse, explicit allowance runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-jail-closed-"));
  const saved = { ...process.env };
  try {
    process.env.BLUD_JAIL = "0";
    process.env.NODE_ENV = "production";
    delete process.env.BLUD_ALLOW_UNJAILED;
    resetJailProbeForTests();
    const exec = await execCommand("echo should-not-run", {
      cwd: dir, timeoutMs: 5000, maxBytes: 4096
    });
    assert.equal(exec.code, null);
    assert.match(exec.stderr, /refusing to run unjailed/);
    assert.equal(exec.stdout, "");
    const sandbox = await runInSandbox({ code: "return 1;", functions: {}, cwd: dir });
    assert.equal(sandbox.ok, false);
    assert.match(sandbox.error ?? "", /refusing to run unjailed/);

    process.env.BLUD_ALLOW_UNJAILED = "1";
    // Explicit allowance is operator-only: a non-operator caller is
    // refused even with BLUD_ALLOW_UNJAILED=1.
    const refused = await execCommand("echo explicit", {
      cwd: dir, timeoutMs: 5000, maxBytes: 4096
    });
    assert.equal(refused.code, null);
    assert.match(refused.stderr, /only available to this blud's owner/);
    const allowed = await execCommand("echo explicit", {
      cwd: dir, timeoutMs: 5000, maxBytes: 4096, operator: true
    });
    assert.equal(allowed.code, 0);
    assert.match(allowed.stdout, /explicit/);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    resetJailProbeForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test("sandbox: no host-realm objects — constructor escapes fail, facades work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sandbox-realm-"));
  try {
    const functions = { stash: async () => ({ stored: true, nested: { n: 1 } }) };
    const escapes = [
      "return stash.constructor('return typeof process')();",
      "const p = stash(); return p.constructor.constructor('return typeof process')();",
      "const v = await stash(); return v.constructor.constructor('return typeof process')();",
      "return console.log.constructor('return typeof process')();",
      "return setTimeout.constructor('return typeof process')();",
      "return Buffer.constructor('return typeof process')();",
      "return URL.constructor('return typeof process')();",
      "try { new URL('::bad'); } catch (e) { return e.constructor.constructor('return typeof process')(); }",
      "return globalThis.constructor.constructor('return typeof process')();"
    ];
    for (const code of escapes) {
      const result = await runInSandbox({ code, functions, cwd: dir, timeoutMs: 10000 });
      assert.equal(result.ok, false, code + " should fail, got " + JSON.stringify(result.value));
    }
    const ok = await runInSandbox({
      code: [
        "const u = new URL('https://example.com/p?q=1');",
        "const c = new AbortController(); c.abort();",
        "return {",
        "  host: u.hostname, q: u.searchParams.get('q'),",
        "  b64: Buffer.from('hi').toString('base64'),",
        "  text: new TextDecoder().decode(new TextEncoder().encode('hé')),",
        "  uuid: crypto.randomUUID().length, aborted: c.signal.aborted,",
        "  cloned: structuredClone({ a: [1, 2] }),",
        "  reply: await stash()",
        "};"
      ].join("\n"),
      functions,
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(ok.ok, true, ok.error);
    assert.deepEqual(ok.value, {
      host: "example.com",
      q: "1",
      b64: "aGk=",
      text: "hé",
      uuid: 36,
      aborted: true,
      cloned: { a: [1, 2] },
      reply: { stored: true, nested: { n: 1 } }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fs_read refuses secret basenames, including via symlink", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-fs-secret-"));
  try {
    await writeFile(join(dir, ".env"), "SECRET=1\n");
    await writeFile(join(dir, ".env.example"), "SECRET=\n");
    await writeFile(join(dir, "key.pem"), "pem\n");
    await writeFile(join(dir, "notes.txt"), "hello\n");
    await symlink(join(dir, ".env"), join(dir, "innocent.txt"));
    await assert.rejects(readTextFile(dir, ".env", 4096), /secret-looking/);
    await assert.rejects(readTextFile(dir, "key.pem", 4096), /secret-looking/);
    await assert.rejects(readTextFile(dir, "innocent.txt", 4096), /secret-looking/);
    const example = await readTextFile(dir, ".env.example", 4096);
    assert.match(example.content, /SECRET=/);
    const notes = await readTextFile(dir, "notes.txt", 4096);
    assert.equal(notes.content, "hello\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
