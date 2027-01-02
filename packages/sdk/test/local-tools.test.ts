import assert from "node:assert/strict";
import test from "node:test";
import {
  BludClient, parseLocalToolCall, shouldCallServerTool, stripToolCall,
  toolResultTurnText, toolUnavailableTurnText
} from "../src/index.js";

test("parse weather tool call, reject prose", () => {
  assert.deepEqual(
    parseLocalToolCall('<tool_call>{"name":"weather","arguments":{"place":"Lagos"}}</tool_call>'),
    { name: "weather", arguments: { place: "Lagos" } });
  assert.equal(parseLocalToolCall("It is sunny."), null);
  assert.equal(stripToolCall('hi <tool_call>{"name":"weather"}</tool_call>'), "hi");
});

test("fork: online+allowlist+caller only", () => {
  const call = { name: "weather", arguments: {} };
  assert.equal(shouldCallServerTool(call, true, true), true);
  assert.equal(shouldCallServerTool(call, false, true), false);
  assert.equal(shouldCallServerTool(call, true, false), false);
  assert.equal(shouldCallServerTool({ name: "exec", arguments: {} }, true, true), false);
  assert.match(toolResultTurnText("weather", { temp: 30 }), /Tool result \(weather\)/);
  assert.match(toolUnavailableTurnText("weather"), /unavailable/);
});

test("callTool reuses Bearer + idempotency shape", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const client = new BludClient({
    baseUrl: "https://blud.example", apiKey: "tok",
    fetch: (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ name: "weather", result: { temp: 30 } }),
        { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  assert.deepEqual(await client.callTool("weather", { place: "Lagos" }), { temp: 30 });
  assert.equal(seen?.url, "https://blud.example/v1/tools/call");
  const headers = new Headers(seen?.init.headers);
  assert.equal(headers.get("authorization"), "Bearer tok");
  assert.ok(headers.get("idempotency-key"));
  assert.deepEqual(JSON.parse(String(seen?.init.body)), { name: "weather", arguments: { place: "Lagos" } });
});
