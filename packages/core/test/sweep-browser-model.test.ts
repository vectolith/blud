/**
 * Sweep coverage: browser chain parsing/normalization, blocked
 * address ranges, env scrub, auto-attach interception wiring,
 * click/type/eval/screenshot guards, local-Chromium spawn failures;
 * model 413/429 failover semantics, attachment caps, wire shape,
 * streaming stitching and response caps.
 *
 * Hermetic: fake CDP socket, injected fetch, fake providers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  assertBrowserNavigationUrl,
  browserStatus,
  BrowserManager,
  closeAllBrowserSessions,
  getBrowserManager,
  isBlockedBrowserRequestUrl,
  normalizeBrowserConfig,
  parseBrowserChain,
  scrubbedChromiumEnv,
  type BrowserChildProcess,
  type BrowserConfig,
  type BrowserWebSocket,
  type BrowserWebSocketEvent
} from "@blud/core/browser.js";
import { loadConfig } from "@blud/core/config.js";
import {
  costOf,
  CostMeter,
  messageTextForModel,
  ModelChain,
  ModelHttpError,
  OpenAICompatibleModel,
  validateAttachments,
  type ChatMessage,
  type Completion,
  type ModelRequest,
  type StreamingModelProvider
} from "@blud/core/model.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerBrowserTools } from "@blud/core/tools/browser.js";

/* --------------------------- browser parsing --------------------------- */

test("browser parseBrowserChain: tokenless lanes and refusal shapes", () => {
  const chain = parseBrowserChain(
    "local|ws://127.0.0.1:9222,remote|wss://r.example|TOK|apiKey,,",
    { TOK: "  tok-value  " }
  );
  assert.deepEqual(
    chain.map((entry) => [entry.name, entry.tokenEnv, entry.token, entry.tokenParam]),
    [
      ["local", "", "", "token"],
      ["remote", "TOK", "tok-value", "apiKey"]
    ]
  );
  assert.throws(
    () => parseBrowserChain("x|not-a-url|TOK", {}),
    /endpoint is not a valid URL for provider x/
  );
  assert.throws(
    () => parseBrowserChain("x|https://x.example|TOK", {}),
    /endpoint must be ws\(s\) for provider x/
  );
  assert.throws(
    () => parseBrowserChain("x|wss://user:pass@x.example|TOK", {}),
    /must not carry credentials for provider x/
  );
});

test("browser normalizeBrowserConfig: shape surprises degrade, never throw", () => {
  const fromEnv = normalizeBrowserConfig(
    { env: { BLUD_BROWSER_CHAIN: "broken-entry", BLUD_CHROMIUM_PATH: "  " } }
  );
  assert.deepEqual(fromEnv.providers, []);
  assert.equal(fromEnv.maxSessions, 8);

  const mixed = normalizeBrowserConfig({
    chain: [
      { name: "bad-endpoint", endpoint: "not a url", tokenEnv: "", token: "" },
      { endpoint: "wss://ok.example", tokenEnv: "MISSING", token: "" },
      "not-a-record",
      { name: "ready", endpoint: "wss://ready.example", tokenEnv: "", token: "" }
    ],
    chromiumPath: "/usr/bin/chromium",
    maxSessions: 0,
    idleMs: -5,
    memorySoftLimitMb: 0
  });
  assert.deepEqual(
    mixed.providers.map((provider) => [provider.name, provider.configured]),
    [
      ["bad-endpoint", false],
      ["provider-2", false],
      ["ready", true],
      ["local-chromium", true]
    ]
  );
  assert.equal(mixed.maxSessions, 1, "session cap floored at 1");
  assert.equal(mixed.idleMs, 900_000, "negative idle falls back to default");
  assert.equal(mixed.memorySoftLimitMb, 0, "zero disables the memory guard");
});

