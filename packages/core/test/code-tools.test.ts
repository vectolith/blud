import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import {
  CODE_TOOL_NAMES,
  extractSymbols,
  globMatch,
  registerCodeTools
} from "@blud/core/tools/code.js";
import { loadConfig } from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";

const execFileAsync = promisify(execFile);

interface Fixture {
  dir: string;
  workspaceDir: string;
  ctx: ToolContext;
  registry: ToolRegistry;
  write(rel: string, content: string): Promise<void>;
  read(rel: string): Promise<string>;
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  cleanup(): Promise<void>;
}

async function fixture(files: Record<string, string> = {}): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-code-"));
  const workspaceDir = join(dir, "ws");
  await mkdir(workspaceDir, { recursive: true });
  const write = async (rel: string, content: string) => {
    const abs = join(workspaceDir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };
  for (const [rel, content] of Object.entries(files)) await write(rel, content);
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const ctx: ToolContext = {
    workspaceDir,
    store,
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: workspaceDir })
  };
  const registry = new ToolRegistry();
  registerCodeTools(registry);
  return {
    dir, workspaceDir, ctx, registry, write,
    read: (rel) => readFile(join(workspaceDir, rel), "utf8"),
    call: (name, args = {}) => registry.call(name, args, ctx) as Promise<any>,
    cleanup: () => rm(dir, { recursive: true, force: true })
  };
}

const PROJECT: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "demo", main: "src/index.ts",
    scripts: { test: "node --test sum.test.mjs", build: "node build.mjs" },
    dependencies: { express: "^4.0.0" },
    devDependencies: { typescript: "^5.0.0" }
  }),
  "src/index.ts": [
    'import { add } from "./math.js";',
    'import express from "express";',
    "export function main(): number { return add(1, 2); }",
    "export class Server {}",
    "const helper = () => main();",
    "void express; void helper;"
  ].join("\n") + "\n",
  "src/math.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
  "app.py": "import os\n\ndef greet(name):\n    return 'hi ' + name\n\nclass Greeter:\n    def hello(self):\n        return greet('x')\n",
  "node_modules/dep/index.js": "module.exports = 'needle-in-deps';\n",
  ".env": "SECRET=needle-in-secret\n",
  "README.md": "# demo\nneedle in docs\n"
};

test("registration: code group, expected tools, no git push", async () => {
  const fx = await fixture();
  try {
    assert.deepEqual(fx.registry.names(), [...CODE_TOOL_NAMES].sort());
    for (const name of CODE_TOOL_NAMES) {
      assert.equal(fx.registry.get(name)?.group, "code", name);
      assert.ok((fx.registry.get(name)?.keywords ?? []).length > 0, name);
    }
    assert.equal(fx.registry.get("git_push"), undefined);
  } finally { await fx.cleanup(); }
});

test("globMatch and extractSymbols units", () => {
  assert.ok(globMatch("src/**/*.ts", "src/a/b.ts"));
  assert.ok(globMatch("src/**/*.ts", "src/a.ts"));
  assert.ok(!globMatch("src/*.ts", "src/a/b.ts"));
  assert.ok(globMatch("*.py", "deep/nested/app.py"));
  const symbols = extractSymbols("x.ts", "export async function go() {}\nclass Box {}\nconst run = () => 1;\n");
  assert.deepEqual(symbols.map((s) => s.name), ["go", "Box", "run"]);
  const py = extractSymbols("x.py", "def top():\n    pass\nclass C:\n    def method(self):\n        pass\n");
  assert.deepEqual(
    py.map((s) => [s.name, s.kind]),
    [["top", "function"], ["C", "class"], ["method", "method"]]
  );
});

