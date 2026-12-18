/**
 * Sweep coverage: config browser-chain/bounds and the git code tools
 * in a real repository.
 *
 * The git tests run with BLUD_JAIL=0 + NODE_ENV=development (the
 * ungated dev fallback; BLUD_ALLOW_UNJAILED=1 would make unjailed
 * subprocesses operator-only and refuse the tenant fixture) for this
 * test process only. That is deliberate: some dev hosts wrap `git` in
 * a shim that cannot run inside the bubblewrap jail (no /proc, /dev/fd
 * unavailable), so the jailed git suite skips there and the whole
 * status/diff/commit/log surface goes untested. The operator-masking
 * and secret guards under test are in the tool layer, not the jail;
 * jail confinement itself is covered by the computer package tests.
 * Env and the cached jail probe are restored after every test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { resetJailProbeForTests } from "@blud/computer/jail.js";
import {
  assertBootConfig,
  loadConfig,
  loadExecutionSafety,
  parseBrowserChain
} from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import {
  globMatch,
  makeUnifiedDiff,
  registerCodeTools
} from "@blud/core/tools/code.js";

const execFileAsync = promisify(execFile);

async function withUnjailed<T>(run: () => Promise<T>): Promise<T> {
  const previousJail = process.env.BLUD_JAIL;
  const previousAllow = process.env.BLUD_ALLOW_UNJAILED;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.BLUD_JAIL = "0";
  delete process.env.BLUD_ALLOW_UNJAILED;
  process.env.NODE_ENV = "development";
  resetJailProbeForTests();
  try {
    return await run();
  } finally {
    if (previousJail === undefined) delete process.env.BLUD_JAIL;
    else process.env.BLUD_JAIL = previousJail;
    if (previousAllow === undefined) delete process.env.BLUD_ALLOW_UNJAILED;
    else process.env.BLUD_ALLOW_UNJAILED = previousAllow;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    resetJailProbeForTests();
  }
}

interface Fixture {
  dir: string;
  workspaceDir: string;
  write(rel: string, content: string): Promise<void>;
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  hostGit(args: string[]): Promise<string>;
  cleanup(): Promise<void>;
}

async function fixture(accountId?: string): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-git-"));
  const workspaceDir = join(dir, "ws");
  await mkdir(workspaceDir, { recursive: true });
  const write = async (rel: string, content: string) => {
    const abs = join(workspaceDir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const ctx: ToolContext = {
    workspaceDir,
    store,
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: workspaceDir }),
    ...(accountId ? { accountId } : {})
  };
  const registry = new ToolRegistry();
  registerCodeTools(registry);
  return {
    dir,
    workspaceDir,
    write,
    call: (name, args = {}) => registry.call(name, args, ctx) as Promise<any>,
    hostGit: async (args) => {
      const { stdout } = await execFileAsync(
        "git",
        ["-c", "user.name=Host", "-c", "user.email=host@example.com", ...args],
        { cwd: workspaceDir }
      );
      return stdout;
    },
    cleanup: () => rm(dir, { recursive: true, force: true })
  };
}

/* ------------------------------ config ------------------------------ */

test("config parseBrowserChain: entries, dedupe, loopback, skipped lanes", () => {
  const env = { LANE_A: "tok-a", LANE_B: "tok-b" };
  assert.deepEqual(parseBrowserChain(undefined, env), []);
  assert.deepEqual(parseBrowserChain("  ", env), []);

  const chain = parseBrowserChain(
    " lane-a | wss://a.example/cdp/ | LANE_A | apiKey ," +
      "lane-a|wss://a.example/cdp|LANE_A|apiKey," + // exact duplicate: dropped
      "lane-b|wss://b.example|LANE_B," +
      "local|ws://127.0.0.1:9222|LOCAL_TOKEN," + // loopback needs no token
      "gone|wss://gone.example|MISSING_TOKEN," + // optional lane: skipped
      ",",
    env
  );
  assert.deepEqual(
    chain.map((entry) => [entry.name, entry.endpoint, entry.tokenParam]),
    [
      ["lane-a", "wss://a.example/cdp", "apiKey"],
      ["lane-b", "wss://b.example", "token"],
      ["local", "ws://127.0.0.1:9222", "token"]
    ]
  );
  assert.equal(chain[0]?.token, "tok-a");
  assert.equal(chain[2]?.token, "");

  // Same name/endpoint under a different token env is a distinct lane.
  const distinct = parseBrowserChain(
    "lane|wss://a.example|LANE_A,lane|wss://a.example|LANE_B",
    env
  );
  assert.equal(distinct.length, 2);
});