test("browser blocked ranges: private, metadata, internal names, schemes", async () => {
  const blocked = [
    "http://localhost/admin",
    "http://app.localhost/admin",
    "http://printer.local/",
    "http://service.internal/",
    "http://router.home.arpa/",
    "http://host.intranet/",
    "http://host.corp/",
    "http://host.lan/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://instance-data/latest/",
    "http://127.0.0.1/",
    "http://10.1.2.3/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/",
    "http://100.64.0.1/",
    "http://198.18.0.1/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "file:///etc/passwd",
    "ftp://example.com/",
    "not a url"
  ];
  for (const url of blocked) {
    assert.equal(isBlockedBrowserRequestUrl(url), true, url);
  }
  for (const url of [
    "https://example.com/",
    "http://93.184.216.34/",
    "wss://example.com/socket",
    "about:blank",
    "data:text/html,hi",
    "blob:https://example.com/id"
  ]) {
    assert.equal(isBlockedBrowserRequestUrl(url), false, url);
  }

  await assert.rejects(
    () => assertBrowserNavigationUrl("not a url"),
    /not a valid URL/
  );
  await assert.rejects(
    () => assertBrowserNavigationUrl("ftp://example.com/"),
    /only http and https/
  );
  await assert.rejects(
    () => assertBrowserNavigationUrl("http://127.0.0.1/admin"),
    /non-public address/
  );
  // Public hostname whose DNS answer is private: refused after lookup.
  await assert.rejects(
    () =>
      assertBrowserNavigationUrl("https://rebind.example/", async () => [
        { address: "10.0.0.9", family: 4 }
      ]),
    /browser_open:/
  );
  const ok = await assertBrowserNavigationUrl("https://example.com/path", async () => [
    { address: "93.184.216.34", family: 4 }
  ]);
  assert.equal(ok.hostname, "example.com");
});

test("scrubbedChromiumEnv: allowlist only, profile-scoped HOME/TMPDIR", () => {
  const env = scrubbedChromiumEnv(
    {
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      DISPLAY: ":0",
      BLUD_API_KEY: "secret",
      BLUD_MODEL_API_KEY: "secret",
      HOME: "/home/operator"
    },
    "/tmp/profile"
  );
  assert.ok(env.PATH.split(":").includes("/usr/local/bin"), env.PATH);
  assert.deepEqual({ ...env, PATH: "<constructed>" }, {
    PATH: "<constructed>",
    HOME: "/tmp/profile",
    TMPDIR: "/tmp/profile",
    LANG: "en_US.UTF-8",
    DISPLAY: ":0"
  });
  const fallback = scrubbedChromiumEnv({}, "/tmp/p").PATH;
  for (const dir of ["/usr/local/bin", "/usr/bin", "/bin"]) {
    assert.ok(fallback.split(":").includes(dir), fallback);
  }
});

