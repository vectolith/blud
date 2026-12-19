import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import {
  DEFAULT_EXECUTION_SAFETY, loadConfig, loadExecutionSafety, parseModelChain
} from "@blud/core/config.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { numberArg, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerAppTools } from "@blud/core/tools/apps.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import {
  extractImports, makeUnifiedDiff, registerCodeTools, type CodeExecFn
} from "@blud/core/tools/code.js";
import { MAX_CSV_CHARS, parseCsv, parseNumber } from "@blud/core/tools/data.js";
import { normalizeGitHubApiPath, registerGitHubTools } from "@blud/core/tools/github.js";
import { registerMediaTools } from "@blud/core/tools/media.js";
import { registerPersonalTools } from "@blud/core/tools/personal.js";
import {
  decodeEntities, htmlToText, registerWebTools, type FetchFn
} from "@blud/core/tools/web.js";
import type { ExecResult } from "@blud/computer/exec.js";
import type { FetchOptions, FetchResult } from "@blud/computer/http.js";

/**
 * Coverage-to-100% (core tools + core misc): the branches the rest of
 * the suite never reached — validation caps, refusal paths, hostile
 * filesystem shapes, provider failure payloads, and the scheduler /
 * store edges. Hermetic: temp dirs, scripted fetch/exec seams, no
 * network. Every assertion is on observable behaviour (result shape,
 * error message, files left behind), not merely "it ran".
 */

const execFileAsync = promisify(execFile);
type Rec = Record<string, any>;

async function tempDir(prefix = "blud-cov100b-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function ctxFor(workspaceDir: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceDir,
    store: undefined as unknown as Store,
    config: loadConfig({}),
    ...overrides
  };
}

