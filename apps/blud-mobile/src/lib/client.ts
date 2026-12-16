/**
 * The one client: @blud/sdk, plus the two things a phone needs around it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludClient, type BludClientOptions } from "@blud/sdk";
import type { ChannelId } from "@blud/transport";
import { fetch as expoFetch } from "expo/fetch";
import { Platform } from "react-native";

export interface RuntimeConfig {
  baseUrl: string;
}

/** The runtime's channel id for API clients; its own smoke test posts the same one. */
export const API_CHANNEL: ChannelId = "api";

type FetchLike = typeof fetch;

/**
 * @blud/sdk asks for its per-request timeout with AbortSignal.timeout(). Hermes
 * ships AbortController but not that static on every React Native version, and
 * a missing helper would throw before the first request left the device, so it
 * is defined here when it is absent.
 */
function ensureAbortSignalTimeout(): void {
  const constants = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
  if (typeof constants.timeout === "function") return;
  constants.timeout = (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("blud request timed out")), ms);
    return controller.signal;
  };
}

let activeStream: AbortController | null = null;

/**
 * The SDK takes a fetch, which is exactly the seam this app needs twice over:
 *
 * 1. React Native's global fetch has no readable response body, so replies()
 *    could not read the event stream through it. expo/fetch is Expo's WHATWG
 *    fetch and does, so it is what the client is handed.
 * 2. replies() carries the SDK's own timeout signal and takes no signal of
 *    ours, so the same wrapper keeps a controller it can abort. cancelStream()
 *    then stops the stream without a second client and without an SSE library.
 *
 * One stream at a time is the app's own rule, which is why one handle is enough.
 */
function isAuthEndpoint(input: RequestInfo | URL): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return /\/v1\/auth\/(login|register)$/.test(url.split("?")[0] ?? url);
}

function makeBridgingFetch(onUnauthorized?: () => void): FetchLike {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    activeStream = controller;
    const outer = init?.signal;
    if (outer) {
      if (outer.aborted) controller.abort();
      else outer.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const pending = expoFetch(input as string, { ...init, signal: controller.signal } as never) as unknown as Promise<Response>;
    if (!onUnauthorized) return pending;
    return pending.then((response) => {
      // A 401 outside the sign-in calls means the session is gone (expired or
      // revoked): drop it so the app returns to the sign-in screen.
      if (response.status === 401 && !isAuthEndpoint(input)) onUnauthorized();
      return response;
    });
  }) as FetchLike;
}

export function cancelStream(): void {
  if (!activeStream) return;
  activeStream.abort();
  activeStream = null;
}

/**
 * What this device will carry, before a client is built from a URL.
 *
 * https is always accepted, and a normal certificate chain is enough: the app
 * adds no pinning and no proxy, so the platform's own TLS rules apply.
 *
 * Plain http is refused on iOS unless the user turns on "Allow plain http" in
 * Settings. app.json carries NSAppTransportSecurity with NSAllowsLocalNetworking
 * only, never NSAllowsArbitraryLoads, so a LAN runtime over http keeps working
 * while cleartext to anything else does not.
 *
 * Returns the reason, or null when the URL may be used. Empty is "not
 * configured", which is not an error.
 */
export function baseUrlProblem(baseUrl: string, allowInsecureHttp: boolean): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return null;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  if (!scheme) return "Add the scheme: https://runtime.example:8080, or http://192.168.1.20:8080.";
  if (scheme === "https") return null;
  if (scheme !== "http") return "A runtime URL starts with https:// or http://, not " + scheme + "://.";
  if (Platform.OS !== "ios" || allowInsecureHttp) return null;
  return 'iOS blocks a plain http runtime. Use an https:// URL, or turn on "Allow plain http" for a local one.';
}

export interface CreateClientOptions {
  allowInsecureHttp?: boolean;
  /** The signed-in session token; sent as the Bearer for every /v1 call. */
  apiKey?: string;
  /** Called when the runtime answers 401 to a call that is not sign-in itself. */
  onUnauthorized?: () => void;
}

export function createClient(config: RuntimeConfig, options?: CreateClientOptions): BludClient {
  const problem = baseUrlProblem(config.baseUrl, options?.allowInsecureHttp ?? false);
  if (problem) throw new Error(problem);
  ensureAbortSignalTimeout();
  const optionsForSdk: BludClientOptions = {
    baseUrl: config.baseUrl,
    retries: 1,
    fetch: makeBridgingFetch(options?.onUnauthorized),
    ...(options?.apiKey ? { apiKey: options.apiKey } : {})
  };
  return new BludClient(optionsForSdk);
}

export interface HealthInfo {
  ok: boolean;
  model?: string;
  version?: string;
}

/** GET /healthz: what the runtime says it is running, including the model label. */
export async function fetchHealth(
  config: RuntimeConfig,
  options?: { allowInsecureHttp?: boolean }
): Promise<HealthInfo | null> {
  if (config.baseUrl.trim().length === 0) return null;
  if (baseUrlProblem(config.baseUrl, options?.allowInsecureHttp ?? false) !== null) return null;
  ensureAbortSignalTimeout();
  try {
    const response = await expoFetch(config.baseUrl.replace(/\/+$/, "") + "/healthz", {
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { ok?: unknown; model?: unknown; version?: unknown };
    const info: HealthInfo = { ok: body.ok === true };
    if (typeof body.model === "string") info.model = body.model;
    if (typeof body.version === "string") info.version = body.version;
    return info;
  } catch {
    return null;
  }
}
