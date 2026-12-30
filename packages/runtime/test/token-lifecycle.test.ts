/**
 * Token lifecycle: connect once, never reconnect — for every user.
 *
 * Covers refresh-ahead + clock-skew window, rotation persisted
 * before use (CAS, no resurrection/clobber), transient-vs-dead
 * refresh classification, per-(user, connector) single-flight with
 * a global refresh cap, secretless PKCE refresh (Linear/Trello/
 * Calendly), catalog/Test honesty, the onCredentialChanged
 * persistence hook, and multi-user isolation throughout.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { ConnectorFetch } from "@blud/core";
import {
  encodeOAuthCredential,
  parseOAuthCredential
} from "@blud/core/tools/oauth.js";
import {
  Connections,
  pollGitHubDeviceFlow,
  verifyGitHubToken,
  type CredentialChangedEvent
} from "@blud/runtime/connections.js";
import {
  ConnectorService,
  OAUTH_REFRESH_WINDOW_MS
} from "@blud/runtime/connectors.js";

const KEY = Buffer.alloc(32, 9);
const NOW = 1_700_000_000_000;

function reply(url: string, status: number, json: unknown) {
  const text = JSON.stringify(json);
  return { url, status, contentType: "application/json", text, truncated: false, bytes: text.length };
}

interface Call {
  url: string;
  body: string;
  authorization: string;
}

type Handler = (
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> }
) => Promise<ReturnType<typeof reply>> | ReturnType<typeof reply>;

interface Harness {
  service: ConnectorService;
  connections: Connections;
  connectionsPath: string;
  env: Record<string, string | undefined>;
  calls: Call[];
  logs: string[];
  sleeps: number[];
  setHandler(handler: Handler): void;
  close(): Promise<void>;
}

async function harness(
  env: Record<string, string | undefined>,
  options: { maxConcurrentRefreshes?: number; realSleep?: boolean } = {}
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-lifecycle-"));
  const connectionsPath = join(root, "connections.db");
  const connections = new Connections(connectionsPath, { key: KEY });
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  let handler: Handler = (url) => reply(url, 404, { error: "unmocked" });
  const fetchFn: ConnectorFetch = async (url, fetchOptions) => {
    calls.push({
      url,
      body: fetchOptions.body ?? "",
      authorization: fetchOptions.headers?.authorization ?? ""
    });
    return handler(url, fetchOptions);
  };
  const service = new ConnectorService({
    connections,
    env,
    fetchFn,
    verifyGitHubToken: async () => ({ login: "octo", scopes: ["repo"] }),
    log: (message) => logs.push(message),
    now: () => NOW,
    ...(options.realSleep
      ? {}
      : {
          sleep: async (ms: number) => {
            sleeps.push(ms);
          }
        }),
    ...(options.maxConcurrentRefreshes !== undefined
      ? { maxConcurrentRefreshes: options.maxConcurrentRefreshes }
      : {})
  });
  return {
    service,
    connections,
    connectionsPath,
    env,
    calls,
    logs,
    sleeps,
    setHandler(next) {
      handler = next;
    },
    async close() {
      await rm(root, { recursive: true, force: true });
    }
  };
}

const GOOGLE_ENV = {
  GOOGLE_OAUTH_CLIENT_ID: "g-cid",
  GOOGLE_OAUTH_CLIENT_SECRET: "g-secret"
};

function gmailGrant(
  accessToken: string,
  refreshToken: string | undefined,
  expiresAt: number
): string {
  return encodeOAuthCredential(
    { accessToken, ...(refreshToken ? { refreshToken } : {}), expiresAt },
    {}
  );
}

/** Google token endpoint: rotates per refresh token, labels per access token. */
function googleHandler(
  overrides: Partial<Record<"token" | "profile", Handler>> = {}
): Handler {
  return async (url, options) => {
    if (url === "https://oauth2.googleapis.com/token") {
      if (overrides.token) return overrides.token(url, options);
      const params = new URLSearchParams(options.body ?? "");
      const presented = params.get("refresh_token") ?? params.get("code") ?? "";
      return reply(url, 200, {
        access_token: "ya29.fresh-for-" + presented,
        refresh_token: "1//rotated-for-" + presented,
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/gmail.modify"
      });
    }
    if (url.startsWith("https://gmail.googleapis.com/")) {
      if (overrides.profile) return overrides.profile(url, options);
      const token = (options.headers?.authorization ?? "").replace("Bearer ", "");
      return reply(url, 200, { emailAddress: token + "@example.com" });
    }
    return reply(url, 404, { error: "unmocked " + url });
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/* ------------------------------------------------------------ connections */

test("connections hook: fires after every landed credential change, faults swallowed", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-hook-"));
  try {
    const events: CredentialChangedEvent[] = [];
    const connections = new Connections(join(root, "c.db"), {
      key: KEY,
      onCredentialChanged: (event) => {
        events.push(event);
      }
    });
    connections.set("user-a", "gmail", "tok-1", "a@example.com");
    connections.set("user-a", "notion", "tok-2", "Notion");
    assert.equal(
      connections.replaceCredential("user-a", "gmail", "tok-1", "tok-1r", "a@example.com", [], "refreshed"),
      true
    );
    assert.equal(connections.markStale("user-a", "gmail"), true);
    assert.equal(connections.markStale("user-a", "gmail"), true, "idempotent");
    assert.equal(connections.clearStale("user-a", "gmail"), true);
    assert.equal(connections.clearStale("user-a", "gmail"), true, "already clear");
    assert.equal(connections.remove("user-a", "notion"), true);
    assert.equal(connections.remove("user-a", "notion"), false, "already gone");
    connections.clear("user-a");
    connections.clear("user-a");
    assert.deepEqual(
      events.map((event) => event.provider + ":" + event.reason),
      [
        "gmail:connected",
        "notion:connected",
        "gmail:refreshed",
        "gmail:stale",
        "gmail:verified",
        "notion:disconnected",
        "gmail:disconnected"
      ],
      "transition-only events, per provider, scoped to the account"
    );
    assert.ok(events.every((event) => event.accountId === "user-a"));

    // Sync-throwing and async-rejecting listeners never break writes.
    connections.setOnCredentialChanged(() => {
      throw new Error("snapshot exploded");
    });
    connections.set("user-a", "gmail", "tok-3", "a@example.com");
    assert.equal(connections.token("user-a", "gmail"), "tok-3");
    connections.setOnCredentialChanged(async () => {
      throw new Error("snapshot rejected");
    });
    connections.set("user-a", "gmail", "tok-4", "a@example.com");
    connections.setOnCredentialChanged(async () => undefined);
    connections.set("user-a", "gmail", "tok-5", "a@example.com");
    connections.setOnCredentialChanged(null);
    connections.set("user-a", "gmail", "tok-6", "a@example.com");
    assert.equal(connections.token("user-a", "gmail"), "tok-6");
    assert.equal(connections.clearStale("ghost", "gmail"), false);
    assert.equal(connections.markStale("ghost", "gmail"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connections replaceCredential: CAS never resurrects or clobbers", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cas-"));
  try {
    const path = join(root, "c.db");
    const connections = new Connections(path, { key: KEY });
    assert.equal(
      connections.replaceCredential("user-a", "gmail", "expected", "next", "a@example.com"),
      false,
      "missing row stays missing"
    );
    connections.set("user-a", "gmail", "current", "a@example.com");
    connections.markStale("user-a", "gmail");
    assert.equal(
      connections.replaceCredential("user-a", "gmail", "stale-expected", "next", "a@example.com"),
      false,
      "mismatched expectation writes nothing"
    );
    assert.equal(connections.token("user-a", "gmail"), "current");
    assert.equal(connections.get("user-a", "gmail")?.stale, true);
    assert.equal(
      connections.replaceCredential("user-a", "gmail", "current", "rotated", "a@example.com"),
      true
    );
    assert.equal(connections.token("user-a", "gmail"), "rotated");
    assert.equal(connections.get("user-a", "gmail")?.stale, false, "rotation clears stale");
    assert.equal(typeof connections.get("user-a", "gmail")?.lastVerifiedAt, "string");

    // Legacy plaintext row (restored old snapshot): CAS compares raw.
    const raw = new DatabaseSync(path);
    raw
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES (?, ?, ?, ?, '', ?)"
      )
      .run("user-b", "notion", "plain-token", "Notion", new Date().toISOString());
    raw.close();
    assert.equal(
      connections.replaceCredential("user-b", "notion", "plain-token", "new-token", "Notion"),
      true
    );
    assert.equal(connections.token("user-b", "notion"), "new-token");
    // The other user's row is untouched by all of the above.
    assert.equal(connections.token("user-a", "gmail"), "rotated");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connections set: reconnect restarts connectedAt, refresh/verified preserve it", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-connectedat-"));
  try {
    const path = join(root, "c.db");
    const connections = new Connections(path, { key: KEY });
    connections.set("user-a", "gmail", "tok-1", "a@example.com");
    const raw = new DatabaseSync(path);
    raw
      .prepare("UPDATE connections SET connected_at = ? WHERE account_id = ?")
      .run("2020-01-01T00:00:00.000Z", "user-a");
    raw.close();
    const refreshed = connections.set("user-a", "gmail", "tok-2", "a@example.com", [], {
      reason: "refreshed"
    });
    assert.equal(refreshed.connectedAt, "2020-01-01T00:00:00.000Z");
    const reconnected = connections.set("user-a", "gmail", "tok-3", "a@example.com");
    assert.notEqual(reconnected.connectedAt, "2020-01-01T00:00:00.000Z");
    assert.equal(typeof reconnected.lastVerifiedAt, "string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connections: pre-last-verified schema migrates, rows keep working", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-legacy-"));
  try {
    const path = join(root, "c.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE connections (account_id TEXT NOT NULL, provider TEXT NOT NULL, " +
        "token TEXT NOT NULL, login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', " +
        "connected_at TEXT NOT NULL, PRIMARY KEY (account_id, provider))"
    );
    legacy
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES (?, ?, ?, ?, '', ?)"
      )
      .run("user-a", "github", "ghp_legacy", "octo", "2020-01-01T00:00:00.000Z");
    legacy.close();
    const connections = new Connections(path, { key: KEY });
    const connection = connections.get("user-a", "github");
    assert.equal(connection?.login, "octo");
    assert.equal(connection?.lastVerifiedAt, undefined, "unknown, not fabricated");
    assert.equal(connections.status("user-a")[0]?.lastVerifiedAt, undefined);
    assert.equal(connections.token("user-a", "github"), "ghp_legacy");
    connections.set("user-a", "github", "ghp_new", "octo");
    assert.equal(typeof connections.get("user-a", "github")?.lastVerifiedAt, "string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifyGitHubToken: only 401 is definitive; 403/429/5xx/shape throw transient", async () => {
  const originalFetch = globalThis.fetch;
  const stub = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), { status, headers })) as typeof fetch;
  };
  try {
    stub(401, { message: "Bad credentials" });
    assert.equal(await verifyGitHubToken("ghp_dead"), null);
    for (const status of [403, 429, 500, 503]) {
      stub(status, { message: "nope" });
      await assert.rejects(verifyGitHubToken("ghp_ok"), new RegExp("answered " + status));
    }
    stub(200, { name: "No Login" });
    await assert.rejects(verifyGitHubToken("ghp_ok"), /without a login/);
    stub(200, { login: "octo" }, { "x-oauth-scopes": "repo, read:org" });
    const user = await verifyGitHubToken("ghp_ok");
    assert.equal(user?.login, "octo");
    assert.deepEqual(user?.scopes, ["repo", "read:org"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pollGitHubDeviceFlow: expiring-token refresh fields surface, classic omits them", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "ghu_expiring",
          refresh_token: "ghr_refresh",
          expires_in: 28800,
          scope: "repo"
        }),
        { status: 200 }
      )) as typeof fetch;
    const expiring = await pollGitHubDeviceFlow("cid", "device-code");
    assert.equal(expiring.state, "connected");
    if (expiring.state === "connected") {
      assert.equal(expiring.refreshToken, "ghr_refresh");
      assert.ok((expiring.expiresAt ?? 0) > Date.now());
    }
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ access_token: "gho_classic", scope: "repo" }), {
        status: 200
      })) as typeof fetch;
    const classic = await pollGitHubDeviceFlow("cid", "device-code");
    assert.equal(classic.state, "connected");
    if (classic.state === "connected") {
      assert.equal(classic.refreshToken, undefined);
      assert.equal(classic.expiresAt, undefined);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------- freshToken */

test("refresh ahead: inside the 5-minute skew window refreshes, outside does not", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.setHandler(googleHandler());
    const outside = gmailGrant("ya29.a", "1//a", NOW + OAUTH_REFRESH_WINDOW_MS + 60_000);
    h.connections.set("user-a", "google_gmail", outside, "a@example.com");
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), outside);
    assert.equal(h.calls.length, 0, "no provider call outside the window");

    const inside = gmailGrant("ya29.a", "1//a", NOW + 4 * 60_000);
    h.connections.set("user-a", "google_gmail", inside, "a@example.com");
    const fresh = await h.service.freshToken("user-a", "google_gmail");
    assert.equal(parseOAuthCredential(fresh ?? "")?.accessToken, "ya29.fresh-for-1//a");
    assert.equal(h.connections.token("user-a", "google_gmail"), fresh, "rotation persisted");
    assert.equal(h.service.entry("user-a", "google_gmail").status, "connected");
    assert.equal(
      typeof h.service.entry("user-a", "google_gmail").lastVerifiedAt,
      "string"
    );
  } finally {
    await h.close();
  }
});