/* --------------------------- fake CDP socket --------------------------- */

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeSocket implements BrowserWebSocket {
  static instances: FakeSocket[] = [];
  static inspectByRef = new Map<string, Record<string, unknown>>();
  static typeByRef = new Map<string, Record<string, unknown>>();
  static clickFound = true;
  static screenshotData = Buffer.from("png").toString("base64");
  static navigateError = "";
  static snapshotFailures = 0;
  readonly sent: Sent[] = [];
  private readonly listeners = new Map<string, Set<(event: BrowserWebSocketEvent) => void>>();
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
    setTimeout(() => this.emit("open", {}), 0);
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

  emitEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.emit("message", {
      data: JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) })
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }

  send(data: string): void {
    const command = JSON.parse(data) as Sent;
    this.sent.push(command);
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
        reply(
          FakeSocket.navigateError
            ? { frameId: "f", errorText: FakeSocket.navigateError }
            : { frameId: "f" }
        );
        queueMicrotask(() => this.emitEvent("Page.loadEventFired", {}, "session-1"));
        break;
      case "Page.captureScreenshot":
        reply({ data: FakeSocket.screenshotData });
        break;
      case "Runtime.evaluate":
        reply(this.evaluate(String(command.params.expression)));
        break;
      default:
        reply({});
    }
  }

  private evaluate(expression: string): Record<string, unknown> {
    if (expression.includes("__bludSnapshot")) {
      if (FakeSocket.snapshotFailures > 0) {
        FakeSocket.snapshotFailures -= 1;
        return {
          exceptionDetails: { exception: { description: "Error: mid-navigation\nstack" } }
        };
      }
      return {
        result: {
          type: "object",
          value: {
            url: "https://example.com/",
            title: "Example",
            text: "hello",
            elements: [{ ref: "e1", tag: "a", label: "More" }]
          }
        }
      };
    }
    if (expression.includes("__bludInspect")) {
      const ref = /"(e\d+)"/.exec(expression)?.[1] ?? "";
      return {
        result: {
          type: "object",
          value: FakeSocket.inspectByRef.get(ref) ?? {
            found: true,
            tag: "input",
            type: "search",
            autocomplete: ""
          }
        }
      };
    }
    if (expression.includes("__bludClick")) {
      return {
        result: {
          type: "object",
          value: FakeSocket.clickFound
            ? { found: true, tag: "a", label: "More" }
            : { found: false }
        }
      };
    }
    if (expression.includes("__bludType")) {
      const ref = /"(e\d+)"/.exec(expression)?.[1] ?? "";
      return {
        result: {
          type: "object",
          value: FakeSocket.typeByRef.get(ref) ?? {
            found: true,
            ok: true,
            tag: "input",
            valueLength: 3
          }
        }
      };
    }
    if (expression.includes("void 0")) return { result: { type: "undefined" } };
    if (expression.includes("boomError")) {
      return { result: { type: "object", subtype: "error", description: "Error: boom" } };
    }
    return { result: { type: "number", value: 2 } };
  }

  methods(sessionId?: string): string[] {
    return this.sent
      .filter((command) => sessionId === undefined || command.sessionId === sessionId)
      .map((command) => command.method);
  }
}

const oneProvider: BrowserConfig = {
  chain: [
    {
      name: "lane-a",
      endpoint: "wss://lane-a.example/cdp",
      tokenEnv: "LANE_A_TOKEN",
      token: "tok",
      tokenParam: "token"
    }
  ]
};

