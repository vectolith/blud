import type { RuntimeOptions } from "./types";
import { runOnce } from "./worker";

const DEFAULT_IDLE_MS = 1_000;
const DEFAULT_ERROR_BACKOFF_MS = 1_000;
const MAX_ERROR_BACKOFF_MS = 30_000;

function waitFor(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, delayMs);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Runs a sequential worker loop until shutdown is requested.
 * Shutdown stops new claims; any currently executing task is allowed to settle.
 * Transient store/claim errors are retried with capped exponential backoff.
 */
export async function runWorker(
  options: RuntimeOptions,
  shutdownSignal: AbortSignal,
  idleMs = DEFAULT_IDLE_MS,
): Promise<void> {
  let consecutiveErrors = 0;

  while (!shutdownSignal.aborted) {
    try {
      const worked = await runOnce(options);
      consecutiveErrors = 0;
      if (shutdownSignal.aborted) break;
      if (worked) continue;
      await waitFor(idleMs, shutdownSignal);
    } catch {
      if (shutdownSignal.aborted) break;
      consecutiveErrors += 1;
      const backoff = Math.min(
        DEFAULT_ERROR_BACKOFF_MS * 2 ** Math.min(consecutiveErrors - 1, 30),
        MAX_ERROR_BACKOFF_MS,
      );
      await waitFor(backoff, shutdownSignal);
    }
  }
}
