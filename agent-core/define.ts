import type { z } from "zod";
import type {
  AgentDefinition,
  DefinedAgent,
  DynamicSentinel,
  HookDefinition,
  InstructionDefinition,
  JsonValue,
  StateDefinition,
  StateStore,
  ToolDefinition,
  ToolExecutionContext,
  ToolModelOutput,
  ToolOutputHelpers,
} from "./types";

export function defineAgent<TAgent extends AgentDefinition>(
  definition: TAgent
): DefinedAgent<TAgent> {
  return { kind: "agent", definition };
}

export function defineDynamic<TContext, TValue>(
  resolve: (context: TContext) => TValue | Promise<TValue>
): DynamicSentinel<TContext, TValue> {
  return { kind: "dynamic", resolve };
}

/** Narrowing for values that arrive from a dynamically imported agent module. */
export function isDynamic(
  value: unknown
): value is DynamicSentinel<unknown, unknown> {
  if (value === null) return false;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the module export is untyped until this check.
  if (typeof value !== "object") return false;
  return "kind" in value && value.kind === "dynamic";
}

export function defineInstructions(definition: {
  readonly content: string;
}): InstructionDefinition {
  return { kind: "instructions", content: definition.content };
}

export function defineState<T>(
  key: string,
  initial: () => T
): StateDefinition<T> {
  return { kind: "state", key, initial };
}

export function createStateStore(): StateStore {
  const values = new Map<string, unknown>();
  return {
    get<T>(definition: StateDefinition<T>): T {
      if (!values.has(definition.key)) {
        values.set(definition.key, definition.initial());
      }
      const stored = values.get(definition.key);
      // SAFETY: the key is only written by set() or here with a value of this definition's type.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY note above.
      return stored as T;
    },
    set<T>(definition: StateDefinition<T>, value: T): void {
      values.set(definition.key, value);
    },
  };
}

export const toolOutput = {
  text(value: string): ToolModelOutput {
    return { type: "text", value };
  },
  json(value: JsonValue): ToolModelOutput {
    return { type: "json", value: JSON.stringify(value) };
  },
} satisfies ToolOutputHelpers;

export interface DefineToolInput<TInput extends z.ZodType, TOutput> {
  readonly name?: string;
  readonly description: string;
  readonly inputSchema: TInput;
  readonly availableInSubagents?: boolean;
  readonly execute: (
    input: z.output<TInput>,
    context: ToolExecutionContext
  ) => TOutput | Promise<TOutput>;
  readonly toModelOutput?: (output: TOutput) => ToolModelOutput;
}

export function defineTool<TInput extends z.ZodType, TOutput = unknown>(
  input: DefineToolInput<TInput, TOutput>
): ToolDefinition<TInput, TOutput> {
  const tool: ToolDefinition<TInput, TOutput> = {
    kind: "tool",
    name: input.name ?? "",
    description: input.description,
    inputSchema: input.inputSchema,
    availableInSubagents: input.availableInSubagents ?? true,
    execute: input.execute,
  };
  if (!input.toModelOutput) return tool;
  return { ...tool, toModelOutput: input.toModelOutput };
}

export function defineHook(definition: {
  readonly events: HookDefinition["events"];
}): HookDefinition {
  return { kind: "hook", events: definition.events };
}
