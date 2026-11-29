import type { RuntimeOptions, RuntimeTaskLease } from "./types";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_RETRY_INITIAL_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 60_000;

function retryDelay(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number
): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  return Math.min(initialDelayMs * 2 ** exponent, maxDelayMs);
}
// Short polling interval also propagates database cancellation to the executor.
const HEARTBEAT_INTERVAL_MS = 2_000;

/** Executes a single claimed task, renewing its lease until execution settles. */
export async function executeLease(
  options: RuntimeOptions,
  lease: RuntimeTaskLease
): Promise<"completed" | "failed" | "lease-lost"> {
  const controller = new AbortController();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (
    !(await options.store.heartbeat(lease.task.id, lease.leaseToken, leaseMs))
  ) {
    return "lease-lost";
  }

  let heartbeatFailure = false;
  let stopping = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatInFlight: Promise<void> | undefined;

  const renewLease = async (): Promise<void> => {
    if (stopping || controller.signal.aborted) return;
    heartbeatInFlight = (async () => {
      try {
        const renewed = await options.store.heartbeat(
          lease.task.id,
          lease.leaseToken,
          leaseMs
        );
        if (!renewed) {
          heartbeatFailure = true;
          controller.abort(new Error("Runtime task lease lost or cancelled"));
        }
      } catch (error) {
        heartbeatFailure = true;
        controller.abort(error);
      }
    })();
    await heartbeatInFlight;
    heartbeatInFlight = undefined;
    if (!stopping && !controller.signal.aborted) {
      heartbeatTimer = setTimeout(
        () => void renewLease(),
        HEARTBEAT_INTERVAL_MS
      );
    }
  };

  const stopRenewals = async (): Promise<void> => {
    stopping = true;
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = undefined;
    // Wait for an already-started renewal before committing or releasing the lease.
    if (heartbeatInFlight) await heartbeatInFlight;
  };

  heartbeatTimer = setTimeout(() => void renewLease(), HEARTBEAT_INTERVAL_MS);
  let output: unknown;
  let executionError: unknown;
  try {
    output = await options.executor({
      task: lease.task,
      signal: controller.signal,
    });
  } catch (error) {
    executionError = error;
  } finally {
    await stopRenewals();
  }

  if (heartbeatFailure || controller.signal.aborted) return "lease-lost";
  if (executionError === undefined) {
    const committed = await options.store.complete(
      lease.task.id,
      lease.leaseToken,
      output
    );
    return committed ? "completed" : "lease-lost";
  }

  const message =
    executionError instanceof Error
      ? executionError.message
      : String(executionError);
  const retryable = !(
    executionError instanceof Error && executionError.name === "AbortError"
  );
  const policy = options.retryPolicy ?? {
    initialDelayMs: DEFAULT_RETRY_INITIAL_MS,
    maxDelayMs: DEFAULT_RETRY_MAX_MS,
  };
  const delayMs = retryDelay(
    lease.task.attempts,
    policy.initialDelayMs,
    policy.maxDelayMs
  );
  const committed = await options.store.fail(
    lease.task.id,
    lease.leaseToken,
    message,
    retryable,
    delayMs
  );
  return committed ? "failed" : "lease-lost";
}

/** Claims and executes one task; returns false when no task is available. */
export async function runOnce(options: RuntimeOptions): Promise<boolean> {
  const lease = await options.store.claim(
    options.workerId,
    options.leaseMs ?? DEFAULT_LEASE_MS
  );
  if (!lease) return false;
  await executeLease(options, lease);
  return true;
}
