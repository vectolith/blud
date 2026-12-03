import { z } from "zod";
import type { JsonObject, JsonValue, ToolDefinition } from "./types";

export interface ModelToolSpec {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: JsonObject;
  };
}

/**
 * Converts a tool's zod schema into the JSON Schema the model API expects.
 * toJSONSchema output is JSON by definition, so it is used as-is.
 */
export function toolToModelSpec(tool: ToolDefinition): ModelToolSpec {
  // SAFETY: toJSONSchema emits a draft-7 JSON Schema object, whose values are JSON by definition.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY note above.
  const generated = z.toJSONSchema(tool.inputSchema, {
    target: "draft-7",
    io: "input",
    unrepresentable: "any",
  }) as JsonObject;
  const parameters: JsonObject = Object.fromEntries(
    Object.entries(generated).filter(([key]) => key !== "$schema")
  );

  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters,
    },
  };
}

export function toolSpecs(tools: Iterable<ToolDefinition>): ModelToolSpec[] {
  return [...tools].map(toolToModelSpec);
}

export type { JsonValue };
