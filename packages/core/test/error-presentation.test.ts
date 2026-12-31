import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Agent,
  classifyModelError,
  classifyTurnError,
  type AgentEvent
} from "@blud/core/agent.js";
import { loadConfig } from "@blud/core/config.js";
import {
  ModelHttpError,
  type Completion,
  type ModelProvider,
  type ModelRequest
} from "@blud/core/model.js";
import { FileStore } from "@blud/core/store.js";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import {
  GITHUB_RECONNECT_MESSAGE,
  isGitHubAuthFailure,
  registerGitHubTools
} from "@blud/core/tools/github.js";
import { SkillRegistry } from "@blud/skills";

/**
 * Error presentation contract (the duplicated pink-card bug): a tool
 * failure the model explains is a tool_result, never ALSO a turn
 * error; a turn failure nobody explained is exactly one classified
 * error event; raw provider detail ("401 Bad credentials") and
 * internal jargon never headline to the user.
 */

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceDir: "/tmp",
    store: undefined as never,
    config: loadConfig({}),
    connectionToken: async () => "test-token",
    ...overrides
  };
}

async function withFetch(
  handler: (url: string) => Response,
  fn: (calls: string[]) => Promise<void>
): Promise<void> {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    return handler(String(url));
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const badCredentials = () =>
  new Response(JSON.stringify({ message: "Bad credentials" }), {
    status: 401,
    headers: { "content-type": "application/json" }
  });

test("isGitHubAuthFailure: 401/bad-credentials is stale, plain 403 is not", () => {
  assert.equal(isGitHubAuthFailure(401, "Bad credentials"), true);
  assert.equal(isGitHubAuthFailure(401, "anything"), true);
  assert.equal(isGitHubAuthFailure(403, "Bad credentials"), true);
  assert.equal(isGitHubAuthFailure(403, "Resource not accessible by integration"), false);
  assert.equal(isGitHubAuthFailure(404, "Not Found"), false);
  assert.equal(isGitHubAuthFailure(500, "boom"), false);
});

test("github 401 classifies as github_reconnect, marks stale, hides raw detail", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const stale: string[] = [];
  const ctx = baseCtx({
    connectionStale: (provider) => {
      stale.push(provider);
    }
  });
  await withFetch(badCredentials, async () => {
    const error = await tools.call("github_whoami", {}, ctx).then(
      () => undefined,
      (caught: unknown) => caught
    );
    assert.ok(error instanceof ToolError);
    assert.equal(error.message, GITHUB_RECONNECT_MESSAGE);
    assert.doesNotMatch(error.message, /401|Bad credentials/);
    assert.deepEqual(error.info, {
      code: "github_reconnect",
      message: GITHUB_RECONNECT_MESSAGE,
      action: "reconnect_github",
      retryable: false
    });
    // Raw detail survives for the operator log only.
    assert.match(error.detail ?? "", /401.*Bad credentials/);
  });
  assert.deepEqual(stale, ["github"], "connection marked stale exactly once");
});

test("github plain 403 does not mark the connection stale", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const stale: string[] = [];
  const ctx = baseCtx({
    connectionStale: (provider) => {
      stale.push(provider);
    }
  });
  await withFetch(
    () =>
      new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "content-type": "application/json" }
      }),
    async () => {
      const error = await tools.call("github_whoami", {}, ctx).then(
        () => undefined,
        (caught: unknown) => caught
      );
      assert.ok(error instanceof ToolError);
      assert.equal(error.info?.code, "github_request_failed");
      assert.equal(error.info?.retryable, false);
      // Model-facing message keeps detail; user-facing copy does not.
      assert.match(error.message, /403/);
      assert.doesNotMatch(error.info?.message ?? "", /403|Resource not accessible/);
    }
  );
  assert.deepEqual(stale, []);
});

