// Sandbox child: reads one JSON payload on stdin, runs the model-written
// code in a vm context whose only host capabilities are the named skill
// functions (proxied back to the parent over stdout), and answers every
// call over the same pipe.
//
// Isolation layers, outermost first:
//  1. The parent spawns this process jailed (bubblewrap, no network
//     namespace) where available, and refuses to run it unjailed in
//     production/multi-account mode (see jail.ts). In the explicit
//     dev/test unjailed fallback there is no network namespace to
//     withhold, so network access is possible there.
//  2. Node's permission model (--permission): filesystem, child
//     processes, workers and addons are denied by the runtime itself.
//     It does NOT deny network access — only the jail does that.
//  3. The code runs in a vm context with string/wasm code generation
//     disabled and no dynamic-import callback, so eval, the Function
//     constructor and import() are unavailable inside the context.
//  4. NO host-realm object is injected into the context. Every global
//     the code sees (console, timers, Buffer/URL/TextEncoder facades,
//     the named skill functions, ...) is defined by a bootstrap script
//     evaluated INSIDE the context realm, closing over a host bridge
//     that is deleted from the global before user code runs. Closures
//     are not reachable from user code, and every injected function's
//     .constructor is the context realm's Function (code generation
//     disabled), so the classic `fn.constructor("return process")()`
//     escape has no host Function to reach. Values crossing in either
//     direction are primitives or JSON text re-parsed in the receiving
//     realm (skill-function replies become context-realm objects;
//     errors become context-realm Errors).
//  5. Dangerous host globals (process, fetch, WebSocket, ...) are
//     deleted from this runner's own realm before the code runs, so
//     even a hypothetical escape finds no process object there.
//
// Known residual: vm is not a formal security boundary. Treat run_code
// as capability-limited inside the jail; untrusted multi-tenant code
// still belongs in a container/VM per tenant.
import { createInterface } from "node:readline";
import { createContext, Script } from "node:vm";

// Capture what the runner itself needs before deleting host globals.
const stdin = process.stdin;
const stdout = process.stdout;
const writeLine = (obj) => stdout.write(JSON.stringify(obj) + "\n");
const exitProcess = process.exit.bind(process);
const hostSetTimeout = setTimeout;
const hostClearTimeout = clearTimeout;
const hostSetInterval = setInterval;
const hostClearInterval = clearInterval;
const hostQueueMicrotask = queueMicrotask;
const hostBuffer = Buffer;
const hostUrl = URL;
const hostTextEncoder = TextEncoder;
const hostTextDecoder = TextDecoder;
const hostAtob = atob;
const hostBtoa = btoa;
const hostCrypto = globalThis.crypto;

for (const name of [
  "process",
  "fetch",
  "WebSocket",
  "EventSource",
  "XMLHttpRequest",
  "navigator",
  "BroadcastChannel"
]) {
  try {
    delete globalThis[name];
  } catch {
    // Non-configurable in some runtimes; the vm context below still keeps
    // the name out of the code's own global scope.
  }
}

const pending = new Map();
let nextId = 0;

const rl = createInterface({ input: stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.t !== "reply") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  // Only primitives cross here: the value is JSON text, re-parsed
  // inside the context realm by the bootstrap's call wrapper; errors
  // cross as a message string and become context-realm Errors there.
  if (msg.ok) entry.resolve(JSON.stringify(msg.value === undefined ? null : msg.value));
  else entry.reject(String(msg.error || "function failed"));
});

const call = (name, argsJson) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  let args;
  try { args = JSON.parse(argsJson); } catch { args = []; }
  writeLine({ t: "call", id, name, args });
});

const logs = [];
const capture = (line) => {
  if (logs.length < 200) logs.push(String(line).slice(0, 2000));
};

/**
 * Host bridge handed to the in-context bootstrap. Every member takes
 * and returns primitives (timers return a host handle that stays in
 * the bootstrap closure's map; user code only ever holds a numeric
 * id) — never a host object user code can touch.
 */
