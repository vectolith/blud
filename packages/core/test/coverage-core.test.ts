import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { loadConfig, parseModelChain, assertBootConfig } from "@blud/core/config.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";
import { registerSkillTools } from "@blud/core/tools/skills-tools.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import {
  registerMemoryTools,
  relevantMemories,
  searchMemories,
  type MemoryRecord
} from "@blud/core/tools/memory.js";
import { analyzeCsv, registerDataTools } from "@blud/core/tools/data.js";
import { Scheduler, cronMatches, minuteKey, parseCron } from "@blud/core/scheduler.js";
import { SkillRegistry, type SkillDefinition } from "@blud/skills";

/**
 * Behaviour tests for the least-covered core surfaces: the github_*
 * tool family (mocked fetch, request shape + result mapping + error
 * paths), skill tools, builtin validation branches, memory scoping,
 * data analysis edges, the SQLite store's legacy backfill, the cron
 * scheduler class, and config error branches. Hermetic: no network,
 * temp dirs only, fixed instants for anything time-shaped.
 */

async function tempDir(prefix = "blud-coverage-core-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceDir: "/tmp",
    store: undefined as unknown as Store,
    config: loadConfig({}),
    ...overrides
  };
}

/* ------------------------------------------------------------------ github */

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type FetchHandler = (call: CapturedCall, index: number) => Response | Promise<Response>;

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

/**
 * Run `fn` with global fetch replaced by a recording stub. The stub is
 * the only network seam github.ts has, so every request the tools make
 * is captured and answered locally.
 */
