import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { isBlockedAddress } from "./http.js";

/**
 * Egress-filtering forward proxy for model-run child processes
 * (exec shell, workspace terminal/dev-server, run_code fallback).
 *
 * Children that may use the network get HTTP_PROXY/HTTPS_PROXY (and
 * the lowercase/all_proxy spellings, NO_PROXY emptied) pointing at
 * this in-process proxy on an ephemeral loopback port. The proxy
 * resolves every destination itself, refuses when ANY resolved
 * address is non-public (private, loopback, link-local incl. cloud
 * metadata, CGNAT, documentation, multicast, reserved — the same
 * isBlockedAddress table http_fetch uses), and dials only a
 * validated address, so a hostname cannot rebind between check and
 * connect. CONNECT (https, git, npm) and plain-HTTP absolute-form
 * requests are both handled; public hosts pass through untouched
 * (TLS is end-to-end inside CONNECT, never intercepted).
 *
 * RESIDUAL, by design: this filters cooperative tools only. A child
 * that opens raw sockets or resolves DNS itself (curl --noproxy,
 * python socket, a static binary) bypasses the proxy entirely —
 * only the bubblewrap network namespace (exec network off) or host
 * firewalling closes that. The proxy is defence-in-depth for the
 * network-enabled and unjailed cases, not a jail replacement.
 */

export interface EgressProxyOptions {
  /**
   * TEST SEAM ONLY — resolver injection. Returned addresses are
   * still validated exactly like real DNS answers.
   */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /**
   * TEST SEAM ONLY — allow non-public addresses (all hosts, or only
   * the named ones) so integration tests can use a local server.
   * Production callers must never set it.
   */
  allowPrivate?: boolean | readonly string[];
  /**
   * TEST SEAM ONLY — dial injection, so the connect-timeout path can
   * be exercised without a blackholed destination (real networks
   * refuse or intercept such connects long before the timeout).
   * The addresses passed to it are still the validated ones.
   */
  connect?: (options: { host: string; port: number; family: number }) => Socket;
}

export interface EgressProxy {
  /** http://127.0.0.1:<port> */
  url: string;
  port: number;
  /** Proxy environment for a child process (NO_PROXY emptied). */
  env(): Record<string, string>;
  close(): Promise<void>;
}

const MAX_CONNECTIONS = 256;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 300_000;

function privateAllowed(hostname: string, allowPrivate: EgressProxyOptions["allowPrivate"]): boolean {
  if (allowPrivate === true) return true;
  if (Array.isArray(allowPrivate)) {
    return allowPrivate.some((entry) => entry.toLowerCase().replace(/\.$/, "") === hostname);
  }
  return false;
}

/**
 * Resolve a destination hostname ONCE and validate EVERY address.
 * Returns the validated list; callers dial an address from it, never
 * the hostname, so there is no second resolution to rebind.
 */
async function resolveValidated(
  hostname: string,
  options: EgressProxyOptions
): Promise<{ address: string; family: number }[]> {
  const allow = privateAllowed(hostname, options.allowPrivate);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    if (!allow) throw new Error("blocked non-public destination: " + hostname);
    return [{ address: "127.0.0.1", family: 4 }];
  }
  if (isIP(hostname)) {
    if (!allow && isBlockedAddress(hostname)) {
      throw new Error("blocked non-public destination: " + hostname);
    }
    return [{ address: hostname, family: isIP(hostname) }];
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = options.lookup
      ? await options.lookup(hostname)
      : await dnsLookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("could not resolve destination: " + hostname);
  }
  if (
    addresses.length === 0 ||
    (!allow && addresses.some(({ address }) => isBlockedAddress(address)))
  ) {
    throw new Error("blocked non-public destination: " + hostname);
  }
  return addresses;
}

function normalizeHost(raw: string): string {
  return raw.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/** Parse a CONNECT authority (host:port, IPv6 bracketed). */
function parseAuthority(authority: string): { host: string; port: number } | undefined {
  let host: string;
  let portText: string;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1 || authority[close + 1] !== ":") return undefined;
    host = authority.slice(1, close);
    portText = authority.slice(close + 2);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon <= 0) return undefined;
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
  }
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: normalizeHost(host), port };
}

/** Dial the first validated address that connects. */
function dialValidated(
  addresses: { address: string; family: number }[],
  port: number,
  connect: NonNullable<EgressProxyOptions["connect"]> = netConnect
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = (): void => {
      const entry = addresses[index] as { address: string; family: number };
      const socket = connect({ host: entry.address, port, family: entry.family });
      const timer = setTimeout(() => {
        socket.destroy(new Error("connect timed out"));
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        index += 1;
        if (index < addresses.length) attempt();
        else reject(error);
      });
    };
    attempt();
  });
}

