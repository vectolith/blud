import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export interface FetchOptions {
  timeoutMs: number;
  maxBytes: number;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  headers?: Record<string, string>;
  body?: string;
  /** Caller abort (turn deadline / disconnect), combined with the timeout. */
  signal?: AbortSignal;
  /**
   * TEST SEAM ONLY — resolver injection. Replaces DNS resolution; the
   * returned addresses are still validated against isBlockedAddress
   * exactly like real DNS answers, so a resolver returning a private
   * address for a public name is refused. The http_fetch tool never
   * sets this (model arguments cannot reach it).
   */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /**
   * TEST SEAM ONLY — allow non-public addresses, either for every host
   * (true) or only for the named hostnames/IPs (so a redirect from an
   * allowed test host to a private address is still refused). Exists
   * so integration tests can run against a local server; production
   * callers must never set it, and the http_fetch tool does not.
   */
  allowPrivate?: boolean | readonly string[];
}

export interface FetchResult {
  url: string;
  status: number;
  contentType: string | null;
  text: string;
  truncated: boolean;
  bytes: number;
}

function ipv4Octets(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : undefined;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  return (
    a === 0 || // "this host" / unspecified source range
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
    (a === 169 && b === 254) || // link-local, incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && c === 0) || // IETF special registry
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay (deprecated)
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast (224/4) and reserved (240/4, incl. broadcast)
  );
}

/** Expand an IPv6 literal to eight 16-bit groups, or undefined if malformed. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);

  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const lastColon = text.lastIndexOf(":");
  if (lastColon !== -1 && text.slice(lastColon + 1).includes(".")) {
    const octets = ipv4Octets(text.slice(lastColon + 1));
    if (!octets) return undefined;
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    text = text.slice(0, lastColon + 1) + hi.toString(16) + ":" + lo.toString(16);
  }

  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) return [];
    const groups = side.split(":").map((part) => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN));
    return groups.every((group) => Number.isInteger(group)) ? groups : undefined;
  };
  const head = parseSide(halves[0] as string);
  const tail = halves.length === 2 ? parseSide(halves[1] as string) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

function isBlockedIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const embeddedV4 = (hi: number, lo: number) => isBlockedIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);

  if (groups.every((group) => group === 0)) return true; // :: unspecified
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return embeddedV4(g6, g7);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true; // NAT64 local-use 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) return embeddedV4(g6, g7); // NAT64 well-known 64:ff9b::/96
  if (g0 === 0x2002) return embeddedV4(g1, g2); // 6to4 embeds the IPv4 in groups 1-2
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard-only
  if (g0 === 0x2001 && g1 < 0x0200) return true; // 2001::/23 special registry (Teredo, ORCHID, benchmarking, ...)
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * True when an IP literal is not a public unicast address: private,
 * loopback, link-local (incl. cloud metadata), CGNAT, documentation,
 * benchmarking, multicast, reserved, and IPv6 forms embedding any of
 * those. Unparseable input is treated as blocked (fail closed).
 */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = ipv4Octets(address);
    return octets ? isBlockedIpv4(octets) : true;
  }
  if (version === 6) {
    const groups = ipv6Groups(address);
    return groups ? isBlockedIpv6(groups) : true;
  }
  return true;
}

type ResolvedAddress = { address: string; family: number };
type LookupSeam = NonNullable<FetchOptions["lookup"]>;

function privateAllowed(hostname: string, allowPrivate: FetchOptions["allowPrivate"]): boolean {
  if (allowPrivate === true) return true;
  if (Array.isArray(allowPrivate)) {
    return allowPrivate.some((entry) => entry.toLowerCase().replace(/\.$/, "") === hostname);
  }
  return false;
}

/**
 * Resolve a hostname ONCE and validate EVERY returned address. The
 * validated list is what the connection is pinned to (see the custom
 * lookup in requestOnce), so there is no second resolution for a
 * DNS-rebinding attacker to race: the address that was checked is
 * the address that is dialled, on the first hop and every redirect.
 */
async function resolveValidated(
  hostname: string,
  options: { lookup?: LookupSeam; allowPrivate?: FetchOptions["allowPrivate"] }
): Promise<ResolvedAddress[]> {
  const allow = privateAllowed(hostname, options.allowPrivate);
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    if (!allow) throw new Error("refusing to fetch a non-public address: " + hostname);
    return [{ address: "127.0.0.1", family: 4 }];
  }
  if (isIP(hostname)) {
    if (!allow && isBlockedAddress(hostname)) {
      throw new Error("refusing to fetch a non-public address: " + hostname);
    }
    return [{ address: hostname, family: isIP(hostname) }];
  }
  const lookup =
    options.lookup ??
    ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new Error("could not resolve host: " + hostname);
  }
  if (
    addresses.length === 0 ||
    (!allow && addresses.some(({ address }) => isBlockedAddress(address)))
  ) {
    throw new Error("refusing to fetch a non-public address: " + hostname);
  }
  return addresses;
}

