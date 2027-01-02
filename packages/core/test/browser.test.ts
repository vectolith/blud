import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  assertSafeEvalExpression,
  BrowserManager,
  isBlockedBrowserRequestUrl,
  parseBrowserChain,
  validateScreenshotPng,
  type BrowserChildProcess,
  type BrowserConfig,
  type BrowserWebSocket,
  type BrowserWebSocketEvent
} from "@blud/core/browser.js";
import { loadConfig } from "@blud/core/config.js";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerBrowserTools } from "@blud/core/tools/browser.js";

/* Fake CDP endpoint: an injectable WebSocket that answers the handful
 * of CDP methods the manager sends, with canned page state. Element
 * refs: e1 link, e2 password field, e3 search input, e4 card field. */
interface SentCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** Real PNG bytes (gradient = content, solid = blank frame). */
function pngBytes(width: number, height: number, blank = false): Buffer {
  const crcTable: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable.push(c >>> 0);
  }
  const crc = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = (crcTable[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 4;
      raw[at] = blank ? 255 : (x * 255) / width;
      raw[at + 1] = blank ? 255 : (y * 255) / height;
      raw[at + 2] = blank ? 255 : 128;
      raw[at + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ]);
}
const REAL_PNG = pngBytes(64, 40);
const BLANK_PNG = pngBytes(64, 40, true);

class FakeSocket implements BrowserWebSocket {
  static instances: FakeSocket[] = [];
  static snapshotOverride: unknown;
  /** When set, Runtime.evaluate replies wait for this gate. */
  static evaluateGate: Promise<void> | null = null;
  /** Screenshot payload override (blank/non-PNG lane behavior). */
  static screenshotData: Buffer | null = null;
  readonly sent: SentCommand[] = [];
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
    const command = JSON.parse(data) as SentCommand;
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
        reply({ frameId: "frame-1" });
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({
              method: "Page.loadEventFired",
              params: {},
              sessionId: "session-1"
            })
          })
        );
        break;
      case "Page.captureScreenshot":
        reply({ data: (FakeSocket.screenshotData ?? REAL_PNG).toString("base64") });
        break;
      case "Runtime.evaluate": {
        const respond = () =>
          reply({
            result: { type: "object", value: this.evaluate(String(command.params.expression)) }
          });
        if (FakeSocket.evaluateGate) void FakeSocket.evaluateGate.then(respond);
        else respond();
        break;
      }
      default:
        reply({});
    }
  }

  private evaluate(expression: string): unknown {
    if (expression.includes("__bludSnapshot")) {
      return (
        FakeSocket.snapshotOverride ?? {
          url: "https://example.com/",
          title: "Example",
          text: "Example Domain Search Sign in",
          elements: [
            { ref: "e1", tag: "a", label: "More information", href: "https://example.com/more" },
            { ref: "e2", tag: "input", type: "password", label: "Password", password: true },
            { ref: "e3", tag: "input", type: "search", label: "Search", placeholder: "Search" },
            { ref: "e4", tag: "input", type: "text", label: "Card number" }
          ]
        }
      );
    }
    if (expression.includes("__bludInspect")) {
      const ref = /"(e\d+)"/.exec(expression)?.[1] ?? "";
      if (ref === "e2") {
        return { found: true, tag: "input", type: "password", autocomplete: "current-password" };
      }
      if (ref === "e4") {
        return { found: true, tag: "input", type: "text", autocomplete: "cc-number" };
      }
      if (ref === "e1") return { found: true, tag: "a", type: "", autocomplete: "" };
      return { found: true, tag: "input", type: "search", autocomplete: "" };
    }
    if (expression.includes("__bludClick")) {
      return { found: true, tag: "a", label: "More information", href: "https://example.com/more" };
    }
    if (expression.includes("__bludType")) {
      return { found: true, ok: true, tag: "input", valueLength: 5 };
    }
    if (expression.includes("document.title")) return "Example";
    if (expression.includes("1 + 1")) return 2;
    return null;
  }

  methods(): string[] {
    return this.sent.map((command) => command.method);
  }
}