async function withGitHub(
  handler: FetchHandler,
  fn: (tools: ToolRegistry, ctx: ToolContext, calls: CapturedCall[]) => Promise<void>,
  ctxOverrides: Partial<ToolContext> = {}
): Promise<void> {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const providers: string[] = [];
  const ctx = baseCtx({
    connectionToken: async (provider: string) => {
      providers.push(provider);
      return "test-token";
    },
    ...ctxOverrides
  });
  const calls: CapturedCall[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const call: CapturedCall = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  try {
    await fn(tools, ctx, calls);
    assert.ok(
      providers.every((provider) => provider === "github"),
      "token must only ever be requested for the github provider"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("github_whoami maps the profile, nulls absent fields, sends auth headers", async () => {
  await withGitHub(
    () => jsonResponse({ login: "octo", name: null, public_repos: 7, extra: "dropped" }),
    async (tools, ctx, calls) => {
      const result = await tools.call("github_whoami", {}, ctx);
      assert.deepEqual(result, { login: "octo", name: null, email: null, publicRepos: 7 });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, "https://api.github.com/user");
      assert.equal(calls[0]?.method, "GET");
      assert.equal(calls[0]?.headers.authorization, "Bearer test-token");
      assert.equal(calls[0]?.headers.accept, "application/vnd.github+json");
      assert.equal(calls[0]?.headers["x-github-api-version"], "2022-11-28");
      assert.equal(calls[0]?.headers["content-type"], undefined, "no body, no content-type");
      assert.equal(calls[0]?.body, undefined);
    }
  );
});

test("github tools refuse before any fetch when GitHub is not connected", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = (async () => {
    fetched = true;
    return jsonResponse({});
  }) as typeof fetch;
  try {
    // No connectionToken seam at all (operator/plain context).
    await assert.rejects(tools.call("github_whoami", {}, baseCtx()), /not connected/);
    // Seam present but the account has no GitHub connection.
    const unconnected = baseCtx({ connectionToken: async () => undefined });
    await assert.rejects(
      tools.call("github_list_repos", {}, unconnected),
      /Connect it in Settings/
    );
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("github_list_repos encodes affiliation, clamps limit, omits note when complete", async () => {
  await withGitHub(
    () =>
      jsonResponse([
        {
          full_name: "o/r",
          private: true,
          description: "d",
          default_branch: "dev",
          html_url: "https://github.com/o/r",
          updated_at: "2026-01-02T00:00:00Z"
        }
      ]),
    async (tools, ctx, calls) => {
      const listed = (await tools.call(
        "github_list_repos",
        { limit: 500, affiliation: "owner,organization_member" },
        ctx
      )) as { items: unknown[]; truncated: boolean; note?: string };
      assert.equal(
        calls[0]?.url,
        "https://api.github.com/user/repos?per_page=100&sort=updated" +
          "&affiliation=owner%2Corganization_member"
      );
      assert.deepEqual(listed.items, [
        {
          fullName: "o/r",
          private: true,
          description: "d",
          defaultBranch: "dev",
          url: "https://github.com/o/r",
          updatedAt: "2026-01-02T00:00:00Z"
        }
      ]);
      assert.equal(listed.truncated, false);
      assert.equal("note" in listed, false);

      await tools.call("github_list_repos", { limit: 0 }, ctx);
      assert.match(calls[1]?.url ?? "", /per_page=1&/);
      assert.match(calls[1]?.url ?? "", /affiliation=owner%2Ccollaborator/);
    }
  );
});

test("github_search_repos encodes the query and reports total vs page", async () => {
  const repo = {
    full_name: "o/r",
    description: null,
    html_url: "https://github.com/o/r",
    updated_at: "2026-01-01"
  };
  await withGitHub(
    (_call, index) =>
      index === 0
        ? jsonResponse({ total_count: 42, items: [repo] })
        : jsonResponse({}),
    async (tools, ctx, calls) => {
      const found = (await tools.call(
        "github_search_repos",
        { query: "llm quantization language:rust", limit: 99 },
        ctx
      )) as { items: unknown[]; truncated: boolean; totalCount: number; note?: string };
      assert.equal(
        calls[0]?.url,
        "https://api.github.com/search/repositories?per_page=30" +
          "&q=llm%20quantization%20language%3Arust"
      );
      assert.deepEqual(found.items, [
        { fullName: "o/r", description: null, url: "https://github.com/o/r", updatedAt: "2026-01-01" }
      ]);
      assert.equal(found.totalCount, 42);
      assert.equal(found.truncated, true);
      assert.match(found.note ?? "", /More repositories/);

      // A payload with neither items nor total_count is an empty page,
      // not a crash and not "truncated".
      const empty = (await tools.call("github_search_repos", { query: "x" }, ctx)) as {
        items: unknown[];
        truncated: boolean;
        totalCount: number;
      };
      assert.deepEqual(empty, { items: [], truncated: false, totalCount: 0 });
    }
  );
});

test("github_list_issues filters PRs by default and normalizes labels/authors", async () => {
  const issues = [
    {
      number: 1,
      title: "bug",
      state: "open",
      body: "b",
      html_url: "u1",
      user: { login: "ann" },
      labels: [{ name: "bug" }, "urgent", { name: "" }, {}]
    },
    {
      number: 2,
      title: "pr",
      state: "open",
      body: null,
      html_url: "u2",
      user: null,
      labels: [],
      pull_request: { url: "x" }
    },
    { number: 3, title: "bare", state: "closed", body: null, html_url: "u3" }
  ];
  await withGitHub(
    () => jsonResponse(issues, 200, { link: '<https://api.github.com/x?page=2>; rel="next"' }),
    async (tools, ctx, calls) => {
      const listed = (await tools.call(
        "github_list_issues",
        { repo: "o/r", state: "all", limit: 2.9 },
        ctx
      )) as { items: Record<string, unknown>[]; truncated: boolean };
      assert.equal(
        calls[0]?.url,
        "https://api.github.com/repos/o/r/issues?state=all&per_page=2"
      );
      assert.deepEqual(
        listed.items.map((item) => item.number),
        [1, 3],
        "pull requests are filtered unless asked for"
      );
      assert.deepEqual(listed.items[0], {
        number: 1,
        title: "bug",
        state: "open",
        author: "ann",
        labels: ["bug", "urgent"],
        url: "u1",
        isPullRequest: false
      });
      assert.equal(listed.items[1]?.author, null);
      assert.deepEqual(listed.items[1]?.labels, []);
      assert.equal(listed.truncated, true);

      const withPrs = (await tools.call(
        "github_list_issues",
        { repo: "o/r", include_pull_requests: true },
        ctx
      )) as { items: { number: number; isPullRequest: boolean }[] };
      assert.deepEqual(
        withPrs.items.map((item) => [item.number, item.isPullRequest]),
        [
          [1, false],
          [2, true],
          [3, false]
        ]
      );
      assert.match(calls[1]?.url ?? "", /state=open&per_page=20/);

      await assert.rejects(
        tools.call("github_list_issues", { repo: "o/r", state: "merged" }, ctx),
        /state must be open, closed or all/
      );
      await assert.rejects(
        tools.call("github_list_pull_requests", { repo: "o/r", state: "merged" }, ctx),
        /state must be open, closed or all/
      );
    }
  );
});

test("github_get_issue fills null body/comment fields", async () => {
  await withGitHub(
    (call) =>
      call.url.includes("/comments")
        ? jsonResponse([{ user: null }, { user: { login: "bo" }, body: "hi", created_at: "2026-01-01" }])
        : jsonResponse({
            number: 5,
            title: "t",
            state: "open",
            body: null,
            html_url: "u5",
            user: null,
            labels: ["x"]
          }),
    async (tools, ctx) => {
      const issue = (await tools.call("github_get_issue", { repo: "o/r", number: 5 }, ctx)) as {
        body: string;
        author: unknown;
        comments: unknown[];
        commentsTruncated: boolean;
      };
      assert.equal(issue.body, "");
      assert.equal(issue.author, null);
      // Newest-first from the API, presented oldest-to-newest.
      assert.deepEqual(issue.comments, [
        { author: "bo", body: "hi", createdAt: "2026-01-01" },
        { author: null, body: "", createdAt: null }
      ]);
      assert.equal(issue.commentsTruncated, false);
    }
  );
});

test("github_create_issue sends only provided fields and validates labels/title", async () => {
  await withGitHub(
    () => jsonResponse({ number: 9, title: "T", html_url: "u9" }, 201),
    async (tools, ctx, calls) => {
      const created = await tools.call("github_create_issue", { repo: "o/r", title: "T" }, ctx);
      assert.deepEqual(created, { number: 9, title: "T", url: "u9" });
      assert.equal(calls[0]?.method, "POST");
      assert.equal(calls[0]?.url, "https://api.github.com/repos/o/r/issues");
      assert.equal(calls[0]?.headers["content-type"], "application/json");
      assert.deepEqual(calls[0]?.body, { title: "T" }, "absent body/labels stay absent");

      await tools.call(
        "github_create_issue",
        { repo: "o/r", title: "T2", body: "details", labels: ["bug"] },
        ctx
      );
      assert.deepEqual(calls[1]?.body, { title: "T2", body: "details", labels: ["bug"] });

      await tools.call("github_create_issue", { repo: "o/r", title: "T3", labels: [] }, ctx);
      assert.deepEqual(calls[2]?.body, { title: "T3" }, "empty label list is omitted");

      const before = calls.length;
      await assert.rejects(
        tools.call("github_create_issue", { repo: "o/r", title: "x", labels: "bug" }, ctx),
        /labels must be an array of strings/
      );
      await assert.rejects(
        tools.call("github_create_issue", { repo: "o/r", title: "x", labels: [1] }, ctx),
        /labels must be an array of strings/
      );
      await assert.rejects(
        tools.call(
          "github_create_issue",
          { repo: "o/r", title: "x", labels: Array.from({ length: 21 }, (_, i) => "l" + i) },
          ctx
        ),
        /at most 20 labels/
      );
      await assert.rejects(
        tools.call(
          "github_create_issue",
          { repo: "o/r", title: "x", labels: ["y".repeat(101)] },
          ctx
        ),
        /at most 20 labels/
      );
      await assert.rejects(
        tools.call("github_create_issue", { repo: "o/r", title: "   " }, ctx),
        /title must not be empty/
      );
      await assert.rejects(
        tools.call("github_create_issue", { repo: "o/r", title: "y".repeat(257) }, ctx),
        /title too long/
      );
      await assert.rejects(
        tools.call("github_create_issue", { repo: "o/r", title: "x", body: 42 }, ctx),
        /body must be a string/
      );
      assert.equal(calls.length, before, "validation happens before any request");
    }
  );
});

test("github repo/number validation rejects malformed shapes before fetching", async () => {
  await withGitHub(
    () => jsonResponse({}),
    async (tools, ctx, calls) => {
      for (const repo of ["noslash", "a/b/c", "./r", "o/..", "o r/r", "/r", "o/", ""]) {
        await assert.rejects(
          tools.call("github_list_issues", { repo }, ctx),
          /owner\/name/,
          JSON.stringify(repo)
        );
      }
      // Surrounding whitespace is trimmed, not rejected.
      await tools.call("github_list_issues", { repo: "  o/r  " }, ctx).catch(() => undefined);
      assert.match(calls[0]?.url ?? "", /\/repos\/o\/r\/issues/);
      for (const number of [0, -3, 1.5]) {
        await assert.rejects(
          tools.call("github_add_comment", { repo: "o/r", number, body: "x" }, ctx),
          /positive integer/,
          String(number)
        );
      }
      assert.equal(calls.length, 1, "only the valid call reached fetch");
    }
  );
});

test("github_add_comment and github_create_pull_request shape their requests", async () => {
  await withGitHub(
    (call) =>
      call.url.endsWith("/comments")
        ? jsonResponse({ id: 31, html_url: "uc" }, 201)
        : jsonResponse({ number: 12, html_url: "up" }, 201),
    async (tools, ctx, calls) => {
      assert.deepEqual(
        await tools.call("github_add_comment", { repo: "o/r", number: 4, body: "lgtm" }, ctx),
        { id: 31, url: "uc" }
      );
      assert.equal(calls[0]?.url, "https://api.github.com/repos/o/r/issues/4/comments");
      assert.deepEqual(calls[0]?.body, { body: "lgtm" });
      await assert.rejects(
        tools.call("github_add_comment", { repo: "o/r", number: 4, body: " " }, ctx),
        /body must not be empty/
      );

      assert.deepEqual(
        await tools.call(
          "github_create_pull_request",
          { repo: "o/r", title: "feat", head: "fork:feat", base: "main" },
          ctx
        ),
        { number: 12, url: "up" }
      );
      assert.equal(calls[1]?.url, "https://api.github.com/repos/o/r/pulls");
      assert.deepEqual(calls[1]?.body, { title: "feat", head: "fork:feat", base: "main" });

      await tools.call(
        "github_create_pull_request",
        { repo: "o/r", title: "feat", head: "h", base: "main", body: "why" },
        ctx
      );
      assert.deepEqual(calls[2]?.body, { title: "feat", head: "h", base: "main", body: "why" });

      await assert.rejects(
        tools.call(
          "github_create_pull_request",
          { repo: "o/r", title: "t", head: "", base: "main" },
          ctx
        ),
        /head must not be empty/
      );
      await assert.rejects(
        tools.call(
          "github_create_pull_request",
          { repo: "o/r", title: "t", head: "h", base: "b".repeat(256) },
          ctx
        ),
        /base too long/
      );
    }
  );
});

test("github_list_pull_requests maps head/base/author, nulls when absent", async () => {
  await withGitHub(
    () =>
      jsonResponse([
        {
          number: 1,
          title: "a",
          state: "open",
          html_url: "u1",
          user: { login: "ann" },
          head: { ref: "feat" },
          base: { ref: "main" }
        },
        { number: 2, title: "b", state: "closed", html_url: "u2", user: null }
      ]),
    async (tools, ctx, calls) => {
      const listed = (await tools.call(
        "github_list_pull_requests",
        { repo: "o/r", state: "closed", limit: 1000 },
        ctx
      )) as { items: unknown[]; truncated: boolean };
      assert.equal(
        calls[0]?.url,
        "https://api.github.com/repos/o/r/pulls?state=closed&per_page=100"
      );
      assert.deepEqual(listed.items, [
        { number: 1, title: "a", state: "open", author: "ann", head: "feat", base: "main", url: "u1" },
        { number: 2, title: "b", state: "closed", author: null, head: null, base: null, url: "u2" }
      ]);
      assert.equal(listed.truncated, false);
    }
  );
});

test("github_create_or_update_file base64-encodes, encodes path segments, passes sha/branch", async () => {
  await withGitHub(
    (_call, index) =>
      index === 0
        ? jsonResponse(
            { content: { html_url: "uf" }, commit: { sha: "abc123", html_url: "ucommit" } },
            201
          )
        : jsonResponse({}, 200),
    async (tools, ctx, calls) => {
      const result = await tools.call(
        "github_create_or_update_file",
        {
          repo: "o/r",
          path: "/docs/my note #1.md",
          content: "héllo\n",
          message: "add note",
          branch: "dev",
          sha: "oldsha"
        },
        ctx
      );
      assert.deepEqual(result, { commit: "abc123", url: "uf" });
      assert.equal(calls[0]?.method, "PUT");
      assert.equal(
        calls[0]?.url,
        "https://api.github.com/repos/o/r/contents/docs/my%20note%20%231.md"
      );
      assert.deepEqual(calls[0]?.body, {
        message: "add note",
        content: Buffer.from("héllo\n", "utf8").toString("base64"),
        branch: "dev",
        sha: "oldsha"
      });

      // Empty branch/sha are omitted; missing commit/content map to null.
      const bare = await tools.call(
        "github_create_or_update_file",
        { repo: "o/r", path: "a.txt", content: "", message: "m", branch: "", sha: "" },
        ctx
      );
      assert.deepEqual(bare, { commit: null, url: null });
      assert.deepEqual(calls[1]?.body, { message: "m", content: "" });

      const before = calls.length;
      for (const path of ["", "/", "../escape.txt", "a/../b.txt", "a//b.txt", "a/./b.txt", "a\\b.txt"]) {
        await assert.rejects(
          tools.call(
            "github_create_or_update_file",
            { repo: "o/r", path, content: "x", message: "m" },
            ctx
          ),
          /path/,
          JSON.stringify(path)
        );
      }
      await assert.rejects(
        tools.call(
          "github_create_or_update_file",
          { repo: "o/r", path: "a.txt", content: "x".repeat(1_000_001), message: "m" },
          ctx
        ),
        /content too long/
      );
      assert.equal(calls.length, before);
    }
  );
});

test("github_api passes through JSON, plain text and empty bodies with status", async () => {
  await withGitHub(
    (call) => {
      if (call.url.endsWith("/branches")) return jsonResponse([{ name: "main" }]);
      if (call.url.endsWith("/readme")) return new Response("plain text", { status: 200 });
      return new Response(null, { status: 204 });
    },
    async (tools, ctx, calls) => {
      assert.deepEqual(
        await tools.call("github_api", { method: "get", path: "/repos/o/r/branches" }, ctx),
        { status: 200, body: [{ name: "main" }] },
        "method is case-insensitive"
      );
      assert.deepEqual(
        await tools.call("github_api", { method: "GET", path: "/repos/o/r/readme" }, ctx),
        { status: 200, body: "plain text" }
      );
      assert.deepEqual(
        await tools.call(
          "github_api",
          { method: "PATCH", path: "/repos/o/r/issues/1", body: { description: "new" } },
          ctx
        ),
        { status: 204, body: null }
      );
      assert.deepEqual(calls[2]?.body, { description: "new" });

      // Reads of credential endpoints stay allowed; only writes are refused.
      assert.deepEqual(
        await tools.call("github_api", { method: "GET", path: "/user/keys" }, ctx),
        { status: 204, body: null }
      );
    }
  );
});

test("github_api validates method, path and body before fetching", async () => {
  await withGitHub(
    () => jsonResponse({}),
    async (tools, ctx, calls) => {
      await assert.rejects(
        tools.call("github_api", { method: "OPTIONS", path: "/user" }, ctx),
        /method must be GET, POST, PUT or PATCH/
      );
      await assert.rejects(
        tools.call("github_api", { method: "delete", path: "/repos/o/r" }, ctx),
        /refuses DELETE/
      );
      await assert.rejects(
        tools.call("github_api", { method: "GET", path: "repos/o/r" }, ctx),
        /path must start with \//
      );
      await assert.rejects(
        tools.call("github_api", { method: "GET", path: "/%E0%A4%A" }, ctx),
        /invalid GitHub API path/
      );
      for (const body of [[1, 2], "text", 42, null]) {
        await assert.rejects(
          tools.call("github_api", { method: "POST", path: "/repos/o/r/issues", body }, ctx),
          /body must be an object/,
          JSON.stringify(body)
        );
      }
      assert.equal(calls.length, 0);
    }
  );
});

test("github error paths: JSON message, non-JSON body, plain 403", async () => {
  await withGitHub(
    (call) => {
      if (call.url.includes("/missing")) {
        return jsonResponse({ message: "Not Found", documentation_url: "https://docs" }, 404);
      }
      if (call.url.includes("/boom")) return new Response("proxy exploded", { status: 502 });
      return jsonResponse({ message: "Forbidden" }, 403, { "x-ratelimit-remaining": "57" });
    },
    async (tools, ctx) => {
      await assert.rejects(
        tools.call("github_api", { method: "GET", path: "/missing" }, ctx),
        /GitHub GET \/missing failed \(404\): Not Found/
      );
      await assert.rejects(
        tools.call("github_api", { method: "GET", path: "/boom" }, ctx),
        /failed \(502\): proxy exploded/
      );
      // A 403 with quota remaining is a permission error, not a rate limit.
      await assert.rejects(
        tools.call("github_whoami", {}, ctx),
        /failed \(403\): Forbidden/
      );
    }
  );
});

test("github rate limits: retry-after, reset time, and bare 429", async () => {
  await withGitHub(
    (_call, index) => {
      if (index === 0) {
        return jsonResponse({ message: "slow down" }, 429, { "retry-after": "90" });
      }
      if (index === 1) {
        return jsonResponse({ message: "slow down" }, 403, { "retry-after": "30" });
      }
      return jsonResponse({ message: "slow down" }, 429);
    },
    async (tools, ctx) => {
      await assert.rejects(
        tools.call("github_whoami", {}, ctx),
        /rate limit hit \(429\); retry after 90s\. Do not retry immediately\./
      );
      await assert.rejects(
        tools.call("github_whoami", {}, ctx),
        /rate limit hit \(403\); retry after 30s/
      );
      await assert.rejects(
        tools.call("github_whoami", {}, ctx),
        /rate limit hit \(429\); retry later/
      );
    }
  );
});

test("github response cap applies to streamed bodies without content-length", async () => {
  const chunk = new Uint8Array(3 * 1024 * 1024).fill(97);
  await withGitHub(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk);
            controller.enqueue(chunk);
            controller.close();
          }
        }),
        { status: 200 }
      ),
    async (tools, ctx) => {
      await assert.rejects(tools.call("github_whoami", {}, ctx), /exceeded .* bytes and was aborted/);
    }
  );
});