test("transient refresh failure: retry, never stale, expired token withheld, recovery works", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const expired = gmailGrant("ya29.old", "1//a", NOW - 1000);
    h.connections.set("user-a", "google_gmail", expired, "a@example.com");
    h.setHandler(
      googleHandler({
        token: (url) => reply(url, 503, { error: "backend_error" })
      })
    );
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), undefined);
    assert.equal(h.calls.length, 2, "one retry on transient failure");
    assert.deepEqual(h.sleeps, [400]);
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
    assert.equal(h.connections.token("user-a", "google_gmail"), expired, "grant untouched");
    assert.equal(h.service.entry("user-a", "google_gmail").status, "connected");

    // Test during the outage: retryable, no verify probe, no stale.
    h.calls.length = 0;
    const during = await h.service.test("user-a", "google_gmail");
    assert.equal(during.ok, false);
    assert.equal(during.retryable, true);
    assert.equal(during.stale, false);
    assert.equal(during.code, "google_gmail_unreachable");
    assert.equal(
      h.calls.some((call) => call.url.startsWith("https://gmail.googleapis.com/")),
      false,
      "expired token is never probed after a transient refresh failure"
    );

    // Provider recovers: refresh + Test succeed, still never stale.
    h.setHandler(googleHandler());
    const after = await h.service.test("user-a", "google_gmail");
    assert.equal(after.ok, true);
    assert.equal(after.stale, false);
    assert.equal(
      parseOAuthCredential(h.connections.token("user-a", "google_gmail") ?? "")?.refreshToken,
      "1//rotated-for-1//a"
    );
  } finally {
    await h.close();
  }
});

