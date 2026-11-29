export interface NativeToolContext {
  readonly userId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface NativeToolDefinition<Input = unknown, Output = unknown> {
  readonly name: string;
  readonly description: string;
  readonly parseInput: (input: unknown) => Input;
  readonly authorize: (
    context: NativeToolContext,
    input: Input
  ) => Promise<boolean> | boolean;
  readonly execute: (
    context: NativeToolContext,
    input: Input
  ) => Promise<Output>;
}
export interface NativeToolInvocation {
  readonly name: string;
  readonly input: unknown;
  readonly context: NativeToolContext;
}
export class NativeToolRegistry {
  private readonly tools = new Map<string, NativeToolDefinition>();
  register(definition: NativeToolDefinition): void {
    if (
      !definition.name.trim() ||
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(definition.name)
    )
      throw new Error("Invalid tool name.");
    if (this.tools.has(definition.name))
      throw new Error(`Tool already registered: ${definition.name}`);
    this.tools.set(definition.name, definition);
  }
  list(): ReadonlyArray<Pick<NativeToolDefinition, "name" | "description">> {
    return [...this.tools.values()].map(({ name, description }) => ({
      name,
      description,
    }));
  }
  async invoke({
    name,
    input,
    context,
  }: NativeToolInvocation): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (
      !context.userId?.trim() ||
      !context.workspaceId?.trim() ||
      !context.sessionId?.trim()
    )
      throw new Error(
        "Tool invocation requires authenticated, scoped context."
      );
    if (context.signal?.aborted)
      throw context.signal.reason ?? new Error("Tool invocation aborted.");
    const parsed = tool.parseInput(input);
    if (!(await tool.authorize(context, parsed)))
      throw new Error(`Unauthorized tool invocation: ${name}`);
    if (context.signal?.aborted)
      throw context.signal.reason ?? new Error("Tool invocation aborted.");
    return tool.execute(context, parsed);
  }
}