test("config parseBrowserChain: malformed entries fail at boot, loudly", () => {
  const env = { TOK: "secret" };
  assert.throws(() => parseBrowserChain("broken", env), /name\|wss:\/\/endpoint\|TOKEN_ENV/);
  assert.throws(
    () => parseBrowserChain("a|wss://a.example|TOK|token|extra", env),
    /name\|wss:\/\/endpoint/
  );
  assert.throws(() => parseBrowserChain("|wss://a.example|TOK", env), /name\|wss/);
  assert.throws(() => parseBrowserChain("a|not a url|TOK", env), /not a valid URL/);
  assert.throws(
    () => parseBrowserChain("a|https://a.example|TOK", env),
    /must be ws\(s\):\/\//
  );
  assert.throws(
    () => parseBrowserChain("a|ws://a.example|TOK", env),
    /must be wss:\/\/ unless loopback/
  );
  assert.throws(
    () => parseBrowserChain("a|wss://user:pass@a.example|TOK", env),
    /must not carry credentials/
  );
  assert.throws(
    () => parseBrowserChain("a|wss://a.example|TOK|bad param!", env),
    /tokenParam is invalid/
  );
  assert.throws(
    () => parseBrowserChain("a|wss://a.example|MISSING", env),
    /every entry was skipped/
  );
  // The token value itself never appears in an error message.
  try {
    parseBrowserChain("a|https://a.example|TOK", env);
    assert.fail("expected throw");
  } catch (error) {
    assert.ok(!String(error).includes("secret"));
  }
});

test("config bounds: clamps warn, hard bounds throw, zero disables", () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    const clamped = loadConfig({
      BLUD_MODEL_TIMEOUT_MS: "999999999",
      BLUD_EXEC_TIMEOUT_MS: "60000",
      BLUD_EXEC_MAX_TIMEOUT_MS: "150",
      BLUD_MODEL_MAX_TOKENS: "24000",
      BLUD_MAX_CONTEXT_TOKENS: "24000",
      BLUD_TURN_TIMEOUT_MS: "0",
      BLUD_INPUT_TOKENS_PER_MINUTE: "0",
      BLUD_BROWSER_CHAIN: "lane|wss://a.example|TOK",
      TOK: "tok"
    });
    assert.equal(clamped.model.timeoutMs, 3_600_000, "timer clamped to ceiling");
    assert.equal(clamped.model.firstByteTimeoutMs, 3_600_000);
    assert.equal(clamped.exec.timeoutMs, 150, "exec timeout clamped to its ceiling");
    assert.equal(clamped.agent.turnTimeoutMs, 0, "zero disables the turn deadline");
    assert.equal(clamped.agent.inputTokensPerMinute, 0);
    assert.equal(clamped.browser.chain.length, 1, "browser chain wired through loadConfig");
    assert.ok(warnings.some((line) => /BLUD_MODEL_TIMEOUT_MS.*clamped/.test(line)));
    assert.ok(warnings.some((line) => /BLUD_EXEC_TIMEOUT_MS.*clamped/.test(line)));
    assert.ok(warnings.some((line) => /BLUD_MODEL_MAX_TOKENS.*crowd out/.test(line)));
  } finally {
    console.warn = originalWarn;
  }

  assert.throws(() => loadConfig({ BLUD_PORT: "70000" }), /BLUD_PORT must be at most 65535/);
  assert.throws(() => loadConfig({ BLUD_MAX_STEPS: "257" }), /BLUD_MAX_STEPS must be at most 256/);
  assert.throws(
    () => loadConfig({ BLUD_BROWSER_MAX_SESSIONS: "0" }),
    /BLUD_BROWSER_MAX_SESSIONS must be a positive integer/
  );
  assert.throws(
    () => loadConfig({ BLUD_TURN_TIMEOUT_MS: "-1" }),
    /BLUD_TURN_TIMEOUT_MS must be a non-negative integer/
  );
  assert.throws(
    () => loadConfig({ BLUD_EXEC_MAX_BYTES: "1.5" }),
    /BLUD_EXEC_MAX_BYTES must be a positive integer/
  );
  // Identity is capped so a huge env value cannot eat the context budget.
  assert.equal(loadConfig({ BLUD_IDENTITY: "x".repeat(9000) }).agent.identity.length, 8000);
});