function fakeFactory(url: string): FakeSocket {
  return new FakeSocket(url);
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function manager(config: BrowserConfig, extra: object = {}): BrowserManager {
  FakeSocket.instances = [];
  FakeSocket.snapshotOverride = undefined;
  FakeSocket.evaluateGate = null;
  FakeSocket.screenshotData = null;
  return new BrowserManager({
    config,
    webSocketFactory: fakeFactory,
    sleep: async () => undefined,
    lookup: publicLookup,
    env: {},
    loadTimeoutMs: 1_000,
    ...extra
  });
}

const oneProvider: BrowserConfig = {
  chain: [
    {
      name: "lane-a",
      endpoint: "wss://lane-a.example/cdp",
      tokenEnv: "LANE_A_TOKEN",
      token: "secret-a",
      tokenParam: "token"
    }
  ]
};

function ctxWith(browser: BrowserConfig, workspaceDir: string, accountId?: string): ToolContext {
  const config = { ...loadConfig({}), browser } as unknown as ToolContext["config"];
  return {
    config,
    store: {} as ToolContext["store"],
    workspaceDir,
    ...(accountId ? { accountId } : {})
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("browser manager", () => {
  it("opens, snapshots with refs, clicks, types and evaluates", async () => {
    const mgr = manager(oneProvider);
    const opened = (await mgr.open("operator", "https://example.com/")) as {
      provider: string;
      snapshot: { title: string; elements: { ref: string; password?: boolean }[] };
    };
    assert.equal(opened.provider, "lane-a");
    assert.equal(opened.snapshot.title, "Example");
    assert.equal(opened.snapshot.elements[1]?.password, true);
    const socket = FakeSocket.instances[0] as FakeSocket;
    // Token rides the connect URL only.
    assert.ok(socket.url.includes("token=secret-a"));
    assert.ok(socket.methods().includes("Target.createTarget"));
    assert.ok(socket.methods().includes("Fetch.enable"));
    assert.ok(socket.methods().includes("Browser.setDownloadBehavior"));
    assert.ok(socket.methods().includes("Page.navigate"));
    // Flatten routing: page commands carry the attached sessionId.
    const navigate = socket.sent.find((command) => command.method === "Page.navigate");
    assert.equal(navigate?.sessionId, "session-1");

    const clicked = await mgr.click("operator", "e1");
    assert.equal(clicked.clicked, true);

    const typed = await mgr.type("operator", "e3", "hello", true);
    assert.equal(typed.typed, true);
    assert.equal(typed.submitted, true);
    const typeEval = socket.sent.find(
      (command) =>
        command.method === "Runtime.evaluate" &&
        String(command.params.expression).includes("__bludType")
    );
    assert.ok(String(typeEval?.params.expression).includes("hello"));
    assert.ok(socket.methods().includes("Input.dispatchKeyEvent"));

    assert.equal(await mgr.evaluate("operator", "document.title"), "Example");
    assert.equal(await mgr.evaluate("operator", "1 + 1"), 2);
    await mgr.closeAll();
  });

  it("caps snapshot text and elements server-side", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("operator", "https://example.com/");
    FakeSocket.snapshotOverride = {
      url: "https://example.com/",
      title: "Big",
      text: "x".repeat(15_000),
      elements: Array.from({ length: 200 }, (_unused, index) => ({
        ref: "e" + (index + 1),
        tag: "a",
        label: "link " + index
      }))
    };
    const snapshot = await mgr.snapshot("operator");
    assert.equal(snapshot.text.length, 12_000);
    assert.equal(snapshot.elements.length, 150);
    await mgr.closeAll();
  });

  it("fails over to the next provider and cools the failed one down", async () => {
    const mgr = manager({
      chain: [
        { name: "bad", endpoint: "wss://fail-provider.example/cdp", tokenEnv: "T1", token: "tok-1" },
        { name: "good", endpoint: "wss://good.example/cdp", tokenEnv: "T2", token: "tok-2" }
      ]
    });
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "good");
    const status = mgr.status();
    assert.equal(status.configured, true);
    assert.equal(status.providers[0]?.name, "bad");
    assert.equal(status.providers[0]?.failures, 1);
    assert.ok((status.providers[0]?.cooldownRemainingMs ?? 0) > 0);
    assert.equal(status.providers[1]?.uses, 1);
    assert.equal(status.providers[1]?.sessions, 1);
    // Tokens never leak into status.
    assert.ok(!JSON.stringify(status).includes("tok-1"));
    assert.ok(!JSON.stringify(status).includes("tok-2"));
    await mgr.closeAll();
  });

  it("uses a page-level endpoint directly without Target.createTarget", async () => {
    const mgr = manager({
      chain: [{ name: "page", endpoint: "wss://lane.example/devtools/page/ABC123", token: "" }]
    });
    await mgr.open("operator", "https://example.com/");
    const socket = FakeSocket.instances[0] as FakeSocket;
    assert.ok(!socket.methods().includes("Target.createTarget"));
    await mgr.closeAll();
  });

  it("refuses non-public navigation targets before connecting", async () => {
    const mgr = manager(oneProvider);
    for (const url of [
      "http://127.0.0.1/admin",
      "http://localhost:8080/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://printer.local/",
      "file:///etc/passwd"
    ]) {
      await assert.rejects(() => mgr.open("operator", url), /refusing|only http/);
    }
    assert.equal(FakeSocket.instances.length, 0);
  });

  it("intercepts page requests to private hosts, continues public ones", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("operator", "https://example.com/");
    const socket = FakeSocket.instances[0] as FakeSocket;
    const paused = (requestId: string, url: string) =>
      socket.emit("message", {
        data: JSON.stringify({
          method: "Fetch.requestPaused",
          params: { requestId, request: { url } },
          sessionId: "session-1"
        })
      });
    paused("r1", "http://169.254.169.254/latest/meta-data/");
    paused("r2", "https://cdn.example.com/app.js");
    paused("r3", "http://localhost:3000/api");
    await tick();
    const failed = socket.sent.filter((command) => command.method === "Fetch.failRequest");
    const continued = socket.sent.filter((command) => command.method === "Fetch.continueRequest");
    assert.deepEqual(
      failed.map((command) => command.params.requestId),
      ["r1", "r3"]
    );
    assert.deepEqual(
      continued.map((command) => command.params.requestId),
      ["r2"]
    );
    await mgr.closeAll();
  });

  it("refuses to type into password and card fields", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("operator", "https://example.com/");
    await assert.rejects(() => mgr.type("operator", "e2", "hunter2", false), /password field/);
    await assert.rejects(() => mgr.type("operator", "e4", "4242424242424242", false), /payment-card/);
    const socket = FakeSocket.instances[0] as FakeSocket;
    const typeEvals = socket.sent.filter(
      (command) =>
        command.method === "Runtime.evaluate" &&
        String(command.params.expression).includes("__bludType")
    );
    assert.equal(typeEvals.length, 0);
    await mgr.closeAll();
  });

  it("isolates sessions per account and enforces the global cap", async () => {
    const mgr = manager({ ...oneProvider, maxSessions: 2 });
    await mgr.open("acct-1", "https://example.com/");
    await mgr.open("acct-2", "https://example.com/");
    assert.equal(FakeSocket.instances.length, 2);
    assert.equal(mgr.status().sessions, 2);
    await assert.rejects(() => mgr.open("acct-3", "https://example.com/"), /too many browser sessions/);
    // Closing one account leaves the other untouched.
    assert.equal(await mgr.closeSession("acct-1"), true);
    assert.equal(mgr.status().sessions, 1);
    const snapshot = await mgr.snapshot("acct-2");
    assert.equal(snapshot.title, "Example");
    await mgr.closeAll();
  });

  it("serializes concurrent opens so the cap cannot be raced", async () => {
    const mgr = manager({ ...oneProvider, maxSessions: 1 });
    const results = await Promise.allSettled([
      mgr.open("acct-1", "https://example.com/"),
      mgr.open("acct-2", "https://example.com/")
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.equal(FakeSocket.instances.length, 1);
    await mgr.closeAll();
  });

  it("serializes same-account ops FIFO so parallel delegates cannot interleave", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("acct-1", "https://example.com/");
    const socket = FakeSocket.instances[0] as FakeSocket;
    const evaluateCount = () =>
      socket.sent.filter((command) => command.method === "Runtime.evaluate").length;
    const before = evaluateCount();
    let release!: () => void;
    FakeSocket.evaluateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Three delegate turns hit the same session at once.
    const click = mgr.click("acct-1", "e1");
    const snapshot = mgr.snapshot("acct-1");
    const evaluate = mgr.evaluate("acct-1", "document.title");
    await tick();
    // Only the first op has reached the page; the rest are queued.
    assert.equal(evaluateCount(), before + 1);
    assert.ok(
      String(socket.sent.at(-1)?.params.expression).includes("__bludClick"),
      "first queued op is the click"
    );
    FakeSocket.evaluateGate = null;
    release();
    const [clicked, snapped, title] = await Promise.all([click, snapshot, evaluate]);
    assert.equal(clicked.clicked, true);
    assert.equal(snapped.title, "Example");
    assert.equal(title, "Example");
    // Page-side order is call order: click, its post-action snapshot,
    // the queued snapshot, then the queued evaluate.
    const expressions = socket.sent
      .filter((command) => command.method === "Runtime.evaluate")
      .slice(before)
      .map((command) => String(command.params.expression));
    assert.ok(expressions[0]?.includes("__bludClick"));
    assert.ok(expressions[1]?.includes("__bludSnapshot"));
    assert.ok(expressions[2]?.includes("__bludSnapshot"));
    assert.ok(expressions[3]?.includes("document.title"));
    await mgr.closeAll();
  });

  it("runs different accounts in parallel, not behind each other's queue", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("acct-1", "https://example.com/");
    await mgr.open("acct-2", "https://example.com/");
    const [first, second] = FakeSocket.instances as [FakeSocket, FakeSocket];
    const counts = () =>
      [first, second].map(
        (socket) =>
          socket.sent.filter((command) => command.method === "Runtime.evaluate").length
      );
    const before = counts();
    let release!: () => void;
    FakeSocket.evaluateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = mgr.snapshot("acct-1");
    const b = mgr.snapshot("acct-2");
    await tick();
    // Both accounts' ops reached their own page despite the gate.
    assert.deepEqual(counts(), [(before[0] ?? 0) + 1, (before[1] ?? 0) + 1]);
    FakeSocket.evaluateGate = null;
    release();
    assert.equal((await a).title, "Example");
    assert.equal((await b).title, "Example");
    await mgr.closeAll();
  });

  it("a failed op does not wedge the queue; close queues behind in-flight ops", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("acct-1", "https://example.com/");
    const bad = mgr.evaluate("acct-1", "document.cookie");
    const good = mgr.snapshot("acct-1");
    await assert.rejects(bad, /browser_eval/);
    assert.equal((await good).title, "Example");

    let release!: () => void;
    FakeSocket.evaluateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = mgr.snapshot("acct-1");
    const closing = mgr.closeSession("acct-1");
    await tick();
    // Close waits for the in-flight snapshot instead of yanking the page.
    assert.equal(mgr.status().sessions, 1);
    FakeSocket.evaluateGate = null;
    release();
    assert.equal((await inFlight).title, "Example");
    assert.equal(await closing, true);
    assert.equal(mgr.status().sessions, 0);
    await assert.rejects(() => mgr.snapshot("acct-1"), /call browser_open/);
    await mgr.closeAll();
  });

  it("refuses new sessions above the memory soft limit", async () => {
    const mgr = manager(oneProvider, { rssMb: () => 999 });
    await assert.rejects(() => mgr.open("operator", "https://example.com/"), /low on memory/);
    assert.equal(FakeSocket.instances.length, 0);
  });

  it("auto-closes idle sessions via the idle timer and sweep", async () => {
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const mgr = manager(
      { ...oneProvider, idleMs: 60_000 },
      {
        setTimeoutFn: (callback: () => void) => {
          const id = nextTimer;
          nextTimer += 1;
          timers.set(id, callback);
          return id;
        },
        clearTimeoutFn: (handle: unknown) => timers.delete(handle as number)
      }
    );
    await mgr.open("operator", "https://example.com/");
    assert.equal(mgr.status().sessions, 1);
    assert.equal(timers.size, 1);
    const [fire] = [...timers.values()];
    fire?.();
    await tick();
    assert.equal(mgr.status().sessions, 0);

    // Sweep path with an injected clock.
    let now = 1_000_000;
    const mgr2 = manager({ ...oneProvider, idleMs: 1_000 }, { now: () => now });
    await mgr2.open("operator", "https://example.com/");
    now += 2_000;
    assert.equal(await mgr2.sweepIdle(), 1);
    assert.equal(mgr2.status().sessions, 0);
    await mgr2.closeAll();
  });

  it("reports not-configured plainly, with no env-var or provider jargon", async () => {
    const noJargon = (error: Error) => {
      assert.match(error.message, /browser isn't available on this server/);
      assert.doesNotMatch(
        error.message,
        /BLUD_|KERNEL|BROWSER_CHAIN|CHROMIUM|wss?:\/\/|token|env|provider|configured/i
      );
      return true;
    };
    const mgr = manager({ chain: [], chromiumPath: "" });
    assert.equal(mgr.status().configured, false);
    await assert.rejects(() => mgr.open("operator", "https://example.com/"), noJargon);
    // A lane whose token env var is unresolved is unconfigured, skipped.
    const mgr2 = manager({
      chain: [{ name: "lane", endpoint: "wss://lane.example/cdp", tokenEnv: "MISSING", token: "" }]
    });
    assert.equal(mgr2.status().providers[0]?.configured, false);
    await assert.rejects(() => mgr2.open("operator", "https://example.com/"), noJargon);
  });

  it("spawns local Chromium, parses the DevTools URL, gates --no-sandbox", async () => {
    const launches: { command: string; args: string[] }[] = [];
    const spawnFn = (command: string, args: string[]): BrowserChildProcess => {
      launches.push({ command, args });
      const stderrListeners: ((chunk: string) => void)[] = [];
      queueMicrotask(() => {
        for (const listener of stderrListeners) {
          listener("DevTools listening on ws://127.0.0.1:9222/devtools/browser/xyz\n");
        }
      });
      return {
        pid: 4242,
        stderr: {
          on: (_event, listener) => stderrListeners.push(listener as (chunk: string) => void)
        },
        kill: () => true,
        on: () => undefined
      };
    };
    const mgr = manager({ chromiumPath: "/usr/bin/chromium" }, { spawnFn });
    const opened = await mgr.open("operator", "https://example.com/");
    assert.equal(opened.provider, "local-chromium");
    assert.equal(launches[0]?.command, "/usr/bin/chromium");
    assert.ok(launches[0]?.args.includes("--headless=new"));
    assert.ok(launches[0]?.args.includes("--remote-debugging-port=0"));
    assert.ok(launches[0]?.args.some((arg) => arg.startsWith("--user-data-dir=")));
    assert.ok(!launches[0]?.args.includes("--no-sandbox"));
    await mgr.closeAll();

    const mgr2 = manager(
      { chromiumPath: "/usr/bin/chromium" },
      { spawnFn, env: { BLUD_CHROMIUM_NO_SANDBOX: "1" } }
    );
    await mgr2.open("operator", "https://example.com/");
    assert.ok(launches[1]?.args.includes("--no-sandbox"));
    await mgr2.closeAll();
  });
});