test("repo_map: tree, languages, entry points, symbols, imports; skips deps/secrets", async () => {
  const fx = await fixture(PROJECT);
  try {
    const map = await fx.call("repo_map");
    assert.equal(map.root, ".");
    assert.ok(map.tree.includes("src/"));
    assert.ok(!map.tree.includes("node_modules"));
    const ts = map.languages.find((l: any) => l.language === "TypeScript");
    assert.equal(ts.files, 2);
    assert.ok(ts.lines > 0);
    const pkg = map.entryPoints.find((e: any) => e.kind === "package.json");
    assert.equal(pkg.name, "demo");
    assert.equal(pkg.scripts.test, "node --test sum.test.mjs");
    assert.deepEqual(pkg.dependencies, ["express"]);
    assert.ok(map.entryPoints.some((e: any) => e.path === "src/index.ts"));
    const indexSymbols = map.symbols.find((s: any) => s.file === "src/index.ts");
    assert.ok(indexSymbols.symbols.some((s: any) => s.name === "main" && s.kind === "function"));
    assert.ok(indexSymbols.symbols.some((s: any) => s.name === "Server" && s.kind === "class"));
    assert.ok(map.imports.external.some((e: any) => e.name === "express"));
    assert.ok(map.imports.internalSample.some((e: any) => e.to === "./math.js"));
    assert.ok(!JSON.stringify(map).includes("needle-in-secret"));

    const sub = await fx.call("repo_map", { path: "src" });
    assert.equal(sub.root, "src");
    assert.equal(sub.totalFiles, 2);
    await assert.rejects(() => fx.call("repo_map", { path: "../outside" }), /escapes the workspace/);
  } finally { await fx.cleanup(); }
});

test("code_search: literal, regex, glob, context; skips node_modules/.env/binary", async () => {
  const fx = await fixture({
    ...PROJECT,
    "src/notes.txt": "alpha\nbeta needle gamma\ndelta\n",
    "blob.bin": "needle\u0000binary"
  });
  try {
    const literal = await fx.call("code_search", { pattern: "needle" });
    const files = literal.matches.map((m: any) => m.file);
    assert.ok(files.includes("README.md"));
    assert.ok(files.includes("src/notes.txt"));
    assert.ok(!files.some((f: string) => f.includes("node_modules")));
    assert.ok(!files.includes(".env"));
    assert.ok(!files.includes("blob.bin"));

    const regex = await fx.call("code_search", { pattern: "add\\(\\d", regex: true });
    assert.ok(regex.matches.some((m: any) => m.file === "src/index.ts"));

    const globbed = await fx.call("code_search", { pattern: "needle", glob: "*.md" });
    assert.deepEqual(globbed.matches.map((m: any) => m.file), ["README.md"]);

    const withContext = await fx.call("code_search", {
      pattern: "beta needle", context: 1
    });
    assert.deepEqual(withContext.matches[0].before, ["alpha"]);
    assert.deepEqual(withContext.matches[0].after, ["delta"]);

    await assert.rejects(
      () => fx.call("code_search", { pattern: "(", regex: true }), /invalid regex/
    );
  } finally { await fx.cleanup(); }
});

test("symbol_search: definitions and references", async () => {
  const fx = await fixture(PROJECT);
  try {
    const result = await fx.call("symbol_search", { symbol: "add" });
    assert.deepEqual(result.definitions, [{ file: "src/math.ts", line: 1, kind: "function" }]);
    assert.ok(result.references.some((r: any) => r.file === "src/index.ts"));
    assert.ok(!result.references.some((r: any) => r.file === "src/math.ts" && r.line === 1));
    await assert.rejects(() => fx.call("symbol_search", { symbol: "a b" }), /plain identifier/);
  } finally { await fx.cleanup(); }
});

test("file_edit: find/replace, ambiguous, not-found, create, batch atomicity", async () => {
  const fx = await fixture({
    "a.txt": "one\ntwo\ntwo\nthree\n",
    "b.txt": "hello world\n"
  });
  try {
    const edited = await fx.call("file_edit", {
      path: "b.txt", find: "world", replace: "blud"
    });
    assert.equal(await fx.read("b.txt"), "hello blud\n");
    assert.match(edited.files[0].diff, /-hello world/);
    assert.match(edited.files[0].diff, /\+hello blud/);
    assert.equal(edited.files[0].action, "modify");

    await assert.rejects(
      () => fx.call("file_edit", { path: "a.txt", find: "two", replace: "2" }),
      /ambiguous.*2 occurrences/
    );
    const all = await fx.call("file_edit", {
      path: "a.txt", find: "two", replace: "2", replace_all: true
    });
    assert.equal(all.files[0].removedLines, 2);
    assert.equal(await fx.read("a.txt"), "one\n2\n2\nthree\n");

    await assert.rejects(
      () => fx.call("file_edit", { path: "a.txt", find: "nope", replace: "x" }),
      /not found/
    );

    const created = await fx.call("file_edit", {
      path: "new/deep/file.ts", create: "export const x = 1;\n"
    });
    assert.equal(created.files[0].action, "create");
    assert.equal(await fx.read("new/deep/file.ts"), "export const x = 1;\n");
    await assert.rejects(
      () => fx.call("file_edit", { path: "new/deep/file.ts", create: "again" }),
      /already exists/
    );

    // Batch is all-or-nothing: second edit fails, first must not land.
    await assert.rejects(
      () => fx.call("file_edit", {
        edits: [
          { path: "b.txt", find: "blud", replace: "changed" },
          { path: "a.txt", find: "missing", replace: "x" }
        ]
      }),
      /not found/
    );
    assert.equal(await fx.read("b.txt"), "hello blud\n");

    const batch = await fx.call("file_edit", {
      edits: [
        { path: "b.txt", find: "blud", replace: "team" },
        { path: "c.txt", create: "fresh\n" }
      ]
    });
    assert.equal(batch.files.length, 2);
    assert.equal(await fx.read("c.txt"), "fresh\n");
  } finally { await fx.cleanup(); }
});

