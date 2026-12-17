/** Skill shapes. Kept in their own module so the registry and the markdown
 * loader can both depend on them without a cycle. */
export type SkillLoadWhen = "always" | "on-request" | string;

export interface SkillFunctionDef {
  name: string;
  description: string;
  /** JSON Schema for the arguments object the model should pass. */
  schema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: SkillCallContext) => Promise<unknown>;
}

export interface SkillCallContext {
  sessionId: string;
  workspaceDir: string;
  /** Persist a value for this conversation, readable on a later turn. */
  stash(key: string, value: unknown): Promise<void>;
  recall(key: string): Promise<unknown>;
  log?: (line: string) => void;
}

export interface SkillDefinition {
  name: string;
  description: string;
  /** Full instructions, only shown to the model once the skill is loaded. */
  instructions: string;
  functions: SkillFunctionDef[];
  /** "always", "on-request", or a free-form hint for the router. */
  loadWhen: SkillLoadWhen;
  /**
   * Runtime tools this skill's instructions rely on (markdown
   * front-matter `tools:`). Declared and validated at startup against
   * the tool registry. Enforcement: when a session has any active
   * (known) skills, the offered tools are the union of the active
   * skills' declared tools plus the agent's always-allowed core set
   * (memory_save, memory_search, stash, recall, run_code,
   * call_skill_function) — a skill that declares no tools therefore
   * restricts its sessions to that core set. Sessions with no active
   * skills get the full toolset. See Agent in @blud/core.
   */
  tools?: string[];
}

/** What listSkills() returns: enough to route, nothing more. */
export interface SkillSummary {
  name: string;
  description: string;
  loadWhen: SkillLoadWhen;
}

export interface LoadedSkill {
  name: string;
  instructions: string;
  functions: SkillFunctionDef[];
  tools: string[];
}
