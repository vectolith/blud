/**
 * Background tasks: delegate or shell work that outlives the
 * starting turn, with persisted progress the model (or a later
 * turn) can poll, cancellation, and push/email delivery on
 * completion. Honest limit: tasks live in this process — a
 * restart/sleep-kill interrupts them (marked failed at boot,
 * never silently resumed or claimed done).
 */
import { execCommand } from "@blud/computer/exec.js";
import { operatorOnlyUnjailedRefusal } from "@blud/computer/jail.js";
import type { Config } from "@blud/core/config.js";
import { newId, nowIso } from "@blud/core/ids.js";
import type { Store } from "@blud/core/store.js";
import { ToolError, stringArg, type ToolContext, type ToolRegistry } from "@blud/core/tools.js";
import {
  DELEGATE_RESULT_CAP,
  MAX_DELEGATE_CONTEXT_CHARS,
  MAX_DELEGATE_TASK_CHARS,
  capText
} from "./delegate.js";
import { envLimit } from "./rate-limit.js";
import type { JobRecord } from "./server.js";

export interface BackgroundDelegateOutcome {
  result?: string;
  error?: string;
  sessionId?: string;
}

export interface BackgroundTaskDeps {
  tools: ToolRegistry;
  store: Store;
  env: Record<string, string | undefined>;
  exec: Config["exec"];
  log: (message: string) => void;
  workspaceDirFor: (accountId?: string) => string;
  assertCanDelegate: (ctx: ToolContext) => Promise<void>;
  runDelegate: (
    task: string,
    context: string | undefined,
    ctx: ToolContext,
    resultCap: number,
    options: {
      signal: AbortSignal;
      maxSteps: number;
      turnTimeoutMs: number;
      onEvent: (event: { type: string; name?: string }) => void;
    }
  ) => Promise<BackgroundDelegateOutcome>;
  deliverResult?: (job: JobRecord, resultText: string) => Promise<void>;
}