test("github streamed body decodes multi-byte characters split across chunks", async () => {
  const payload = new TextEncoder().encode(
    JSON.stringify({ login: "octo", name: "Renée — 東京", email: null, public_repos: 1 })
  );
  // Split inside the two-byte é sequence.
  const splitAt = payload.findIndex((byte) => byte >= 0xc0) + 1;
  await withGitHub(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.slice(0, splitAt));
            controller.enqueue(payload.slice(splitAt));
            controller.close();
          }
        }),
        { status: 200 }
      ),
    async (tools, ctx) => {
      const result = (await tools.call("github_whoami", {}, ctx)) as { name: string };
      assert.equal(result.name, "Renée — 東京");
    }
  );
});

test("github fetch failures propagate instead of being masked as API errors", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed: connection reset");
  }) as typeof fetch;
  try {
    await assert.rejects(
      tools.call("github_whoami", {}, baseCtx({ connectionToken: async () => "t" })),
      /connection reset/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------- skill tools */

function mathSkill(): SkillDefinition {
  return {
    name: "math",
    description: "arithmetic",
    instructions: "Use add.",
    loadWhen: "on-request",
    functions: [
      {
        name: "add",
        description: "add two numbers",
        schema: { type: "object" },
        handler: async (args, ctx) => {
          const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
          await ctx.stash("last-sum", sum);
          return { sum, session: ctx.sessionId };
        }
      },
      {
        name: "last_sum",
        description: "recall the last sum",
        schema: { type: "object" },
        handler: async (_args, ctx) => ({ value: await ctx.recall("last-sum") })
      }
    ]
  };
}

async function skillSetup(sessionSkills?: string[]) {
  const dir = await tempDir("blud-coverage-skills-");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  if (sessionSkills) {
    await store.put("sessions", { id: "sess-1", skills: sessionSkills });
  }
  const tools = new ToolRegistry();
  registerSkillTools(tools, new SkillRegistry([mathSkill()]));
  const ctx = baseCtx({
    workspaceDir: dir,
    store,
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: dir }),
    sessionId: "sess-1"
  });
  return {
    dir,
    store,
    tools,
    ctx,
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("call_skill_function runs the handler with stash/recall context", async () => {
  const env = await skillSetup(["math"]);
  try {
    assert.deepEqual(
      await env.tools.call("call_skill_function", { name: "add", arguments: { a: 2, b: 3 } }, env.ctx),
      { sum: 5, session: "sess-1" }
    );
    // The handler's stash is visible to the plain recall tool.
    assert.deepEqual(await env.tools.call("recall", { key: "last-sum" }, env.ctx), {
      key: "last-sum",
      found: true,
      value: 5
    });
    assert.deepEqual(
      await env.tools.call("call_skill_function", { name: "last_sum" }, env.ctx),
      { value: 5 },
      "arguments default to an empty object"
    );
    await assert.rejects(
      env.tools.call("call_skill_function", { name: "subtract" }, env.ctx),
      /no function subtract in skills math/
    );
    for (const bad of [[], null, "x", 7]) {
      await assert.rejects(
        env.tools.call("call_skill_function", { name: "add", arguments: bad }, env.ctx),
        /arguments must be an object/
      );
    }
  } finally {
    await env.cleanup();
  }
});

test("skill tools: explicit skills may narrow but never widen a scoped session", async () => {
  const env = await skillSetup(["math"]);
  try {
    // Narrowing to the session's own skill is fine.
    assert.deepEqual(
      await env.tools.call(
        "call_skill_function",
        { name: "add", arguments: { a: 1, b: 1 }, skills: ["math"] },
        env.ctx
      ),
      { sum: 2, session: "sess-1" }
    );
    // Naming a skill the session does not hold is refused, even though
    // the registry knows other skills could exist.
    await assert.rejects(
      env.tools.call("call_skill_function", { name: "add", skills: ["math", "admin"] }, env.ctx),
      /skills not loaded in this session: admin \(session skills: math\)/
    );
    await assert.rejects(
      env.tools.call("run_code", { code: "return 1;", skills: ["admin"] }, env.ctx),
      /skills not loaded in this session: admin/
    );
    await assert.rejects(
      env.tools.call("run_code", { code: "return 1;", skills: [42] }, env.ctx),
      /skills must be an array of strings/
    );
  } finally {
    await env.cleanup();
  }
});

test("skill tools: an unscoped session may name skills explicitly", async () => {
  const env = await skillSetup(undefined);
  try {
    assert.deepEqual(
      await env.tools.call(
        "call_skill_function",
        { name: "add", arguments: { a: 4, b: 6 }, skills: ["math"] },
        env.ctx
      ),
      { sum: 10, session: "sess-1" }
    );
    // No skills named and none on the session: no functions at all.
    await assert.rejects(
      env.tools.call("call_skill_function", { name: "add" }, env.ctx),
      /no function add in skills \(none\)/
    );
    // An unknown explicit skill loads nothing but does not throw.
    const ran = (await env.tools.call(
      "run_code",
      { code: "return typeof add;", skills: ["no-such-skill"] },
      env.ctx
    )) as { ok: boolean; value: unknown; loadedSkills: string[]; availableFunctions: string[] };
    assert.equal(ran.ok, true);
    assert.equal(ran.value, "undefined");
    assert.deepEqual(ran.loadedSkills, ["no-such-skill"]);
    assert.deepEqual(ran.availableFunctions.sort(), ["recall", "stash"]);
  } finally {
    await env.cleanup();
  }
});

test("run_code exposes skill functions plus stash/recall globals and logs", async () => {
  const env = await skillSetup(["math"]);
  try {
    const ran = (await env.tools.call(
      "run_code",
      {
        code: [
          "const r = await add({ a: 20, b: 22 });",
          "console.log('sum is', r.sum);",
          "await stash('answer', r.sum);",
          "const back = await recall('answer');",
          "return { sum: r.sum, recalled: back.value };"
        ].join("\n")
      },
      env.ctx
    )) as {
      ok: boolean;
      value: unknown;
      logs: string[];
      error?: string;
      loadedSkills: string[];
      availableFunctions: string[];
    };
    assert.equal(ran.ok, true, ran.error);
    assert.deepEqual(ran.value, { sum: 42, recalled: 42 });
    assert.ok(ran.logs.some((line) => line.includes("sum is 42")), JSON.stringify(ran.logs));
    assert.deepEqual(ran.loadedSkills, ["math"]);
    for (const name of ["add", "last_sum", "stash", "recall"]) {
      assert.ok(ran.availableFunctions.includes(name), name);
    }
    // Stashed from inside the sandbox, readable outside it.
    assert.deepEqual(await env.tools.call("recall", { key: "answer" }, env.ctx), {
      key: "answer",
      found: true,
      value: 42
    });

    await assert.rejects(
      env.tools.call("run_code", { code: "x".repeat(262145) }, env.ctx),
      /code too long/
    );
  } finally {
    await env.cleanup();
  }
});

test("stash/recall: session required, isolation, overwrite, missing keys", async () => {
  const env = await skillSetup(["math"]);
  try {
    const anonymous = { ...env.ctx, sessionId: undefined };
    await assert.rejects(env.tools.call("stash", { key: "k", value: 1 }, anonymous), /needs a session/);
    await assert.rejects(env.tools.call("recall", { key: "k" }, anonymous), /needs a session/);

    assert.deepEqual(await env.tools.call("recall", { key: "never-set" }, env.ctx), {
      key: "never-set",
      found: false,
      value: undefined
    });
    assert.deepEqual(await env.tools.call("stash", { key: "k", value: { n: 1 } }, env.ctx), {
      stored: true,
      key: "k"
    });
    await env.tools.call("stash", { key: "k", value: { n: 2 } }, env.ctx);
    assert.deepEqual(
      (await env.tools.call("recall", { key: "k" }, env.ctx) as { value: unknown }).value,
      { n: 2 },
      "overwrite replaces, not appends"
    );
    // Another session cannot see this session's scratch space.
    const other = { ...env.ctx, sessionId: "sess-2" };
    assert.equal(
      (await env.tools.call("recall", { key: "k" }, other) as { found: boolean }).found,
      false
    );

    await assert.rejects(env.tools.call("stash", { key: "", value: 1 }, env.ctx), /stash key must be/);
    await assert.rejects(
      env.tools.call("stash", { key: "k".repeat(201), value: 1 }, env.ctx),
      /stash key must be 1-200/
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assert.rejects(
      env.tools.call("stash", { key: "circ", value: circular }, env.ctx),
      /JSON-serializable/
    );
  } finally {
    await env.cleanup();
  }
});

test("stash session cap counts other keys but not the key being overwritten", async () => {
  const env = await skillSetup(["math"]);
  try {
    // Seed scratch records directly (bypassing the per-value cap) so
    // the session is near its 1 MiB ceiling.
    await env.store.put("session_state", {
      id: "sess-1:a",
      sessionId: "sess-1",
      key: "a",
      value: "x".repeat(4800 * 1024),
      updatedAt: "2026-01-01T00:00:00Z"
    });
    await env.store.put("session_state", {
      id: "sess-1:b",
      sessionId: "sess-1",
      key: "b",
      value: "y".repeat(3200 * 1024),
      updatedAt: "2026-01-01T00:00:00Z"
    });
    // A new key would push the session over the cap.
    await assert.rejects(
      env.tools.call("stash", { key: "c", value: "z".repeat(800 * 1024) }, env.ctx),
      /session cap exceeded/
    );
    // Overwriting an existing key only counts the other keys, so
    // shrinking "a" succeeds even though the session was over-full.
    assert.deepEqual(await env.tools.call("stash", { key: "a", value: "small" }, env.ctx), {
      stored: true,
      key: "a"
    });
    assert.equal(
      (await env.tools.call("recall", { key: "a" }, env.ctx) as { value: unknown }).value,
      "small"
    );
    // A different session's bytes do not count against this one.
    const other = { ...env.ctx, sessionId: "sess-2" };
    await env.tools.call("stash", { key: "c", value: "z".repeat(800 * 1024) }, other);
  } finally {
    await env.cleanup();
  }
});

/* ----------------------------------------------------------------- builtin */

test("builtin fs/exec roundtrip in a temp workspace", async () => {
  const dir = await tempDir("blud-coverage-builtin-");
  try {
    const tools = new ToolRegistry();
    registerComputerTools(tools);
    const ctx = baseCtx({
      workspaceDir: join(dir, "ws"),
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") })
    });
    await tools.call("fs_write", { path: "notes/todo.txt", content: "ship it\n" }, ctx);
    const read = (await tools.call("fs_read", { path: "notes/todo.txt" }, ctx)) as {
      content: string;
    };
    assert.equal(read.content, "ship it\n");
    const root = (await tools.call("fs_list", {}, ctx)) as {
      path: string;
      type: string;
      size: number;
    }[];
    assert.deepEqual(root, [{ path: "notes/", type: "dir", size: root[0]?.size }]);
    const nested = (await tools.call("fs_list", { path: "notes" }, ctx)) as {
      path: string;
      type: string;
      size: number;
    }[];
    assert.deepEqual(nested, [{ path: "todo.txt", type: "file", size: 8 }]);

    const ran = (await tools.call(
      "exec",
      { command: "printf out; printf err >&2; exit 3" },
      ctx
    )) as { code: number; stdout: string; stderr: string; timedOut: boolean };
    assert.equal(ran.code, 3);
    assert.equal(ran.stdout, "out");
    assert.equal(ran.stderr, "err");
    assert.equal(ran.timedOut, false);

    await assert.rejects(tools.call("exec", { command: "   " }, ctx), /must not be empty/);
    await assert.rejects(
      tools.call("exec", { command: "x".repeat(32769) }, ctx),
      /command too long/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("http_fetch validates method/headers/body before any request", async () => {
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  const ctx = baseCtx();
  const url = "https://example.com/";
  await assert.rejects(tools.call("http_fetch", { url, method: "get" }, ctx), /method must be one of/);
  await assert.rejects(tools.call("http_fetch", { url, method: "FETCH" }, ctx), /method must be one of/);
  await assert.rejects(
    tools.call("http_fetch", { url, headers: ["x-a: 1"] }, ctx),
    /headers must be an object of strings/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, headers: null }, ctx),
    /headers must be an object of strings/
  );
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["x-h" + i, "v"]));
  await assert.rejects(
    tools.call("http_fetch", { url, headers: many }, ctx),
    /at most 32 entries/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, headers: { "x-count": 3 } }, ctx),
    /headers\.x-count must be a string/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, headers: { "bad header": "v" } }, ctx),
    /is not a valid header/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, headers: { "x-a": "v\r\nInjected: 1" } }, ctx),
    /is not a valid header/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, headers: { "x-a": "v".repeat(8193) } }, ctx),
    /is not a valid header/
  );
  for (const managed of ["Host", "CONTENT-LENGTH", "Transfer-Encoding", "connection"]) {
    await assert.rejects(
      tools.call("http_fetch", { url, headers: { [managed]: "v" } }, ctx),
      /managed by the fetcher/,
      managed
    );
  }
  await assert.rejects(
    tools.call("http_fetch", { url, method: "POST", body: { a: 1 } }, ctx),
    /body must be a string/
  );
  await assert.rejects(
    tools.call("http_fetch", { url, method: "POST", body: "x".repeat(262145) }, ctx),
    /body too long/
  );
  for (const method of ["GET", "DELETE"]) {
    await assert.rejects(
      tools.call("http_fetch", { url, method, body: "payload" }, ctx),
      new RegExp("body is not sent with " + method),
      method
    );
  }
  // Valid shape passes validation and reaches the fetcher, which
  // refuses the private target without any external network.
  await assert.rejects(
    tools.call(
      "http_fetch",
      { url: "http://127.0.0.1:9/", method: "POST", body: "{}", headers: { "content-type": "application/json" } },
      ctx
    ),
    /non-public/
  );
});

