import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ConnectorFetch } from "@blud/core";
import {
  GOOGLE_SHARED_FAMILY,
  OAUTH_PROVIDERS,
  encodeOAuthCredential,
  parseOAuthCredential
} from "@blud/core/tools/oauth.js";
import { DatabaseSync } from "node:sqlite";
import { Connections } from "@blud/runtime/connections.js";
import { ConnectorService } from "@blud/runtime/connectors.js";

/**
 * Google shared-grant persistence: Gmail/Calendar/Drive/YouTube
 * share one OAuth client, and Google invalidates sibling refresh
 * tokens on each new consent for the same client+user. The mock
 * reproduces that invalidation exactly: only the newest grant's
 * access/refresh tokens are accepted.
 */

const FAMILY: string[] = [...GOOGLE_SHARED_FAMILY];
const UNION = (OAUTH_PROVIDERS.google_gmail?.scopes ?? "").split(" ");

interface Mock {
  fetchFn: ConnectorFetch;
  grant: number;
  revokes: number;
  calendarVerifyFails: boolean;
  /** Mutate stored rows mid-refresh to lose the CAS race. */
  onRefresh: (() => void) | null;
}

function reply(url: string, status: number, json: unknown) {
  const text = JSON.stringify(json);
  return { url, status, contentType: "application/json", text, truncated: false, bytes: text.length };
}

function mockGoogle(): Mock {
  const mock: Mock = {
    grant: 0,
    revokes: 0,
    calendarVerifyFails: false,
    onRefresh: null,
    fetchFn: async (url, options) => {
      const body = options.body ?? "";
      const auth = options.headers?.authorization ?? "";
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(body);
        if (params.get("grant_type") === "refresh_token") {
          mock.onRefresh?.();
          if (params.get("refresh_token") !== "refresh-" + mock.grant) {
            return reply(url, 400, { error: "invalid_grant" });
          }
          return reply(url, 200, {
            access_token: "ya29.access-" + mock.grant + "-r",
            expires_in: 3600,
            scope: UNION.join(" ")
          });
        }
        mock.grant += 1; // new consent invalidates older grants
        return reply(url, 200, {
          access_token: "ya29.access-" + mock.grant,
          refresh_token: "refresh-" + mock.grant,
          expires_in: 3600,
          scope: UNION.join(" ")
        });
      }
      if (url === "https://oauth2.googleapis.com/revoke") {
        mock.revokes += 1;
        return reply(url, 200, {});
      }
      const valid =
        auth === "Bearer ya29.access-" + mock.grant ||
        auth === "Bearer ya29.access-" + mock.grant + "-r";
      if (!valid) return reply(url, 401, { error: { message: "unauthorized" } });
      if (url.startsWith("https://gmail.googleapis.com/")) {
        return reply(url, 200, { emailAddress: "a@example.com" });
      }
      if (url.includes("calendarList/primary")) {
        if (mock.calendarVerifyFails) return reply(url, 500, { error: { message: "boom" } });
        return reply(url, 200, { id: "a@example.com" });
      }
      if (url.startsWith("https://www.googleapis.com/drive/")) {
        return reply(url, 200, { user: { emailAddress: "a@example.com" } });
      }
      if (url.startsWith("https://www.googleapis.com/youtube/")) {
        return reply(url, 200, { items: [{ snippet: { title: "Chan" } }] });
      }
      return reply(url, 404, { error: "unexpected " + url });
    }
  };
  return mock;
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "blud-google-"));
  const connections = new Connections(join(root, "connections.db"), { key: Buffer.alloc(32, 9) });
  const mock = mockGoogle();
  const service = new ConnectorService({
    connections,
    env: { GOOGLE_OAUTH_CLIENT_ID: "cid", GOOGLE_OAUTH_CLIENT_SECRET: "secret" },
    fetchFn: mock.fetchFn,
    verifyGitHubToken: async () => null
  });
  return { root, connections, mock, service };
}

async function connect(
  service: ConnectorService,
  account: string,
  id: string
): Promise<void> {
  const { state } = service.startOAuth(account, id, {
    redirectUri: "https://blud.example.com/v1/connectors/" + id + "/oauth/callback"
  });
  await service.handleOAuthCallback(id, {
    code: "code",
    state,
    redirectUri: "https://blud.example.com/v1/connectors/" + id + "/oauth/callback"
  });
}