function hostnameOf(parsed: URL): string {
  return parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/**
 * Validate a model-supplied URL for fetching: http(s) only, no embedded
 * credentials, and every address the hostname resolves to must be
 * public. fetchLimited additionally pins the connection to the
 * validated addresses, closing the DNS-rebinding TOCTOU this check
 * alone would leave open.
 */
export async function assertPublicHttpUrl(
  parsed: URL,
  options: { lookup?: LookupSeam; allowPrivate?: FetchOptions["allowPrivate"] } = {}
): Promise<void> {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("only http and https urls are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("urls with embedded credentials are not allowed");
  }
  const hostname = hostnameOf(parsed);
  if (hostname.length === 0) throw new Error("url has no host");
  await resolveValidated(hostname, options);
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface HopRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
  addresses: ResolvedAddress[];
  signal: AbortSignal;
}

/**
 * One HTTP(S) request, dialled only to a pre-validated address.
 *
 * Pinning mechanics: the request is addressed by hostname (so Node
 * derives the Host header, TLS SNI and certificate identity check
 * from the original name, with certificate validation fully on), but
 * the `lookup` hook Node uses to turn that name into an address
 * serves ONLY the addresses resolveValidated already checked. Node
 * never performs its own resolution, so a rebinding swap between
 * check and connect has nowhere to land. Addresses are tried in
 * resolver order until one connects (Happy Eyeballs-style fallback,
 * but sequential and only across validated addresses).
 */
function requestOnce(hop: HopRequest): Promise<IncomingMessage> {
  const { url } = hop;
  const hostname = hostnameOf(url);
  const isHttps = url.protocol === "https:";
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;

  const headers: Record<string, string> = { ...hop.headers };
  const hasHeader = (name: string) =>
    Object.keys(headers).some((key) => key.toLowerCase() === name);
  // We decompress ourselves (below); advertise what we can decode,
  // like fetch() did, unless the caller set their own preference.
  if (!hasHeader("accept-encoding")) headers["accept-encoding"] = "gzip, deflate, br";
  if (hop.body !== undefined && !hasHeader("content-length") && !hasHeader("transfer-encoding")) {
    headers["content-length"] = String(Buffer.byteLength(hop.body, "utf8"));
  }

  // The address the current attempt is pinned to; tryNext advances it.
  let pinned: ResolvedAddress = hop.addresses[0] as ResolvedAddress;
  const pinnedLookup = (
    _host: string,
    lookupOptions: { all?: boolean; family?: number } | ((...args: never[]) => void),
    callback?: (err: Error | null, address?: string | ResolvedAddress[], family?: number) => void
  ) => {
    const cb = (typeof lookupOptions === "function" ? lookupOptions : callback) as (
      err: Error | null,
      address?: string | ResolvedAddress[],
      family?: number
    ) => void;
    const opts = typeof lookupOptions === "function" ? {} : lookupOptions;
    if (opts.all) cb(null, [pinned]);
    else cb(null, pinned.address, pinned.family);
  };

  return new Promise<IncomingMessage>((resolve, reject) => {
    let attempt = 0;
    const tryNext = (lastError?: Error) => {
      if (hop.signal.aborted) {
        reject(hop.signal.reason instanceof Error ? hop.signal.reason : new Error("fetch aborted"));
        return;
      }
      if (attempt >= hop.addresses.length) {
        reject(lastError ?? new Error("could not connect to host: " + hostname));
        return;
      }
      // One address per attempt: slice the pinned list so Node dials
      // exactly this validated address; on a pre-response failure the
      // next validated address gets its turn.
      pinned = hop.addresses[attempt] as ResolvedAddress;
      attempt += 1;
      const request = (isHttps ? httpsRequest : httpRequest)(
        // autoSelectFamily is a net.connect option the http types do
        // not surface; it must be off so Node dials the one pinned
        // address instead of racing its own resolution results.
        {

          protocol: url.protocol,
          hostname,
          port,
          path: url.pathname + url.search,
          method: hop.method,
          headers,
          signal: hop.signal,
          // Direct connection, always: an agent would let Node's
          // env-proxy support (NODE_USE_ENV_PROXY / *_PROXY) route the
          // request through a proxy that resolves the name itself,
          // silently defeating the pinning above.
          agent: false,
          // For an IP-literal host Node skips lookup entirely and
          // dials the literal, which resolveValidated already checked.
          lookup: pinnedLookup as never,
          autoSelectFamily: false,
          ...(isHttps && !isIP(hostname)
            ? { servername: hostname, rejectUnauthorized: true }
            : { rejectUnauthorized: true })
        } as unknown as HttpsRequestOptions,
        (response) => resolve(response)
      );
      request.on("error", (error: Error) => {
        if (hop.signal.aborted) {
          reject(hop.signal.reason instanceof Error ? hop.signal.reason : new Error("fetch aborted"));
          return;
        }
        // Aborts and TLS/certificate failures are final: retrying the
        // next address would only repeat them (and a cert failure on
        // one address must not be masked by another answering).
        const code = (error as NodeJS.ErrnoException).code ?? "";
        const retryable =
          !hop.signal.aborted &&
          ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE"].includes(code);
        if (retryable) tryNext(error);
        else reject(error);
      });
      if (hop.body !== undefined) request.write(hop.body);
      request.end();
    };
    tryNext();
  });
}

/** Read a response body with the byte cap; decompresses like fetch() did. */
async function readCapped(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<{ text: string; truncated: boolean; bytes: number }> {
  const encoding = String(response.headers["content-encoding"] ?? "").toLowerCase();
  let stream: NodeJS.ReadableStream = response;
  if (encoding === "gzip" || encoding === "x-gzip") stream = response.pipe(createGunzip());
  else if (encoding === "deflate") stream = response.pipe(createInflate());
  else if (encoding === "br") stream = response.pipe(createBrotliDecompress());

  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const room = maxBytes - bytes;
      if (room <= 0) {
        truncated = true;
        break;
      }
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(slice);
      bytes += slice.length;
      if (chunk.length > room) {
        truncated = true;
        break;
      }
    }
  } catch (error) {
    // An abort mid-body surfaces as "socket hang up"; report the
    // actual reason (timeout / caller abort) instead.
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("fetch aborted");
    }
    throw error;
  } finally {
    // Stop the download once we have what we came for (cap hit or
    // error); destroying the response also tears down the socket.
    response.destroy();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated, bytes };
}