const bridge = {
  call,
  capture,
  setTimeout: (fn, ms) => {
    const timer = hostSetTimeout(() => fn(), ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => hostClearTimeout(timer),
  setInterval: (fn, ms) => {
    const timer = hostSetInterval(() => fn(), ms);
    timer.unref?.();
    return timer;
  },
  clearInterval: (timer) => hostClearInterval(timer),
  queueMicrotask: (fn) => hostQueueMicrotask(() => fn()),
  atob: (text) => hostAtob(String(text)),
  btoa: (text) => hostBtoa(String(text)),
  // Buffer facade support: bytes cross as base64 text.
  bufferFrom: (input, encoding) => {
    if (typeof input === "string") {
      return hostBuffer.from(input, typeof encoding === "string" ? encoding : "utf8").toString("base64");
    }
    if (Array.isArray(input)) return hostBuffer.from(input).toString("base64");
    return hostBuffer.from(String(input)).toString("base64");
  },
  bufferToString: (base64, encoding) =>
    hostBuffer.from(String(base64), "base64").toString(typeof encoding === "string" ? encoding : "utf8"),
  bufferByteLength: (text, encoding) =>
    hostBuffer.byteLength(String(text), typeof encoding === "string" ? encoding : "utf8"),
  // URL facade support: parsed fields cross as JSON text.
  parseUrl: (input, base) => {
    const url = base === undefined ? new hostUrl(String(input)) : new hostUrl(String(input), String(base));
    return JSON.stringify({
      href: url.href,
      protocol: url.protocol,
      host: url.host,
      hostname: url.hostname,
      port: url.port,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      origin: url.origin,
      username: url.username,
      password: url.password,
      params: [...url.searchParams.entries()]
    });
  },
  textEncode: (text) => hostBuffer.from(new hostTextEncoder().encode(String(text))).toString("base64"),
  textDecode: (base64) => new hostTextDecoder().decode(hostBuffer.from(String(base64), "base64")),
  randomUuid: () => hostCrypto.randomUUID(),
  randomBytes: (count) => {
    const bytes = new Uint8Array(Math.max(0, Math.min(65536, count | 0)));
    hostCrypto.getRandomValues(bytes);
    return hostBuffer.from(bytes).toString("base64");
  }
};

/**
 * Bootstrap evaluated INSIDE the context. It captures the bridge in
 * closures, deletes it from the global, and defines every global user
 * code may see as a context-realm value. Written as a plain string so
 * it is compiled by the context, not by this realm. Skill function
 * names cross as a JSON string (a primitive), never as an array.
 */
const BOOTSTRAP = `
"use strict";
(() => {
  const bridge = globalThis.__bludBridge;
  const names = JSON.parse(globalThis.__bludNames);
  delete globalThis.__bludBridge;
  delete globalThis.__bludNames;

  const b64ToBytes = (b64) => {
    const binary = bridge.atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  const bytesToB64 = (bytes) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return bridge.btoa(binary);
  };

  // Host bridge calls can throw host-realm errors; never let one
  // reach user code (its .constructor chain is the host Function).
  const guard = (fn) => { try { return fn(); } catch (e) { throw new Error(e && e.message ? String(e.message) : "sandbox bridge error"); } };

  const format = (args) => args.map((a) => {
    if (typeof a === "string") return a;
    try { const json = JSON.stringify(a); return json === undefined ? String(a) : json; }
    catch { return String(a); }
  }).join(" ");
  const capture = (...args) => bridge.capture(format(args));
  globalThis.console = { log: capture, error: capture, warn: capture, info: capture, debug: capture };

  const timers = new Map();
  let nextTimer = 1;
  const arm = (hostFn, clearFn, fn, ms, args, repeat) => {
    const id = nextTimer++;
    const handle = hostFn(() => { if (!repeat) timers.delete(id); fn(...args); }, Math.max(0, Number(ms) || 0));
    timers.set(id, { handle, clearFn });
    return id;
  };
  globalThis.setTimeout = (fn, ms, ...args) => arm(bridge.setTimeout, bridge.clearTimeout, fn, ms, args, false);
  globalThis.setInterval = (fn, ms, ...args) => arm(bridge.setInterval, bridge.clearInterval, fn, ms, args, true);
  const disarm = (id) => { const entry = timers.get(id); if (entry) { entry.clearFn(entry.handle); timers.delete(id); } };
  globalThis.clearTimeout = disarm;
  globalThis.clearInterval = disarm;
  globalThis.queueMicrotask = (fn) => bridge.queueMicrotask(fn);
  globalThis.atob = (text) => guard(() => bridge.atob(text));
  globalThis.btoa = (text) => guard(() => bridge.btoa(text));

  class BludBuffer extends Uint8Array {
    toString(encoding) { return guard(() => bridge.bufferToString(bytesToB64(this), encoding)); }
    static from(input, encoding) {
      if (input instanceof Uint8Array) return new BludBuffer(input);
      if (input instanceof ArrayBuffer) return new BludBuffer(new Uint8Array(input));
      return new BludBuffer(b64ToBytes(guard(() => bridge.bufferFrom(input, encoding))));
    }
    static alloc(size, fill) {
      const out = new BludBuffer(Math.max(0, size | 0));
      if (typeof fill === "number") out.fill(fill);
      else if (typeof fill === "string" && fill.length > 0) {
        const bytes = BludBuffer.from(fill);
        for (let i = 0; i < out.length; i += 1) out[i] = bytes[i % bytes.length];
      }
      return out;
    }
    static concat(list) {
      const total = list.reduce((sum, part) => sum + part.length, 0);
      const out = new BludBuffer(total);
      let offset = 0;
      for (const part of list) { out.set(part, offset); offset += part.length; }
      return out;
    }
    static isBuffer(value) { return value instanceof BludBuffer; }
    static byteLength(text, encoding) { return guard(() => bridge.bufferByteLength(text, encoding)); }
  }
  globalThis.Buffer = BludBuffer;

  class BludURL {
    constructor(input, base) {
      const parsed = JSON.parse(guard(() => bridge.parseUrl(input, base)));
      for (const key of ["href","protocol","host","hostname","port","pathname","search","hash","origin","username","password"]) {
        this[key] = parsed[key];
      }
      const params = parsed.params;
      this.searchParams = {
        get: (name) => { const hit = params.find((pair) => pair[0] === name); return hit ? hit[1] : null; },
        has: (name) => params.some((pair) => pair[0] === name),
        getAll: (name) => params.filter((pair) => pair[0] === name).map((pair) => pair[1]),
        toString: () => params.map((pair) => encodeURIComponent(pair[0]) + "=" + encodeURIComponent(pair[1])).join("&")
      };
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  globalThis.URL = BludURL;

  class BludTextEncoder {
    encode(text) { return b64ToBytes(guard(() => bridge.textEncode(text === undefined ? "" : text))); }
  }
  class BludTextDecoder {
    decode(bytes) {
      if (bytes === undefined) return "";
      const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
      return guard(() => bridge.textDecode(bytesToB64(view)));
    }
  }
  globalThis.TextEncoder = BludTextEncoder;
  globalThis.TextDecoder = BludTextDecoder;

  globalThis.structuredClone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  globalThis.crypto = {
    randomUUID: () => guard(() => bridge.randomUuid()),
    getRandomValues: (array) => {
      const bytes = b64ToBytes(guard(() => bridge.randomBytes(array.byteLength)));
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes);
      return array;
    }
  };

  class BludAbortSignal {
    constructor() { this.aborted = false; this.reason = undefined; this._listeners = []; }
    addEventListener(type, listener) { if (type === "abort") this._listeners.push(listener); }
    removeEventListener(type, listener) {
      this._listeners = this._listeners.filter((entry) => entry !== listener);
    }
    throwIfAborted() { if (this.aborted) throw this.reason; }
  }
  class BludAbortController {
    constructor() { this.signal = new BludAbortSignal(); }
    abort(reason) {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.reason = reason === undefined ? new Error("AbortError") : reason;
      for (const listener of this.signal._listeners) { try { listener(); } catch {} }
    }
  }
  globalThis.AbortController = BludAbortController;
  globalThis.AbortSignal = BludAbortSignal;

  for (const name of names) {
    globalThis[name] = (...args) => {
      let argsJson;
      try { argsJson = JSON.stringify(args); }
      catch { return Promise.reject(new Error("arguments to " + name + " are not JSON-serializable")); }
      // Wrap in a context-realm Promise: the bridge promise itself is
      // a host object whose .constructor chain reaches host Function.
      return new Promise((resolve, reject) => {
        bridge.call(name, argsJson).then(
          (json) => resolve(JSON.parse(json)),
          (message) => reject(new Error(String(message)))
        );
      });
    };
  }
})();
`;

let buffer = "";
let booted = false;
stdin.on("data", (chunk) => {
  if (booted) return;
  buffer += chunk.toString("utf8");
  const nl = buffer.indexOf("\n");
  if (nl === -1) return;
  booted = true;
  const payload = JSON.parse(buffer.slice(0, nl));
  void boot(payload);
});

async function boot(payload) {
  const names = Array.isArray(payload.names) ? payload.names.filter((n) => typeof n === "string") : [];
  const sandbox = Object.create(null);
  sandbox.__bludBridge = bridge;
  sandbox.__bludNames = JSON.stringify(names);
  // No importModuleDynamically: import() inside the context throws.
  const context = createContext(sandbox, {
    name: "blud-run-code",
    codeGeneration: { strings: false, wasm: false }
  });
  try {
    new Script(BOOTSTRAP, { filename: "run_code-bootstrap.js" }).runInContext(context);
  } catch (error) {
    writeLine({ t: "done", ok: false, error: "sandbox bootstrap failed: " + ((error && error.message) || String(error)), logs });
    exitProcess(0);
    return;
  }
  const body = '"use strict";\n(async () => {\n' + payload.code + '\n})()';
  try {
    const script = new Script(body, { filename: "run_code.js" });
    const value = await script.runInContext(context);
    let json;
    try {
      json = JSON.stringify(value === undefined ? null : value);
    } catch {
      throw new Error("run_code result is not JSON-serializable");
    }
    writeLine({ t: "done", ok: true, value: JSON.parse(json), logs });
  } catch (error) {
    writeLine({ t: "done", ok: false, error: (error && error.message) || String(error), logs });
  }
  exitProcess(0);
}