describe("browser guards and parsing", () => {
  it("blocks private request URLs, allows public and page-internal", () => {
    for (const url of [
      "http://10.0.0.5/",
      "https://192.168.1.1/",
      "http://[::ffff:127.0.0.1]/",
      "ws://localhost:9000/",
      "http://metadata/",
      "file:///etc/passwd",
      "chrome://settings"
    ]) {
      assert.equal(isBlockedBrowserRequestUrl(url), true, url);
    }
    for (const url of [
      "https://example.com/",
      "https://8.8.8.8/",
      "data:text/html,hi",
      "blob:https://example.com/123",
      "about:blank"
    ]) {
      assert.equal(isBlockedBrowserRequestUrl(url), false, url);
    }
  });

  it("guards browser_eval expressions", () => {
    for (const expression of [
      "document.cookie",
      "localStorage.getItem('x')",
      "sessionStorage.length",
      "indexedDB.open('x')",
      "fetch('/api')",
      "new XMLHttpRequest()",
      "new WebSocket('wss://x')",
      "eval('1')",
      "Function('return 1')()",
      "importScripts('x.js')",
      "x".repeat(8_001)
    ]) {
      assert.throws(() => assertSafeEvalExpression(expression), /browser_eval/);
    }
    assert.doesNotThrow(() => assertSafeEvalExpression("document.title"));
    assert.doesNotThrow(() => assertSafeEvalExpression("[...document.links].length"));
  });

  it("parses BLUD_BROWSER_CHAIN entries with token env indirection", () => {
    const chain = parseBrowserChain(
      "browserless|wss://production-sfo.browserless.io|BROWSERLESS_TOKEN," +
        "kernel|wss://kernel.example/cdp|KERNEL_TOKEN|apiKey," +
        "selfhosted|ws://192.168.1.10:9222|",
      { BROWSERLESS_TOKEN: "bl-token" }
    );
    assert.equal(chain.length, 3);
    assert.equal(chain[0]?.token, "bl-token");
    assert.equal(chain[0]?.tokenParam, "token");
    assert.equal(chain[1]?.token, "");
    assert.equal(chain[1]?.tokenParam, "apiKey");
    assert.equal(chain[2]?.tokenEnv, "");
    assert.throws(() => parseBrowserChain("broken-entry", {}), /BLUD_BROWSER_CHAIN/);
    assert.throws(
      () => parseBrowserChain("x|https://not-ws.example|T", {}),
      /must be ws\(s\)/
    );
  });
});

