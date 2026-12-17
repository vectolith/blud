import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface FetchOptions {
  timeoutMs: number;
  maxBytes: number;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  headers?: Record<string, string>;
  body?: string;
  /** Caller abort (turn deadline / disconnect), combined with the timeout. */
  signal?: AbortSignal;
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

/**
 * Validate a model-supplied URL for fetching: http(s) only, no embedded
 * credentials, and every address the hostname resolves to must be public.
 *
 * Residual risk: fetch() resolves the name again when connecting, so a
 * DNS-rebinding attacker with a very short TTL could still swap in a
 * private address between this check and the connect (TOCTOU). Closing
 * that needs connecting to the validated IP directly with Host/SNI
 * pinning, which the global fetch does not expose.
 */
export async function assertPublicHttpUrl(parsed: URL): Promise<void> {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("only http and https urls are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("urls with embedded credentials are not allowed");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (hostname.length === 0) throw new Error("url has no host");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("refusing to fetch a non-public address: " + hostname);
  }
  if (isIP(hostname)) {
    if (isBlockedAddress(hostname)) {
      throw new Error("refusing to fetch a non-public address: " + hostname);
    }
    return;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("could not resolve host: " + hostname);
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new Error("refusing to fetch a non-public address: " + hostname);
  }
}

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch with a timeout and a hard byte cap so a huge response can't blow up
 * a turn. SSRF-guarded: see assertPublicHttpUrl. Redirects are followed
 * manually (max 5) so every hop is re-validated, and credential headers
 * are dropped when a redirect crosses origins.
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
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();

  try {
    let method: string = options.method ?? "GET";
    let body = options.body;
    let headers: Record<string, string> = { ...(options.headers ?? {}) };

    for (let hop = 0; ; hop += 1) {
      await assertPublicHttpUrl(current);
      const response = await fetch(current, {
        method,
        headers,
        body: method === "GET" ? undefined : body,
        signal: controller.signal,
        redirect: "manual"
      });

      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location) {
        await response.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) throw new Error("too many redirects (max " + MAX_REDIRECTS + ")");
        const next = new URL(location, current);
        if (next.origin !== current.origin) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => !["authorization", "cookie", "proxy-authorization"].includes(name.toLowerCase())
            )
          );
        }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        current = next;
        continue;
      }

      const reader = response.body?.getReader();
      let bytes = 0;
      let truncated = false;
      const chunks: Uint8Array[] = [];

      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const room = options.maxBytes - bytes;
          if (room <= 0) {
            truncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          const slice = value.length > room ? value.subarray(0, room) : value;
          chunks.push(slice);
          bytes += slice.length;
          if (value.length > room) {
            truncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      }

      const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
      return {
        url: current.toString(),
        status: response.status,
        contentType: response.headers.get("content-type"),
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