async function write(root: string, rel: string, content: string): Promise<void> {
  const abs = join(root, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ config */

// Must run first in this file: it populates the module-level cache with
// the embedded copy, which later loadConfig({}) calls then reuse.
test("config: execution safety falls back to the embedded copy when no file exists", async () => {
  const dir = await tempDir();
  try {
    const missing = join(dir, "no-such-dir", "execution-safety.md");
    const loaded = loadExecutionSafety({}, [missing]);
    assert.equal(loaded, DEFAULT_EXECUTION_SAFETY);
    assert.ok(loaded.length > 0, "never returns empty");
    // Cached: a second no-override call returns the same embedded copy
    // even though the default search paths would find the repo file.
    assert.equal(loadExecutionSafety({}), DEFAULT_EXECUTION_SAFETY);
    // An override file still wins over the cache.
    const override = join(dir, "safety.md");
    await writeFile(override, "  custom safety text  \n");
    assert.equal(
      loadExecutionSafety({ BLUD_EXECUTION_SAFETY_PATH: override }, [missing]),
      "custom safety text"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config: loopback model chain needs no key, remote chain without key is skipped", () => {
  const local = parseModelChain("http://127.0.0.1:11434/v1|llama|MISSING_KEY|0", {});
  assert.equal(local.length, 1);
  assert.equal(local[0]?.model, "llama");
  assert.equal(local[0]?.apiKey, "");
  const v6 = parseModelChain("http://[::1]:11434/v1|llama|MISSING_KEY|0", {});
  assert.equal(v6.length, 1);
  assert.throws(
    () => parseModelChain("https://api.example.com/v1|m|MISSING_KEY|0", {}),
    /every entry was skipped/
  );
});

/* --------------------------------------------------------------- scheduler */

test("scheduler: staggered second fire can be cancelled before it runs; isRunning tracks claims", async () => {
  const scheduler = new Scheduler();
  const fired: string[] = [];
  scheduler.schedule("first", "* * * * *", async () => { fired.push("first"); });
  scheduler.schedule("second", "* * * * *", async () => { fired.push("second"); });
  assert.equal(scheduler.isRunning("first"), false);
  assert.equal(scheduler.isRunning("nope"), false);

  scheduler.tick(new Date("2026-01-01T00:00:10Z"));
  // Both claimed synchronously; the second is staggered by 25ms.
  assert.equal(scheduler.isRunning("first"), true);
  assert.equal(scheduler.isRunning("second"), true);
  // Cancelling inside the stagger window must stop the delayed run.
  assert.equal(scheduler.unschedule("second"), true);

  await sleep(80);
  assert.deepEqual(fired, ["first"], "cancelled staggered entry never fires");
  assert.equal(scheduler.isRunning("first"), false, "claim released after run");
  assert.equal(scheduler.isRunning("second"), false);
  assert.deepEqual(scheduler.list(), [{ id: "first", expression: "* * * * *" }]);
});

/* ------------------------------------------------------------ sqlite store */

test("sqlite store: malformed (valid JSON, wrong shape) rows are quarantined, summaries skip them", async () => {
  const dir = await tempDir();
  const path = join(dir, "store.db");
  const logs: string[] = [];
  const store = new SqliteStore(path, (message) => logs.push(message));
  await store.init();
  try {
    await store.put("notes", { id: "good", text: "hi" });
    await store.put("sessions", {
      id: "s-good", channel: "web",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T01:00:00.000Z",
      messages: [{ role: "user", content: "hello there" }]
    });
    // Rows a torn/foreign write could leave: parseable JSON, no usable id,
    // and a session missing the fields summaries project.
    const raw = new DatabaseSync(path);
    const insert = raw.prepare(
      "insert into entities (table_name, id, value, updated_at) values (?, ?, ?, ?)"
    );
    insert.run("notes", "bad-shape", JSON.stringify({ x: 1 }), "2026-01-01");
    insert.run("notes", "bad-scalar", "42", "2026-01-01");
    insert.run("sessions", "s-bad", JSON.stringify({ id: "s-bad" }), "2026-01-01");
    raw.close();

    assert.deepEqual(
      (await store.list<{ id: string }>("notes")).map((n) => n.id),
      ["good"]
    );
    assert.equal(await store.get("notes", "bad-shape"), undefined);
    assert.ok(logs.some((l) => l.includes("malformed row notes/bad-shape")), logs.join("\n"));
    assert.ok(logs.some((l) => l.includes("malformed row notes/bad-scalar")), logs.join("\n"));

    const summaries = await store.listSessionSummaries({});
    assert.deepEqual(summaries.map((s) => s.id), ["s-good"]);
    assert.equal(summaries[0]?.preview, "hello there");
    assert.equal(summaries[0]?.messageCount, 1);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("sqlite store: a failing lookup-key backfill rolls back and can be retried", async () => {
  const dir = await tempDir();
  const path = join(dir, "legacy.db");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "create table entities (seq integer primary key autoincrement, table_name text not null," +
        " id text not null, value text not null, updated_at text not null)"
    );
    legacy.prepare(
      "insert into entities (table_name, id, value, updated_at) values (?, ?, ?, ?)"
    ).run(
      "sessions", "s1",
      JSON.stringify({ id: "s1", channel: "slack", externalId: "C1" }),
      "2026-01-01"
    );
    // Any UPDATE aborts: the backfill transaction must roll back whole.
    legacy.exec(
      "create trigger boom before update on entities " +
        "begin select raise(abort, 'backfill boom'); end"
    );
    legacy.close();

    const store = new SqliteStore(path, () => undefined);
    await assert.rejects(store.init(), /backfill boom/);
    await store.close();

    const check = new DatabaseSync(path);
    const row = check.prepare(
      "select lookup_key from entities where id = 's1'"
    ).get() as { lookup_key: string | null };
    assert.equal(row.lookup_key, null, "rolled back: no partial backfill");
    check.exec("drop trigger boom");
    check.close();

    const retry = new SqliteStore(path, () => undefined);
    await retry.init();
    try {
      const found = await retry.findSession<{ id: string }>({
        channel: "slack", externalId: "C1"
      });
      assert.equal(found?.id, "s1", "retry after fixing the cause backfills");
    } finally {
      await retry.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------- file store */

/** Seed a table log: `distinct` ids plus repeat updates of id-0. */
async function seedLog(root: string, table: string, distinct: number, repeats: number): Promise<void> {
  const lines: string[] = [];
  for (let i = 0; i < distinct; i += 1) {
    lines.push(JSON.stringify({ op: "put", id: "id-" + i, value: { id: "id-" + i, n: i } }));
  }
  for (let i = 0; i < repeats; i += 1) {
    lines.push(JSON.stringify({ op: "put", id: "id-0", value: { id: "id-0", n: 1000 + i } }));
  }
  await write(root, join(table, "log.jsonl"), lines.join("\n") + "\n");
}

async function logLineCount(root: string, table: string): Promise<number> {
  const text = await readFile(join(root, table, "log.jsonl"), "utf8");
  return text.split("\n").filter(Boolean).length;
}

test("file store: put auto-compacts once the append threshold is crossed", async () => {
  const dir = await tempDir();
  const root = join(dir, "store");
  await seedLog(root, "notes", 200, 50);
  const store = new FileStore(root);
  await store.init();
  try {
    assert.equal(await logLineCount(root, "notes"), 250);
    const saved = await store.put("notes", { id: "id-0", n: 4242 });
    assert.equal(saved.n, 4242);
    // Snapshot keeps exactly the live set; the triggering record survives.
    assert.equal(await logLineCount(root, "notes"), 200);
    assert.deepEqual(await store.get("notes", "id-0"), { id: "id-0", n: 4242 });
    assert.equal((await store.list("notes")).length, 200);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("file store: remove auto-compacts once the append threshold is crossed", async () => {
  const dir = await tempDir();
  const root = join(dir, "store");
  await seedLog(root, "notes", 200, 50);
  const store = new FileStore(root);
  await store.init();
  try {
    assert.equal(await store.remove("notes", "id-199"), true);
    assert.equal(await logLineCount(root, "notes"), 199);
    assert.equal(await store.get("notes", "id-199"), undefined);
    assert.deepEqual(await store.get("notes", "id-0"), { id: "id-0", n: 1049 });
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------- tools */

test("numberArg: numeric strings parse, junk falls back", () => {
  assert.equal(numberArg({ n: "42.5" }, "n", 7), 42.5);
  assert.equal(numberArg({ n: " -3 " }, "n", 7), -3);
  assert.equal(numberArg({ n: "soon" }, "n", 7), 7);
  assert.equal(numberArg({ n: "Infinity" }, "n", 7), 7);
  assert.equal(numberArg({}, "n", 7), 7);
});

/* -------------------------------------------------------------------- apps */

test("app_create: fields and overwrite validation", async () => {
  const dir = await tempDir();
  const tools = new ToolRegistry();
  registerAppTools(tools);
  const ctx = ctxFor(join(dir, "ws"));
  try {
    await assert.rejects(
      tools.call("app_create", { name: "x", fields: [] }, ctx),
      /fields must be an array of 1-20/
    );
    await assert.rejects(
      tools.call("app_create", { name: "x", fields: "title" }, ctx),
      /fields must be an array of 1-20/
    );
    await assert.rejects(
      tools.call("app_create", {
        name: "x",
        fields: Array.from({ length: 21 }, (_, i) => ({ name: "f" + i, type: "string" }))
      }, ctx),
      /fields must be an array of 1-20/
    );
    await assert.rejects(
      tools.call("app_create", { name: "x", fields: [{ name: "when", type: "date" }] }, ctx),
      /fields\[0\]\.type must be string, text, number or boolean/
    );
    await assert.rejects(
      tools.call("app_create", { name: "x", overwrite: "yes" }, ctx),
      /overwrite must be a boolean/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("app_create: refuses to scaffold through a symlinked app dir", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  const elsewhere = join(ws, "elsewhere");
  await mkdir(join(ws, "apps"), { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  await symlink("../elsewhere", join(ws, "apps", "evil"));
  const tools = new ToolRegistry();
  registerAppTools(tools);
  try {
    await assert.rejects(
      tools.call("app_create", { name: "evil", overwrite: true }, ctxFor(ws)),
      /refusing to follow symlinked path component: apps\/evil\//
    );
    assert.deepEqual(await readdir(elsewhere), [], "nothing written through the link");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("app_files: refuses to zip apps over the file-count and byte caps", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  const tools = new ToolRegistry();
  registerAppTools(tools);
  const ctx = ctxFor(ws);
  try {
    const big = join(ws, "apps", "big");
    await mkdir(big, { recursive: true });
    for (let base = 0; base < 2001; base += 250) {
      await Promise.all(
        Array.from({ length: Math.min(250, 2001 - base) }, (_, i) =>
          writeFile(join(big, "f" + (base + i) + ".txt"), ""))
      );
    }
    await assert.rejects(
      tools.call("app_files", { name: "big" }, ctx),
      /app has more than 2000 files; refusing to zip/
    );

    const huge = join(ws, "apps", "huge");
    await mkdir(huge, { recursive: true });
    await writeFile(join(huge, "blob.bin"), "");
    await truncate(join(huge, "blob.bin"), 32 * 1024 * 1024 + 1);
    await assert.rejects(
      tools.call("app_files", { name: "huge" }, ctx),
      /app files exceed 33554432 bytes; refusing to zip/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------------- builtin */

test("http_fetch: success maps the fetch result and forwards method/headers/body/limits", async () => {
  const calls: { url: string; options: FetchOptions }[] = [];
  const fetchFn: FetchFn = async (url, options) => {
    calls.push({ url, options });
    return {
      url: "https://example.com/final", status: 201, contentType: "application/json",
      text: "{\"ok\":true}", truncated: true, bytes: 11
    } satisfies FetchResult;
  };
  const tools = new ToolRegistry();
  registerComputerTools(tools, fetchFn);
  const ctx = ctxFor("/tmp");
  const result = await tools.call("http_fetch", {
    url: "https://example.com/submit", method: "POST",
    headers: { "x-test": "1" }, body: "payload"
  }, ctx) as Rec;
  assert.deepEqual(result, {
    url: "https://example.com/final", status: 201, contentType: "application/json",
    truncated: true, bytes: 11, text: "{\"ok\":true}"
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://example.com/submit");
  assert.equal(calls[0]?.options.method, "POST");
  assert.deepEqual(calls[0]?.options.headers, { "x-test": "1" });
  assert.equal(calls[0]?.options.body, "payload");
  assert.equal(calls[0]?.options.timeoutMs, ctx.config.fetch.timeoutMs);
  assert.equal(calls[0]?.options.maxBytes, ctx.config.fetch.maxBytes);
});

/* -------------------------------------------------------------------- data */

test("data: csv size/delimiter guards and parenthesised negatives", () => {
  assert.throws(
    () => parseCsv("a\n" + "x".repeat(MAX_CSV_CHARS)),
    /csv input too large/
  );
  for (const delimiter of [";;", "\"", "\n", "\r", ""]) {
    assert.throws(
      () => parseCsv("a;b\n1;2", { delimiter }),
      /delimiter must be a single character/,
      JSON.stringify(delimiter)
    );
  }
  assert.equal(parseNumber("(1,234.50)"), -1234.5);
  assert.equal(parseNumber("($2,000)"), -2000);
  assert.equal(parseNumber("(not a number)"), undefined);
  const table = parseCsv("amount\n(5)\n10\n");
  assert.deepEqual(table.rows, [["(5)"], ["10"]]);
});

/* ------------------------------------------------------------------ github */

test("github: encoded backslash/control in API path is refused after decoding", () => {
  for (const path of ["/repos/%5c..%5cuser", "/user/%00keys", "/%1fuser"]) {
    assert.throws(
      () => normalizeGitHubApiPath(path),
      /invalid GitHub API path/,
      path
    );
  }
  // The clean spelling of the same endpoint still normalizes.
  assert.deepEqual(normalizeGitHubApiPath("/repos/o/r"), {
    decoded: "/repos/o/r", wire: "/repos/o/r"
  });
});

test("github: a non-JSON success body is surfaced as status+text, not a crash", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const ctx = ctxFor("/tmp", { connectionToken: async () => "test-token" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("plain text, not json", { status: 200 })) as typeof fetch;
  try {
    // github_whoami maps fields off the {status, text} fallback: all null.
    const result = await tools.call("github_whoami", {}, ctx) as Rec;
    assert.deepEqual(result, { login: null, name: null, email: null, publicRepos: null });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------------- media */

test("media: markdown hr/blockquote render in HTML documents", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  const tools = new ToolRegistry();
  registerMediaTools(tools);
  try {
    const result = await tools.call("document_create", {
      title: "Notes",
      format: "html",
      content: "# Title\n\nbefore\n\n---\n\n> quoted <b>text</b>\n\nafter\n"
    }, ctxFor(ws)) as Rec;
    const html = await readFile(join(ws, result.path), "utf8");
    assert.ok(html.includes("<hr>"), html);
    assert.ok(html.includes("<blockquote>quoted &lt;b&gt;text&lt;/b&gt;</blockquote>"), html);
    assert.ok(html.indexOf("before") < html.indexOf("<hr>"));
    assert.ok(html.indexOf("<hr>") < html.indexOf("<blockquote>"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("media: document/spreadsheet/chart size and shape caps", async () => {
  const dir = await tempDir();
  const tools = new ToolRegistry();
  registerMediaTools(tools);
  const ctx = ctxFor(join(dir, "ws"));
  try {
    await assert.rejects(
      tools.call("document_create", {
        title: "Big", content: "x".repeat(1_000_001)
      }, ctx),
      /content must be 1000000 characters or fewer/
    );
    await assert.rejects(
      tools.call("spreadsheet_create", {
        title: "Wide", rows: [Array.from({ length: 101 }, () => "x")]
      }, ctx),
      /rows\[0\] must be an array of at most 100 cells/
    );
    await assert.rejects(
      tools.call("spreadsheet_create", { title: "Bad", rows: ["not-a-row"] }, ctx),
      /rows\[0\] must be an array of at most 100 cells/
    );
    await assert.rejects(
      tools.call("spreadsheet_create", {
        title: "Huge", rows: [["x".repeat(1_000_001)]]
      }, ctx),
      /rows too large in total/
    );
    await assert.rejects(
      tools.call("chart_create", {
        title: "C", labels: ["x".repeat(101)], values: [1]
      }, ctx),
      /labels must contain only strings of 100 chars or fewer/
    );
    await assert.rejects(
      tools.call("chart_create", { title: "C", labels: [42], values: [1] }, ctx),
      /labels must contain only strings of 100 chars or fewer/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- personal */

test("personal: empty optional text clears, alias cap, goal progress cap, tracking delete", async () => {
  const dir = await tempDir();
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  registerPersonalTools(tools);
  const ctx = ctxFor(join(dir, "ws"), { store });
  try {
    // Whitespace-only optional fields are treated as cleared/absent.
    const todo = await tools.call("todo_add", {
      title: "Ship it", notes: "   ", due: ""
    }, ctx) as Rec;
    assert.equal(todo.title, "Ship it");
    assert.equal("notes" in todo, false);
    assert.equal("due" in todo, false);

    await assert.rejects(
      tools.call("people_save", { name: "Ada", aliases: ["x".repeat(101)] }, ctx),
      /each alias must be 100 characters or fewer/
    );

    // A goal already at the progress cap refuses another note, unchanged.
    await store.put("goals", {
      id: "goal-full", title: "Full", status: "active",
      progress: Array.from({ length: 200 }, (_, i) => ({
        note: "step " + i, at: "2026-01-01T00:00:00.000Z"
      })),
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    });
    await assert.rejects(
      tools.call("goal_update", { id: "goal-full", progressNote: "one more" }, ctx),
      /goal progress limit reached \(200 entries\)/
    );
    const goals = await tools.call("goal_list", {}, ctx) as Rec[];
    assert.equal(goals.find((g) => g.id === "goal-full")?.progressCount, 200);

    const tracked = await tools.call("tracking_add", {
      kind: "delivery", title: "Parcel"
    }, ctx) as Rec;
    const deleted = await tools.call("tracking_update", {
      id: tracked.id, delete: true
    }, ctx) as Rec;
    assert.deepEqual(deleted, { id: tracked.id, deleted: true });
    assert.deepEqual(await tools.call("tracking_list", {}, ctx), []);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------------- web */

type WebHandler = (url: string) => string | { status?: number; text: string };

function webSetup(handler: WebHandler, workspaceDir = "/tmp") {
  const calls: string[] = [];
  const fetchFn: FetchFn = async (url: string): Promise<FetchResult> => {
    calls.push(url);
    const canned = handler(url);
    const text = typeof canned === "string" ? canned : canned.text;
    const status = typeof canned === "string" ? 200 : (canned.status ?? 200);
    return { url, status, contentType: "text/html", text, truncated: false, bytes: text.length };
  };
  const tools = new ToolRegistry();
  registerWebTools(tools, fetchFn);
  return { tools, ctx: ctxFor(workspaceDir), calls };
}

test("web: hex entities decode, out-of-range entities stay literal, comments drop", () => {
  assert.equal(decodeEntities("&#x1F600; &#X41; &#x61;"), "\u{1F600} A a");
  assert.equal(decodeEntities("&#x110000;"), "&#x110000;");
  assert.equal(decodeEntities("&#0;"), "&#0;");
  assert.equal(htmlToText("keep <!-- hidden --> this"), "keep this");
  assert.equal(htmlToText("keep <!-- unterminated"), "keep");
});

test("web_search: javascript/duckduckgo/invalid result hrefs are filtered out", async () => {
  const anchor = (href: string, title: string) =>
    `<h2><a class="result__a" href="${href}">${title}</a></h2>`;
  const ddg = (target: string) =>
    "//duckduckgo.com/l/?uddg=" + encodeURIComponent(target);
  const html = "<html><body>" +
    anchor(ddg("https://example.com/good"), "Good") +
    anchor(ddg("javascript:alert(1)"), "Script") +
    anchor(ddg("https://duckduckgo.com/ad"), "Internal") +
    anchor(ddg(":::not a url"), "Broken target") +
    anchor("//[::1/bad-host", "Broken href") +
    "</body></html>";
  const { tools, ctx } = webSetup(() => html);
  const out = await tools.call("web_search", { query: "x" }, ctx) as Rec;
  assert.deepEqual(
    out.results.map((r: Rec) => r.url),
    ["https://example.com/good"]
  );
  assert.equal(out.results[0].title, "Good");
});

test("web_read: invalid/credentialed urls refused, HTTP errors and lookalike tags handled", async () => {
  const page = "<html><head><title>T</title></head><body>" +
    "<scriptx>keepme</scriptx><p>hello world</p><footer>gone forever";
  const { tools, ctx } = webSetup((url) =>
    url.includes("missing") ? { status: 500, text: "server sad" } : page);
  await assert.rejects(
    tools.call("web_read", { url: "ht!tp://[bad" }, ctx),
    /web_read: invalid url/
  );
  await assert.rejects(
    tools.call("web_read", { url: "https://user:pass@example.com/" }, ctx),
    /embedded credentials are not allowed/
  );
  await assert.rejects(
    tools.call("web_read", { url: "https://example.com/missing" }, ctx),
    /web_read failed with HTTP 500/
  );
  const out = await tools.call("web_read", { url: "https://example.com/page" }, ctx) as Rec;
  assert.match(out.text, /keepme/);
  assert.match(out.text, /hello world/);
  assert.doesNotMatch(out.text, /gone forever/, "unclosed footer block is dropped");
});

test("web: provider failure payloads become honest tool errors", async () => {
  const { tools, ctx } = webSetup((url) => {
    if (url.includes("nominatim")) return "this is not json";
    if (url.includes("mymemory")) {
      return JSON.stringify({
        responseData: { translatedText: "" },
        responseStatus: 403,
        responseDetails: "quota exceeded"
      });
    }
    if (url.includes("coingecko")) return JSON.stringify({});
    if (url.includes("frankfurter")) return JSON.stringify({ rates: {} });
    return { status: 404, text: "nope" };
  });
  await assert.rejects(
    tools.call("places_search", { query: "Lagos" }, ctx),
    /places_search returned invalid JSON/
  );
  await assert.rejects(
    tools.call("weather", { latitude: 91, longitude: 0 }, ctx),
    /latitude must be -90\.\.90/
  );
  await assert.rejects(
    tools.call("weather", { latitude: 0, longitude: -181 }, ctx),
    /longitude -180\.\.180/
  );
  await assert.rejects(
    tools.call("translate", { text: "hello", to: "es" }, ctx),
    /MyMemory could not translate \(quota exceeded\)/
  );
  await assert.rejects(
    tools.call("currency_convert", { amount: 1, from: "BTC", to: "USD" }, ctx),
    /no CoinGecko price for BTC/
  );
  await assert.rejects(
    tools.call("currency_convert", { amount: 5, from: "EUR", to: "XXX" }, ctx),
    /no rate for EUR -> XXX/
  );
  await assert.rejects(
    tools.call("datetime", { timestamp: { at: "now" } }, ctx),
    /timestamp must be a number or ISO string/
  );
  await assert.rejects(
    tools.call("datetime", { timestamp: true }, ctx),
    /timestamp must be a number or ISO string/
  );
});

test("calendar_read: url validation, non-ics bodies, and odd DTSTART shapes", async () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT", "SUMMARY:Bad day", "DTSTART:20260230", "END:VEVENT",
    "BEGIN:VEVENT", "SUMMARY:Bad stamp", "DTSTART:not-a-date", "END:VEVENT",
    "BEGIN:VEVENT", "SUMMARY:Iso fallback", "DTSTART:2027-03-04T05:06:07Z", "END:VEVENT",
    "BEGIN:VEVENT", "SUMMARY:Bad zone", "DTSTART;TZID=Not/AZone:20270305T010203", "END:VEVENT",
    "BEGIN:VEVENT", "SUMMARY:All day", "DTSTART:20270306", "END:VEVENT",
    "END:VCALENDAR"
  ].join("\n");
  const { tools, ctx } = webSetup((url) =>
    url.includes("cal.ics") ? ics : "just some text");
  await assert.rejects(
    tools.call("calendar_read", { url: "ht!tp://[bad" }, ctx),
    /calendar_read: invalid url/
  );
  await assert.rejects(
    tools.call("calendar_read", { url: "ftp://example.com/cal.ics" }, ctx),
    /only http and https urls are allowed/
  );
  await assert.rejects(
    tools.call("calendar_read", { url: "https://example.com/not-a-cal" }, ctx),
    /does not look like an iCalendar/
  );
  const out = await tools.call("calendar_read", {
    url: "https://example.com/cal.ics", after: "2026-01-01T00:00:00Z"
  }, ctx) as Rec;
  assert.deepEqual(
    out.events.map((e: Rec) => [e.summary, e.start]),
    [
      ["Iso fallback", "2027-03-04T05:06:07.000Z"],
      // Unknown TZID: read as UTC rather than dropping the event.
      ["Bad zone", "2027-03-05T01:02:03.000Z"],
      ["All day", "2027-03-06T00:00:00.000Z"]
    ]
  );
  assert.equal(out.events[2].allDay, true);
});

/* -------------------------------------------------------------------- code */

function codeSetup(workspaceDir: string, execFn?: CodeExecFn) {
  const tools = new ToolRegistry();
  registerCodeTools(tools, execFn);
  return { tools, ctx: ctxFor(workspaceDir) };
}

function execResult(partial: Partial<ExecResult> = {}): ExecResult {
  return {
    code: 0, signal: null, stdout: "", stderr: "",
    durationMs: 1, timedOut: false, truncated: false, ...partial
  };
}

test("repo_map: unreadable (invalid-UTF8) directory is skipped, not fatal", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  await mkdir(ws, { recursive: true });
  await write(ws, "a.txt", "hello\n");
  // A directory whose name is not valid UTF-8: readdir reports it with
  // replacement characters, so descending into it fails. The walk must
  // skip it and still map the rest.
  await execFileAsync("python3", [
    "-c",
    "import os; os.mkdir(b'\\xff\\xfe'); open(b'\\xff\\xfe/inner.txt', 'w').write('secret')",
    ], { cwd: ws });
  const { tools, ctx } = codeSetup(ws);
  try {
    const map = await tools.call("repo_map", {}, ctx) as Rec;
    assert.equal(map.totalFiles, 1);
    assert.match(map.tree, /a\.txt/);
    assert.doesNotMatch(map.tree, /inner\.txt/);
  } finally {
    await execFileAsync("python3", [
      "-c", "import shutil, sys; shutil.rmtree(sys.argv[1])", dir
    ]);
  }
});

test("repo_map: depth/file caps truncate, tree omits deep and excess entries", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    // 30-deep nesting: the walk stops descending at its depth cap.
    const deep = Array.from({ length: 30 }, () => "d").join("/");
    await write(ws, deep + "/bottom.txt", "x\n");
    await write(ws, "top.txt", "x\n");
    const deepSetup = codeSetup(ws);
    const deepMap = await deepSetup.tools.call("repo_map", {}, deepSetup.ctx) as Rec;
    assert.equal(deepMap.truncated, true);
    assert.doesNotMatch(deepMap.tree, /bottom\.txt/);

    // File cap: max_files is honoured and reported.
    const many = join(dir, "many");
    for (let i = 0; i < 11; i += 1) await write(many, "f" + i + ".txt", "x\n");
    const manySetup = codeSetup(many);
    const capped = await manySetup.tools.call(
      "repo_map", { max_files: 10 }, manySetup.ctx
    ) as Rec;
    assert.equal(capped.totalFiles, 10);
    assert.equal(capped.truncated, true);
    assert.match(capped.note, /file walk capped at 10/);

    // Tree depth cap omits deeper entries with a count.
    const nested = join(dir, "nested");
    await write(nested, "a/b/c.txt", "x\n");
    await write(nested, "top.txt", "x\n");
    const nestedSetup = codeSetup(nested);
    const shallow = await nestedSetup.tools.call(
      "repo_map", { max_depth: 1 }, nestedSetup.ctx
    ) as Rec;
    assert.match(shallow.tree, /b\//);
    assert.doesNotMatch(shallow.tree, /c\.txt/);
    assert.match(shallow.tree, /… \(1 more entries omitted\)/);

    // Tree line cap: 305 root files render 300 lines plus the omission note.
    const wide = join(dir, "wide");
    await mkdir(wide, { recursive: true });
    await Promise.all(Array.from({ length: 305 }, (_, i) =>
      writeFile(join(wide, "f" + String(i).padStart(3, "0") + ".txt"), "")));
    const wideSetup = codeSetup(wide);
    const wideMap = await wideSetup.tools.call(
      "repo_map", { include_symbols: false }, wideSetup.ctx
    ) as Rec;
    const treeLines = wideMap.tree.split("\n");
    assert.equal(treeLines.length, 301);
    assert.equal(treeLines[300], "… (5 more entries omitted)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("repo_map: non-package entry points are recognised by name", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    for (const name of [
      "pyproject.toml", "Cargo.toml", "go.mod", "Dockerfile",
      "docker-compose.yml", "Makefile"
    ]) {
      await write(ws, name, "# x\n");
    }
    const { tools, ctx } = codeSetup(ws);
    const map = await tools.call("repo_map", {}, ctx) as Rec;
    assert.deepEqual(
      map.entryPoints.map((e: Rec) => e.kind).sort(),
      ["Cargo.toml", "Dockerfile", "Makefile", "docker-compose.yml", "go.mod", "pyproject.toml"]
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("code_search: result cap truncates and says so", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    await write(ws, "a.txt", "needle one\nneedle two\nneedle three\n");
    const { tools, ctx } = codeSetup(ws);
    const out = await tools.call("code_search", {
      pattern: "needle", max_results: 1
    }, ctx) as Rec;
    assert.equal(out.matchCount, 1);
    assert.equal(out.matches[0].line, 1);
    assert.equal(out.truncated, true);
    assert.match(out.note, /more matches exist/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("makeUnifiedDiff: trailing deletions and additions", () => {
  assert.equal(
    makeUnifiedDiff("a.txt", "one\ntwo\nthree", "one"),
    "--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,1 @@\n one\n-two\n-three"
  );
  assert.equal(
    makeUnifiedDiff("a.txt", "one", "one\ntwo\nthree"),
    "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,3 @@\n one\n+two\n+three"
  );
});

test("file_edit: mode/shape validation and diff refusals leave files untouched", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    await write(ws, "a.txt", "alpha\n");
    const { tools, ctx } = codeSetup(ws);
    await assert.rejects(tools.call("file_edit", {}, ctx), /provide exactly one of/);
    await assert.rejects(
      tools.call("file_edit", {
        path: "a.txt",
        diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-alpha\n+beta\n"
      }, ctx),
      /provide exactly one of/
    );
    await assert.rejects(
      tools.call("file_edit", { edits: ["a.txt"] }, ctx),
      /each edit must be an object/
    );
    await assert.rejects(
      tools.call("file_edit", { edits: [{ path: "a.txt" }] }, ctx),
      /each edit needs \{path, find, replace\} or \{path, create\}/
    );
    await assert.rejects(
      tools.call("file_edit", { path: "a.txt", find: "alpha" }, ctx),
      /each edit needs \{path, find, replace\} or \{path, create\}/
    );
    // Diff renames are refused outright.
    await assert.rejects(
      tools.call("file_edit", {
        diff: "--- a/a.txt\n+++ b/b.txt\n@@ -1,1 +1,1 @@\n-alpha\n+beta\n"
      }, ctx),
      /diff renames are not supported \(a\.txt -> b\.txt\)/
    );
    // Diff-create over an existing non-empty file is refused.
    await assert.rejects(
      tools.call("file_edit", {
        diff: "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,1 @@\n+beta\n"
      }, ctx),
      /diff creates a\.txt but it already exists/
    );
    // Diff-modify of a missing file is refused.
    await assert.rejects(
      tools.call("file_edit", {
        diff: "--- a/missing.txt\n+++ b/missing.txt\n@@ -1,1 +1,1 @@\n-alpha\n+beta\n"
      }, ctx),
      /diff modifies missing\.txt but it does not exist/
    );
    assert.equal(await readFile(join(ws, "a.txt"), "utf8"), "alpha\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file_edit: diff delete removes the file; symlinked secret spelling is refused", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    await write(ws, "gone.txt", "bye\n");
    await write(ws, ".env", "SECRET=1\n");
    await symlink(".env", join(ws, "notes.txt"));
    const { tools, ctx } = codeSetup(ws);

    await assert.rejects(
      tools.call("file_edit", { path: "notes.txt", find: "SECRET=1", replace: "SECRET=2" }, ctx),
      /refusing to edit a secret-looking file: notes\.txt/
    );
    assert.equal(await readFile(join(ws, ".env"), "utf8"), "SECRET=1\n");

    const result = await tools.call("file_edit", {
      diff: "--- a/gone.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-bye\n"
    }, ctx) as Rec;
    assert.equal(result.files[0].action, "delete");
    assert.equal(result.files[0].removedLines, 1);
    await assert.rejects(readFile(join(ws, "gone.txt"), "utf8"), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("diagnostics: escaping path refused; oversized JSON and missing tsc are skipped honestly", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    await write(ws, "big.json", "{}");
    await truncate(join(ws, "big.json"), 1024 * 1024 + 1);
    await write(ws, "main.ts", "const n: number = 1;\n");
    const { tools, ctx } = codeSetup(ws);
    await assert.rejects(
      tools.call("diagnostics", { path: "../escape" }, ctx),
      /escapes the workspace/
    );
    const out = await tools.call("diagnostics", {}, ctx) as Rec;
    assert.equal(out.ok, true);
    assert.equal(out.checked.json, 0, "oversized JSON is not parsed");
    assert.ok(out.skipped.includes("big.json (too large)"), JSON.stringify(out.skipped));
    assert.ok(
      out.skipped.some((s: string) => s.includes("no workspace tsc/tsconfig.json")),
      JSON.stringify(out.skipped)
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("diagnostics: checker caps, timeout attribution, and unparseable tsc failure", async () => {
  const dir = await tempDir();
  try {
    // 101 JS + 101 Python files: each checker caps at 100, rest skipped.
    const caps = join(dir, "caps");
    await mkdir(caps, { recursive: true });
    await Promise.all([
      ...Array.from({ length: 101 }, (_, i) =>
        writeFile(join(caps, "f" + String(i).padStart(3, "0") + ".js"), "")),
      ...Array.from({ length: 101 }, (_, i) =>
        writeFile(join(caps, "f" + String(i).padStart(3, "0") + ".py"), ""))
    ]);
    const okExec: CodeExecFn = async () => execResult();
    const capSetup = codeSetup(caps, okExec);
    const capOut = await capSetup.tools.call("diagnostics", {}, capSetup.ctx) as Rec;
    assert.equal(capOut.checked.node, 100);
    assert.equal(capOut.checked.python, 100);
    assert.deepEqual(capOut.skipped, ["f100.js (check cap)", "f100.py (check cap)"]);
    assert.equal(capOut.ok, true);

    // A timed-out checker batch attributes the timeout to every file
    // it did not report on, instead of claiming they passed.
    const slow = join(dir, "slow");
    await write(slow, "a.js", "const a = 1;\n");
    await write(slow, "b.js", "const b = 2;\n");
    const timeoutExec: CodeExecFn = async () =>
      execResult({ code: null, timedOut: true });
    const slowSetup = codeSetup(slow, timeoutExec);
    const slowOut = await slowSetup.tools.call("diagnostics", {}, slowSetup.ctx) as Rec;
    assert.equal(slowOut.ok, false);
    assert.deepEqual(
      slowOut.errors.map((e: Rec) => [e.file, e.source, e.message]),
      [
        ["a.js", "node", "diagnostics timed out"],
        ["b.js", "node", "diagnostics timed out"]
      ]
    );

    // tsc fails without parseable error lines: surface its first line
    // against tsconfig.json rather than reporting success.
    const ts = join(dir, "ts");
    await write(ts, "main.ts", "const n: number = 1;\n");
    await write(ts, "tsconfig.json", "{}\n");
    await write(ts, "node_modules/.bin/tsc", "#!/bin/sh\nexit 2\n");
    const tscExec: CodeExecFn = async () =>
      execResult({ code: 2, stdout: "tsc exploded\nsecond line\n" });
    const tsSetup = codeSetup(ts, tscExec);
    const tsOut = await tsSetup.tools.call("diagnostics", {}, tsSetup.ctx) as Rec;
    assert.equal(tsOut.checked.typescript, 1);
    assert.equal(tsOut.ok, false);
    assert.deepEqual(
      tsOut.errors.map((e: Rec) => [e.file, e.source, e.message]),
      [["tsconfig.json", "typescript", "tsc exploded"]]
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("test_run: invalid package.json is a clear error, not a silent fallback", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  try {
    await write(ws, "package.json", "{ not json");
    const { tools, ctx } = codeSetup(ws);
    await assert.rejects(
      tools.call("test_run", {}, ctx),
      /package\.json is not valid JSON — run diagnostics/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Scripted git: answers rev-parse/pre-staged/add/reset/config/commit
 * from `staged` (what `diff --cached --name-only` reports after add)
 * and records every command so reset behaviour can be asserted.
 */
function fakeGit(staged: string, commit: Partial<ExecResult> = {}) {
  const commands: string[] = [];
  const execFn: CodeExecFn = async (command) => {
    commands.push(command);
    if (command.includes("'rev-parse'")) return execResult({ stdout: "true\n" });
    if (command.includes("'diff' '--cached' '--name-only' '-z'")) return execResult();
    if (command.includes("'add'")) return execResult();
    if (command.includes("'diff' '--cached' '--name-only'")) {
      return execResult({ stdout: staged });
    }
    if (command.includes("'reset'")) return execResult();
    if (command.includes("'config'")) return execResult({ code: 1 });
    if (command.includes("'commit'")) return execResult(commit);
    return execResult();
  };
  return { commands, execFn };
}

test("git_commit: staged tenant files are unstaged and refused", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  await mkdir(join(ws, "accounts", "alice"), { recursive: true });
  await write(ws, "app.js", "console.log(1);\n");
  // Committing "." at the operator root sweeps accounts/ into the index;
  // the post-add guard must unstage exactly those paths and refuse.
  const git = fakeGit("accounts/alice/notes.txt\napp.js\n");
  const { tools, ctx } = codeSetup(ws, git.execFn);
  try {
    await assert.rejects(
      tools.call("git_commit", { message: "x", paths: ["."] }, ctx),
      /refusing to commit tenant workspace file\(s\): accounts\/alice\/notes\.txt/
    );
    const reset = git.commands.find((c) => c.includes("'reset'"));
    assert.ok(reset?.includes("'accounts/alice/notes.txt'"), reset);
    assert.ok(!git.commands.some((c) => c.includes("'commit'")), "no commit attempted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("git_commit: secrets staged via a directory path are unstaged and refused", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  await write(ws, "dir/app.js", "console.log(1);\n");
  await write(ws, "dir/.env", "SECRET=1\n");
  const git = fakeGit("dir/.env\ndir/app.js\n");
  const { tools, ctx } = codeSetup(ws, git.execFn);
  try {
    await assert.rejects(
      tools.call("git_commit", { message: "x", paths: ["dir"] }, ctx),
      /refusing to commit secret-looking file\(s\): dir\/\.env/
    );
    const reset = git.commands.find((c) => c.includes("'reset'"));
    assert.ok(reset?.includes("'dir/.env'"), reset);
    assert.ok(!reset?.includes("dir/app.js"), "only the secret is unstaged: " + reset);
    assert.ok(!git.commands.some((c) => c.includes("'commit'")), "no commit attempted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("git_commit: a failing git commit surfaces git's own error (fallback identity used)", async () => {
  const dir = await tempDir();
  const ws = join(dir, "ws");
  await write(ws, "app.js", "console.log(1);\n");
  const git = fakeGit("app.js\n", { code: 1, stderr: "fatal: cannot commit\n" });
  const { tools, ctx } = codeSetup(ws, git.execFn);
  try {
    await assert.rejects(
      tools.call("git_commit", { message: "feat: x", paths: ["app.js"] }, ctx),
      /git commit failed: fatal: cannot commit/
    );
    const commit = git.commands.find((c) => c.includes("'commit'"));
    assert.ok(commit?.includes("user.name=blud"), commit);
    assert.ok(commit?.includes("user.email=blud@localhost"), commit);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------- extractImports */

test("extractImports: Go plain, aliased, dot and blank imports; non-imports excluded", () => {
  const go = [
    "package main",
    "",
    'import "os"',
    "",
    "import (",
    '\t"fmt"',
    '\talias "example.com/pkg/sub"',
    '\t. "example.com/dot"',
    '\t_ "example.com/blank"',
    '\t"fmt"',
    ")",
    "",
    'var greeting = "not an import"',
    "",
    "func main() { fmt.Println(greeting, os.Args) }",
    ""
  ].join("\n");
  // Single-line and block imports, alias/dot/blank forms, in source
  // order with the duplicate "fmt" collapsed; the string literal in
  // the var declaration and the package/func lines contribute nothing.
  assert.deepEqual(extractImports("cmd/main.go", go), [
    "os",
    "fmt",
    "example.com/pkg/sub",
    "example.com/dot",
    "example.com/blank"
  ]);
});

test("extractImports: Rust plain and pub use lines; non-imports excluded", () => {
  const rust = [
    "use std::collections::HashMap;",
    "pub use crate::config::Settings;",
    "use serde::Serialize;",
    "pub(crate) use crate::internal::Thing;",
    "",
    "fn main() {",
    '    let label = "use fake::Thing";',
    "    let _ = useThing();",
    "}",
    ""
  ].join("\n");
  // pub(crate) re-exports and use-shaped text inside strings/calls
  // are not plain/pub use lines and stay out.
  assert.deepEqual(extractImports("src/main.rs", rust), [
    "std::collections::HashMap",
    "crate::config::Settings",
    "serde::Serialize"
  ]);
  // Unknown extensions extract nothing, whatever the content says.
  assert.deepEqual(extractImports("notes.txt", rust), []);
});