function proxyEnv(url: string): Record<string, string> {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    // Empty, never inherited: a NO_PROXY entry for a private host
    // would route exactly the destinations this proxy blocks around
    // it. (Children also never inherit the parent's proxy vars —
    // the env is an allowlist; these are the only proxy vars set.)
    NO_PROXY: "",
    no_proxy: "",
    // Node's fetch/https honor the proxy vars above only with this
    // set (Node >= 24); without it Node children bypass filtering
    // while curl/npm/git are filtered.
    NODE_USE_ENV_PROXY: "1"
  };
}

/** Start a filtering proxy on an ephemeral loopback port. */
export function createEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
  let connections = 0;
  const server = createServer();

  server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    // A client that vanishes mid-resolve/dial must never crash the
    // runtime hosting the proxy with an unhandled socket error.
    clientSocket.on("error", () => clientSocket.destroy());
    void (async () => {
      const authority = parseAuthority(req.url ?? "");
      if (!authority) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      let upstream: Socket;
      try {
        const addresses = await resolveValidated(authority.host, options);
        upstream = await dialValidated(addresses, authority.port, options.connect);
      } catch (error) {
        const blocked = error instanceof Error && error.message.startsWith("blocked");
        clientSocket.end(
          "HTTP/1.1 " + (blocked ? "403 Forbidden" : "502 Bad Gateway") +
            "\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n" +
            (error instanceof Error ? error.message : "egress proxy error") + "\n"
        );
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy());
      clientSocket.setTimeout(IDLE_TIMEOUT_MS, () => clientSocket.destroy());
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
      clientSocket.on("close", () => upstream.destroy());
    })();
  });

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    req.on("error", () => res.destroy());
    res.on("error", () => undefined);
    void (async () => {
      // Plain-HTTP proxying uses absolute-form request targets.
      // Origin-form means the client thinks we are the origin —
      // refuse rather than guess a destination.
      let target: URL;
      try {
        target = new URL(req.url ?? "");
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("egress proxy: absolute-form URL required\n");
        return;
      }
      if (target.protocol !== "http:") {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("egress proxy: only http absolute-form or CONNECT\n");
        return;
      }
      const host = normalizeHost(target.hostname);
      const port = target.port ? Number(target.port) : 80;
      let addresses: { address: string; family: number }[];
      try {
        addresses = await resolveValidated(host, options);
      } catch (error) {
        const blocked = error instanceof Error && error.message.startsWith("blocked");
        res.writeHead(blocked ? 403 : 502, { "content-type": "text/plain" });
        res.end((error instanceof Error ? error.message : "egress proxy error") + "\n");
        return;
      }
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = name.toLowerCase();
        if (lower.startsWith("proxy-") || lower === "connection") continue;
        headers[lower] = value;
      }
      headers.host = target.host;
      const pinned = addresses[0] as { address: string; family: number };
      const upstream = httpRequest(
        {
          host: pinned.address,
          family: pinned.family,
          port,
          method: req.method,
          path: target.pathname + target.search,
          headers,
          setHost: false,
          timeout: CONNECT_TIMEOUT_MS
        },
        (upstreamRes) => {
          const responseHeaders: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined) continue;
            const lower = name.toLowerCase();
            if (lower === "connection" || lower === "transfer-encoding") continue;
            responseHeaders[lower] = value;
          }
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("error", () => res.destroy());
        }
      );
      upstream.on("timeout", () => upstream.destroy(new Error("upstream timed out")));
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("egress proxy: upstream connection failed\n");
        } else {
          res.destroy();
        }
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
    })();
  });

  server.on("connection", (socket: Socket) => {
    connections += 1;
    if (connections > MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    socket.on("close", () => {
      connections -= 1;
    });
  });
  // Malformed requests / stray server errors must not crash the
  // runtime hosting the proxy.
  server.on("error", () => undefined);
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      // The proxy must never keep an otherwise-idle runtime alive.
      server.unref();
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const url = "http://127.0.0.1:" + port;
      resolve({
        url,
        port,
        env: () => proxyEnv(url),
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          })
      });
    });
  });
}

let sharedProxy: Promise<EgressProxy> | undefined;

/** Test seam: forget the cached shared proxy (mirrors resetJailProbeForTests). */
export function resetSharedEgressProxyForTests(): void {
  sharedProxy = undefined;
}

/**
 * Proxy env from the process-wide shared filtering proxy, started
 * lazily on first use. Rejects if the proxy cannot start — callers
 * must fail closed (refuse the child) rather than spawn it with
 * unfiltered egress. A failed start is not cached: the next call
 * retries. `createProxy` is a TEST SEAM ONLY (start-failure
 * injection); it is consulted only when no shared proxy exists yet.
 */
export async function egressProxyEnv(
  createProxy: () => Promise<EgressProxy> = createEgressProxy
): Promise<Record<string, string>> {
  sharedProxy ??= createProxy().catch((error: unknown) => {
    sharedProxy = undefined;
    throw error;
  });
  return (await sharedProxy).env();
}