test("transient refresh failure with access still valid: current token serves, Test verifies", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const current = gmailGrant("ya29.current", "1//a", NOW + 2 * 60_000);
    h.connections.set("user-a", "google_gmail", current, "a@example.com");
    h.setHandler(
      googleHandler({ token: (url) => reply(url, 500, { error: "server_error" }) })
    );
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), current);
    const result = await h.service.test("user-a", "google_gmail");
    assert.equal(result.ok, true, "still-valid access token verifies live");
    assert.equal(result.stale, false);
  } finally {
    await h.close();
  }
});

test("refresh classification: 429/5xx/network/config never stale; invalid_grant alone does", async () => {
  const h = await harness({ ...GOOGLE_ENV }, { realSleep: true });
  try {
    const expired = gmailGrant("ya29.old", "1//a", NOW - 1000);
    const cases: Array<{ name: string; token: Handler; stale: boolean }> = [
      {
        name: "429 naming invalid_grant is still a blip",
        token: (url) => reply(url, 429, { error: "invalid_grant" }),
        stale: false
      },
      {
        name: "invalid_client is operator config",
        token: (url) => reply(url, 401, { error: "invalid_client" }),
        stale: false
      },
      {
        name: "invalid_request is operator config",
        token: (url) => reply(url, 400, { error: "invalid_request" }),
        stale: false
      },
      {
        name: "200 without access token is config-class",
        token: (url) => reply(url, 200, {}),
        stale: false
      },
      {
        name: "invalid_refresh_token is the dead grant (Slack spelling)",
        token: (url) => reply(url, 200, { ok: false, error: "invalid_refresh_token" }),
        stale: true
      },
      {
        name: "invalid_grant is the dead grant",
        token: (url) => reply(url, 400, { error: "invalid_grant" }),
        stale: true
      }
    ];
    for (const { name, token, stale } of cases) {
      h.connections.set("user-a", "google_gmail", expired, "a@example.com");
      h.setHandler(googleHandler({ token }));
      const result = await h.service.freshToken("user-a", "google_gmail");
      assert.equal(h.connections.get("user-a", "google_gmail")?.stale, stale, name);
      assert.equal(result, stale ? expired : undefined, name);
    }

    // Network failure then recovery on the retry (real sleep seam).
    h.connections.set("user-a", "google_gmail", expired, "a@example.com");
    let attempts = 0;
    const healthy = googleHandler();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token" && attempts++ === 0) {
        throw new Error("socket hang up");
      }
      return healthy(url, options);
    });
    const recovered = await h.service.freshToken("user-a", "google_gmail");
    assert.equal(parseOAuthCredential(recovered ?? "")?.accessToken, "ya29.fresh-for-1//a");
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
  } finally {
    await h.close();
  }
});

