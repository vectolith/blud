import assert from "node:assert/strict";
import test from "node:test";
import { buildAdapters, isBotFrameworkServiceUrl } from "@blud/transports/adapters.js";

test("teams serviceUrl allowlist", () => {
  assert.equal(isBotFrameworkServiceUrl("https://smba.trafficmanager.net/teams/"), true);
  assert.equal(isBotFrameworkServiceUrl("https://smba.trafficmanager.net/amer"), true);
  assert.equal(isBotFrameworkServiceUrl("https://smba.infra.gcc.teams.microsoft.com/teams"), true);
  assert.equal(isBotFrameworkServiceUrl("http://smba.trafficmanager.net/teams"), false);
  // Anyone can register a Traffic Manager profile: no wildcard.
  assert.equal(isBotFrameworkServiceUrl("https://evil.trafficmanager.net/teams"), false);
  assert.equal(isBotFrameworkServiceUrl("https://smba.trafficmanager.net.evil.com"), false);
  assert.equal(isBotFrameworkServiceUrl("https://smba.trafficmanager.net:8443/teams"), false);
  assert.equal(isBotFrameworkServiceUrl("https://api.botframework.com"), true);
  assert.equal(isBotFrameworkServiceUrl("https://x.botframework.com/path"), true);
  assert.equal(isBotFrameworkServiceUrl("http://x.botframework.com"), false);
  assert.equal(isBotFrameworkServiceUrl("https://botframework.com.evil.com"), false);
  assert.equal(isBotFrameworkServiceUrl("https://user@x.botframework.com"), false);
});

test("teams parse drops non-botframework serviceUrl; linear self-actor ignored", async () => {
  const adapters = buildAdapters({
    TEAMS_APP_ID: "id", TEAMS_APP_PASSWORD: "pw",
    LINEAR_WEBHOOK_SECRET: "s", LINEAR_API_KEY: "k", LINEAR_SELF_USER_ID: "self-1"
  });
  const teams = adapters.get("ms-teams");
  assert.ok(teams);
  const bad = await teams.parse(new Headers(), JSON.stringify({
    id: "1", type: "message", text: "hi", serviceUrl: "https://evil.example.com",
    conversation: { id: "c1" }, from: { id: "u1" }
  }));
  assert.equal(bad.length, 0);
  const good = await teams.parse(new Headers(), JSON.stringify({
    id: "1", type: "message", text: "hi", serviceUrl: "https://api.botframework.com",
    conversation: { id: "c1" }, from: { id: "u1" }
  }));
  assert.equal(good.length, 1);

  const linear = adapters.get("linear");
  assert.ok(linear);
  const selfEvent = await linear.parse(new Headers(), JSON.stringify({
    action: "create", type: "Comment", actor: { id: "self-1" },
    data: { id: "c1", body: "my own comment", issueId: "i1" }
  }));
  assert.equal(selfEvent.length, 0);
  const other = await linear.parse(new Headers(), JSON.stringify({
    action: "create", type: "Comment", actor: { id: "user-2" },
    data: { id: "c2", body: "hello", issueId: "i1" }
  }));
  assert.equal(other.length, 1);
});

test("linear self id auto-resolves via viewer query and caches", async () => {
  let viewerCalls = 0;
  const fetcher = (async (_url: string, init: RequestInit) => {
    viewerCalls += 1;
    assert.match(String(init.body), /viewer/);
    return new Response(JSON.stringify({ data: { viewer: { id: "bot-self" } } }), { status: 200 });
  }) as typeof fetch;
  const linear = buildAdapters(
    { LINEAR_WEBHOOK_SECRET: "s", LINEAR_API_KEY: "k" },
    { fetch: fetcher }
  ).get("linear");
  assert.ok(linear);
  const event = (actor: string, id: string) =>
    linear.parse(new Headers(), JSON.stringify({
      action: "create", type: "Comment", actor: { id: actor },
      data: { id, body: "hi", issueId: "i1" }
    }));
  assert.equal((await event("bot-self", "c1")).length, 0, "own comment ignored without env id");
  assert.equal((await event("user-2", "c2")).length, 1);
  assert.equal((await event("bot-self", "c3")).length, 0);
  assert.equal(viewerCalls, 1, "viewer id cached after first resolve");

  // Lookup failure: parse still works (guard inactive), no per-event retry storm.
  let failCalls = 0;
  const failing = buildAdapters(
    { LINEAR_WEBHOOK_SECRET: "s", LINEAR_API_KEY: "k" },
    {
      fetch: (async () => {
        failCalls += 1;
        return new Response("nope", { status: 401 });
      }) as typeof fetch
    }
  ).get("linear");
  assert.ok(failing);
  const body = JSON.stringify({
    action: "create", type: "Comment", actor: { id: "user-9" },
    data: { id: "c9", body: "hi", issueId: "i1" }
  });
  assert.equal((await failing.parse(new Headers(), body)).length, 1);
  assert.equal((await failing.parse(new Headers(), body)).length, 1);
  assert.equal(failCalls, 1, "failed lookup cools down instead of retrying per event");
});