test("config assertBootConfig: loopback needs no key, remote does", () => {
  for (const baseUrl of [
    "http://127.0.0.1:8080/v1",
    "http://127.5.0.9:8080/v1",
    "http://localhost:8080/v1",
    "http://[::1]:8080/v1",
    "http://0.0.0.0:8080/v1"
  ]) {
    assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: baseUrl }));
  }
  assert.throws(
    () => assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: "https://api.example.com/v1" })),
    /BLUD_MODEL_API_KEY is required/
  );
  const badUrl = loadConfig({});
  badUrl.model.baseUrl = "not a url";
  assert.throws(() => assertBootConfig(badUrl), /not a valid URL/);
  const badScheme = loadConfig({});
  badScheme.model.baseUrl = "ftp://api.example.com/v1";
  assert.throws(() => assertBootConfig(badScheme), /must be http\(s\)/);
});

test("loadExecutionSafety: override file is bounded, missing override falls back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-safety-"));
  try {
    const big = join(dir, "safety.md");
    await writeFile(big, "# Rules\n" + "x".repeat(9000));
    const bounded = loadExecutionSafety({ BLUD_EXECUTION_SAFETY_PATH: big });
    assert.equal(bounded.length, 8000);
    assert.ok(bounded.startsWith("# Rules"));

    const empty = join(dir, "empty.md");
    await writeFile(empty, "   \n");
    const fallback = loadExecutionSafety({ BLUD_EXECUTION_SAFETY_PATH: empty });
    assert.ok(fallback.length > 0, "never returns empty");
    const missing = loadExecutionSafety({
      BLUD_EXECUTION_SAFETY_PATH: join(dir, "does-not-exist.md")
    });
    assert.ok(missing.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* --------------------------- code pure caps --------------------------- */

test("code caps: glob **, coarse huge diff, diff line cap", () => {
  assert.ok(globMatch("src/**", "src/a/b/c.ts"));
  assert.ok(globMatch("**.ts", "deep/nested/x.ts"));
  assert.ok(!globMatch("src/**", "other/x.ts"));

  const before = Array.from({ length: 2100 }, (_, i) => "old " + i).join("\n");
  const after = Array.from({ length: 2100 }, (_, i) => "new " + i).join("\n");
  const coarse = makeUnifiedDiff("big.txt", before, after);
  assert.match(coarse, /@@ -1,2100 \+1,2100 @@/);
  assert.match(coarse, /diff truncated/);
  assert.ok(coarse.split("\n").length <= 205, "coarse diff stays bounded");

  const many = Array.from({ length: 60 }, (_, i) => "line " + i).join("\n");
  const changed = many.replace("line 30", "line thirty");
  const capped = makeUnifiedDiff("x.txt", many, changed, 5);
  assert.ok(capped.endsWith("… (diff truncated)"));
  assert.ok(capped.split("\n").length <= 6);
});

/* ------------------------------ git tools ------------------------------ */

test("git tools: operator root masks accounts/, full lifecycle", async () => {
  await withUnjailed(async () => {
    const fx = await fixture();
    try {
      await fx.write("app.js", "console.log('v1');\n");
      await fx.write("accounts/tenant-1/secret.js", "const tenant = true;\n");
      await fx.write(".tmp/scratch.txt", "jail scratch\n");

      const notRepo = await fx.call("git_status");
      assert.equal(notRepo.isRepo, false);
      assert.match(notRepo.note, /not a git repository/);
      await assert.rejects(() => fx.call("git_log"), /not a git repository/);
      await assert.rejects(() => fx.call("git_diff"), /not a git repository/);

      await fx.hostGit(["init", "-q", "-b", "main"]);
      const status = await fx.call("git_status");
      assert.equal(status.isRepo, true);
      assert.equal(status.branch, "main");
      assert.deepEqual(status.untracked, ["app.js"], "accounts/ and .tmp/ hidden");
      assert.equal(status.clean, false);

      const emptyLog = await fx.call("git_log");
      assert.deepEqual(emptyLog.commits, []);
      assert.match(emptyLog.note, /no commits yet/);

      // Commit-all must not sweep tenant files or scratch into history.
      const committed = await fx.call("git_commit", { message: "feat: initial" });
      assert.equal(committed.committed, true);
      assert.deepEqual(committed.files, ["app.js"]);
      assert.match(committed.author ?? "", /fallback identity/);
      const shown = await fx.hostGit(["show", "--name-only", "--pretty=format:"]);
      assert.ok(!shown.includes("accounts/"), shown);
      assert.ok(!shown.includes(".tmp/"), shown);

      const log = await fx.call("git_log", { limit: 999 });
      assert.equal(log.commits.length, 1);
      assert.equal(log.commits[0].subject, "feat: initial");
      assert.ok(log.commits[0].hash.length >= 7);

      const clean = await fx.call("git_status");
      assert.equal(clean.clean, true, "hidden accounts/ does not dirty status");
      await assert.rejects(
        () => fx.call("git_commit", { message: "nothing" }),
        /nothing to commit/
      );

      // Diff: unstaged, file-scoped, staged, and truncated at the cap.
      await fx.write("app.js", "console.log('v2');\n" + "x".repeat(2000) + "\n");
      const diff = await fx.call("git_diff");
      assert.match(diff.diff, /-console\.log\('v1'\)/);
      assert.equal(diff.empty, false);
      const truncated = await fx.call("git_diff", { max_chars: 1 });
      assert.equal(truncated.truncated, true);
      assert.ok(truncated.diff.length <= 560, "max_chars clamped to >=500, then capped");
      const stagedEmpty = await fx.call("git_diff", { staged: true });
      assert.equal(stagedEmpty.empty, true);
      await fx.hostGit(["add", "app.js"]);
      const staged = await fx.call("git_diff", { staged: true, file: "app.js" });
      assert.match(staged.diff, /\+console\.log\('v2'\)/);
      await fx.hostGit(["reset", "--quiet"]);

      // Ahead count + detached HEAD reporting.
      await fx.hostGit(["remote", "add", "origin", "https://93.184.216.34/x.git"]);
      await fx.call("git_commit", { message: "feat: v2", paths: ["app.js"] });
      await fx.hostGit(["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
      await fx.hostGit(["branch", "--set-upstream-to=origin/main"]);
      const tracking = await fx.call("git_status");
      assert.equal(tracking.ahead, 1);
      assert.equal(tracking.behind, 0);
      await fx.hostGit(["checkout", "-q", "--detach", "HEAD"]);
      const detached = await fx.call("git_status");
      assert.equal(detached.branch, "(detached HEAD)");
      await fx.hostGit(["checkout", "-q", "main"]);
    } finally {
      await fx.cleanup();
    }
  });
});

test("git tools: secret and tenant commit guards", async () => {
  await withUnjailed(async () => {
    const fx = await fixture();
    try {
      await fx.write("app.js", "console.log('v1');\n");
      await fx.write("accounts/tenant-1/secret.js", "const tenant = true;\n");
      await fx.hostGit(["init", "-q", "-b", "main"]);
      await fx.call("git_commit", { message: "initial" });

      // Argument validation before anything is staged.
      await assert.rejects(() => fx.call("git_commit", { message: "  " }), /must not be empty/);
      await assert.rejects(
        () => fx.call("git_commit", { message: "x".repeat(2001) }),
        /too long/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: "app.js" }),
        /paths must be an array of strings/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: [42] }),
        /paths must be an array of strings/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: [] }),
        /paths must not be empty/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: ["accounts/tenant-1/secret.js"] }),
        /refusing to commit tenant workspace files/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: ["./accounts/tenant-1/secret.js"] }),
        /refusing to commit tenant workspace files/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: [".env"] }),
        /refusing to commit a secret-looking file/
      );
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: ["missing.txt"] }),
        /git add failed/
      );

      // Untracked secret blocks commit-all with a fixable message.
      await fx.write("app.js", "console.log('v2');\n");
      await fx.write(".env", "SECRET=do-not-commit\n");
      await assert.rejects(
        () => fx.call("git_commit", { message: "oops" }),
        /secret-looking file\(s\): \.env/
      );
      // Diff never carries the secret, and names what it excluded once staged.
      await fx.hostGit(["add", "-f", ".env", "app.js"]);
      const stagedDiff = await fx.call("git_diff", { staged: true });
      assert.deepEqual(stagedDiff.excludedSecretFiles, [".env"]);
      assert.ok(!stagedDiff.diff.includes("do-not-commit"));
      assert.match(stagedDiff.diff, /v2/);
      // A pre-staged secret blocks even an explicit-paths commit.
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: ["app.js"] }),
        /secret-looking file\(s\) already staged: \.env/
      );
      await fx.hostGit(["reset", "--quiet"]);
      await rm(join(fx.workspaceDir, ".env"));

      // A pre-staged tenant file blocks an explicit-paths commit too.
      await fx.hostGit(["add", "-f", "accounts/tenant-1/secret.js"]);
      await assert.rejects(
        () => fx.call("git_commit", { message: "m", paths: ["app.js"] }),
        /tenant workspace file\(s\) already staged/
      );
      await fx.hostGit(["reset", "--quiet"]);

      const second = await fx.call("git_commit", { message: "feat: v2", paths: ["app.js"] });
      assert.deepEqual(second.files, ["app.js"]);
    } finally {
      await fx.cleanup();
    }
  });
});