function manager(extra: object = {}): BrowserManager {
  FakeSocket.instances = [];
  FakeSocket.inspectByRef.clear();
  FakeSocket.typeByRef.clear();
  FakeSocket.clickFound = true;
  FakeSocket.screenshotData = Buffer.from("png").toString("base64");
  FakeSocket.navigateError = "";
  FakeSocket.snapshotFailures = 0;
  return new BrowserManager({
    config: oneProvider,
    webSocketFactory: (url: string) => new FakeSocket(url),
    sleep: async () => undefined,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    env: {},
    loadTimeoutMs: 1000,
    ...extra
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("browser auto-attach: child sessions get interception, dialogs dismissed", async () => {
  const mgr = manager();
  try {
    await mgr.open("operator", "https://example.com/");
    const socket = FakeSocket.instances[0] as FakeSocket;
    const autoAttach = socket.sent.filter((c) => c.method === "Target.setAutoAttach");
    assert.equal(autoAttach.length, 2, "browser-level and page-level auto-attach");
    assert.ok(autoAttach.some((c) => c.sessionId === undefined));
    assert.ok(autoAttach.some((c) => c.sessionId === "session-1"));
    assert.ok(
      autoAttach.every(
        (c) => c.params.autoAttach === true && c.params.waitForDebuggerOnStart === true
      )
    );

    // Popup/worker attaches paused: arm interception, then release.
    socket.emitEvent("Target.attachedToTarget", { sessionId: "child-1" });
    await tick();
    const childMethods = socket.methods("child-1");
    assert.ok(childMethods.includes("Fetch.enable"), childMethods.join(","));
    assert.ok(childMethods.includes("Target.setAutoAttach"));
    assert.ok(childMethods.includes("Runtime.runIfWaitingForDebugger"));
    // Duplicate attach is ignored.
    const before = socket.sent.length;
    socket.emitEvent("Target.attachedToTarget", { sessionId: "child-1" });
    await tick();
    assert.equal(socket.sent.length, before);

    // Private request on the child session is failed on that session.
    socket.emitEvent(
      "Fetch.requestPaused",
      { requestId: "r1", request: { url: "http://169.254.169.254/latest/" } },
      "child-1"
    );
    await tick();
    const failed = socket.sent.find((c) => c.method === "Fetch.failRequest");
    assert.equal(failed?.sessionId, "child-1");
    // Public request continues.
    socket.emitEvent(
      "Fetch.requestPaused",
      { requestId: "r2", request: { url: "https://example.com/app.js" } },
      "child-1"
    );
    await tick();
    assert.ok(socket.sent.some((c) => c.method === "Fetch.continueRequest"));

    // Dialogs are dismissed; unknown sessions are ignored entirely.
    socket.emitEvent("Page.javascriptDialogOpening", {}, "child-1");
    socket.emitEvent("Page.javascriptDialogOpening", {}, "stranger");
    await tick();
    const dialogs = socket.sent.filter((c) => c.method === "Page.handleJavaScriptDialog");
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0]?.params.accept, false);

    // After detach, the child's requests are no longer ours to answer.
    socket.emitEvent("Target.detachedFromTarget", { sessionId: "child-1" });
    const sentBefore = socket.sent.length;
    socket.emitEvent(
      "Fetch.requestPaused",
      { requestId: "r3", request: { url: "http://127.0.0.1/" } },
      "child-1"
    );
    await tick();
    assert.equal(socket.sent.length, sentBefore);
  } finally {
    await mgr.closeAll();
  }
});

test("browser guards: click/type/eval/screenshot/navigate failures", async () => {
  const mgr = manager();
  try {
    await mgr.open("operator", "https://example.com/");

    FakeSocket.clickFound = false;
    await assert.rejects(() => mgr.click("operator", "e9"), /element e9 not found/);
    FakeSocket.clickFound = true;

    FakeSocket.inspectByRef.set("e9", { found: false });
    await assert.rejects(() => mgr.type("operator", "e9", "x", false), /element e9 not found/);
    FakeSocket.inspectByRef.set("e10", {
      found: true, tag: "input", type: "text", autocomplete: "", disabled: true
    });
    await assert.rejects(() => mgr.type("operator", "e10", "x", false), /disabled or read-only/);
    FakeSocket.inspectByRef.set("e11", {
      found: true, tag: "input", type: "checkbox", autocomplete: ""
    });
    await assert.rejects(() => mgr.type("operator", "e11", "x", false), /not a text field/);
    FakeSocket.inspectByRef.set("e12", { found: true, tag: "div", type: "", autocomplete: "" });
    await assert.rejects(() => mgr.type("operator", "e12", "x", false), /<div>, not a text field/);
    FakeSocket.inspectByRef.set("e13", {
      found: true, tag: "select", type: "", autocomplete: ""
    });
    FakeSocket.typeByRef.set("e13", { found: true, ok: false, reason: "no matching option" });
    await assert.rejects(
      () => mgr.type("operator", "e13", "x", false),
      /could not set value \(no matching option\)/
    );
    FakeSocket.typeByRef.set("e14", { found: false });
    await assert.rejects(() => mgr.type("operator", "e14", "x", false), /disappeared/);

    assert.equal(await mgr.evaluate("operator", "void 0"), null);
    assert.match(String(await mgr.evaluate("operator", "boomError")), /boom/);
    assert.equal(await mgr.evaluate("operator", "1 + 1"), 2);

    FakeSocket.screenshotData = "A".repeat(7_000_000);
    await assert.rejects(() => mgr.screenshot("operator"), /exceeds the 5MB cap/);
    FakeSocket.screenshotData = "";
    await assert.rejects(() => mgr.screenshot("operator"), /no image data/);

    FakeSocket.navigateError = "net::ERR_NAME_NOT_RESOLVED";
    await assert.rejects(
      () => mgr.open("operator", "https://example.com/other"),
      /navigation failed: net::ERR_NAME_NOT_RESOLVED/
    );
    FakeSocket.navigateError = "";

    // Snapshot failing twice after a click: honest "still loading" note.
    FakeSocket.snapshotFailures = 2;
    const clicked = await mgr.click("operator", "e1");
    assert.equal(clicked.clicked, true);
    assert.match(String(clicked.note), /still loading/);
  } finally {
    await mgr.closeAll();
  }
});

test("browser local chromium: spawn throw, error, exit, and timeout", async () => {
  const localConfig: BrowserConfig = { chain: [], chromiumPath: "/opt/chromium" };
  const base = {
    config: localConfig,
    webSocketFactory: (url: string) => new FakeSocket(url),
    sleep: async () => undefined,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    env: {},
    loadTimeoutMs: 1000,
    connectTimeoutMs: 50
  };

  const throwing = new BrowserManager({
    ...base,
    spawnFn: () => {
      throw new Error("ENOENT");
    }
  });
  await assert.rejects(
    () => throwing.open("operator", "https://example.com/"),
    /could not start a browser session/
  );

  const fakeChild = (emit: (child: EventEmitter) => void) => {
    const child = new EventEmitter() as EventEmitter & BrowserChildProcess;
    const stderr = new EventEmitter();
    child.stderr = stderr as BrowserChildProcess["stderr"];
    child.kill = () => true;
    setTimeout(() => emit(child), 0);
    return child;
  };

  const erroring = new BrowserManager({
    ...base,
    spawnFn: () => fakeChild((child) => child.emit("error", new Error("spawn failed")))
  });
  await assert.rejects(
    () => erroring.open("operator", "https://example.com/"),
    /could not start a browser session/
  );

  const exiting = new BrowserManager({
    ...base,
    spawnFn: () => fakeChild((child) => child.emit("exit", 1))
  });
  await assert.rejects(
    () => exiting.open("operator", "https://example.com/"),
    /could not start a browser session/
  );

  const silent = new BrowserManager({
    ...base,
    spawnFn: () => fakeChild(() => undefined)
  });
  await assert.rejects(
    () => silent.open("operator", "https://example.com/"),
    /could not start a browser session/
  );
});

test("browser tools layer: numeric refs, text cap, eval wrap", async () => {
  const calls: unknown[] = [];
  const stub = {
    configure: () => undefined,
    click: async (scope: string, ref: string) => {
      calls.push(["click", scope, ref]);
      return { clicked: true };
    },
    type: async (scope: string, ref: string, text: string, submit: boolean) => {
      calls.push(["type", scope, ref, text, submit]);
      return { typed: true };
    },
    evaluate: async (scope: string, expression: string) => {
      calls.push(["eval", scope, expression]);
      return 42;
    }
  };
  const registry = new ToolRegistry();
  registerBrowserTools(registry, stub as unknown as BrowserManager);
  const ctx: ToolContext = {
    workspaceDir: "/tmp",
    store: {} as ToolContext["store"],
    config: loadConfig({}),
    accountId: "acct-9"
  };
  await registry.call("browser_click", { ref: 3 }, ctx);
  assert.deepEqual(calls[0], ["click", "acct-9", "3"]);
  await assert.rejects(
    () => registry.call("browser_click", { ref: "x".repeat(33) }, ctx),
    /element ref/
  );
  await assert.rejects(
    () => registry.call("browser_type", { ref: "e1", text: "x".repeat(20001) }, ctx),
    /20000 characters or fewer/
  );
  const typed = (await registry.call(
    "browser_type",
    { ref: " e2 ", text: "hello", submit: true },
    ctx
  )) as { typed: boolean };
  assert.equal(typed.typed, true);
  assert.deepEqual(calls[1], ["type", "acct-9", "e2", "hello", true]);
  assert.deepEqual(await registry.call("browser_eval", { expression: "1+1" }, ctx), {
    result: 42
  });

  // Singleton status helpers report without tokens and close cleanly.
  assert.equal(getBrowserManager(), getBrowserManager());
  const status = browserStatus({});
  assert.equal(typeof status.configured, "boolean");
  assert.ok(Array.isArray(status.providers));
  await closeAllBrowserSessions();
});

/* --------------------------------- model --------------------------------- */

function provider(
  name: string,
  complete: (request: ModelRequest) => Promise<Completion>
): StreamingModelProvider {
  return {
    name,
    complete,
    completeStreaming: async (request, onDelta) => {
      const completion = await complete(request);
      if (completion.content) onDelta(completion.content);
      return completion;
    }
  };
}

const request = (content = "hello"): ModelRequest => ({
  messages: [{ role: "user", content }],
  tools: []
});

test("model chain 413/400: fail over with no cooldown, entry stays usable", async () => {
  let aCalls = 0;
  const sleeps: number[] = [];
  const chain = new ModelChain(
    [
      {
        label: "a",
        provider: provider("a", async () => {
          aCalls += 1;
          if (aCalls === 1) throw new ModelHttpError(413, "request too large", null);
          if (aCalls === 2) throw new ModelHttpError(400, "bad tool schema", null);
          return { content: "from a", toolCalls: [] };
        })
      },
      {
        label: "b",
        provider: provider("b", async () => ({ content: "from b", toolCalls: [] }))
      }
    ],
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    }
  );
  assert.equal((await chain.complete(request())).content, "from b");
  let status = chain.status();
  assert.equal(status[0]?.failures, 1);
  assert.equal(status[0]?.cooldownRemainingMs, 0, "413 must not cool the entry down");
  // Round-robin may start at b; keep calling until a serves or 400s.
  const contents: string[] = [];
  for (let i = 0; i < 4; i += 1) contents.push((await chain.complete(request())).content);
  assert.ok(contents.includes("from a"), contents.join(","));
  status = chain.status();
  assert.equal(status[0]?.cooldownRemainingMs, 0, "400 must not cool the entry down either");
  assert.deepEqual(sleeps, [], "failover never waits");
});

