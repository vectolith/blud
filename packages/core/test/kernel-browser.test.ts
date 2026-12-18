/**
 * Kernel browser lane: API-created sessions (POST /browsers returns a
 * CDP websocket URL, DELETE /browsers/:id on close) in the provider
 * chain. Hermetic: fake fetch for the Kernel API, fake CDP socket.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BrowserManager,
  normalizeBrowserConfig,
  parseBrowserChain,
  type BrowserConfig,
  type BrowserWebSocket,
  type BrowserWebSocketEvent
} from "@blud/core/browser.js";
import {
  loadConfig,
  parseBrowserChain as parseConfigBrowserChain
} from "@blud/core/config.js";

/* ------------------------------ fake CDP ------------------------------ */

class FakeSocket implements BrowserWebSocket {
  static instances: FakeSocket[] = [];
  private readonly listeners = new Map<string, Set<(event: BrowserWebSocketEvent) => void>>();
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
    setTimeout(() => {
      if (url.includes("fail-provider")) {
        this.emit("error", { message: "upgrade refused" });
        this.emit("close", { code: 1011 });
      } else {
        this.emit("open", {});
      }
    }, 0);
  }

  addEventListener(type: string, listener: (event: BrowserWebSocketEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: string, event: BrowserWebSocketEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }

  send(data: string): void {
    const command = JSON.parse(data) as { id: number; method: string };
    const reply = (result: Record<string, unknown>) =>
      queueMicrotask(() =>
        this.emit("message", { data: JSON.stringify({ id: command.id, result }) })
      );
    switch (command.method) {
      case "Target.createTarget":
        reply({ targetId: "target-1" });
        break;
      case "Target.attachToTarget":
        reply({ sessionId: "session-1" });
        break;
      case "Page.navigate":
        reply({ frameId: "frame-1" });
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "session-1" })
          })
        );
        break;
      case "Runtime.evaluate":
        reply({
          result: {
            type: "object",
            value: { url: "https://example.com/", title: "Example", text: "hi", elements: [] }
          }
        });
        break;
      default:
        reply({});
    }
  }
}

/* --------------------------- fake Kernel API --------------------------- */

interface FetchCall {
  url: string;
  method: string;
  authorization: string;
  body: string;
}

const KEY = "kernel-secret-key";