test("google family requests union scopes with include_granted_scopes", async () => {
  const { root, service } = await harness();
  try {
    for (const id of FAMILY) {
      const { authorizeUrl } = service.startOAuth("u1", id, {
        redirectUri: "https://blud.example.com/cb"
      });
      const url = new URL(authorizeUrl);
      assert.deepEqual((url.searchParams.get("scope") ?? "").split(" ").sort(), [...UNION].sort());
      assert.equal(url.searchParams.get("include_granted_scopes"), "true");
      assert.equal(url.searchParams.get("access_type"), "offline");
      assert.equal(url.searchParams.get("prompt"), "consent");
    }
    assert.ok(UNION.some((scope) => scope.endsWith("gmail.modify")));
    assert.ok(UNION.some((scope) => scope.endsWith("auth/calendar")));
    assert.ok(UNION.some((scope) => scope.endsWith("auth/drive")));
    assert.ok(UNION.some((scope) => scope.endsWith("youtube.force-ssl")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connect Gmail then YouTube: all four connected, Gmail Test still ok", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    await connect(service, "u1", "google_gmail");
    let catalog = service.catalog("u1").filter((entry) => FAMILY.includes(entry.id));
    assert.equal(catalog.length, 4);
    assert.ok(catalog.every((entry) => entry.status === "connected" && !entry.stale));
    assert.deepEqual(
      catalog.find((entry) => entry.id === "google_gmail")?.sharedWith,
      ["Google Calendar", "Google Drive", "YouTube"]
    );
    assert.equal(
      catalog.find((entry) => entry.id === "youtube")?.accountLabel,
      "Chan"
    );

    // Second consent invalidates grant 1 at Google; the shared row
    // moves to grant 2 everywhere, so Gmail never expires.
    await connect(service, "u1", "youtube");
    assert.equal(mock.grant, 2);
    for (const id of FAMILY) {
      const testResult = await service.test("u1", id);
      assert.equal(testResult.ok, true, id);
      const parsed = parseOAuthCredential(connections.token("u1", id) ?? "");
      assert.equal(parsed?.refreshToken, "refresh-2", id);
    }
    catalog = service.catalog("u1").filter((entry) => FAMILY.includes(entry.id));
    assert.ok(catalog.every((entry) => entry.status === "connected" && !entry.stale));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refresh updates every family row; dead grant marks family stale", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    await connect(service, "u1", "google_drive");
    // Age the access token so freshToken must refresh.
    const expired = encodeOAuthCredential(
      {
        accessToken: "ya29.access-1",
        refreshToken: "refresh-1",
        expiresAt: Date.now() - 1000,
        scope: UNION.join(" ")
      },
      {}
    );
    connections.setAll(
      "u1",
      FAMILY.map((provider) => ({ provider, login: "a@example.com" })),
      expired,
      UNION,
      { reason: "verified" }
    );
    const fresh = await service.freshToken("u1", "google_calendar");
    assert.equal(parseOAuthCredential(fresh ?? "")?.accessToken, "ya29.access-1-r");
    for (const id of FAMILY) {
      const parsed = parseOAuthCredential(connections.token("u1", id) ?? "");
      assert.equal(parsed?.accessToken, "ya29.access-1-r", id);
      assert.equal(parsed?.refreshToken, "refresh-1", id); // kept, not rotated
    }

    // Grant revoked at Google: refresh answers invalid_grant and
    // the whole family goes stale together, never one by one.
    mock.grant = 99;
    connections.setAll(
      "u1",
      FAMILY.map((provider) => ({ provider, login: "a@example.com" })),
      expired,
      UNION,
      { reason: "verified" }
    );
    const result = await service.test("u1", "google_gmail");
    assert.equal(result.ok, false);
    assert.equal(result.needsReconnect, true);
    for (const id of FAMILY) {
      assert.equal(connections.get("u1", id)?.stale, true, id);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("disconnect one disconnects and revokes the whole family once", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    await connect(service, "u1", "google_calendar");
    const result = await service.disconnectAsync("u1", "youtube");
    assert.equal(result.removed, true);
    assert.equal(result.revoked, true);
    assert.equal(mock.revokes, 1);
    for (const id of FAMILY) assert.equal(connections.get("u1", id), undefined, id);
    assert.equal(service.entry("u1", "google_gmail").status, "available");

    // Sync disconnect is family-wide too.
    await connect(service, "u1", "google_gmail");
    assert.equal(service.disconnect("u1", "google_drive").removed, true);
    for (const id of FAMILY) assert.equal(connections.get("u1", id), undefined, id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("migration: newest separate row wins and heals the family", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    mock.grant = 1; // newest row is the live grant at Google
    const old = encodeOAuthCredential(
      { accessToken: "ya29.access-old", refreshToken: "refresh-old", expiresAt: Date.now() + 3600_000 },
      {}
    );
    const newest = encodeOAuthCredential(
      { accessToken: "ya29.access-1", refreshToken: "refresh-1", expiresAt: Date.now() + 3600_000 },
      {}
    );
    connections.set("u1", "google_gmail", old, "a@example.com", []);
    connections.set("u1", "google_calendar", old, "a@example.com", []);
    connections.markStale("u1", "google_gmail");
    await new Promise((resolve) => setTimeout(resolve, 5));
    connections.set("u1", "youtube", newest, "Chan", []);
    // Catalog read heals: Drive appears, stale clears, one credential.
    const catalog = service.catalog("u1").filter((entry) => FAMILY.includes(entry.id));
    assert.equal(catalog.length, 4);
    assert.ok(catalog.every((entry) => entry.status === "connected" && !entry.stale));
    for (const id of FAMILY) assert.equal(connections.token("u1", id), newest, id);
    assert.equal(connections.get("u1", "youtube")?.login, "Chan");
    assert.equal((await service.test("u1", "google_gmail")).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sibling verify blip at connect still connects family; users isolated", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    mock.calendarVerifyFails = true;
    await connect(service, "u1", "google_gmail");
    assert.equal(service.entry("u1", "google_calendar").status, "connected");
    assert.equal(
      service.entry("u1", "google_calendar").accountLabel,
      "a@example.com"
    );
    mock.calendarVerifyFails = false;
    assert.equal((await service.test("u1", "google_calendar")).ok, true);

    // Another account sees nothing of u1's grant and connects its own.
    assert.equal(service.entry("u2", "google_gmail").status, "available");
    await connect(service, "u2", "youtube");
    assert.notEqual(connections.token("u1", "google_gmail"), connections.token("u2", "google_gmail"));
    await service.disconnectAsync("u2", "google_gmail");
    assert.equal(service.entry("u1", "google_gmail").status, "connected");
    assert.equal((await service.test("u1", "google_gmail")).ok, false); // grant superseded by u2 consent in mock
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refresh CAS loss never clobbers a newer family grant", async () => {
  const { root, service, connections } = await harness();
  try {
    await connect(service, "u1", "google_gmail");
    const expired = encodeOAuthCredential(
      {
        accessToken: "ya29.access-1",
        refreshToken: "refresh-1",
        expiresAt: Date.now() - 1000,
        scope: UNION.join(" ")
      },
      {}
    );
    connections.setAll(
      "u1",
      FAMILY.map((provider) => ({ provider, login: "a@example.com" })),
      expired,
      UNION,
      { reason: "verified" }
    );
    const newer = encodeOAuthCredential(
      { accessToken: "ya29.access-newer", refreshToken: "refresh-newer" },
      {}
    );
    // Rewrite rows during the refresh provider call.
    const serviceWithHook = service as unknown as { deps: { fetchFn: ConnectorFetch } };
    const original = serviceWithHook.deps.fetchFn;
    serviceWithHook.deps.fetchFn = async (url, options) => {
      const replyValue = await original(url, options);
      if (url === "https://oauth2.googleapis.com/token") {
        connections.setAll(
          "u1",
          FAMILY.map((provider) => ({ provider, login: "a@example.com" })),
          newer,
          UNION
        );
      }
      return replyValue;
    };
    const fresh = await service.freshToken("u1", "youtube");
    assert.equal(fresh, newer);
    for (const id of FAMILY) assert.equal(connections.token("u1", id), newer, id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("heal: corrupt sibling healed, all-corrupt left alone, stale winner stays stale", async () => {
  const { root, service, connections, mock } = await harness();
  try {
    mock.grant = 1;
    const good = encodeOAuthCredential(
      { accessToken: "ya29.access-1", refreshToken: "refresh-1", expiresAt: Date.now() + 3600_000 },
      {}
    );
    connections.set("u1", "google_gmail", good, "a@example.com", []);
    connections.set("u1", "youtube", good, "Chan", []);
    const raw = new DatabaseSync(join(root, "connections.db"));
    raw.prepare("UPDATE connections SET token = 'enc:v1:bad:bad:bad' WHERE account_id = 'u1' AND provider = 'google_gmail'").run();
    raw.prepare("INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES ('u2', 'google_gmail', 'enc:v1:bad:bad:bad', 'b@example.com', '', '2026-01-01T00:00:00.000Z')").run();
    raw.close();
    assert.equal(service.entry("u1", "google_gmail").status, "connected");
    assert.equal(connections.token("u1", "google_gmail"), good);

    assert.equal(service.entry("u2", "google_gmail").status, "connected"); // untouched, honest row
    assert.equal(connections.get("u2", "youtube"), undefined);

    connections.set("u3", "youtube", good, "Chan", []);
    connections.markStale("u3", "youtube");
    const entry = service.entry("u3", "google_gmail");
    assert.equal(entry.status, "connected");
    assert.equal(entry.stale, true);
    for (const id of FAMILY) assert.equal(connections.get("u3", id)?.stale, true, id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setAll/removeAll roll back atomically on write failure", async () => {
  const { root, connections } = await harness();
  try {
    connections.set("u1", "google_gmail", "tok", "a@example.com", []);
    assert.throws(() =>
      connections.setAll(
        "u1",
        [
          { provider: "google_calendar", login: "a@example.com" },
          { provider: "youtube", login: null as never }
        ],
        "tok2",
        []
      )
    );
    assert.equal(connections.get("u1", "google_calendar"), undefined);
    assert.equal(connections.token("u1", "google_gmail"), "tok");
    assert.throws(() =>
      connections.removeAll("u1", ["google_gmail", {} as never])
    );
    assert.equal(connections.token("u1", "google_gmail"), "tok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
