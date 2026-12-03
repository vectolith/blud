import type { z } from "zod";

/** JSON primitives the model layer can carry across a tool boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** The authenticated identity a turn is running for. */
export interface Principal {
  readonly userId: string;
  readonly workspaceId?: string;
  readonly attributes: Readonly<Record<string, JsonValue>>;
}

export interface SessionAuthContext {
  readonly initiator: Principal | null;
  readonly current: Principal | null;
}

export interface ChannelRef {
  readonly kind: string;
  readonly id?: string;
}

export interface SessionContext {
  readonly id: string;
  readonly auth: SessionAuthContext;
}

export interface TurnView {
  readonly id: string;
  readonly index: number;
}

export interface TurnSettledEvent {
  readonly kind: "turn.settled";
  readonly sessionId: string;
  readonly turnId: string;
  readonly outcome: "replied" | "no-reply" | "failed";
  readonly text?: string;
}

export interface SessionStartedEvent {
  readonly kind: "session.started";
  readonly sessionId: string;
}

export interface ToolCallSettledEvent {
  readonly kind: "tool.settled";
  readonly sessionId: string;
  readonly toolName: string;
  readonly ok: boolean;
  readonly durationMs: number;
}

export type RuntimeEvent =
  | SessionStartedEvent
  | TurnSettledEvent
  | ToolCallSettledEvent;

/** Context handed to defineInstructions / defineDynamic resolvers. */
export interface InstructionContext {
  readonly session: SessionContext;
  readonly channel: ChannelRef;
  readonly mode: string;
}

export interface InstructionDefinition {
  readonly kind: "instructions";
  readonly content: string;
}

export interface DynamicSentinel<TContext, TValue> {
  readonly kind: "dynamic";
  readonly resolve: (context: TContext) => TValue | Promise<TValue>;
}

export interface StateDefinition<T> {
  readonly kind: "state";
  readonly key: string;
  readonly initial: () => T;
}

export interface ToolModelOutput {
  readonly type: "text" | "json";
  readonly value: string;
}

export interface ToolOutputHelpers {
  readonly text: (value: string) => ToolModelOutput;
  readonly json: (value: JsonValue) => ToolModelOutput;
}

export interface ToolExecutionContext {
  readonly session: SessionContext;
  readonly channel: ChannelRef;
  readonly signal: AbortSignal;
  readonly state: StateStore;
  readonly emit: (event: RuntimeEvent) => void;
}

export interface ToolDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput = unknown,
> {
  readonly kind: "tool";
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TInput;
  readonly availableInSubagents: boolean;
  readonly execute: (
    input: z.output<TInput>,
    context: ToolExecutionContext
  ) => TOutput | Promise<TOutput>;
  readonly toModelOutput?: (output: TOutput) => ToolModelOutput;
}

export interface StateStore {
  get<T>(definition: StateDefinition<T>): T;
  set<T>(definition: StateDefinition<T>, value: T): void;
}

export interface HookContext extends ToolExecutionContext {
  readonly view: TurnView;
}

export type HookEventName =
  | "session.started"
  | "turn.settled"
  | "tool.settled"
  | "delivery.consumed";

export type HookHandler = (
  event: RuntimeEvent,
  context: HookContext
) => void | Promise<void>;

export interface HookDefinition {
  readonly kind: "hook";
  readonly events: Partial<Record<HookEventName, HookHandler>>;
}

export interface ModelDescriptor {
  readonly id: string;
}

export interface AgentDefinition {
  readonly defaultTools?: boolean;
  readonly reasoning?: "low" | "medium" | "high";
  readonly compaction?: { readonly threshold: number };
  readonly model:
    | ModelDescriptor
    | DynamicSentinel<InstructionContext, ModelDescriptor>;
  readonly build?: { readonly externalDependencies?: readonly string[] };
}

export interface DefinedAgent<
  TAgent extends AgentDefinition = AgentDefinition,
> {
  readonly kind: "agent";
  readonly definition: TAgent;
}