test("dead grant: Test short-circuits to reconnect, catalog stays connected+stale", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//dead", NOW - 1000),
      "a@example.com"
    );
    h.setHandler(
      googleHandler({ token: (url) => reply(url, 400, { error: "invalid_grant" }) })
    );
    const result = await h.service.test("user-a", "google_gmail");
    assert.equal(result.ok, false);
    assert.equal(result.stale, true);
    assert.equal(result.needsReconnect, true);
    assert.equal(result.code, "google_gmail_reconnect");
    assert.equal(
      h.calls.some((call) => call.url.startsWith("https://gmail.googleapis.com/")),
      false,
      "no verify probe of a known-dead grant"
    );
    const entry = h.service.entry("user-a", "google_gmail");
    assert.equal(entry.status, "connected", "row + label survive for reconnect UX");
    assert.equal(entry.stale, true);
    assert.equal(entry.accountLabel, "a@example.com");
    assert.equal(typeof entry.lastVerifiedAt, "string");
  } finally {
    await h.close();
  }
});

test("operator env removed: refresh unavailable, never stale, valid token still serves", async () => {
  const h = await harness({});
  try {
    h.setHandler(googleHandler());
    const valid = gmailGrant("ya29.current", "1//a", NOW + 2 * 60_000);
    h.connections.set("user-a", "google_gmail", valid, "a@example.com");
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), valid);
    const tested = await h.service.test("user-a", "google_gmail");
    assert.equal(tested.ok, true);

    const expired = gmailGrant("ya29.old", "1//a", NOW - 1000);
    h.connections.set("user-a", "google_gmail", expired, "a@example.com");
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), undefined);
    const result = await h.service.test("user-a", "google_gmail");
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
    assert.match(h.logs.join("\n"), /operator app env missing/);
  } finally {
    await h.close();
  }
});

test("expired with no refresh token: provider probe decides, not our expiry guess", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const noRefresh = gmailGrant("ya29.old", undefined, NOW - 1000);
    h.connections.set("user-a", "google_gmail", noRefresh, "a@example.com");
    h.setHandler(googleHandler());
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), noRefresh);
    const ok = await h.service.test("user-a", "google_gmail");
    assert.equal(ok.ok, true, "provider still accepts it: not stale");
    h.setHandler(
      googleHandler({
        profile: (url) => reply(url, 401, { error: { message: "unauthorized" } })
      })
    );
    const dead = await h.service.test("user-a", "google_gmail");
    assert.equal(dead.ok, false);
    assert.equal(dead.stale, true, "definitive 401 marks stale");

    const soonNoRefresh = gmailGrant("ya29.soon", undefined, NOW + 60_000);
    h.connections.set("user-a", "google_gmail", soonNoRefresh, "a@example.com");
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), soonNoRefresh);
  } finally {
    await h.close();
  }
});