test("model chain 429: Retry-After date and default minute cooldowns", async () => {
  const now = 1_700_000_000_000;
  const dated = new ModelChain(
    [
      {
        label: "a",
        provider: provider("a", async () => {
          throw new ModelHttpError(429, "slow down", new Date(now + 30_000).toUTCString());
        })
      },
      { label: "b", provider: provider("b", async () => ({ content: "b", toolCalls: [] })) }
    ],
    { now: () => now, sleep: async () => undefined }
  );
  assert.equal((await dated.complete(request())).content, "b");
  const datedCooldown = dated.status()[0]?.cooldownRemainingMs ?? 0;
  assert.ok(datedCooldown > 25_000 && datedCooldown <= 30_000, String(datedCooldown));

  const bare = new ModelChain(
    [
      {
        label: "a",
        provider: provider("a", async () => {
          throw new ModelHttpError(429, "slow down", null);
        })
      },
      { label: "b", provider: provider("b", async () => ({ content: "b", toolCalls: [] })) }
    ],
    { now: () => now, sleep: async () => undefined }
  );
  await bare.complete(request());
  assert.equal(bare.status()[0]?.cooldownRemainingMs, 60_000);
});

test("model attachments: kind, count, svg, size and text caps", () => {
  assert.throws(
    () => validateAttachments([{ id: "1", name: "x", mime: "x", kind: "video" as never }]),
    /kind must be image, text or file/
  );
  assert.throws(
    () =>
      validateAttachments(
        Array.from({ length: 17 }, (_, i) => ({
          id: String(i),
          name: "f" + i,
          mime: "text/plain",
          kind: "text" as const,
          text: "hi"
        }))
      ),
    /at most 16 attachments/
  );
  assert.throws(
    () =>
      validateAttachments([
        {
          id: "1",
          name: "x.svg",
          mime: "image/svg+xml",
          kind: "image",
          dataUrl: "data:image/svg+xml;base64,PHN2Zz4="
        }
      ]),
    /SVG/
  );
  assert.throws(
    () =>
      validateAttachments([
        {
          id: "1",
          name: "big.png",
          mime: "image/png",
          kind: "image",
          dataUrl: "data:image/png;base64," + "A".repeat(3_000_001)
        }
      ]),
    /too large/
  );
  const [text] = validateAttachments([
    {
      id: "1",
      name: "notes.txt",
      mime: "text/plain",
      kind: "text",
      text: "x".repeat(150_000)
    }
  ]);
  assert.equal(text?.text?.length, 128_000);

  const message: ChatMessage = {
    role: "user",
    content: "look",
    attachments: [
      { id: "1", name: "gone.png", mime: "image/png", kind: "image" },
      {
        id: "2",
        name: "a.txt",
        mime: "text/plain",
        kind: "text",
        text: "a".repeat(40_000)
      },
      {
        id: "3",
        name: "b.txt",
        mime: "text/plain",
        kind: "text",
        text: "b".repeat(140_000)
      }
    ]
  };
  const rendered = messageTextForModel(message);
  assert.match(rendered, /image data no longer stored/);
  assert.match(rendered, /truncated: showing 88000 of 140000/);
  assert.ok(rendered.length < 140_000, "inline total cap holds: " + rendered.length);
});

