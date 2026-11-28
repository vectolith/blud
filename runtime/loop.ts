import type { RuntimeOptions } from "./types";
import { runOnce } from "./worker";

const DEFAULT_IDLE_MS = 1_000;

/** Runs a sequential worker loop until shutdown is requested.
 * Shutdown stops new claims; any currently executing task is allowed to settle.
 */
export async function runWorker(
  options: RuntimeOptions,
  shutdownSignal: AbortSignal,
  idleMs = DEFAULT_IDLE_MS,
): Promise<void> {
  while (!shutdownSignal.aborted) {
    const worked = await runOnce(options);
    if (shutdownSignal.aborted) break;
    if (worked) continue;

    await new Promise<void>((resolve) => {
      if (shutdownSignal.aborted) return resolve();
      const timer = setTimeout(done, idleMs);
      function done() {
        clearTimeout(timer);
        shutdownSignal.removeEventListener("abort", done);
        resolve();
      }
      shutdownSignal.addEventListener("abort", done, { once: true });
    });
  }
}