test("github not-connected, rate-limit and 5xx carry retryable flags", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);

  const unconnected = await tools
    .call("github_whoami", {}, baseCtx({ connectionToken: async () => undefined }))
    .then(
      () => undefined,
      (caught: unknown) => caught
    );
  assert.ok(unconnected instanceof ToolError);
  assert.equal(unconnected.info?.code, "github_not_connected");
  assert.equal(unconnected.info?.action, "connect_github");
  assert.equal(unconnected.info?.retryable, false);

  await withFetch(
    () =>
      new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "retry-after": "60" }
      }),
    async () => {
      const error = await tools.call("github_whoami", {}, baseCtx()).then(
        () => undefined,
        (caught: unknown) => caught
      );
      assert.ok(error instanceof ToolError);
      assert.equal(error.info?.code, "github_rate_limited");
      assert.equal(error.info?.retryable, false, "immediate retry cannot succeed");
      assert.doesNotMatch(error.info?.message ?? "", /403|retry after/);
    }
  );

  await withFetch(() => new Response("upstream boom", { status: 502 }), async () => {
    const error = await tools.call("github_whoami", {}, baseCtx()).then(
      () => undefined,
      (caught: unknown) => caught
    );
    assert.ok(error instanceof ToolError);
    assert.equal(error.info?.code, "github_request_failed");
    assert.equal(error.info?.retryable, true);
    assert.doesNotMatch(error.info?.message ?? "", /502|upstream boom/);
  });
});

test("unreadable stored github token is a reconnect error, not env-var jargon", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const stale: string[] = [];
  const ctx = baseCtx({
    connectionToken: async () => {
      throw new Error("set BLUD_CONNECTIONS_KEY to the original key or reconnect");
    },
    connectionStale: (provider) => {
      stale.push(provider);
    }
  });
  const error = await tools.call("github_whoami", {}, ctx).then(
    () => undefined,
    (caught: unknown) => caught
  );
  assert.ok(error instanceof ToolError);
  assert.equal(error.info?.code, "github_reconnect");
  assert.doesNotMatch(error.message, /BLUD_|401|Bad credentials/);
  assert.match(error.detail ?? "", /BLUD_CONNECTIONS_KEY/, "detail kept for operator log");
  assert.deepEqual(stale, ["github"]);
});

test("classifyModelError/classifyTurnError retryable semantics", () => {
  // Auth/config: never retryable, no jargon.
  for (const error of [
    new ModelHttpError(401, '{"error":"bad key"}', null),
    new ModelHttpError(403, "forbidden", null),
    new Error("ModelChain needs at least one entry"),
    new Error("missing api key")
  ]) {
    const info = classifyModelError(error);
    assert.equal(info?.code, "server_setup");
    assert.equal(info?.retryable, false);
    assert.doesNotMatch(info?.message ?? "", /401|api key|provider|model/i);
  }
  // Transient: retryable.
  assert.equal(classifyModelError(new ModelHttpError(429, "slow", null))?.retryable, true);
  assert.equal(classifyModelError(new ModelHttpError(500, "boom", null))?.retryable, true);
  assert.equal(classifyModelError(new Error("fetch failed"))?.retryable, true);
  // Too large / rejected: retrying the same turn cannot help.
  assert.equal(classifyModelError(new ModelHttpError(413, "big", null))?.retryable, false);
  assert.equal(classifyModelError(new ModelHttpError(400, "bad", null))?.retryable, false);
  // GitHub auth reaching turn level is a reconnect, not server setup.
  const github = classifyTurnError(new Error("GitHub GET /user failed (401): Bad credentials"));
  assert.deepEqual(github, {
    code: "github_reconnect",
    message: GITHUB_RECONNECT_MESSAGE,
    action: "reconnect_github",
    retryable: false
  });
  // Attachments and unknowns.
  const attachment = classifyTurnError(new Error("at most 8 attachments per message"));
  assert.equal(attachment.code, "invalid_attachment");
  assert.equal(attachment.retryable, false);
  const unknown = classifyTurnError(new Error("disk full at /secret/path"));
  assert.equal(unknown.code, "turn_failed");
  assert.equal(unknown.retryable, true);
  assert.doesNotMatch(unknown.message, /disk full|secret/);
});

/* ------------------------------------------------------------ agent turns */

interface Harness {
  agent: Agent;
  cleanup: () => Promise<void>;
}