test("file_edit: unified diff apply (modify + create), mismatch, traversal, secrets", async () => {
  const fx = await fixture({ "src/app.js": "const a = 1;\nconst b = 2;\nconsole.log(a + b);\n" });
  try {
    const diff = [
      "--- a/src/app.js",
      "+++ b/src/app.js",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      " console.log(a + b);",
      "--- /dev/null",
      "+++ b/src/new.js",
      "@@ -0,0 +1,1 @@",
      "+export const fresh = true;",
      ""
    ].join("\n");
    const result = await fx.call("file_edit", { diff });
    assert.equal(result.files.length, 2);
    assert.equal(await fx.read("src/app.js"), "const a = 1;\nconst b = 3;\nconsole.log(a + b);\n");
    assert.equal(await fx.read("src/new.js"), "export const fresh = true;\n");

    const bad = [
      "--- a/src/app.js", "+++ b/src/app.js", "@@ -1,1 +1,1 @@",
      "-const a = 999;", "+const a = 1000;", ""
    ].join("\n");
    await assert.rejects(() => fx.call("file_edit", { diff: bad }), /does not apply/);
    assert.match(await fx.read("src/app.js"), /const a = 1;/);

    await assert.rejects(
      () => fx.call("file_edit", { path: "../escape.txt", create: "x" }),
      /escapes the workspace/
    );
    await assert.rejects(
      () => fx.call("file_edit", { path: "/etc/passwd", create: "x" }),
      /absolute paths/
    );
    await assert.rejects(
      () => fx.call("file_edit", { path: ".env", create: "SECRET=1" }),
      /secret-looking/
    );
    const evilDiff = [
      "--- /dev/null", "+++ b/../escape.txt", "@@ -0,0 +1,1 @@", "+x", ""
    ].join("\n");
    await assert.rejects(() => fx.call("file_edit", { diff: evilDiff }), /escapes the workspace/);
  } finally { await fx.cleanup(); }
});

test("diagnostics: json/js/python errors structured, clean project ok, tsc when present", async () => {
  const fx = await fixture({
    "bad.json": "{ not json",
    "bad.js": "const x = ;\n",
    "bad.py": "def broken(:\n    pass\n",
    "good.js": "export const ok = 1;\n",
    "good.json": "{\"ok\": true}\n"
  });
  try {
    const result = await fx.call("diagnostics");
    assert.equal(result.ok, false);
    const bySource = Object.fromEntries(result.errors.map((e: any) => [e.source, e]));
    assert.equal(bySource.json.file, "bad.json");
    assert.equal(bySource.node.file, "bad.js");
    assert.match(bySource.node.message, /SyntaxError/);
    assert.equal(bySource.python.file, "bad.py");
    assert.equal(bySource.python.line, 1);
    assert.match(bySource.python.message, /SyntaxError/);

    const single = await fx.call("diagnostics", { path: "good.js" });
    assert.equal(single.ok, true);
    assert.equal(single.checked.node, 1);

    // Workspace-local tsc (fake binary) is used when tsconfig exists.
    await fx.write("tsconfig.json", "{}");
    await fx.write("main.ts", "const n: number = 'oops';\n");
    await fx.write(
      "node_modules/.bin/tsc",
      "#!/bin/sh\necho \"main.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\"\nexit 2\n"
    );
    await chmod(join(fx.workspaceDir, "node_modules/.bin/tsc"), 0o755);
    const withTsc = await fx.call("diagnostics");
    const tsError = withTsc.errors.find((e: any) => e.source === "typescript");
    assert.equal(tsError.file, "main.ts");
    assert.equal(tsError.line, 1);
    assert.match(tsError.message, /TS2322/);
  } finally { await fx.cleanup(); }
});