export function registerBackgroundTaskTool(deps: BackgroundTaskDeps): void {
  const { store, log } = deps;
  const BACKGROUND_TASKS = "background_tasks";
  interface BackgroundTask {
    id: string;
    accountId?: string;
    kind: "delegate" | "exec";
    title: string;
    status: "queued" | "running" | "done" | "failed" | "cancelled";
    createdAt: string;
    startedAt?: string;
    finishedAt?: string;
    progress: { toolCalls: number; lastActivity: string };
    result?: string;
    error?: string;
    sessionId?: string;
  }
  const backgroundControllers = new Map<string, AbortController>();
  const summarizeBackgroundTask = (task: BackgroundTask): Record<string, unknown> => ({
    id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
    progress: task.progress,
    ...(task.result ? { result: task.result } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.sessionId ? { sessionId: task.sessionId } : {})
  });
  // Boot honesty: a task left queued/running by a previous process
  // did not finish; say so instead of leaving it "running" forever.
  void (async () => {
    const stale = (await store.list<BackgroundTask>(BACKGROUND_TASKS)).filter(
      (task) => task.status === "queued" || task.status === "running"
    );
    for (const task of stale) {
      task.status = "failed";
      task.error = "interrupted by a server restart; start it again";
      task.finishedAt = nowIso();
      await store.put(BACKGROUND_TASKS, task);
    }
    if (stale.length > 0) log("background tasks: marked " + stale.length + " interrupted task(s) failed after restart");
  })().catch((error: unknown) => log("background task boot sweep failed: " + String(error)));

  deps.tools.register({
    name: "background_task",
    group: "agents",
    keywords: ["background", "long task", "run in background", "task status", "keep working", "async"],
    description:
      "Start long work that outlives this turn, or check on it. action=start with task (a child agent) or command (a shell command in the workspace); returns a task id immediately. action=status/list reports progress and the final result; action=cancel stops it. Completion is also delivered by push/email when configured. Tasks do not survive a server restart.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "status", "list", "cancel"] },
        task: { type: "string", description: "Self-contained subtask for a child agent (start)." },
        context: { type: "string", description: "Optional background for the child." },
        command: { type: "string", description: "Shell command to run in the workspace instead of a child agent (start)." },
        title: { type: "string", description: "Short label for the task." },
        id: { type: "string", description: "Task id (status/cancel)." }
      },
      required: ["action"]
    },
    async run(args, ctx) {
      await deps.assertCanDelegate(ctx);
      if (ctx.channel === "delegate") {
        throw new ToolError("background_task is not available inside a delegate child");
      }
      const action = stringArg(args, "action");
      const own = async (): Promise<BackgroundTask[]> =>
        (await store.list<BackgroundTask>(BACKGROUND_TASKS))
          .filter((task) => (task.accountId ?? undefined) === (ctx.accountId ?? undefined))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (action === "list") {
        const tasks = await own();
        return { tasks: tasks.slice(0, 20).map(summarizeBackgroundTask) };
      }
      if (action === "status" || action === "cancel") {
        const id = stringArg(args, "id");
        const task = (await own()).find((row) => row.id === id);
        if (!task) throw new ToolError("no such background task: " + id);
        if (action === "cancel" && (task.status === "queued" || task.status === "running")) {
          backgroundControllers.get(id)?.abort();
          task.status = "cancelled";
          task.finishedAt = nowIso();
          await store.put(BACKGROUND_TASKS, task);
        }
        return summarizeBackgroundTask(task);
      }
      if (action !== "start") throw new ToolError("action must be start, status, list or cancel");
      const command = typeof args.command === "string" ? args.command : "";
      const taskText = typeof args.task === "string" ? args.task : "";
      if ((command.trim() === "") === (taskText.trim() === "")) {
        throw new ToolError("give exactly one of task (child agent) or command (shell)");
      }
      if (command.length > 32768) throw new ToolError("command too long (max 32768 chars)");
      if (taskText.length > MAX_DELEGATE_TASK_CHARS) {
        throw new ToolError("task too long (max " + MAX_DELEGATE_TASK_CHARS + " chars)");
      }
      const context = typeof args.context === "string" ? args.context : undefined;
      if (context && context.length > MAX_DELEGATE_CONTEXT_CHARS) {
        throw new ToolError("context too long (max " + MAX_DELEGATE_CONTEXT_CHARS + " chars)");
      }
      if (command) {
        const refusal = operatorOnlyUnjailedRefusal(!ctx.accountId || ctx.owner === true);
        if (refusal) throw new ToolError(refusal);
      }
      const running = (await own()).filter(
        (task) => task.status === "queued" || task.status === "running"
      );
      const maxRunning = envLimit(deps.env, "BLUD_BACKGROUND_TASKS_PER_ACCOUNT", 4);
      if (running.length >= maxRunning) {
        throw new ToolError(
          "already " + running.length + " background tasks running (max " + maxRunning + "); wait or cancel one"
        );
      }
      const record: BackgroundTask = {
        id: newId("task"),
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        kind: command ? "exec" : "delegate",
        title:
          (typeof args.title === "string" && args.title.trim()
            ? args.title.trim()
            : (command || taskText).trim()
          ).slice(0, 120),
        status: "queued",
        createdAt: nowIso(),
        progress: { toolCalls: 0, lastActivity: "queued" }
      };
      await store.put(BACKGROUND_TASKS, record);
      const controller = new AbortController();
      backgroundControllers.set(record.id, controller);
      const timeoutMs = envLimit(deps.env, "BLUD_BACKGROUND_TASK_TIMEOUT_MS", 1_800_000);
      const finish = async (patch: Partial<BackgroundTask>): Promise<void> => {
        const current = await store.get<BackgroundTask>(BACKGROUND_TASKS, record.id);
        if (!current || current.status === "cancelled") return;
        Object.assign(current, patch, { finishedAt: nowIso() });
        await store.put(BACKGROUND_TASKS, current);
        // Retention: newest 50 finished tasks per scope.
        const mine = (await own()).filter(
          (task) => task.status !== "queued" && task.status !== "running"
        );
        for (const old of mine.slice(50)) await store.remove(BACKGROUND_TASKS, old.id);
        if (deps.deliverResult) {
          await deps.deliverResult(
              {
                id: record.id,
                name: "background task: " + record.title,
                expression: "",
                prompt: "",
                enabled: true,
                createdAt: record.createdAt,
                ...(ctx.accountId ? { accountId: ctx.accountId } : {})
              },
              current.status === "done"
                ? "Background task finished: " + record.title + "\n\n" + (current.result ?? "")
                : "Background task " + current.status + ": " + record.title +
                  (current.error ? "\n\n" + current.error : "")
            )
            .catch(() => undefined);
        }
      };
      void (async () => {
        try {
          record.status = "running";
          record.startedAt = nowIso();
          record.progress.lastActivity = "started";
          // Guarded write: a cancel landing before start wins.
          const fresh = await store.get<BackgroundTask>(BACKGROUND_TASKS, record.id);
          if (fresh && fresh.status !== "cancelled") {
            await store.put(BACKGROUND_TASKS, record);
          }
          if (command) {
            const result = await execCommand(command, {
              cwd: deps.workspaceDirFor(ctx.accountId),
              timeoutMs,
              maxBytes: deps.exec.maxBytes,
              maxConcurrent: deps.exec.maxConcurrent,
              network: deps.exec.network,
              signal: controller.signal,
              maskAccounts: !ctx.accountId,
              operator: !ctx.accountId || ctx.owner === true
            });
            const text =
              "exit " + (result.code ?? "signal " + (result.signal ?? "?")) +
              (result.timedOut ? " (timed out)" : "") +
              "\nstdout:\n" + result.stdout +
              (result.stderr ? "\nstderr:\n" + result.stderr : "");
            await finish(
              result.code === 0
                ? { status: "done", result: capText(text, DELEGATE_RESULT_CAP) }
                : { status: "failed", error: capText(text, DELEGATE_RESULT_CAP) }
            );
          } else {
            let lastPersist = 0;
            const outcome = await deps.runDelegate(taskText, context, ctx, DELEGATE_RESULT_CAP, {
              signal: controller.signal,
              maxSteps: envLimit(deps.env, "BLUD_BACKGROUND_TASK_MAX_STEPS", 64),
              turnTimeoutMs: timeoutMs,
              onEvent: (event) => {
                if (event.type === "tool_call") {
                  record.progress.toolCalls += 1;
                  record.progress.lastActivity = "running " + (event.name ?? "tool");
                } else if (event.type === "message") {
                  record.progress.lastActivity = "thinking";
                }
                // Persist progress at most every 5s: visible to
                // status polls without hammering the store.
                const now = Date.now();
                if (now - lastPersist > 5000) {
                  lastPersist = now;
                  // Re-read before writing so a cancel/finish that
                  // landed meanwhile is never resurrected to running.
                  void store
                    .get<BackgroundTask>(BACKGROUND_TASKS, record.id)
                    .then((current) =>
                      current && current.status === "running"
                        ? store.put(BACKGROUND_TASKS, { ...current, progress: record.progress })
                        : undefined
                    )
                    .catch(() => undefined);
                }
              }
            });
            await finish(
              outcome.error
                ? { status: "failed", error: outcome.error, sessionId: outcome.sessionId }
                : { status: "done", result: outcome.result, sessionId: outcome.sessionId }
            );
          }
        } catch (error) {
          log("background task " + record.id + " failed: " + String(error));
          await finish({
            status: "failed",
            error: "the background task hit a problem and didn't finish"
          }).catch(() => undefined);
        } finally {
          backgroundControllers.delete(record.id);
        }
      })();
      return {
        ...summarizeBackgroundTask(record),
        note: "Started in the background. Poll with background_task action=status id=" + record.id +
          "; completion is delivered by push/email when configured."
      };
    }
  });
}