test("git tools: tenant repo classification, broken .git, secret-only diff", async () => {
  await withUnjailed(async () => {
    const fx = await fixture("acct-1");
    try {
      await fx.write("app.js", "console.log('v1');\n");
      await fx.write("staged.txt", "staged\n");
      await fx.hostGit(["init", "-q", "-b", "main"]);
      await fx.hostGit(["config", "user.name", "Tenant"]);
      await fx.hostGit(["config", "user.email", "tenant@example.com"]);
      const committed = await fx.call("git_commit", { message: "initial" });
      assert.equal(committed.author, undefined, "configured identity is used as-is");

      await fx.write("app.js", "console.log('v2');\n");
      await fx.write("new.txt", "new\n");
      await fx.hostGit(["add", "new.txt"]);
      await fx.write("untracked.txt", "untracked\n");
      const status = await fx.call("git_status");
      assert.deepEqual(status.staged, ["new.txt"]);
      assert.deepEqual(status.unstaged, ["app.js"]);
      assert.deepEqual(status.untracked, ["untracked.txt"]);
      assert.deepEqual(status.counts, { staged: 1, unstaged: 1, untracked: 1 });

      // A tracked secret changed alone: diff is empty, secret named.
      await fx.hostGit(["reset", "--quiet"]);
      await rm(join(fx.workspaceDir, "new.txt"));
      await rm(join(fx.workspaceDir, "untracked.txt"));
      await fx.call("git_commit", { message: "feat: v2", paths: ["app.js"] });
      await fx.write(".env", "SECRET=one\n");
      await fx.hostGit(["add", "-f", ".env"]);
      await fx.hostGit(["commit", "-q", "-m", "host committed env"]);
      await fx.write(".env", "SECRET=two\n");
      const secretOnly = await fx.call("git_diff");
      assert.equal(secretOnly.empty, true);
      assert.equal(secretOnly.diff, "");
      assert.deepEqual(secretOnly.excludedSecretFiles, [".env"]);
      assert.ok(!JSON.stringify(secretOnly).includes("SECRET=two"));

      // Broken .git is reported as a git failure, not "not a repository".
      await fx.write("broken/.git", "gitdir: /nonexistent/xyz\n");
      const broken = await fx.call("git_status", { path: "broken" });
      assert.equal(broken.isRepo, false);
      assert.match(broken.error ?? "", /git failed/);
      await assert.rejects(() => fx.call("git_log", { path: "broken" }), /git failed/);

      // Subdirectory project paths resolve and report their root.
      await mkdir(join(fx.workspaceDir, "sub"), { recursive: true });
      const sub = await fx.call("git_status", { path: "sub" });
      assert.equal(sub.root, "sub");
      assert.equal(sub.isRepo, true, "a subdirectory of a repo is in the repo");
      const readme = await readFile(join(fx.workspaceDir, "app.js"), "utf8");
      assert.match(readme, /v2/);
    } finally {
      await fx.cleanup();
    }
  });
});