test("test_run: npm script pass/fail summaries, missing script, pytest detection error", async () => {
  const fx = await fixture({
    "package.json": JSON.stringify({
      name: "demo", type: "module",
      scripts: { test: "node --test sum.test.mjs", build: "node build.mjs" }
    }),
    "sum.test.mjs":
      "import { test } from 'node:test';\nimport assert from 'node:assert';\n" +
      "test('adds', () => assert.equal(1 + 1, 2));\n",
    "build.mjs": "console.log('built');\n"
  });
  try {
    const passed = await fx.call("test_run");
    assert.equal(passed.ok, true);
    assert.match(passed.summary, /1 pass/);

    const built = await fx.call("test_run", { script: "build" });
    assert.equal(built.ok, true);
    assert.match(built.output, /built/);

    await fx.write(
      "sum.test.mjs",
      "import { test } from 'node:test';\nimport assert from 'node:assert';\n" +
      "test('adds', () => assert.equal(1 + 1, 3));\n"
    );
    const failed = await fx.call("test_run");
    assert.equal(failed.ok, false);
    assert.match(failed.summary, /1 fail/);
    assert.ok(failed.output.length > 0);

    await assert.rejects(
      () => fx.call("test_run", { script: "lint" }),
      /no runnable 'lint'.*scripts: test, build/
    );
  } finally { await fx.cleanup(); }

  const bare = await fixture({ "readme.md": "nothing here\n" });
  try {
    await assert.rejects(() => bare.call("test_run"), /no pytest tests detected/);
  } finally { await bare.cleanup(); }
});

test("git tools: status/commit/log/diff, secret refusal, non-repo", async (t) => {
  const fx = await fixture({ "app.js": "console.log('v1');\n" });
  try {
    const notRepo = await fx.call("git_status");
    assert.equal(notRepo.isRepo, false);
    await assert.rejects(() => fx.call("git_log"), /not a git repository/);

    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: fx.workspaceDir });
    const status = await fx.call("git_status");
    if (status.error) {
      // This dev VM's git is a wrapper that needs /dev/fd; the bubblewrap
      // jail here has no /proc, so jailed git cannot parse repo config.
      // Production (real git binary, /proc mounted) is unaffected. Skip
      // rather than weaken the jail or bypass the wrapper.
      t.skip("jailed git unavailable in this environment: " + status.error);
      return;
    }
    assert.equal(status.isRepo, true);
    assert.equal(status.branch, "main");
    assert.deepEqual(status.untracked, ["app.js"]);
    assert.equal(status.clean, false);

    const emptyLog = await fx.call("git_log");
    assert.deepEqual(emptyLog.commits, []);

    // No git identity configured in the fixture: fallback identity kicks in.
    const committed = await fx.call("git_commit", { message: "feat: initial app" });
    assert.equal(committed.committed, true);
    assert.ok(committed.commit.length >= 7);
    assert.deepEqual(committed.files, ["app.js"]);

    const log = await fx.call("git_log");
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0].subject, "feat: initial app");

    const clean = await fx.call("git_status");
    assert.equal(clean.clean, true);
    await assert.rejects(
      () => fx.call("git_commit", { message: "nothing" }), /nothing to commit/
    );

    await fx.write("app.js", "console.log('v2');\n");
    const diff = await fx.call("git_diff");
    assert.match(diff.diff, /-console\.log\('v1'\)/);
    assert.match(diff.diff, /\+console\.log\('v2'\)/);
    assert.equal(diff.empty, false);

    // Secrets are never swept into a commit.
    await fx.write(".env", "SECRET=1\n");
    await assert.rejects(
      () => fx.call("git_commit", { message: "oops" }), /secret-looking.*\.env/
    );
    await fx.write(".gitignore", ".env\n");
    const second = await fx.call("git_commit", { message: "feat: v2" });
    assert.ok(second.files.includes("app.js"));
    assert.ok(!second.files.includes(".env"));
  } finally { await fx.cleanup(); }
});