test("model cost meter: cached tokens never make fresh input negative", () => {
  const prices = { inputPerMillion: 1, outputPerMillion: 2, cachedPerMillion: 0.1 };
  assert.equal(
    costOf({ inputTokens: 100, outputTokens: 50, cachedTokens: 500 }, prices),
    (500 * 0.1 + 50 * 2) / 1_000_000
  );
  const meter = new CostMeter(prices);
  meter.add(undefined);
  meter.add({ inputTokens: 1000, outputTokens: 500 });
  const summary = meter.summary();
  assert.equal(summary.calls, 2);
  assert.equal(summary.inputTokens, 1000);
  assert.ok(summary.dollars > 0);
});

function openAiModel(fetchFn: typeof fetch): OpenAICompatibleModel {
  return new OpenAICompatibleModel({
    baseUrl: "https://api.example.com/v1",
    apiKey: "test-key",
    model: "test-model",
    maxTokens: 100,
    retries: 0,
    backoffMs: 1,
    fetchFn
  });
}

test("openai model: 413 surfaces once, wire shape for tool turns", async () => {
  let calls = 0;
  let wireBody: any;
  const model = openAiModel(async (_url, init) => {
    calls += 1;
    wireBody = JSON.parse(String(init?.body));
    return new Response("request too large", { status: 413 });
  });
  await assert.rejects(
    () =>
      model.complete({
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call-1", name: "exec", arguments: "{\"cmd\":\"ls\"}" }]
          },
          { role: "tool", content: "file.txt", toolCallId: "call-1" }
        ],
        tools: [
          {
            name: "exec",
            description: "run",
            parameters: { type: "object", properties: {} }
          }
        ]
      }),
    (error: unknown) => error instanceof ModelHttpError && error.status === 413
  );
  assert.equal(calls, 1, "413 is not retried at the provider layer");
  assert.equal(wireBody.messages[1].tool_calls[0].function.name, "exec");
  assert.equal(wireBody.messages[2].tool_call_id, "call-1");
  assert.equal(wireBody.tool_choice, "auto");
});

