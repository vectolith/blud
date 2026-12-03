/* oxlint-disable typescript/no-unnecessary-condition, typescript/no-unsafe-type-assertion, anti-slop/require-safety-comment-for-type-assertion, typescript/no-unnecessary-type-arguments -- agent modules are imported dynamically and each assertion sits next to a kind check or a SAFETY note. */
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentDefinition,
  DefinedAgent,
  DynamicSentinel,
  HookDefinition,
  InstructionContext,
  InstructionDefinition,
  ToolDefinition,
} from "./types";

export interface LoadedInstructions {
  readonly source: string;
  readonly value:
    | InstructionDefinition
    | DynamicSentinel<InstructionContext, InstructionDefinition | null>;
}

export interface Manifest {
  readonly root: string;
  readonly agent: DefinedAgent<AgentDefinition>;
  readonly instructions: readonly LoadedInstructions[];
  readonly tools: ReadonlyMap<string, ToolDefinition>;
  readonly hooks: readonly HookDefinition[];
}

const MODULE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs"] as const;

function isModule(name: string): boolean {
  return MODULE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? name : name.slice(0, dot);
}

function lexicalOrder(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

async function listModules(directory: string): Promise<string[]> {
  let info;
  try {
    info = await stat(directory);
  } catch {
    return [];
  }
  if (!info.isDirectory()) return [];
  const entries = await readdir(directory);
  return entries
    .filter((entry) => isModule(entry) && !entry.startsWith("_"))
    .toSorted(lexicalOrder);
}

/** Instruction file order is lexical over the file name, exactly like the agent tree. */
export async function listInstructionFiles(root: string): Promise<string[]> {
  return listModules(join(root, "instructions"));
}

async function importDefault<T>(path: string): Promise<T> {
  const imported = (await import(pathToFileURL(path).href)) as {
    readonly default?: unknown;
  };
  if (imported.default === undefined) {
    throw new Error("Module has no default export: " + path);
  }
  // SAFETY: the caller names the contract its own module tree exports.
  return imported.default as T;
}

export async function loadManifest(root: string): Promise<Manifest> {
  const entry = (await listModules(root)).find(
    (file) => stripExtension(file) === "agent"
  );
  if (!entry) throw new Error("No agent.ts found in " + root);

  // SAFETY: agent.ts is authored by this repo and always exports defineAgent(...).
  const agent = await importDefault<DefinedAgent<AgentDefinition>>(
    join(root, entry)
  );

  const instructions: LoadedInstructions[] = [];
  for (const file of await listInstructionFiles(root)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- instruction order is the file name order.
    const value = await importDefault(join(root, "instructions", file));
    // SAFETY: instruction modules export defineInstructions(...) or defineDynamic(...).
    instructions.push({
      source: file,
      value: value as LoadedInstructions["value"],
    });
  }

  const tools = new Map<string, ToolDefinition>();
  for (const file of await listModules(join(root, "tools"))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each tool module is imported once, in file order.
    const tool = await importDefault<ToolDefinition>(join(root, "tools", file));
    if (tool.kind !== "tool") {
      throw new Error("Tool module is not a tool: " + file);
    }
    const name = tool.name || basename(stripExtension(file));
    tools.set(name, { ...tool, name });
  }

  const hooks: HookDefinition[] = [];
  for (const file of await listModules(join(root, "hooks"))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each hook module is imported once, in file order.
    const value = await importDefault(join(root, "hooks", file));
    // SAFETY: hook modules export defineHook(...), which always carries kind: "hook".
    const hook = value as HookDefinition;
    if (hook.kind !== "hook") {
      throw new Error("Hook module is not a hook: " + file);
    }
    hooks.push(hook);
  }

  return { root, agent, instructions, tools, hooks };
}