test("refresh response without expires_in: no inherited past expiry, no refresh loop", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//a", NOW - 1000),
      "a@example.com"
    );
    h.setHandler(
      googleHandler({
        token: (url) =>
          reply(url, 200, { access_token: "ya29.noexpiry", refresh_token: "1//b" })
      })
    );
    const fresh = await h.service.freshToken("user-a", "google_gmail");
    assert.equal(parseOAuthCredential(fresh ?? "")?.expiresAt, undefined);
    const callsAfterFirst = h.calls.length;
    assert.equal(await h.service.freshToken("user-a", "google_gmail"), fresh);
    assert.equal(h.calls.length, callsAfterFirst, "second call does not refresh again");
  } finally {
    await h.close();
  }
});

test("persist failure after rotation: new token serves, failure logged, no stale", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const expired = gmailGrant("ya29.old", "1//a", NOW - 1000);
    h.connections.set("user-a", "google_gmail", expired, "a@example.com");
    h.setHandler(googleHandler());
    const original = h.connections.replaceAll.bind(h.connections);
    h.connections.replaceAll = () => {
      throw new Error("disk full");
    };
    const fresh = await h.service.freshToken("user-a", "google_gmail");
    assert.equal(parseOAuthCredential(fresh ?? "")?.accessToken, "ya29.fresh-for-1//a");
    assert.match(h.logs.join("\n"), /could not be persisted/);
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
    h.connections.replaceAll = original;
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------- concurrency / multi-user */

test("single-flight: concurrent refreshes for one user make one provider call", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//a", NOW - 1000),
      "a@example.com"
    );
    const gate = deferred<void>();
    let tokenCalls = 0;
    const healthy = googleHandler();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        tokenCalls += 1;
        await gate.promise;
      }
      return healthy(url, options);
    });
    const pending = Promise.all(
      Array.from({ length: 5 }, () => h.service.freshToken("user-a", "google_gmail"))
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();
    const results = await pending;
    assert.equal(tokenCalls, 1, "exactly one refresh for five callers");
    assert.ok(results.every((result) => result === results[0]));
    assert.equal(h.connections.token("user-a", "google_gmail"), results[0]);
  } finally {
    await h.close();
  }
});

test("multi-user: interleaved refresh, one revocation never touches the other user", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.a-old", "1//a", NOW - 1000),
      "a@example.com"
    );
    h.connections.set(
      "user-b",
      "google_gmail",
      gmailGrant("ya29.b-old", "1//b", NOW - 1000),
      "b@example.com"
    );
    const gate = deferred<void>();
    const healthy = googleHandler();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        await gate.promise;
        const presented = new URLSearchParams(options.body ?? "").get("refresh_token");
        if (presented === "1//a") return reply(url, 400, { error: "invalid_grant" });
      }
      return healthy(url, options);
    });
    const pendingA = h.service.freshToken("user-a", "google_gmail");
    const pendingB = h.service.freshToken("user-b", "google_gmail");
    const pendingCatalogB = Promise.resolve(h.service.catalog("user-b"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    gate.resolve();
    const [resultA, resultB, catalogB] = await Promise.all([
      pendingA,
      pendingB,
      pendingCatalogB
    ]);
    assert.equal(parseOAuthCredential(resultA ?? "")?.accessToken, "ya29.a-old");
    assert.equal(parseOAuthCredential(resultB ?? "")?.accessToken, "ya29.fresh-for-1//b");
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, true);
    assert.equal(h.connections.get("user-b", "google_gmail")?.stale, false);
    assert.equal(
      parseOAuthCredential(h.connections.token("user-b", "google_gmail") ?? "")?.refreshToken,
      "1//rotated-for-1//b",
      "user-b rotation stored under user-b only"
    );
    const gmailB = catalogB.find((entry) => entry.id === "google_gmail");
    assert.equal(gmailB?.accountLabel, "b@example.com");
    assert.equal(gmailB?.stale, false);

    // Test isolation: b verifies, a reports reconnect; neither flips the other.
    const testB = await h.service.test("user-b", "google_gmail");
    assert.equal(testB.ok, true);
    const testA = await h.service.test("user-a", "google_gmail");
    assert.equal(testA.ok, false);
    assert.equal(testA.stale, true);
    assert.equal(h.connections.get("user-b", "google_gmail")?.stale, false);

    // Disconnect isolation.
    const removed = await h.service.disconnectAsync("user-a", "google_gmail");
    assert.equal(removed.removed, true);
    assert.equal(h.service.entry("user-a", "google_gmail").status, "available");
    assert.equal(h.service.entry("user-b", "google_gmail").status, "connected");
    assert.equal(
      await h.service.freshToken("user-b", "google_gmail"),
      h.connections.token("user-b", "google_gmail")
    );
  } finally {
    await h.close();
  }
});