function fakeKernelApi(
  create: () => { status?: number; payload: unknown } | "throw"
): { calls: FetchCall[]; fetchFn: typeof fetch } {
  const calls: FetchCall[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.authorization ?? "",
      body: typeof init?.body === "string" ? init.body : ""
    });
    if ((init?.method ?? "GET") === "DELETE") {
      return new Response(null, { status: 204 });
    }
    const outcome = create();
    if (outcome === "throw") throw new Error("dial failed with key " + KEY);
    return new Response(JSON.stringify(outcome.payload), {
      status: outcome.status ?? 201,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function manager(
  config: BrowserConfig | undefined,
  fetchFn: typeof fetch,
  extra: object = {}
): BrowserManager {
  FakeSocket.instances = [];
  return new BrowserManager({
    ...(config !== undefined ? { config } : {}),
    webSocketFactory: (url) => new FakeSocket(url),
    fetchFn,
    sleep: async () => undefined,
    lookup: publicLookup,
    env: {},
    loadTimeoutMs: 1_000,
    ...extra
  });
}

const kernelChain: BrowserConfig = {
  chain: [{ name: "kernel", endpoint: "api", kind: "kernel", tokenEnv: "KERNEL_API_KEY", token: KEY }]
};
const goodLane = { name: "good", endpoint: "wss://good.example/cdp", tokenEnv: "T", token: "tok" };

describe("kernel chain parsing", () => {
  it("config parser: kernel|api form, auto-append, no duplicate", () => {
    const explicit = parseConfigBrowserChain("kernel|api|KERNEL_API_KEY", { KERNEL_API_KEY: KEY });
    assert.deepEqual(
      explicit.map((e) => [e.name, e.endpoint, e.kind, e.tokenEnv]),
      [["kernel", "api", "kernel", "KERNEL_API_KEY"]]
    );
    assert.equal(explicit[0]?.token, KEY);

    // Key alone (no chain at all) enables the lane.
    assert.deepEqual(
      parseConfigBrowserChain(undefined, { KERNEL_API_KEY: KEY }).map((e) => e.name),
      ["kernel"]
    );
    // Auto-appended last after an explicit chain without kernel.
    const appended = parseConfigBrowserChain("browserless|wss://bl.example|BL_TOKEN", {
      BL_TOKEN: "bl",
      KERNEL_API_KEY: KEY
    });
    assert.deepEqual(appended.map((e) => e.name), ["browserless", "kernel"]);
    // Explicit kernel entry: never appended twice, either form.
    assert.equal(
      parseConfigBrowserChain("kernel|api|KERNEL_API_KEY", { KERNEL_API_KEY: KEY }).length,
      1
    );
    assert.deepEqual(
      parseConfigBrowserChain("kernel|wss://legacy.example/cdp|KERNEL_TOKEN", {
        KERNEL_TOKEN: "legacy",
        KERNEL_API_KEY: KEY
      }).map((e) => e.endpoint),
      ["wss://legacy.example/cdp"]
    );
    // Chain whose only lane is skipped still gets the kernel lane...
    assert.deepEqual(
      parseConfigBrowserChain("browserless|wss://bl.example|MISSING", {
        KERNEL_API_KEY: KEY
      }).map((e) => e.name),
      ["kernel"]
    );
    // ...but an explicit kernel lane pointing at a missing key is not
    // silently replaced; with nothing usable the chain fails at boot.
    assert.throws(
      () => parseConfigBrowserChain("kernel|api|MISSING_KEY", { KERNEL_API_KEY: KEY }),
      /every entry was skipped/
    );
    assert.throws(
      () => parseConfigBrowserChain("kernel|api|KERNEL_API_KEY|apiKey", { KERNEL_API_KEY: KEY }),
      /takes no tokenParam/
    );
    // loadConfig wires the auto-appended lane through.
    const config = loadConfig({ KERNEL_API_KEY: KEY });
    assert.deepEqual(config.browser.chain.map((e) => [e.name, e.kind]), [["kernel", "kernel"]]);
  });

  it("browser parser + normalize: same forms, unconfigured lane stays visible", () => {
    const chain = parseBrowserChain("kernel|api|KERNEL_API_KEY", {});
    assert.equal(chain.length, 1);
    assert.equal(chain[0]?.kind, "kernel");
    assert.equal(chain[0]?.token, "");
    assert.deepEqual(parseBrowserChain(undefined, { KERNEL_API_KEY: KEY }).map((e) => e.name), [
      "kernel"
    ]);
    assert.throws(() => parseBrowserChain("kernel|api|KERNEL_API_KEY|apiKey", {}), /tokenParam/);

    // Missing key: lane present but unconfigured; key in env: auto-append.
    const unconfigured = normalizeBrowserConfig({ chain }, {});
    assert.equal(unconfigured.providers[0]?.kind, "kernel");
    assert.equal(unconfigured.providers[0]?.configured, false);
    const appended = normalizeBrowserConfig(
      { chain: [{ name: "good", endpoint: "wss://good.example", token: "t" }] },
      { KERNEL_API_KEY: KEY }
    );
    assert.deepEqual(
      appended.providers.map((p) => [p.name, p.kind, p.configured]),
      [
        ["good", "remote", true],
        ["kernel", "kernel", true]
      ]
    );
    // Token resolved from env for a hand-built kernel entry.
    const resolved = normalizeBrowserConfig(
      { chain: [{ name: "kernel", endpoint: "api", tokenEnv: "KERNEL_API_KEY" }] },
      { KERNEL_API_KEY: KEY }
    );
    assert.equal(resolved.providers[0]?.configured, true);
  });
});

describe("kernel provider sessions", () => {
  it("creates via API, drives returned CDP URL, deletes on close (once)", async () => {
    const api = fakeKernelApi(() => ({
      payload: { id: "sess-1", cdp_ws_url: "wss://kernel.example/devtools/browser/abc" }
    }));
    const mgr = manager(kernelChain, api.fetchFn);
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "kernel");
    assert.deepEqual(
      api.calls.map((c) => [c.method, c.url, c.authorization, c.body]),
      [["POST", "https://api.onkernel.com/browsers", "Bearer " + KEY, "{}"]]
    );
    // CDP URL used verbatim: the API key is never appended to it.
    assert.equal(FakeSocket.instances[0]?.url, "wss://kernel.example/devtools/browser/abc");
    const status = mgr.status();
    assert.equal(status.providers[0]?.kind, "kernel");
    assert.equal(status.providers[0]?.sessions, 1);
    assert.ok(!JSON.stringify(status).includes(KEY));

    assert.equal(await mgr.closeSession("operator"), true);
    assert.deepEqual(
      api.calls.slice(1).map((c) => [c.method, c.url, c.authorization]),
      [["DELETE", "https://api.onkernel.com/browsers/sess-1", "Bearer " + KEY]]
    );
    // Repeat close / closeAll do not re-delete.
    assert.equal(await mgr.closeSession("operator"), false);
    await mgr.closeAll();
    assert.equal(api.calls.filter((c) => c.method === "DELETE").length, 1);
  });

  it("accepts alternate/nested response field spellings", async () => {
    for (const payload of [
      { session_id: "s2", cdpWsUrl: "wss://kernel.example/cdp2" },
      { data: { browserId: "s3", websocket_url: "wss://kernel.example/cdp3" } }
    ]) {
      const api = fakeKernelApi(() => ({ payload }));
      const mgr = manager(kernelChain, api.fetchFn);
      await mgr.open("operator", "https://example.com/");
      await mgr.closeAll();
      assert.equal(api.calls.filter((c) => c.method === "DELETE").length, 1);
      assert.ok(api.calls[1]?.url.endsWith("/browsers/" + ("session_id" in payload ? "s2" : "s3")));
    }
  });

  it("key alone (env fallback, no chain) opens through the auto lane", async () => {
    const api = fakeKernelApi(() => ({
      payload: { id: "sess-auto", cdp_ws_url: "wss://kernel.example/cdp" }
    }));
    const mgr = manager(undefined, api.fetchFn, { env: { KERNEL_API_KEY: KEY } });
    assert.deepEqual(mgr.status().providers.map((p) => p.name), ["kernel"]);
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "kernel");
    await mgr.closeAll();
    assert.equal(api.calls.filter((c) => c.method === "DELETE").length, 1);
  });

  it("API failure fails over with cooldown and never leaks the key", async () => {
    const api = fakeKernelApi(() => ({ status: 429, payload: { error: "quota", key: KEY } }));
    const mgr = manager(
      { chain: [...(kernelChain.chain ?? []), goodLane] },
      api.fetchFn
    );
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "good");
    const status = mgr.status();
    assert.equal(status.providers[0]?.failures, 1);
    assert.ok((status.providers[0]?.cooldownRemainingMs ?? 0) > 0);
    assert.ok(!JSON.stringify(status).includes(KEY));
    await mgr.closeAll();

    // Kernel-only chain: the tool-facing error is friendly and names
    // no provider/status/body/key; the sanitized reason (with HTTP
    // status) is kept for operator health only.
    const api2 = fakeKernelApi(() => ({ status: 401, payload: { error: "bad key " + KEY } }));
    const mgr2 = manager(kernelChain, api2.fetchFn);
    await assert.rejects(
      () => mgr2.open("operator", "https://example.com/"),
      (error: Error) => {
        assert.match(error.message, /could not start a browser session right now/);
        assert.ok(!error.message.includes(KEY));
        assert.ok(!/401|kernel/i.test(error.message));
        return true;
      }
    );
    const status2 = mgr2.status();
    assert.match(status2.providers[0]?.lastFailure ?? "", /Kernel session creation failed \(HTTP 401\)/);
    // The failure carries a timestamp for operator health.
    const failedAt = Date.parse(status2.providers[0]?.lastFailureAt ?? "");
    assert.ok(Number.isFinite(failedAt) && Math.abs(Date.now() - failedAt) < 60_000);
    assert.ok(!JSON.stringify(status2).includes(KEY));
    // Network throw with the key in its message is wrapped generically.
    const api3 = fakeKernelApi(() => "throw");
    const mgr3 = manager(kernelChain, api3.fetchFn);
    await assert.rejects(
      () => mgr3.open("operator", "https://example.com/"),
      (error: Error) => {
        assert.match(error.message, /could not start a browser session right now/);
        assert.ok(!error.message.includes(KEY));
        return true;
      }
    );
    assert.match(mgr3.status().providers[0]?.lastFailure ?? "", /network error/);
    assert.ok(!JSON.stringify(mgr3.status()).includes(KEY));
  });

  it("unusable CDP URL deletes the created session, then fails over", async () => {
    const api = fakeKernelApi(() => ({
      payload: { id: "sess-bad", live_view_url: "https://kernel.example/live/" + KEY }
    }));
    const mgr = manager({ chain: [...(kernelChain.chain ?? []), goodLane] }, api.fetchFn);
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "good");
    assert.deepEqual(
      api.calls.map((c) => c.method + " " + c.url),
      [
        "POST https://api.onkernel.com/browsers",
        "DELETE https://api.onkernel.com/browsers/sess-bad"
      ]
    );
    await mgr.closeAll();
  });

  it("CDP connect failure deletes the Kernel session and fails over", async () => {
    const api = fakeKernelApi(() => ({
      payload: { id: "sess-drop", cdp_ws_url: "wss://fail-provider.example/cdp?secret=xyz" }
    }));
    const mgr = manager({ chain: [...(kernelChain.chain ?? []), goodLane] }, api.fetchFn);
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "good");
    assert.equal(api.calls.filter((c) => c.method === "DELETE").length, 1);
    assert.ok(api.calls[1]?.url.endsWith("/browsers/sess-drop"));
    await mgr.closeAll();
  });

  it("idle timer, shutdown closeAll, and dropped CDP all delete the session", async () => {
    // Idle timer path.
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const api = fakeKernelApi(() => ({
      payload: { id: "sess-idle", cdp_ws_url: "wss://kernel.example/cdp" }
    }));
    const mgr = manager({ ...kernelChain, idleMs: 60_000 }, api.fetchFn, {
      setTimeoutFn: (callback: () => void) => {
        const id = nextTimer;
        nextTimer += 1;
        timers.set(id, callback);
        return id;
      },
      clearTimeoutFn: (handle: unknown) => timers.delete(handle as number)
    });
    await mgr.open("operator", "https://example.com/");
    const [fire] = [...timers.values()];
    fire?.();
    await tick();
    assert.equal(mgr.status().sessions, 0);
    assert.equal(api.calls.filter((c) => c.method === "DELETE").length, 1);

    // Shutdown path.
    const api2 = fakeKernelApi(() => ({
      payload: { id: "sess-shutdown", cdp_ws_url: "wss://kernel.example/cdp" }
    }));
    const mgr2 = manager(kernelChain, api2.fetchFn);
    await mgr2.open("operator", "https://example.com/");
    await mgr2.closeAll();
    assert.equal(api2.calls.filter((c) => c.method === "DELETE").length, 1);

    // Provider drops the CDP connection: cleanup without an explicit close.
    const api3 = fakeKernelApi(() => ({
      payload: { id: "sess-dropped", cdp_ws_url: "wss://kernel.example/cdp" }
    }));
    const mgr3 = manager(kernelChain, api3.fetchFn);
    await mgr3.open("operator", "https://example.com/");
    FakeSocket.instances[0]?.emit("close", { code: 1011 });
    await tick();
    assert.equal(mgr3.status().sessions, 0);
    assert.equal(api3.calls.filter((c) => c.method === "DELETE").length, 1);
    await mgr3.closeAll();
    assert.equal(api3.calls.filter((c) => c.method === "DELETE").length, 1);
  });
});