/* ------------------------------------------------------------------ memory */

async function memorySetup() {
  const dir = await tempDir("blud-coverage-memory-");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const ctxFor = (accountId?: string) =>
    baseCtx({ workspaceDir: dir, store, sessionId: "sess", ...(accountId ? { accountId } : {}) });
  return {
    dir,
    store,
    tools,
    ctxFor,
    async cleanup() {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("memory_save validates tags, dedupes them, enforces text cap", async () => {
  const env = await memorySetup();
  try {
    const ctx = env.ctxFor();
    const saved = (await env.tools.call(
      "memory_save",
      { text: "likes oolong tea", tags: [" tea ", "tea", "", "drink"] },
      ctx
    )) as { id: string };
    const found = (await env.tools.call("memory_search", { query: "oolong" }, ctx)) as {
      id: string;
      text: string;
      tags: string[];
      createdAt: string;
      score: number;
    }[];
    assert.deepEqual(found, [{ id: saved.id, text: "likes oolong tea", tags: ["tea", "drink"], createdAt: found[0]?.createdAt, score: 1 }]);

    await assert.rejects(
      env.tools.call("memory_save", { text: "x", tags: "tea" }, ctx),
      /tags must be an array of strings/
    );
    await assert.rejects(
      env.tools.call("memory_save", { text: "x", tags: ["ok", 3] }, ctx),
      /tags must be an array of strings/
    );
    await assert.rejects(
      env.tools.call(
        "memory_save",
        { text: "x", tags: Array.from({ length: 21 }, (_, i) => "t" + i) },
        ctx
      ),
      /at most 20 tags/
    );
    await assert.rejects(
      env.tools.call("memory_save", { text: "x", tags: ["t".repeat(101)] }, ctx),
      /at most 20 tags/
    );
    await assert.rejects(
      env.tools.call("memory_save", { text: "x".repeat(8001) }, ctx),
      /8000 characters or fewer/
    );
  } finally {
    await env.cleanup();
  }
});

test("memories are scoped per account for save-dedupe and search", async () => {
  const env = await memorySetup();
  try {
    const alice = env.ctxFor("alice");
    const bob = env.ctxFor("bob");
    const operator = env.ctxFor();
    const a1 = (await env.tools.call("memory_save", { text: "shared wording" }, alice)) as {
      id: string;
      duplicate?: boolean;
    };
    const b1 = (await env.tools.call("memory_save", { text: "shared wording" }, bob)) as {
      id: string;
      duplicate?: boolean;
    };
    assert.notEqual(a1.id, b1.id, "same text under another account is not a duplicate");
    assert.equal(b1.duplicate, undefined);
    const a2 = (await env.tools.call("memory_save", { text: "Shared   wording" }, alice)) as {
      id: string;
      duplicate?: boolean;
    };
    assert.deepEqual(a2, { id: a1.id, stored: true, duplicate: true });

    const aliceHits = (await env.tools.call("memory_search", { query: "shared" }, alice)) as { id: string }[];
    assert.deepEqual(aliceHits.map((hit) => hit.id), [a1.id]);
    assert.deepEqual(await env.tools.call("memory_search", { query: "shared" }, operator), []);

    // relevantMemories honours the same scoping and clamps its limit.
    assert.deepEqual(await relevantMemories(env.store, undefined, "shared"), []);
    assert.equal((await relevantMemories(env.store, "alice", "shared", 0)).length, 1);
    assert.deepEqual(await relevantMemories(env.store, "alice", "   "), []);
    assert.deepEqual(await relevantMemories(env.store, "alice", "unrelated"), []);
  } finally {
    await env.cleanup();
  }
});

test("searchMemories ranks by overlap then recency; empty queries match nothing", () => {
  const record = (id: string, text: string, createdAt: string, tags: string[] = []): MemoryRecord => ({
    id,
    text,
    tags,
    source: "test",
    sessionId: "s",
    createdAt
  });
  const memories = [
    record("old-both", "deploy the modal volume", "2026-01-01T00:00:00Z"),
    record("new-both", "modal deploy checklist", "2026-02-01T00:00:00Z"),
    record("one", "deploy on friday", "2026-03-01T00:00:00Z"),
    record("tagged", "unrelated words", "2026-04-01T00:00:00Z", ["modal"]),
    record("none", "nothing relevant", "2026-05-01T00:00:00Z")
  ];
  const ranked = searchMemories(memories, "modal deploy", 10);
  assert.deepEqual(
    ranked.map((hit) => [hit.id, hit.score]),
    [
      ["new-both", 2],
      ["old-both", 2],
      ["tagged", 1],
      ["one", 1]
    ],
    "score first, newest first within a score; tags are searchable"
  );
  assert.deepEqual(
    searchMemories(memories, "modal deploy", 2).map((hit) => hit.id),
    ["new-both", "old-both"]
  );
  assert.deepEqual(searchMemories(memories, "", 5), []);
  assert.deepEqual(searchMemories(memories, "?!…", 5), []);
});

test("searchMemories pure-stopword query searches literally", () => {
  const memories: MemoryRecord[] = [
    {
      id: "with-the",
      text: "deploy the modal volume",
      tags: [],
      source: "test",
      sessionId: "s",
      createdAt: "2026-01-01T00:00:00Z"
    },
    {
      id: "without",
      text: "deploy modal volume",
      tags: [],
      source: "test",
      sessionId: "s",
      createdAt: "2026-02-01T00:00:00Z"
    }
  ];
  assert.deepEqual(
    searchMemories(memories, "the", 5).map((hit) => hit.id),
    ["with-the"]
  );
});

test("memory_save enforces the per-scope cap but still dedupes at the cap", async () => {
  const records: MemoryRecord[] = Array.from({ length: 2000 }, (_, i) => ({
    id: "mem-" + i,
    text: "note " + i,
    tags: [],
    source: "test",
    sessionId: "s",
    createdAt: "2026-01-01T00:00:00Z"
  }));
  const stub = {
    list: async () => records,
    put: async (_table: string, value: MemoryRecord) => {
      records.push(value);
      return value;
    }
  } as unknown as Store;
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const ctx = baseCtx({ store: stub, sessionId: "s" });
  await assert.rejects(
    tools.call("memory_save", { text: "one too many" }, ctx),
    /memory limit reached \(2000\)/
  );
  assert.deepEqual(await tools.call("memory_save", { text: "note 7" }, ctx), {
    id: "mem-7",
    stored: true,
    duplicate: true
  });
  assert.equal(records.length, 2000, "neither call wrote a new record");
});

/* -------------------------------------------------------------------- data */

test("analyzeCsv types boolean/date/empty columns and omits top values for wide numeric", () => {
  const rows = ["flag,when,blank,score"];
  for (let i = 0; i < 12; i += 1) {
    rows.push((i % 2 ? "yes" : "no") + ",2026-01-" + String(i + 1).padStart(2, "0") + ",," + i * 10);
  }
  const analysis = analyzeCsv(rows.join("\n"));
  const byName = new Map(analysis.columns.map((column) => [column.name, column]));
  assert.equal(byName.get("flag")?.type, "boolean");
  assert.equal(byName.get("when")?.type, "date");
  assert.deepEqual(byName.get("when")?.range, { min: "2026-01-01", max: "2026-01-12" });
  assert.equal(byName.get("blank")?.type, "empty");
  assert.equal(byName.get("blank")?.missing, 12);
  const score = byName.get("score");
  assert.equal(score?.type, "number");
  assert.equal(score?.topValues, undefined, "high-cardinality numeric columns skip top values");
  assert.equal(score?.numeric?.max, 110);
});

test("analyzeCsv chart without group-by: categorical first, numeric-means fallback", () => {
  const categorical = analyzeCsv("city,sales\noslo,3\nbergen,2\noslo,4", { chart: true });
  assert.deepEqual(categorical.chart, {
    title: "Top values of city",
    labels: ["oslo", "bergen"],
    values: [2, 1],
    type: "bar"
  });

  const numericOnly = analyzeCsv("a,b\n1,10\n3,20", { chart: true, chartType: "line", chartTitle: "Means" });
  assert.deepEqual(numericOnly.chart, {
    title: "Means",
    labels: ["a", "b"],
    values: [2, 15],
    type: "line"
  });

  const noChart = analyzeCsv("city,sales\noslo,3");
  assert.equal(noChart.chart, undefined);
});

test("analyzeCsv group-by mean handles missing keys and non-numeric values", () => {
  const analysis = analyzeCsv(
    ["team,points", "red,10", "red,20", "red,oops", "blue,", ",5"].join("\n"),
    { groupBy: "TEAM", valueColumn: "Points", aggregation: "mean", chart: true }
  );
  assert.equal(analysis.groupBy?.column, "team", "column lookup is case-insensitive");
  assert.equal(analysis.groupBy?.valueColumn, "points");
  assert.deepEqual(analysis.groupBy?.groups, [
    { key: "red", count: 3, value: 15 },
    { key: "(missing)", count: 1, value: 5 },
    { key: "blue", count: 1, value: 0 }
  ]);
  assert.equal(analysis.groupBy?.omittedGroups, 0);
  assert.equal(analysis.chart?.title, "mean of points by team");
  assert.deepEqual(analysis.chart?.labels, ["red", "(missing)", "blue"]);
});

test("analyzeCsv caps groups at 20 and reports omitted groups and truncation", () => {
  const many = ["k,v", ...Array.from({ length: 25 }, (_, i) => "g" + i + "," + (100 - i))].join("\n");
  const grouped = analyzeCsv(many, { groupBy: "k", valueColumn: "v" });
  assert.equal(grouped.groupBy?.groups.length, 20);
  assert.equal(grouped.groupBy?.omittedGroups, 5);
  assert.equal(grouped.groupBy?.aggregation, "sum", "value column implies sum by default");
  assert.equal(grouped.groupBy?.groups[0]?.key, "g0");

  const wide = analyzeCsv(
    Array.from({ length: 205 }, (_, i) => "c" + i).join(",") + "\n" +
      Array.from({ length: 205 }, () => "1").join(",")
  );
  assert.equal(wide.columns.length, 200);
  assert.equal(wide.truncatedColumns, 5);

  const tall = analyzeCsv("n\n" + "1\n".repeat(200002));
  assert.equal(tall.rows, 200000);
  assert.equal(tall.truncatedRows, 2);

  const tabbed = analyzeCsv("a\tb\n1\t2");
  assert.equal(tabbed.delimiter, "tab");
});

test("data_analyze tool validates option shapes and honours delimiter/header args", async () => {
  const dir = await tempDir("blud-coverage-data-");
  try {
    const tools = new ToolRegistry();
    registerDataTools(tools);
    const ctx = baseCtx({ workspaceDir: dir });
    const csv = "a,b\n1,2";
    await assert.rejects(
      tools.call("data_analyze", { csv, aggregation: "median" }, ctx),
      /aggregation must be count, sum or mean/
    );
    await assert.rejects(
      tools.call("data_analyze", { csv, chart_type: "pie" }, ctx),
      /chart_type must be bar or line/
    );
    for (const key of ["delimiter", "group_by", "value_column"]) {
      await assert.rejects(
        tools.call("data_analyze", { csv, [key]: 3 }, ctx),
        new RegExp(key + " must be a string"),
        key
      );
    }
    await assert.rejects(
      tools.call("data_analyze", { csv, has_header: "yes" }, ctx),
      /has_header must be a boolean/
    );
    await assert.rejects(
      tools.call("data_analyze", { csv, chart: "yes" }, ctx),
      /chart must be a boolean/
    );

    // The literal two-character "\t" from a model means a tab.
    const tabbed = (await tools.call(
      "data_analyze",
      { csv: "a\tb\n1\t2", delimiter: "\\t" },
      ctx
    )) as { delimiter: string; columns: { name: string }[] };
    assert.equal(tabbed.delimiter, "tab");
    assert.deepEqual(tabbed.columns.map((column) => column.name), ["a", "b"]);

    const headerless = (await tools.call(
      "data_analyze",
      { csv: "1,2\n3,4", has_header: false },
      ctx
    )) as { rows: number; columns: { name: string }[] };
    assert.equal(headerless.rows, 2);
    assert.deepEqual(headerless.columns.map((column) => column.name), ["column_1", "column_2"]);

    // Empty group_by is ignored rather than looked up.
    const plain = (await tools.call("data_analyze", { csv, group_by: "" }, ctx)) as {
      groupBy?: unknown;
    };
    assert.equal(plain.groupBy, undefined);

    // An oversized workspace CSV is refused, not silently truncated.
    await writeFile(join(dir, "big.csv"), "a\n" + "1\n".repeat(4_000_001));
    await assert.rejects(
      tools.call("data_analyze", { path: "big.csv" }, ctx),
      /csv file too large/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ sqlite store */

test("SqliteStore backfills lookup keys for legacy rows and quarantines corrupt JSON", async () => {
  const dir = await tempDir("blud-coverage-sqlite-");
  const path = join(dir, "nested", "legacy.db");
  try {
    await mkdir(join(dir, "nested"), { recursive: true });
    // A pre-lookup_key database: no lookup_key column at all.
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "create table entities (seq integer primary key autoincrement, table_name text not null," +
        " id text not null, value text not null, updated_at text not null)"
    );
    const insert = legacy.prepare(
      "insert into entities (table_name, id, value, updated_at) values (?, ?, ?, ?)"
    );
    insert.run(
      "sessions",
      "s1",
      JSON.stringify({ id: "s1", channel: "slack", externalId: "C1", accountId: "alice" }),
      "2026-01-01"
    );
    insert.run("sessions", "s2", JSON.stringify({ id: "s2", note: "no channel" }), "2026-01-01");
    insert.run("sessions", "s3", "{not json", "2026-01-01");
    insert.run("notes", "n1", JSON.stringify({ id: "n1", text: "hi" }), "2026-01-01");
    legacy.close();

    const logs: string[] = [];
    const store = new SqliteStore(path, (message) => logs.push(message));
    await store.init();
    await store.init(); // idempotent
    try {
      const found = await store.findSession<{ id: string }>({
        channel: "slack",
        externalId: "C1",
        accountId: "alice"
      });
      assert.equal(found?.id, "s1", "backfilled row resolves through the index");
      assert.equal(
        await store.findSession({ channel: "slack", externalId: "C1", accountId: "bob" }),
        undefined,
        "lookup is owner-scoped"
      );
      // Corrupt row is skipped (and logged), never fatal.
      const sessions = await store.list<{ id: string }>("sessions");
      assert.deepEqual(sessions.map((session) => session.id), ["s1", "s2"]);
      assert.equal(await store.get("sessions", "s3"), undefined);
      assert.ok(logs.some((line) => line.includes("corrupt row sessions/s3")), logs.join("\n"));
      assert.deepEqual(await store.get("notes", "n1"), { id: "n1", text: "hi" });

      // Updating a session moves its lookup key.
      await store.put("sessions", { id: "s1", channel: "slack", externalId: "C2", accountId: "alice" });
      assert.equal(
        await store.findSession({ channel: "slack", externalId: "C1", accountId: "alice" }),
        undefined
      );
      assert.equal(
        (await store.findSession<{ id: string }>({
          channel: "slack",
          externalId: "C2",
          accountId: "alice"
        }))?.id,
        "s1"
      );

      // List paging edges.
      assert.deepEqual(await store.list("sessions", { limit: 0 }), []);
      assert.equal((await store.list("sessions", { limit: 1, offset: 1 })).length, 1);
      assert.deepEqual(await store.list("sessions", { offset: 99 }), []);
      await store.ping();
    } finally {
      await store.close();
    }
    // After close the handle is gone; operations fail loudly.
    await assert.rejects(store.get("notes", "n1"), /SqliteStore is closed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteStore refuses use before init and supports :memory:", async () => {
  const unopened = new SqliteStore(":memory:");
  await assert.rejects(unopened.put("t", { id: "1" }), /init\(\) was not awaited/);
  await assert.rejects(unopened.list("t"), /init\(\) was not awaited/);

  const store = new SqliteStore(":memory:");
  await store.init();
  try {
    await store.put("t", { id: "1", value: "v" });
    assert.deepEqual(await store.get("t", "1"), { id: "1", value: "v" });
    assert.equal(await store.remove("t", "1"), true);
    assert.equal(await store.remove("t", "1"), false);
  } finally {
    await store.close();
  }
});

/* --------------------------------------------------------------- scheduler */

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Scheduler fires once per matching minute and again the next minute", async () => {
  const scheduler = new Scheduler();
  let fires = 0;
  scheduler.schedule("job", "30 9 * * *", async () => {
    fires += 1;
  });
  assert.deepEqual(scheduler.list(), [{ id: "job", expression: "30 9 * * *" }]);
  scheduler.tick(new Date(2026, 2, 4, 9, 29));
  await flush();
  assert.equal(fires, 0);
  scheduler.tick(new Date(2026, 2, 4, 9, 30, 5));
  scheduler.tick(new Date(2026, 2, 4, 9, 30, 55));
  await flush();
  assert.equal(fires, 1, "same wall-clock minute never double-fires");
  scheduler.tick(new Date(2026, 2, 5, 9, 30));
  await flush();
  assert.equal(fires, 2);

  assert.equal(scheduler.unschedule("job"), true);
  assert.equal(scheduler.unschedule("job"), false);
  scheduler.tick(new Date(2026, 2, 6, 9, 30));
  await flush();
  assert.equal(fires, 2);
});

test("Scheduler skips while a run is in flight, then can fire later in that minute", async () => {
  const scheduler = new Scheduler();
  let fires = 0;
  let release: () => void = () => undefined;
  scheduler.schedule("slow", "* * * * *", () => {
    fires += 1;
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  scheduler.tick(new Date(2026, 2, 4, 10, 0));
  assert.equal(fires, 1);
  // Next minute arrives while still running: skipped, not queued.
  scheduler.tick(new Date(2026, 2, 4, 10, 1));
  assert.equal(fires, 1);
  release();
  await flush();
  // The skipped minute was never marked fired, so a tick still inside
  // it fires once the previous run has finished.
  scheduler.tick(new Date(2026, 2, 4, 10, 1, 30));
  assert.equal(fires, 2);
  release();
  await flush();
});

test("Scheduler reports failures via onError and keeps the schedule alive", async () => {
  const errors: [string, string][] = [];
  const scheduler = new Scheduler({
    onError: (id, error) => errors.push([id, String(error)])
  });
  let attempts = 0;
  scheduler.schedule("flaky", "* * * * *", async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("boom");
  });
  scheduler.tick(new Date(2026, 2, 4, 10, 0));
  await flush();
  assert.deepEqual(errors, [["flaky", "Error: boom"]]);
  scheduler.tick(new Date(2026, 2, 4, 10, 1));
  await flush();
  assert.equal(attempts, 2);
});

test("Scheduler seeds lastRunAt / skipCurrentMinute and validates eagerly", async () => {
  const scheduler = new Scheduler();
  let fires = 0;
  const fire = async () => {
    fires += 1;
  };
  // Restart inside the minute it already ran: no refire.
  scheduler.schedule("a", "* * * * *", fire, { lastRunAt: new Date(2026, 2, 4, 10, 0, 10) });
  scheduler.tick(new Date(2026, 2, 4, 10, 0, 50));
  await flush();
  assert.equal(fires, 0);
  scheduler.tick(new Date(2026, 2, 4, 10, 1));
  await flush();
  assert.equal(fires, 1);

  // ISO-string lastRunAt works the same way.
  const second = new Scheduler();
  let secondFires = 0;
  second.schedule("b", "* * * * *", async () => {
    secondFires += 1;
  }, { lastRunAt: new Date(2026, 2, 4, 10, 0).toISOString() });
  second.tick(new Date(2026, 2, 4, 10, 0, 30));
  await flush();
  assert.equal(secondFires, 0);

  // A garbage lastRunAt is ignored rather than wedging the job.
  const third = new Scheduler();
  let thirdFires = 0;
  third.schedule("c", "* * * * *", async () => {
    thirdFires += 1;
  }, { lastRunAt: "not a date" });
  third.tick(new Date(2026, 2, 4, 10, 0));
  await flush();
  assert.equal(thirdFires, 1);

  // Newly created jobs do not fire in their creation minute.
  const fourth = new Scheduler();
  let fourthFires = 0;
  fourth.schedule("d", "* * * * *", async () => {
    fourthFires += 1;
  }, { skipCurrentMinute: true, now: new Date(2026, 2, 4, 10, 0, 5) });
  fourth.tick(new Date(2026, 2, 4, 10, 0, 55));
  await flush();
  assert.equal(fourthFires, 0);
  fourth.tick(new Date(2026, 2, 4, 10, 1));
  await flush();
  assert.equal(fourthFires, 1);

  assert.throws(() => scheduler.schedule("bad", "99 * * * *", fire), /out of range/);
  assert.deepEqual(
    scheduler.list().map((entry) => entry.id),
    ["a"],
    "a rejected expression is not persisted as a job"
  );
  assert.throws(() => new Scheduler({ timeZone: "Mars/Olympus" }), /invalid scheduler timezone/);

  // Re-scheduling an id replaces the entry.
  scheduler.schedule("a", "0 12 * * *", fire);
  assert.deepEqual(scheduler.list(), [{ id: "a", expression: "0 12 * * *" }]);
});

test("Scheduler evaluates expressions in its timezone, not the server's", async () => {
  const scheduler = new Scheduler({ timeZone: "America/New_York" });
  let fires = 0;
  scheduler.schedule("ny", "30 9 * * *", async () => {
    fires += 1;
  });
  // 2026-01-15 is EST (UTC-5): 09:30 in New York is 14:30 UTC.
  scheduler.tick(new Date("2026-01-15T09:30:00Z"));
  await flush();
  assert.equal(fires, 0);
  scheduler.tick(new Date("2026-01-15T14:30:00Z"));
  await flush();
  assert.equal(fires, 1);
  assert.equal(minuteKey(new Date("2026-01-15T14:30:45Z"), "America/New_York"), "2026-01-15T09:30");
  assert.equal(cronMatches("30 9 * * *", new Date("2026-01-15T14:30:00Z"), "America/New_York"), true);
});

test("Scheduler start ticks immediately, is idempotent, and stop halts it", async () => {
  const scheduler = new Scheduler({ tickMs: 60_000 });
  let fires = 0;
  scheduler.schedule("now", "* * * * *", async () => {
    fires += 1;
  });
  scheduler.start();
  scheduler.start();
  await flush();
  assert.equal(fires, 1);
  scheduler.stop();
  scheduler.stop();
});

test("cron day-of-month/day-of-week OR rule and name/step parsing", () => {
  // 2026-03-04 is a Wednesday; 2026-03-08 is a Sunday.
  assert.equal(cronMatches("0 12 8 * 3", new Date(2026, 2, 4, 12, 0)), true, "dow matches");
  assert.equal(cronMatches("0 12 8 * 3", new Date(2026, 2, 8, 12, 0)), true, "dom matches");
  assert.equal(cronMatches("0 12 8 * 3", new Date(2026, 2, 5, 12, 0)), false, "neither matches");
  // A full-range dom does not flip the rule into OR mode.
  assert.equal(cronMatches("0 12 1-31 * 3", new Date(2026, 2, 5, 12, 0)), false);
  // Month restriction and names.
  assert.equal(cronMatches("0 12 * jan mon", new Date(2026, 0, 5, 12, 0)), true);
  assert.equal(cronMatches("0 12 * feb mon", new Date(2026, 0, 5, 12, 0)), false);
  // "N/step" runs from N to the field max.
  const parsed = parseCron("5/20 * * * *");
  assert.deepEqual([...parsed.minutes].sort((a, b) => a - b), [5, 25, 45]);
  assert.throws(() => parseCron("* * * *"), /needs 5 fields/);
  assert.throws(() => parseCron("*/0 * * * *"), /step/);
  assert.throws(() => parseCron("10-5 * * * *"), /range is empty/);
  assert.throws(() => parseCron("x * * * *"), /invalid cron minute value/);
});

/* ------------------------------------------------------------------ config */

test("config numeric env vars fail loudly and name the variable", () => {
  for (const [env, pattern] of [
    [{ BLUD_MAX_STEPS: "0" }, /BLUD_MAX_STEPS must be a positive integer/],
    [{ BLUD_MAX_STEPS: "-2" }, /BLUD_MAX_STEPS/],
    [{ BLUD_MAX_STEPS: "1.5" }, /BLUD_MAX_STEPS/],
    [{ BLUD_MAX_STEPS: "many" }, /BLUD_MAX_STEPS/],
    [{ BLUD_INPUT_TOKENS_PER_MINUTE: "-1" }, /BLUD_INPUT_TOKENS_PER_MINUTE must be a non-negative/],
    [{ BLUD_TURN_TIMEOUT_MS: "1.5" }, /BLUD_TURN_TIMEOUT_MS/],
    [{ BLUD_SMTP_PORT: "smtp" }, /BLUD_SMTP_PORT/],
    [{ BLUD_PORT: "65536" }, /BLUD_PORT must be at most 65535/],
    [{ BLUD_EXEC_MAX_BYTES: "0" }, /BLUD_EXEC_MAX_BYTES/]
  ] as const) {
    assert.throws(() => loadConfig(env), pattern, JSON.stringify(env));
  }
  // Zero is meaningful (disabled) for the allow-zero knobs.
  const config = loadConfig({ BLUD_INPUT_TOKENS_PER_MINUTE: "0", BLUD_TURN_TIMEOUT_MS: "0" });
  assert.equal(config.agent.inputTokensPerMinute, 0);
  assert.equal(config.agent.turnTimeoutMs, 0);
});

test("config derives defaults: first-byte timeout, store path, identity cap, exec network", () => {
  const raised = loadConfig({ BLUD_MODEL_TIMEOUT_MS: "300000" });
  assert.equal(raised.model.firstByteTimeoutMs, 300000, "inherits the idle timeout");
  const explicit = loadConfig({
    BLUD_MODEL_TIMEOUT_MS: "300000",
    BLUD_MODEL_FIRST_BYTE_TIMEOUT_MS: "5000"
  });
  assert.equal(explicit.model.firstByteTimeoutMs, 5000);

  const based = loadConfig({
    BLUD_DATA_DIR: "/tmp/blud-data-x",
    BLUD_MODEL_BASE_URL: "https://example.com/v1///",
    BLUD_IDENTITY: "i".repeat(9000)
  });
  assert.equal(based.store.path, "/tmp/blud-data-x/blud.db");
  assert.equal(based.model.baseUrl, "https://example.com/v1");
  assert.equal(based.agent.identity.length, 8000);
  assert.equal(loadConfig({ BLUD_DB_PATH: "/tmp/custom.db" }).store.path, "/tmp/custom.db");

  assert.equal(loadConfig({}).exec.network, false);
  assert.equal(loadConfig({ BLUD_EXEC_NETWORK: "1" }).exec.network, true);
  assert.equal(loadConfig({ BLUD_EXEC_NETWORK: "true" }).exec.network, false);
  assert.equal(loadConfig({ BLUD_EXEC_NETWORK: "yes" }).exec.network, false);
});

test("parseModelChain validates entry shape, url, tpm and vision field", () => {
  const env = { KEY_A: "secret-a", KEY_B: "secret-b" };
  assert.deepEqual(parseModelChain(undefined, env), []);
  assert.deepEqual(parseModelChain("  ", env), []);
  assert.throws(() => parseModelChain("https://x.example|model", env), /entry must be/);
  // A 6th field is requestsPerMinute now: numeric is valid (below),
  // non-numeric throws naming the field; a 9th field is still extra.
  assert.throws(
    () => parseModelChain("https://x.example|m|KEY_A|0|vision|extra", env),
    /requestsPerMinute/
  );
  assert.throws(
    () => parseModelChain("https://x.example|m|KEY_A|0|vision|1|2|3|4", env),
    /entry must be/
  );
  assert.throws(() => parseModelChain("https://x.example||KEY_A", env), /entry must be/);
  assert.throws(() => parseModelChain("not-a-url|m|KEY_A", env), /not a valid URL/);
  assert.throws(() => parseModelChain("ftp://x.example|m|KEY_A", env), /must be http\(s\)/);
  assert.throws(
    () => parseModelChain("https://user:pass@x.example|m|KEY_A", env),
    /must not carry credentials/
  );
  assert.throws(
    () => parseModelChain("https://x.example/v1?debug=1|m|KEY_A", env),
    /must not carry credentials or a query/
  );
  assert.throws(() => parseModelChain("https://x.example|m|KEY_A|-5", env), /tokensPerMinute/);
  assert.throws(() => parseModelChain("https://x.example|m|KEY_A|1.5", env), /tokensPerMinute/);
  assert.throws(
    () => parseModelChain("https://x.example|m|KEY_A|0|maybe", env),
    /vision field must be vision or text/
  );
  // A chain of separators only has no usable entries.
  assert.throws(() => parseModelChain(" , ,", env), /every entry was skipped/);
});

test("parseModelChain skips keyless remotes, keeps loopback, dedupes exact duplicates", () => {
  const env = { KEY_A: "secret-a", KEY_B: "secret-b" };
  const chain = parseModelChain(
    [
      "https://api.example.com/v1/|model-1|KEY_A|7000|vision",
      "https://api.example.com/v1|model-1|KEY_A|7000|vision", // exact duplicate
      "https://api.example.com/v1|model-1|KEY_B|7000|text", // same model, other key: real quota
      "https://other.example.com|model-2|MISSING_KEY|100", // skipped: no key
      "http://127.0.0.1:8081/v1|local|MISSING_KEY|", // loopback needs no key
      "http://localhost:11434/v1|local2|MISSING_KEY|0|0"
    ].join(","),
    env
  );
  assert.deepEqual(
    chain.map((entry) => [entry.baseUrl, entry.model, entry.apiKeyEnv, entry.tokensPerMinute, entry.vision]),
    [
      ["https://api.example.com/v1", "model-1", "KEY_A", 7000, true],
      ["https://api.example.com/v1", "model-1", "KEY_B", 7000, false],
      ["http://127.0.0.1:8081/v1", "local", "MISSING_KEY", 0, undefined],
      ["http://localhost:11434/v1", "local2", "MISSING_KEY", 0, false]
    ]
  );
  assert.equal(chain[0]?.apiKey, "secret-a");
  assert.equal(chain[2]?.apiKey, "");
  // Every entry skipped is a boot error, not a silent empty chain.
  assert.throws(
    () => parseModelChain("https://api.example.com|m|MISSING_KEY", env),
    /every entry was skipped/
  );
});

test("assertBootConfig: chain bypass, protocol check, loopback spellings", () => {
  const chained = loadConfig({
    BLUD_MODEL_CHAIN: "https://api.example.com/v1|m|KEY_A|0",
    KEY_A: "secret"
  });
  assertBootConfig(chained); // chain carries its own key; no single-model key needed

  assert.throws(
    () => assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: "ftp://example.com/v1" })),
    /must be http\(s\)/
  );
  for (const baseUrl of [
    "http://127.1.2.3:8080/v1",
    "http://0.0.0.0:8080/v1",
    "http://[::1]:8080/v1"
  ]) {
    assertBootConfig(loadConfig({ BLUD_MODEL_BASE_URL: baseUrl }));
  }
  assertBootConfig(
    loadConfig({ BLUD_MODEL_BASE_URL: "https://api.example.com/v1", BLUD_MODEL_API_KEY: "k" })
  );
});
