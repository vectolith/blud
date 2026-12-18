/**
 * Runtime polyfills, installed at the app entry before any screen runs.
 *
 * AbortSignal.timeout: Hermes ships AbortController but not that static
 * on every React Native version, and AuthScreen/@blud/sdk ask for it
 * directly — a missing helper would throw before the first request.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
export function ensureAbortSignalTimeout(): void {
  const constants = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
  if (typeof constants.timeout === "function") return;
  constants.timeout = (ms: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const error = new Error("blud request timed out");
      error.name = "TimeoutError";
      controller.abort(error);
    }, ms);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return controller.signal;
  };
}

ensureAbortSignalTimeout();