describe("browser tools", () => {
  it("registers the grouped toolset and writes screenshots to artifacts/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blud-browser-"));
    try {
      const mgr = manager(oneProvider);
      const registry = new ToolRegistry();
      registerBrowserTools(registry, mgr);
      assert.deepEqual(registry.names(), [
        "browser_click",
        "browser_close",
        "browser_eval",
        "browser_open",
        "browser_screenshot",
        "browser_snapshot",
        "browser_type"
      ]);
      for (const name of registry.names()) {
        assert.equal(registry.get(name)?.group, "browser");
        assert.ok(registry.get(name)?.keywords?.includes("browser"));
      }
      const ctx = ctxWith(oneProvider, dir);
      const opened = (await registry.call(
        "browser_open",
        { url: "example.com" },
        ctx
      )) as { provider: string };
      assert.equal(opened.provider, "lane-a");
      const shot = (await registry.call("browser_screenshot", {}, ctx)) as {
        path: string;
        bytes: number;
        downloadPath: string;
      };
      assert.ok(shot.path.startsWith("artifacts/browser-"));
      assert.ok(shot.path.endsWith(".png"));
      assert.equal(
        shot.downloadPath,
        "/v1/files/download?path=" + encodeURIComponent(shot.path)
      );
      const onDisk = await readFile(join(dir, shot.path));
      assert.ok(onDisk.equals(REAL_PNG));
      assert.equal(shot.bytes, onDisk.length);
      const closed = (await registry.call("browser_close", {}, ctx)) as { closed: boolean };
      assert.equal(closed.closed, true);
      const closedAgain = (await registry.call("browser_close", {}, ctx)) as { closed: boolean };
      assert.equal(closedAgain.closed, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("snapshot before open errors with guidance; per-account scope via ctx", async () => {
    const mgr = manager(oneProvider);
    const registry = new ToolRegistry();
    registerBrowserTools(registry, mgr);
    const alice = ctxWith(oneProvider, "/tmp", "alice");
    const bob = ctxWith(oneProvider, "/tmp", "bob");
    await assert.rejects(
      () => registry.call("browser_snapshot", {}, alice),
      /call browser_open/
    );
    await registry.call("browser_open", { url: "https://example.com/" }, alice);
    // Bob has no session of his own despite Alice's being open.
    await assert.rejects(() => registry.call("browser_snapshot", {}, bob), /call browser_open/);
    await mgr.closeAll();
  });
});

describe("browser preview (in-chat card)", () => {
  it("returns null without a session and real screenshot+url/title with one", async () => {
    const mgr = manager(oneProvider);
    assert.equal(await mgr.preview("operator"), null);
    await mgr.open("operator", "https://example.com/");
    const preview = await mgr.preview("operator");
    assert.ok(preview);
    assert.equal(preview.title, "Example");
    assert.ok(preview.url.includes("example.com"));
    assert.ok(preview.image?.startsWith("data:image/png;base64,"));
    assert.equal(await mgr.preview("someone-else"), null);
    // The validated frame is a real PNG, not just a data-URI prefix.
    const decoded = Buffer.from((preview.image as string).split(",")[1] as string, "base64");
    assert.equal(validateScreenshotPng(decoded).ok, true);
    // After close the last frame still serves the finished card.
    await mgr.closeSession("operator");
    const after = await mgr.preview("operator");
    assert.equal(after?.active, false);
    assert.equal(after?.title, "Example");
    assert.ok(after?.image);
    await mgr.closeAll();
    assert.equal(await mgr.preview("operator"), null);
  });

  it("streams live screencast frames: newest frame, seq, ack, no recapture", async () => {
    const mgr = manager(oneProvider);
    await mgr.open("operator", "https://example.com/");
    const first = await mgr.preview("operator");
    assert.ok(first?.image?.startsWith("data:image/png;base64,"));
    const socket = FakeSocket.instances[0] as FakeSocket;
    assert.ok(socket.methods().includes("Page.startScreencast"));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(64, 7)]).toString("base64");
    const emitFrame = (sessionId: number) => socket.emit("message", {
      data: JSON.stringify({
        method: "Page.screencastFrame",
        params: { data: jpeg, sessionId, metadata: {} },
        sessionId: "session-1"
      })
    });
    emitFrame(41);
    const live1 = await mgr.preview("operator");
    assert.equal(live1?.live, true);
    assert.ok(live1?.image?.startsWith("data:image/jpeg;base64,"));
    assert.equal(live1?.title, "Example");
    emitFrame(42);
    const live2 = await mgr.preview("operator");
    assert.ok((live2?.seq ?? 0) > (live1?.seq ?? 0));
    assert.ok(socket.methods().filter((m) => m === "Page.screencastFrameAck").length >= 2);
    // Live path must not pay for captureScreenshot per poll.
    const captures = socket.methods().filter((m) => m === "Page.captureScreenshot").length;
    await mgr.preview("operator");
    assert.equal(socket.methods().filter((m) => m === "Page.captureScreenshot").length, captures);
    await mgr.closeAll();
  });

  it("rejects blank captures and reports preview failure honestly", async () => {
    assert.equal(validateScreenshotPng(REAL_PNG).ok, true);
    assert.equal(validateScreenshotPng(BLANK_PNG).ok, false);
    assert.equal(validateScreenshotPng(Buffer.from("fake-png-bytes")).ok, false);
    const mgr = manager(oneProvider);
    await mgr.open("operator", "https://example.com/");
    FakeSocket.screenshotData = BLANK_PNG;
    const preview = await mgr.preview("operator");
    assert.ok(preview);
    assert.equal(preview.active, true);
    assert.equal(preview.image, null);
    assert.match(preview.error ?? "", /blank/);
    assert.equal(preview.title, "Example");
    await assert.rejects(() => mgr.screenshot("operator"), /blank screenshot/);
    // Validator branches: palette, grayscale, every PNG filter,
    // truncated/undecodable/implausible payloads.
    const variant = (colorType: number, filter: number, extra: Buffer[] = []): Buffer => {
      const channels = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : 4;
      const w = 32, h = 32, rowBytes = w * channels;
      const plain: Buffer[] = [];
      for (let y = 0; y < h; y += 1) {
        const row = Buffer.alloc(rowBytes);
        for (let x = 0; x < w; x += 1) {
          for (let c = 0; c < channels; c += 1) row[x * channels + c] = (x * 8 + y * 4 + c * 40) % 256;
        }
        plain.push(row);
      }
      const raw = Buffer.alloc((rowBytes + 1) * h);
      plain.forEach((row, y) => {
        raw[y * (rowBytes + 1)] = filter;
        for (let i = 0; i < rowBytes; i += 1) {
          const left = i >= channels ? (row[i - channels] as number) : 0;
          const up = y > 0 ? ((plain[y - 1] as Buffer)[i] as number) : 0;
          const upLeft = y > 0 && i >= channels ? ((plain[y - 1] as Buffer)[i - channels] as number) : 0;
          let predictor = 0;
          if (filter === 1) predictor = left;
          else if (filter === 2) predictor = up;
          else if (filter === 3) predictor = Math.floor((left + up) / 2);
          else if (filter === 4) {
            const pp = left + up - upLeft;
            const pa = Math.abs(pp - left), pb = Math.abs(pp - up), pc = Math.abs(pp - upLeft);
            predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          }
          raw[y * (rowBytes + 1) + 1 + i] = ((row[i] as number) - predictor) & 0xff;
        }
      });
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = colorType;
      const chunkOf = (type: string, body: Buffer): Buffer => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(body.length, 0); head.write(type, 4, "ascii");
        return Buffer.concat([head, body, Buffer.alloc(4)]);
      };
      return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunkOf("IHDR", ihdr), ...extra,
        chunkOf("IDAT", deflateSync(raw)), chunkOf("IEND", Buffer.alloc(0))
      ]);
    };
    const palette = Buffer.alloc(768);
    for (let i = 0; i < 256; i += 1) { palette[i * 3] = i; palette[i * 3 + 1] = 255 - i; palette[i * 3 + 2] = 90; }
    const plteHead = Buffer.alloc(8);
    plteHead.writeUInt32BE(palette.length, 0); plteHead.write("PLTE", 4, "ascii");
    const plte = Buffer.concat([plteHead, palette, Buffer.alloc(4)]);
    for (const filter of [0, 1, 2, 3, 4]) {
      assert.equal(validateScreenshotPng(variant(6, filter)).ok, true, "filter " + filter);
    }
    assert.equal(validateScreenshotPng(variant(0, 0)).ok, true);
    assert.equal(validateScreenshotPng(variant(2, 0)).ok, true);
    assert.equal(validateScreenshotPng(variant(3, 0, [plte])).ok, true);
    assert.equal(validateScreenshotPng(REAL_PNG.subarray(0, 40)).ok, false);
    assert.equal(validateScreenshotPng(pngBytes(8, 8)).ok, false);
    const corrupt = Buffer.from(REAL_PNG);
    corrupt[corrupt.length - 20] = 0xff;
    assert.equal(typeof validateScreenshotPng(corrupt).ok, "boolean");
    // A later good capture recovers the card.
    FakeSocket.screenshotData = null;
    const recovered = await mgr.preview("operator");
    assert.ok(recovered?.image);
    await mgr.closeAll();
  });

  it("browser_open persists the captured frame for history reload", async () => {
    const mgr = manager(oneProvider);
    const registry = new ToolRegistry();
    registerBrowserTools(registry, mgr);
    const rows = new Map<string, Record<string, unknown>>();
    const ctx = ctxWith(oneProvider, "/tmp", "alice");
    ctx.sessionId = "session-1";
    ctx.store = {
      put: async (_table: string, value: Record<string, unknown>) => {
        rows.set(String(value.id), value);
        return value;
      },
      list: async () => [...rows.values()],
      remove: async (_table: string, id: string) => rows.delete(id)
    } as unknown as ToolContext["store"];
    await registry.call("browser_open", { url: "https://example.com/" }, ctx);
    const frames = [...rows.values()];
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.sessionId, "session-1");
    assert.equal(frames[0]?.title, "Example");
    assert.ok(String(frames[0]?.image).startsWith("data:image/png;base64,"));
    await mgr.closeAll();
  });
});