async function harness(provider: ModelProvider, logs: string[]): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "blud-errpres-"));
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const agent = new Agent({
    config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: join(dir, "ws") }),
    store,
    tools,
    provider,
    skills: new SkillRegistry([]),
    log: (message) => logs.push(message)
  });
  return {
    agent,
    cleanup: async () => {
      await store.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  };
}

function scripted(script: (Completion | Error)[]): ModelProvider {
  const queue = [...script];
  return {
    name: "scripted",
    async complete(_request: ModelRequest) {
      const next = queue.shift();
      if (!next) return { content: "done", toolCalls: [] };
      if (next instanceof Error) throw next;
      return next;
    }
  };
}

const githubCalls: Completion = {
  content: "",
  toolCalls: [
    { id: "c1", name: "github_whoami", arguments: "{}" },
    { id: "c2", name: "github_list_repos", arguments: "{}" }
  ]
};

test("handled github 401: assistant explains, NO turn error, no raw 401 anywhere", async () => {
  const logs: string[] = [];
  const h = await harness(
    scripted([
      githubCalls,
      { content: "Your GitHub connection has expired — reconnect it in Settings and I'll retry.", toolCalls: [] }
    ]),
    logs
  );
  const stale: string[] = [];
  try {
    const session = await h.agent.createSession("api");
    await withFetch(badCredentials, async (calls) => {
      const events = await h.agent.run(session.id, "check my github repos", () => undefined, {
        connectionToken: async () => "dead-token",
        connectionStale: (provider) => {
          stale.push(provider);
        }
      });
      // Second github_* call short-circuits: one API hit with the dead token.
      assert.equal(calls.length, 1);
      const results = events.filter(
        (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result"
      );
      assert.equal(results.length, 2);
      for (const result of results) {
        assert.equal(result.ok, false);
        assert.equal(result.error?.code, "github_reconnect");
        assert.equal(result.error?.action, "reconnect_github");
        assert.equal(result.error?.retryable, false);
      }
      assert.ok(
        events.some((e) => e.type === "message" && e.message.role === "assistant" && /reconnect/i.test(e.message.content)),
        "assistant explanation delivered"
      );
      assert.ok(!events.some((e) => e.type === "error"), "no duplicate turn error card");
      assert.ok(events.some((e) => e.type === "turn_end"));
      const surface = JSON.stringify(events.filter((e) => e.type === "message" || e.type === "tool_result"));
      assert.doesNotMatch(surface, /401|Bad credentials|dead-token/);
    });
    assert.deepEqual(stale, ["github"]);
    assert.ok(logs.some((line) => /401.*Bad credentials/.test(line)), "raw detail in operator log");
  } finally {
    await h.cleanup();
  }
});

test("unhandled github 401 (model step then fails): one classified error, no generic card", async () => {
  const logs: string[] = [];
  const h = await harness(
    scripted([githubCalls, new Error("fetch failed")]),
    logs
  );
  try {
    const session = await h.agent.createSession("api");
    await withFetch(badCredentials, async () => {
      const events = await h.agent.run(session.id, "check my github repos", () => undefined, {
        connectionToken: async () => "dead-token",
        connectionStale: () => undefined
      });
      const errors = events.filter(
        (e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error"
      );
      assert.equal(errors.length, 1, "exactly one error presentation");
      assert.equal(errors[0]?.code, "github_reconnect");
      assert.equal(errors[0]?.action, "reconnect_github");
      assert.equal(errors[0]?.retryable, false);
      assert.equal(errors[0]?.message, GITHUB_RECONNECT_MESSAGE);
      assert.ok(
        !events.some(
          (e) => e.type === "message" && e.message.role === "assistant" && e.message.content.trim()
        ),
        "no assistant explanation stacked beside the error"
      );
      assert.doesNotMatch(JSON.stringify(events), /401|Bad credentials|Something went wrong/);
    });
  } finally {
    await h.cleanup();
  }
});

test("empty model reply after github 401 answers with the reconnect copy, no error event", async () => {
  const h = await harness(scripted([githubCalls, { content: "", toolCalls: [] }]), []);
  try {
    const session = await h.agent.createSession("api");
    await withFetch(badCredentials, async () => {
      const events = await h.agent.run(session.id, "check my github repos", () => undefined, {
        connectionToken: async () => "dead-token",
        connectionStale: () => undefined
      });
      assert.ok(!events.some((e) => e.type === "error"));
      assert.ok(
        events.some(
          (e) =>
            e.type === "message" &&
            e.message.role === "assistant" &&
            e.message.content === GITHUB_RECONNECT_MESSAGE
        )
      );
    });
  } finally {
    await h.cleanup();
  }
});

test("unhandled model failure emits one classified retryable error", async () => {
  const h = await harness(scripted([new ModelHttpError(500, '{"error":"org secret"}', null)]), []);
  try {
    const session = await h.agent.createSession("api");
    const events = await h.agent.run(session.id, "hello", () => undefined);
    const errors = events.filter(
      (e): e is Extract<AgentEvent, { type: "error" }> => e.type === "error"
    );
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.code, "reply_unavailable");
    assert.equal(errors[0]?.retryable, true);
    assert.doesNotMatch(JSON.stringify(events), /org secret|500/);
  } finally {
    await h.cleanup();
  }
});

test("daily quota / all-lanes-exhausted classify as quota_reached, non-retryable", () => {
  const daily = classifyModelError(
    new Error(
      "Daily quota reached: your equal share (50) is used for the last 24 hours " +
        "and no overflow capacity is configured. It resets from 2026-12-28T12:00:00.000Z."
    )
  );
  assert.equal(daily?.code, "quota_reached");
  assert.equal(daily?.retryable, false);
  assert.match(daily?.message ?? "", /today's usage limit/);
  assert.match(daily?.message ?? "", /resets from 2026-12-28T12:00:00\.000Z/);

  for (const message of [
    "model chain exhausted",
    "all model lanes exhausted",
    "429 quota exceeded for requests per day",
    "RESOURCE_EXHAUSTED: daily quota exceeded"
  ]) {
    const info = classifyModelError(new Error(message));
    assert.equal(info?.code, "quota_reached", message);
    assert.equal(info?.retryable, false, message);
    assert.match(info?.message ?? "", /resets within 24 hours/, message);
  }

  // A plain minute rate limit stays retryable rate_limited.
  const minute = classifyModelError(new ModelHttpError(429, "rate limit, retry in 30s", "30"));
  assert.equal(minute?.code, "rate_limited");
  assert.equal(minute?.retryable, true);
});

test("github tools unwrap the OAuth envelope and heal stale on success", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const envelope = JSON.stringify({
    v: 3,
    oauth: { accessToken: "gho_live", refreshToken: "ghr_live", expiresAt: Date.now() + 3600_000 },
    fields: {}
  });
  const seenAuth: (string | null)[] = [];
  const verified: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
    seenAuth.push(init?.headers?.authorization ?? null);
    assert.match(String(url), /\/user\/repos/);
    return new Response(
      JSON.stringify([
        {
          full_name: "vectolith/blud",
          private: false,
          description: null,
          default_branch: "main",
          html_url: "https://github.com/vectolith/blud",
          updated_at: "2026-12-31T00:00:00Z"
        }
      ]),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  try {
    const result = (await tools.call(
      "github_list_repos",
      {},
      baseCtx({
        connectionToken: async () => envelope,
        connectionVerified: (provider) => {
          verified.push(provider);
        }
      })
    )) as { items: { full_name?: string; name?: string }[] };
    assert.equal(seenAuth[0], "Bearer gho_live", "envelope itself must never be the Bearer token");
    assert.deepEqual(verified, ["github"]);
    assert.ok(JSON.stringify(result).includes("vectolith/blud"));
    // A failing heal hook must not mask a successful call.
    const again = await tools.call(
      "github_list_repos",
      {},
      baseCtx({
        connectionToken: async () => envelope,
        connectionVerified: () => {
          throw new Error("heal failed");
        }
      })
    );
    assert.ok(JSON.stringify(again).includes("vectolith/blud"));
  } finally {
    globalThis.fetch = original;
  }
});