/**
 * Fetch with a timeout and a hard byte cap so a huge response can't
 * blow up a turn. SSRF-guarded with DNS pinning: every hop resolves
 * once, validates every address, and dials only a validated address
 * (Host/SNI/cert identity still use the original hostname). Redirects
 * are followed manually (max 5) so every hop is re-validated and
 * re-pinned, and credential headers are dropped when a redirect
 * crosses origins.
 */
export async function fetchLimited(url: string, options: FetchOptions): Promise<FetchResult> {
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new Error("invalid url: " + url);
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("fetch timed out after " + options.timeoutMs + "ms")),
    options.timeoutMs
  );
  timer.unref?.();

  try {
    let method: string = options.method ?? "GET";
    let body = options.body;
    let headers: Record<string, string> = { ...(options.headers ?? {}) };

    for (let hop = 0; ; hop += 1) {
      if (current.protocol !== "http:" && current.protocol !== "https:") {
        throw new Error("only http and https urls are allowed");
      }
      if (current.username || current.password) {
        throw new Error("urls with embedded credentials are not allowed");
      }
      const hostname = hostnameOf(current);
      if (hostname.length === 0) throw new Error("url has no host");
      const addresses = await resolveValidated(hostname, options);

      const response = await requestOnce({
        url: current,
        method,
        headers,
        body: method === "GET" ? undefined : body,
        addresses,
        signal: controller.signal
      });

      const location = response.headers.location;
      if (REDIRECT_STATUSES.has(response.statusCode ?? 0) && location) {
        response.destroy();
        if (hop >= MAX_REDIRECTS) throw new Error("too many redirects (max " + MAX_REDIRECTS + ")");
        const next = new URL(location, current);
        if (next.origin !== current.origin) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !["authorization", "cookie", "proxy-authorization"].includes(name.toLowerCase())
            )
          );
        }
        if (response.statusCode === 303 || ((response.statusCode === 301 || response.statusCode === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          // The body is gone; its framing headers must go too, or the
          // next hop waits for bytes that will never arrive.
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !["content-length", "content-type", "transfer-encoding"].includes(name.toLowerCase())
            )
          );
        }
        current = next;
        continue;
      }

      const { text, truncated, bytes } = await readCapped(response, options.maxBytes, controller.signal);
      const contentType = response.headers["content-type"];
      return {
        url: current.toString(),
        status: response.statusCode ?? 0,
        contentType: Array.isArray(contentType) ? contentType.join(", ") : (contentType ?? null),
        text,
        truncated,
        bytes
      };
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}
