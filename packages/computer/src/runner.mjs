// Sandbox child: reads one JSON payload on stdin, runs the model-written
// code in a vm context whose only host capabilities are the named skill
// functions (proxied back to the parent over stdout), and answers every
// call over the same pipe.
//
// Isolation layers, outermost first:
//  1. The parent spawns this process with Node's permission model
//     (--permission): filesystem, child processes, workers, addons and
//     network access are denied by the runtime itself.
//  2. The code runs in a vm context with string/wasm code generation
//     disabled and no dynamic-import callback, so eval, the Function
//     constructor and import() are unavailable inside the context.
//  3. Dangerous host globals (process, fetch, WebSocket, ...) are deleted
//     before the code runs, so even a constructor-chain escape back to the
//     host realm finds no process object or network client there.
//
// Known residual: vm is not a security boundary. Code that deliberately
// escapes via a host function's constructor can reach host intrinsics and
// dynamic import; the permission model still denies it files, network,
// child processes and workers, and the environment is empty, but it could
// e.g. import node:process and kill processes as the same uid, or read
// node:os trivia. Treat run_code as capability-limited, not jail-grade:
// untrusted multi-tenant code belongs in a container/VM per tenant.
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
const hostStructuredClone = structuredClone;
const hostCrypto = globalThis.crypto;
const hostAbortController = AbortController;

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
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(new Error(msg.error || "function failed"));
});

const call = (name, args) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  writeLine({ t: "call", id, name, args });
});

const logs = [];
const capture = (...args) => {
  logs.push(args.map((a) => {
    if (typeof a === "string") return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(" "));
};
const consoleShim = { log: capture, error: capture, warn: capture, info: capture, debug: capture };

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
  const names = payload.names || [];
  const sandbox = {
    console: consoleShim,
    setTimeout: hostSetTimeout,
    clearTimeout: hostClearTimeout,
    setInterval: hostSetInterval,
    clearInterval: hostClearInterval,
    queueMicrotask: hostQueueMicrotask,
    Buffer: hostBuffer,
    URL: hostUrl,
    TextEncoder: hostTextEncoder,
    TextDecoder: hostTextDecoder,
    atob: hostAtob,
    btoa: hostBtoa,
    structuredClone: hostStructuredClone,
    crypto: hostCrypto,
    AbortController: hostAbortController
  };
  for (const name of names) {
    sandbox[name] = (...args) => call(name, args);
  }
  // No importModuleDynamically: import() inside the context throws.
  const context = createContext(sandbox, {
    name: "blud-run-code",
    codeGeneration: { strings: false, wasm: false }
  });
  const body = '"use strict";\n(async () => {\n' + payload.code + '\n})()';
  try {
    const script = new Script(body, { filename: "run_code.js" });
    const value = await script.runInContext(context);
    writeLine({ t: "done", ok: true, value, logs });
  } catch (error) {
    writeLine({ t: "done", ok: false, error: (error && error.message) || String(error), logs });
  }
  exitProcess(0);
}
