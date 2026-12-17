import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInSandbox } from "@blud/computer/sandbox.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-sandbox-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sandbox runs skill functions, stash/recall shape and console", async () => {
  await withWorkspace(async (dir) => {
    const state = new Map<string, unknown>();
    const result = await runInSandbox({
      code: [
        "const echoed = await echo_back({ text: 'hi' });",
        "await stash('last', echoed);",
        "const back = await recall('last');",
        "console.log('ran');",
        "await new Promise((resolve) => setTimeout(resolve, 5));",
        "return { echoed, back, encoded: Buffer.from('hi').toString('base64') };"
      ].join("\n"),
      functions: {
        echo_back: async (args) => ({ echoed: (args as { text: string }).text }),
        stash: async (key, value) => {
          state.set(String(key), value);
          return { stored: true };
        },
        recall: async (key) => ({ value: state.get(String(key)) })
      },
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.value, {
      echoed: { echoed: "hi" },
      back: { value: { echoed: "hi" } },
      encoded: "aGk="
    });
    assert.deepEqual(result.logs, ["ran"]);
  });
});

test("sandbox code cannot reach fs, child processes, network, process or eval", async () => {
  await withWorkspace(async (dir) => {
    const attempts: [string, string][] = [
      ["fs import", "const fs = await import('node:fs'); return fs.readFileSync('/etc/hostname', 'utf8');"],
      [
        "child_process import",
        "const cp = await import('node:child_process'); return cp.execSync('echo hi').toString();"
      ],
      ["http import", "const http = await import('node:http'); return typeof http.get;"],
      ["process env", "return process.env;"],
      ["eval", "return eval('1 + 1');"],
      ["Function constructor", "return Function('return 1')();"],
      [
        "constructor-chain escape to process",
        "return stash.constructor('return typeof process')();"
      ],
      [
        "constructor-chain escape to fs",
        "const load = stash.constructor('return import(\"node:fs\")'); const fs = await load(); return fs.readFileSync('/etc/hostname', 'utf8');"
      ]
    ];
    for (const [label, code] of attempts) {
      const result = await runInSandbox({
        code,
        functions: { stash: async () => ({ stored: true }) },
        cwd: dir,
        timeoutMs: 10000
      });
      // The constructor-chain probe returns "undefined" rather than
      // throwing; everything else must fail outright. Neither may leak.
      if (label === "constructor-chain escape to process") {
        assert.equal(result.ok, true, label);
        assert.equal(result.value, "undefined", label);
      } else {
        assert.equal(result.ok, false, label + " should fail, got " + JSON.stringify(result.value));
      }
    }

    const globals = await runInSandbox({
      code: "return [typeof fetch, typeof process, typeof WebSocket, typeof require];",
      functions: {},
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(globals.ok, true, globals.error);
    assert.deepEqual(globals.value, ["undefined", "undefined", "undefined", "undefined"]);
  });
});