test("openai model: array content, tool calls, cached usage, non-JSON", async () => {
  const model = openAiModel(async () =>
    Response.json({
      model: "m-1",
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: [{ type: "text", text: "working" }, { type: "text", text: " on it" }],
            tool_calls: [
              { id: "c1", function: { name: "exec", arguments: "{}" } }
            ]
          }
        }
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 4 }
      }
    })
  );
  const completion = await model.complete({
    ...request(),
    tools: [{ name: "exec", description: "run", parameters: { type: "object" } }]
  });
  assert.equal(completion.content, "working on it");
  assert.equal(completion.toolCalls[0]?.name, "exec");
  assert.equal(completion.usage?.cachedTokens, 4);

  const garbage = openAiModel(async () => new Response("<html>nope</html>", { status: 200 }));
  await assert.rejects(() => garbage.complete(request()), /was not JSON/);

  // Oversized error body is capped while reading, not buffered whole.
  const hugeError = openAiModel(
    async () => new Response("x".repeat(200_000), { status: 429 })
  );
  await assert.rejects(
    () => hugeError.complete(request()),
    (error: unknown) => error instanceof ModelHttpError && error.status === 429
  );
});

test("openai streaming: stitching, keepalives, usage, truncated and caps", async () => {
  const frame = (payload: unknown) => "data: " + JSON.stringify(payload) + "\n\n";
  const sse = (body: string) =>
    new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

  const model = openAiModel(async () =>
    sse(
      ": keepalive\n\n" +
        "data: not-json\n\n" +
        frame({
          model: "m-1",
          choices: [
            {
              delta: {
                content: [{ type: "text", text: "hel" }],
                tool_calls: [
                  { index: 0, id: "c1", function: { name: "exec", arguments: "{\"a\"" } },
                  { id: "c2", function: { name: "read", arguments: "{" } }
                ]
              }
            }
          ]
        }) +
        frame({
          choices: [
            {
              delta: {
                content: "lo",
                tool_calls: [
                  // Provider repeats the full name; must not stitch exec+exec.
                  { index: 0, function: { name: "exec", arguments: ":1}" } },
                  { id: "c2", function: { arguments: "}" } }
                ]
              },
              finish_reason: "tool_calls"
            }
          ]
        }) +
        frame({
          choices: [],
          usage: { prompt_tokens: 7, completion_tokens: 3 }
        }) +
        "data: [DONE]\n\n"
    )
  );
  const deltas: string[] = [];
  const completion = await model.completeStreaming(
    {
      ...request(),
      tools: [
        { name: "exec", description: "run", parameters: { type: "object" } },
        { name: "read", description: "read", parameters: { type: "object" } }
      ]
    },
    (text) => deltas.push(text)
  );
  assert.equal(completion.content, "hello");
  assert.deepEqual(
    completion.toolCalls.map((call) => [call.name, call.arguments]),
    [
      ["exec", "{\"a\":1}"],
      ["read", "{}"]
    ]
  );
  assert.equal(completion.usage?.inputTokens, 7);
  assert.ok(deltas.length > 0);

  const truncated = openAiModel(async () =>
    sse(frame({ choices: [{ delta: { content: "partial" } }] }))
  );
  await assert.rejects(
    () => truncated.completeStreaming(request(), () => undefined),
    /without a terminal state/
  );

  const runawayArgs = openAiModel(async () =>
    sse(
      frame({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: "c1", function: { name: "exec", arguments: "x".repeat(1_100_000) } }
              ]
            },
            finish_reason: "tool_calls"
          }
        ]
      }) + "data: [DONE]\n\n"
    )
  );
  await assert.rejects(
    () => runawayArgs.completeStreaming(request(), () => undefined),
    /tool-call arguments exceeded 1M/
  );

  // No stream body: fall back to a plain completion parse.
  const noBody = openAiModel(
    async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: "plain" }, finish_reason: "stop" }]
          })
      }) as unknown as Response
  );
  assert.equal(
    (await noBody.completeStreaming(request(), () => undefined)).content,
    "plain"
  );
});
