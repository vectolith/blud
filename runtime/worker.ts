import type { RuntimeOptions, RuntimeTaskLease } from "./types";

const DEFAULT_LEASE_MS = 30_000;
// Short polling interval also propagates database cancellation to the executor.
const HEARTBEAT_INTERVAL_MS = 2_000;

/** Executes a single claimed task, renewing its lease until execution settles. */
export async function executeLease(
  options: RuntimeOptions,
  lease: RuntimeTaskLease,
): Promise<"completed" | "failed" | "lease-lost"> {
  const controller = new AbortController();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!(await options.store.heartbeat(lease.task.id, lease.leaseToken, leaseMs))) {
    return "lease-lost";
  }

  let heartbeatFailure = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  const renewLease = async () => {
    if (controller.signal.aborted) return;
    try {
      const renewed = await options.store.heartbeat(lease.task.id, lease.leaseToken, leaseMs);
      if (!renewed) {
        heartbeatFailure = true;
        controller.abort(new Error("Runtime task lease lost or cancelled"));
        return;
      }
    } catch (error) {
      heartbeatFailure = true;
      controller.abort(error);
      return;
    }
    heartbeatTimer = setTimeout(() => void renewLease(), HEARTBEAT_INTERVAL_MS);
  };

  heartbeatTimer = setTimeout(() => void renewLease(), HEARTBEAT_INTERVAL_MS);
  try {
    const output = await options.executor({ task: lease.task, signal: controller.signal });
    if (heartbeatFailure) return "lease-lost";
    const committed = await options.store.complete(lease.task.id, lease.leaseToken, output);
    return committed ? "completed" : "lease-lost";
  } catch (error) {
    if (heartbeatFailure) return "lease-lost";
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof Error && error.name === "AbortError");
    const committed = await options.store.fail(lease.task.id, lease.leaseToken, message, retryable);
    return committed ? "failed" : "lease-lost";
  } finally {
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
  }
}

/** Claims and executes one task; returns false when no task is available. */
export async function runOnce(options: RuntimeOptions): Promise<boolean> {
  const lease = await options.store.claim(options.workerId, options.leaseMs ?? DEFAULT_LEASE_MS);
  if (!lease) return false;
  await executeLease(options, lease);
  return true;
}
