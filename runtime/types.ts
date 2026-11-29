export type RuntimeTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";
export interface RuntimeTask {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly status: RuntimeTaskStatus;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly attempts: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}
export interface RuntimeTaskLease {
  readonly task: RuntimeTask;
  readonly leaseToken: string;
  readonly expiresAt: Date;
}
export interface RuntimeTaskStore {
  enqueue(task: RuntimeTask): Promise<void>;
  claim(workerId: string, leaseMs: number): Promise<RuntimeTaskLease | null>;
  heartbeat(
    taskId: string,
    leaseToken: string,
    leaseMs: number
  ): Promise<boolean>;
  complete(
    taskId: string,
    leaseToken: string,
    output: unknown
  ): Promise<boolean>;
  fail(
    taskId: string,
    leaseToken: string,
    error: string,
    retryable: boolean,
    retryDelayMs?: number
  ): Promise<boolean>;
  cancel(taskId: string): Promise<boolean>;
}
export interface RuntimeExecutionContext {
  readonly task: RuntimeTask;
  readonly signal: AbortSignal;
}
export type RuntimeExecutor = (
  context: RuntimeExecutionContext
) => Promise<unknown>;
export interface RuntimeRetryPolicy {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
}
export interface RuntimeOptions {
  readonly store: RuntimeTaskStore;
  readonly executor: RuntimeExecutor;
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly retryPolicy?: RuntimeRetryPolicy;
}