test("multi-user: transient failure for one user, success for another, same instant", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    for (const user of ["user-a", "user-b"]) {
      h.connections.set(
        user,
        "google_gmail",
        gmailGrant("ya29.old-" + user, "1//" + user, NOW - 1000),
        user + "@example.com"
      );
    }
    const healthy = googleHandler();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        const presented = new URLSearchParams(options.body ?? "").get("refresh_token");
        if (presented === "1//user-a") return reply(url, 502, { error: "bad_gateway" });
      }
      return healthy(url, options);
    });
    const [resultA, resultB] = await Promise.all([
      h.service.freshToken("user-a", "google_gmail"),
      h.service.freshToken("user-b", "google_gmail")
    ]);
    assert.equal(resultA, undefined, "expired token withheld during blip");
    assert.equal(parseOAuthCredential(resultB ?? "")?.accessToken, "ya29.fresh-for-1//user-b");
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
    assert.equal(h.connections.get("user-b", "google_gmail")?.stale, false);
    assert.equal(h.service.entry("user-a", "google_gmail").status, "connected");
  } finally {
    await h.close();
  }
});

test("global refresh cap: many users expiring together cannot thundering-herd", async () => {
  const h = await harness({ ...GOOGLE_ENV }, { maxConcurrentRefreshes: 2 });
  try {
    const users = ["user-1", "user-2", "user-3", "user-4"];
    for (const user of users) {
      h.connections.set(
        user,
        "google_gmail",
        gmailGrant("ya29.old", "1//" + user, NOW - 1000),
        user + "@example.com"
      );
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const healthy = googleHandler();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
      }
      return healthy(url, options);
    });
    const results = await Promise.all(
      users.map((user) => h.service.freshToken(user, "google_gmail"))
    );
    assert.equal(maxInFlight, 2, "provider burst capped");
    for (const [index, user] of users.entries()) {
      assert.equal(
        parseOAuthCredential(results[index] ?? "")?.accessToken,
        "ya29.fresh-for-1//" + user,
        "each user still gets their own rotation"
      );
    }
  } finally {
    await h.close();
  }
});

test("disconnect/reconnect during refresh: no resurrection, no clobber", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const healthy = googleHandler();
    const gate = deferred<void>();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") await gate.promise;
      return healthy(url, options);
    });

    // Disconnect wins over an in-flight refresh.
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//a", NOW - 1000),
      "a@example.com"
    );
    const pendingDisconnect = h.service.freshToken("user-a", "google_gmail");
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.service.disconnect("user-a", "google_gmail");
    gate.resolve();
    assert.equal(await pendingDisconnect, undefined);
    assert.equal(h.connections.get("user-a", "google_gmail"), undefined, "not resurrected");

    // Reconnect wins over an in-flight refresh of the old grant.
    const gate2 = deferred<void>();
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") await gate2.promise;
      return healthy(url, options);
    });
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//a", NOW - 1000),
      "a@example.com"
    );
    const pendingReconnect = h.service.freshToken("user-a", "google_gmail");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reconnected = gmailGrant("ya29.new-grant", "1//new", NOW + 3600_000);
    h.connections.set("user-a", "google_gmail", reconnected, "a@example.com");
    gate2.resolve();
    assert.equal(await pendingReconnect, reconnected, "newer grant returned");
    assert.equal(h.connections.token("user-a", "google_gmail"), reconnected, "not clobbered");
  } finally {
    await h.close();
  }
});

test("multi-user connect: interleaved OAuth callbacks store per-user grants", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    h.setHandler(async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        const code = new URLSearchParams(options.body ?? "").get("code") ?? "";
        return reply(url, 200, {
          access_token: "ya29.for-" + code,
          refresh_token: "1//for-" + code,
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/gmail.modify"
        });
      }
      if (url.startsWith("https://gmail.googleapis.com/")) {
        const token = (options.headers?.authorization ?? "").replace("Bearer ya29.for-", "");
        return reply(url, 200, { emailAddress: token + "@example.com" });
      }
      return reply(url, 404, { error: "unmocked" });
    });
    const redirectUri = "https://blud.example.com/v1/connectors/google_gmail/oauth/callback";
    const startA = h.service.startOAuth("user-a", "google_gmail", { redirectUri });
    const startB = h.service.startOAuth("user-b", "google_gmail", { redirectUri });
    const [entryB, entryA] = await Promise.all([
      h.service.handleOAuthCallback("google_gmail", {
        code: "user-b",
        state: startB.state,
        redirectUri
      }),
      h.service.handleOAuthCallback("google_gmail", {
        code: "user-a",
        state: startA.state,
        redirectUri
      })
    ]);
    assert.equal(entryA.accountLabel, "user-a@example.com");
    assert.equal(entryB.accountLabel, "user-b@example.com");
    assert.equal(
      parseOAuthCredential(h.connections.token("user-a", "google_gmail") ?? "")?.refreshToken,
      "1//for-user-a"
    );
    assert.equal(
      parseOAuthCredential(h.connections.token("user-b", "google_gmail") ?? "")?.refreshToken,
      "1//for-user-b"
    );
    assert.equal(h.service.entry("user-a", "google_gmail").accountLabel, "user-a@example.com");
    assert.equal(h.service.entry("user-b", "google_gmail").accountLabel, "user-b@example.com");
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------- secretless PKCE */

