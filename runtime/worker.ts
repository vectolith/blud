import type { RuntimeOptions, RuntimeTaskLease } from "./types";

const DEFAULT_LEASE_MS = 30_000;

/** Executes a single claimed task. Durable state and lease ownership are delegated to the store. */
export async function executeLease(
  options: RuntimeOptions,
  lease: RuntimeTaskLease,
): Promise<"completed" | "failed" | "lease-lost"> {
  const controller = new AbortController();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const heartbeat = await options.store.heartbeat(
    lease.task.id,
    lease.leaseToken,
    leaseMs,
  );
  if (!heartbeat) return "lease-lost";

  try {
    const output = await options.executor({
      task: lease.task,
      signal: controller.signal,
    });
    const committed = await options.store.complete(
      lease.task.id,
      lease.leaseToken,
      output,
    );
    return committed ? "completed" : "lease-lost";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = !(error instanceof Error && error.name === "AbortError");
    const committed = await options.store.fail(
      lease.task.id,
      lease.leaseToken,
      message,
      retryable,
    );
    return committed ? "failed" : "lease-lost";
  }
}

/** Claims and executes one task; returns false when no task is available. */
export async function runOnce(options: RuntimeOptions): Promise<boolean> {
  const lease = await options.store.claim(
    options.workerId,
    options.leaseMs ?? DEFAULT_LEASE_MS,
  );
  if (!lease) return false;
  await executeLease(options, lease);
  return true;
}
