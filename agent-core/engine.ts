import { createStateStore, isDynamic } from "./define";
import { toolSpecs } from "./json-schema";
import type { Manifest } from "./manifest";
import type { ModelClient, ModelMessage, ModelToolCall } from "./model";
import type {
  ChannelRef,
  DynamicSentinel,
  HookContext,
  HookDefinition,
  InstructionContext,
  InstructionDefinition,
  ModelDescriptor,
  RuntimeEvent,
  SessionContext,
  StateStore,
  ToolDefinition,
  ToolExecutionContext,
  TurnView,
} from "./types";

export interface TurnResult {
  readonly text: string | null;
  readonly steps: number;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly ok: boolean;
  }[];
}

export interface RunTurnOptions {
  readonly manifest: Manifest;
  readonly model: ModelClient;
  readonly session: SessionContext;
  readonly channel: ChannelRef;
  readonly input: string;
  readonly mode?: string;
  readonly view?: TurnView;
  readonly state?: StateStore;
  readonly signal?: AbortSignal;
  readonly maxSteps?: number;
  readonly emit?: (event: RuntimeEvent) => void;
}

type DynamicInstruction = DynamicSentinel<
  InstructionContext,
  InstructionDefinition | null
>;

type DynamicModel = DynamicSentinel<InstructionContext, ModelDescriptor>;

function isDynamicInstruction(value: unknown): value is DynamicInstruction {
  return isDynamic(value);
}

function isDynamicModel(value: unknown): value is DynamicModel {
  return isDynamic(value);
}

async function resolveInstructions(
  manifest: Manifest,
  context: InstructionContext
): Promise<string> {
  const parts: string[] = [];
  for (const entry of manifest.instructions) {
    let value: InstructionDefinition | null;
    if (isDynamicInstruction(entry.value)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- instructions resolve in order.
      value = await entry.value.resolve(context);
    } else {
      value = entry.value;
    }
    if (value) parts.push(value.content.trim());
  }
  return parts.filter((part) => part.length > 0).join("\n\n");
}

export async function resolveModel(
  manifest: Manifest,
  context: InstructionContext
): Promise<ModelDescriptor> {
  const { model } = manifest.agent.definition;
  if (!isDynamicModel(model)) return model;
  return model.resolve(context);
}

function toolContext(options: RunTurnOptions): ToolExecutionContext {
  const emit = options.emit ?? (() => undefined);
  return {
    session: options.session,
    channel: options.channel,
    signal: options.signal ?? new AbortController().signal,
    state: options.state ?? createStateStore(),
    emit,
  };
}

export function hookContext(
  options: RunTurnOptions,
  view: TurnView
): HookContext {
  return { ...toolContext(options), view };
}

export async function dispatchHooks(
  hooks: readonly HookDefinition[],
  event: RuntimeEvent,
  context: HookContext
): Promise<void> {
  for (const hook of hooks) {
    const handler = hook.events[event.kind];
    // oxlint-disable-next-line eslint/no-await-in-loop -- hook handlers run in sequence.
    if (handler) await handler(event, context);
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-returns -- the parsed shape is validated by the tool schema next.
function parseArguments(call: ModelToolCall): unknown {
  try {
    return JSON.parse(call.arguments || "{}");
  } catch {
    throw new Error(
      "Tool arguments were not valid JSON: " + call.arguments.slice(0, 200)
    );
  }
}

async function executeTool(
  tool: ToolDefinition,
  call: ModelToolCall,
  context: ToolExecutionContext
): Promise<{ content: string; ok: boolean }> {
  const started = Date.now();
  try {
    const input = tool.inputSchema.parse(parseArguments(call));
    const output = await tool.execute(input, context);
    const rendered = tool.toModelOutput
      ? tool.toModelOutput(output)
      : // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a tool may return a plain string.
        typeof output === "string"
        ? { type: "text" as const, value: output }
        : { type: "json" as const, value: JSON.stringify(output) };

    context.emit({
      kind: "tool.settled",
      sessionId: context.session.id,
      toolName: tool.name,
      ok: true,
      durationMs: Date.now() - started,
    });
    return { content: rendered.value, ok: true };
  } catch (error) {
    context.emit({
      kind: "tool.settled",
      sessionId: context.session.id,
      toolName: tool.name,
      ok: false,
      durationMs: Date.now() - started,
    });
    const message = error instanceof Error ? error.message : String(error);
    return { content: "Tool failed: " + message, ok: false };
  }
}

/**
 * Runs one agent turn against a loaded manifest: resolve instructions and the
 * model, then loop model calls and tool executions until the model replies
 * without a tool call or the step budget runs out.
 */
export async function runTurn(options: RunTurnOptions): Promise<TurnResult> {
  const context: InstructionContext = {
    session: options.session,
    channel: options.channel,
    mode: options.mode ?? "interactive",
  };
  const view = options.view ?? { id: "turn-1", index: 0 };
  const executeContext = toolContext(options);
  const system = await resolveInstructions(options.manifest, context);

  const tools = [...options.manifest.tools.values()];
  const specs = toolSpecs(tools);
  const maxSteps = options.maxSteps ?? 8;

  const messages: ModelMessage[] = [
    ...(system ? [{ role: "system" as const, content: system }] : []),
    { role: "user", content: options.input },
  ];

  const executed: { name: string; ok: boolean }[] = [];
  let text: string | null = null;

  for (let step = 0; step < maxSteps; step += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one model call per step.
    const response = await options.model.complete({
      messages,
      tools: specs,
      // oxlint-disable-next-line anti-slop/no-conditional-empty-object-spread -- signal is optional.
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (response.toolCalls.length === 0) {
      text = response.text;
      const event: RuntimeEvent = {
        kind: "turn.settled",
        sessionId: options.session.id,
        turnId: view.id,
        outcome: text ? "replied" : "no-reply",
        // oxlint-disable-next-line anti-slop/no-conditional-empty-object-spread -- text is optional on the settled event.
        ...(text ? { text } : {}),
      };
      executeContext.emit(event);
      // oxlint-disable-next-line eslint/no-await-in-loop -- hooks run in declaration order.
      await dispatchHooks(
        options.manifest.hooks,
        event,
        hookContext(options, view)
      );
      return { text, steps: step + 1, toolCalls: executed };
    }

    messages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
    });

    for (const call of response.toolCalls) {
      const tool = options.manifest.tools.get(call.name);
      if (!tool) {
        messages.push({
          role: "tool",
          toolCallId: call.id,
          content: "Unknown tool: " + call.name,
        });
        executed.push({ name: call.name, ok: false });
        continue;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- tool calls run in the order the model asked for them.
      const result = await executeTool(tool, call, executeContext);
      executed.push({ name: call.name, ok: result.ok });
      messages.push({
        role: "tool",
        toolCallId: call.id,
        content: result.content,
      });
    }
  }

  return { text, steps: maxSteps, toolCalls: executed };
}