test("secretless PKCE refresh: Linear/Trello/Calendly send client_id only, rotation persists", async () => {
  const h = await harness({
    LINEAR_OAUTH_CLIENT_ID: "lin-cid",
    TRELLO_OAUTH_CLIENT_ID: "tre-cid",
    CALENDLY_OAUTH_CLIENT_ID: "cal-cid"
  });
  try {
    const endpoints: Record<string, string> = {
      linear: "https://api.linear.app/oauth/token",
      trello: "https://auth.atlassian.com/oauth/token",
      calendly: "https://auth.calendly.com/oauth/token"
    };
    h.setHandler(async (url) => {
      const id = Object.keys(endpoints).find((key) => endpoints[key] === url);
      if (!id) return reply(url, 404, { error: "unmocked" });
      return reply(url, 200, {
        access_token: id + "-fresh",
        refresh_token: id + "-refresh-2",
        expires_in: 3600
      });
    });
    for (const id of ["linear", "trello", "calendly"] as const) {
      assert.equal(h.service.entry("user-a", id).oauth?.ready, true, id + " ready id-only");
      h.connections.set(
        "user-a",
        id,
        encodeOAuthCredential(
          { accessToken: id + "-old", refreshToken: id + "-refresh-1", expiresAt: NOW - 1000 },
          {}
        ),
        id + " user"
      );
      const fresh = await h.service.freshToken("user-a", id);
      const parsed = parseOAuthCredential(fresh ?? "");
      assert.equal(parsed?.accessToken, id + "-fresh", id);
      assert.equal(parsed?.refreshToken, id + "-refresh-2", id + " rotation persisted");
      assert.equal(h.connections.token("user-a", id), fresh, id);
      const call = h.calls.find((entry) => entry.url === endpoints[id]);
      assert.ok(call, id + " token endpoint called");
      assert.equal(call.authorization, "", id + " sends no Basic secret header");
      assert.doesNotMatch(call.body, /client_secret/, id + " sends no secret");
      if (id === "trello") {
        const body = JSON.parse(call.body) as Record<string, string>;
        assert.equal(body.grant_type, "refresh_token");
        assert.equal(body.refresh_token, "trello-refresh-1");
        assert.equal(body.client_id, "tre-cid");
      } else {
        const body = new URLSearchParams(call.body);
        assert.equal(body.get("grant_type"), "refresh_token", id);
        assert.equal(body.get("refresh_token"), id + "-refresh-1", id);
        assert.equal(body.get("client_id"), id.slice(0, 3) + "-cid", id);
      }
      assert.equal(h.connections.get("user-a", id)?.stale, false, id);
    }
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------ Test honesty */

test("Test false-negatives: 5xx/429/missing-scope never flip state; 401 does; success clears", async () => {
  const h = await harness({ ...GOOGLE_ENV, NOTION_OAUTH_CLIENT_ID: "n", NOTION_OAUTH_CLIENT_SECRET: "s" });
  try {
    h.connections.set("user-a", "notion", "ntn_token", "Notion Bot");
    const notion = (status: number, body: unknown): Handler =>
      async (url) => reply(url, status, body);
    h.setHandler(notion(500, { code: "internal_server_error" }));
    let result = await h.service.test("user-a", "notion");
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.equal(result.stale, false);
    h.setHandler(notion(429, { code: "rate_limited" }));
    result = await h.service.test("user-a", "notion");
    assert.equal(result.ok, false);
    assert.equal(result.stale, false);
    assert.equal(h.service.entry("user-a", "notion").status, "connected");
    h.setHandler(notion(401, { code: "unauthorized" }));
    result = await h.service.test("user-a", "notion");
    assert.equal(result.ok, false);
    assert.equal(result.stale, true);
    h.setHandler(notion(200, { name: "Notion Bot" }));
    result = await h.service.test("user-a", "notion");
    assert.equal(result.ok, true);
    assert.equal(result.stale, false, "live success clears stale");

    // Missing scope (403) is not a dead credential.
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.current", "1//a", NOW + 3600_000),
      "a@example.com"
    );
    h.setHandler(
      googleHandler({
        profile: (url) =>
          reply(url, 403, { error: { message: "insufficient permission" } })
      })
    );
    result = await h.service.test("user-a", "google_gmail");
    assert.equal(result.ok, false);
    assert.equal(result.code, "google_gmail_missing_scope");
    assert.equal(result.stale, false);
    assert.equal(h.connections.get("user-a", "google_gmail")?.stale, false);
  } finally {
    await h.close();
  }
});

test("Test races: disconnect/reconnect during probe wins; corrupt row is stale, disk fault is not", async () => {
  const h = await harness({ NOTION_OAUTH_CLIENT_ID: "n", NOTION_OAUTH_CLIENT_SECRET: "s" });
  try {
    h.connections.set("user-a", "notion", "ntn_old", "Notion Bot");
    h.setHandler(async (url) => {
      h.service.disconnect("user-a", "notion");
      return reply(url, 200, { name: "Notion Bot" });
    });
    await assert.rejects(
      h.service.test("user-a", "notion"),
      /just disconnected/,
      "probe success does not resurrect a disconnect"
    );
    assert.equal(h.connections.get("user-a", "notion"), undefined);

    h.connections.set("user-a", "notion", "ntn_old", "Notion Bot");
    h.setHandler(async (url) => {
      h.connections.set("user-a", "notion", "ntn_new", "New Bot");
      return reply(url, 200, { name: "Old Bot" });
    });
    const superseded = await h.service.test("user-a", "notion");
    assert.equal(superseded.ok, true);
    assert.equal(h.connections.token("user-a", "notion"), "ntn_new", "reconnect not clobbered");
    assert.equal(superseded.accountLabel, "New Bot");

    // Verify failure after a mid-probe disconnect: honest fallback.
    h.setHandler(async (url) => {
      h.service.disconnect("user-a", "notion");
      return reply(url, 401, { code: "unauthorized" });
    });
    const gone = await h.service.test("user-a", "notion");
    assert.equal(gone.ok, false);
    assert.equal(gone.stale, true);

    // Corrupt stored credential: stale reconnect state.
    h.connections.set("user-a", "notion", "ntn_old", "Notion Bot");
    const originalToken = h.connections.token.bind(h.connections);
    h.connections.token = () => {
      throw new Error("stored connection token is corrupt (bad encryption format)");
    };
    const corrupt = await h.service.test("user-a", "notion");
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.stale, true);
    // A non-credential fault propagates and flips nothing.
    h.connections.set("user-a", "notion", "ntn_old", "Notion Bot");
    h.connections.token = () => {
      throw new Error("disk I/O error");
    };
    await assert.rejects(h.service.test("user-a", "notion"), /disk I\/O/);
    assert.equal(h.connections.get("user-a", "notion")?.stale, false);
    h.connections.token = originalToken;
  } finally {
    await h.close();
  }
});

test("GitHub Test: transient verify fault never stale, definitive rejection does", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-gh-test-"));
  try {
    const connections = new Connections(join(root, "c.db"), { key: KEY });
    connections.set("user-a", "github", "gho_token", "octo", ["repo"]);
    let mode: "throw" | "null" | "ok" = "throw";
    const service = new ConnectorService({
      connections,
      env: { GITHUB_CLIENT_ID: "gh-cid" },
      verifyGitHubToken: async () => {
        if (mode === "throw") throw new Error("GitHub /user answered 403");
        if (mode === "null") return null;
        return { login: "octo", scopes: ["repo"] };
      },
      now: () => NOW
    });
    let result = await service.test("user-a", "github");
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.equal(result.stale, false, "403/rate-limit blip is not a dead token");
    mode = "null";
    result = await service.test("user-a", "github");
    assert.equal(result.ok, false);
    assert.equal(result.stale, true, "401 rejection is definitive");
    mode = "ok";
    result = await service.test("user-a", "github");
    assert.equal(result.ok, true);
    assert.equal(result.stale, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hook through the service: refreshed event already sees the rotated credential stored", async () => {
  const h = await harness({ ...GOOGLE_ENV });
  try {
    const seen: Array<{ reason: string; storedAccess: string | undefined }> = [];
    h.connections.setOnCredentialChanged((event) => {
      const stored = h.connections.token(event.accountId, event.provider);
      seen.push({
        reason: event.reason,
        storedAccess: parseOAuthCredential(stored ?? "")?.accessToken
      });
    });
    h.connections.set(
      "user-a",
      "google_gmail",
      gmailGrant("ya29.old", "1//a", NOW - 1000),
      "a@example.com"
    );
    h.setHandler(googleHandler());
    await h.service.freshToken("user-a", "google_gmail");
    await h.service.test("user-a", "google_gmail");
    await h.service.disconnectAsync("user-a", "google_gmail");
    // Shared Google grant: heal/refresh/test/disconnect each move
    // all four family rows, one event per row, after the write.
    assert.deepEqual(seen, [
      { reason: "connected", storedAccess: "ya29.old" },
      ...Array.from({ length: 4 }, () => ({ reason: "verified", storedAccess: "ya29.old" })),
      ...Array.from({ length: 4 }, () => ({ reason: "refreshed", storedAccess: "ya29.fresh-for-1//a" })),
      ...Array.from({ length: 4 }, () => ({ reason: "verified", storedAccess: "ya29.fresh-for-1//a" })),
      ...Array.from({ length: 4 }, () => ({ reason: "disconnected", storedAccess: undefined }))
    ]);
  } finally {
    await h.close();
  }
});

test("catalog: legacy row without last-verified still connected, no probe at catalog time", async () => {
  const h = await harness({});
  try {
    let probed = false;
    h.setHandler(async (url) => {
      probed = true;
      return reply(url, 500, {});
    });
    // Raw row as a restored pre-column snapshot would hold it:
    // plaintext, no last_verified_at. Still connected, honestly.
    const raw = new DatabaseSync(h.connectionsPath);
    raw
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES (?, ?, ?, ?, '', ?)"
      )
      .run("user-a", "notion", "ntn_legacy", "Notion Bot", "2020-01-01T00:00:00.000Z");
    raw.close();
    const entry = h.service.catalog("user-a").find((item) => item.id === "notion");
    assert.equal(entry?.status, "connected");
    assert.equal(entry?.lastVerifiedAt, undefined);
    assert.equal(probed, false, "catalog never probes the provider");
    assert.equal(h.service.catalog("user-b").length, 0, "other user sees nothing");
  } finally {
    await h.close();
  }
});
