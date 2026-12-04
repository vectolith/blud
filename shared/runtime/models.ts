/**
 * Model routing for the native runtime.
 *
 * Blud ships three seats: its own default runtime plus the two trained
 * students (ash-prime and fyr-prima). Every seat is an OpenAI-compatible
 * chat-completions endpoint, so a seat can point at a local llama.cpp/Ollama
 * server, a Colab tunnel, or any hosted gateway without touching code.
 *
 *   BLUD_RUNTIME_BASE_URL / BLUD_RUNTIME_API_KEY / BLUD_RUNTIME_MODEL
 *   BLUD_ASH_PRIME_BASE_URL / BLUD_ASH_PRIME_API_KEY / BLUD_ASH_PRIME_MODEL
 *   BLUD_FYR_PRIMA_BASE_URL / BLUD_FYR_PRIMA_API_KEY / BLUD_FYR_PRIMA_MODEL
 *
 * A seat that has no endpoint configured is reported as unconfigured; it is
 * never silently swapped for another model.
 */
import { readOptionalEnv } from "./env";

export type ModelKey = "default" | "ash-prime" | "fyr-prima";

export interface ModelProfile {
  readonly key: ModelKey;
  readonly displayName: string;
  readonly version: string;
  readonly baseModel: string;
  /** Undefined for the default seat, which uses the BLUD_RUNTIME_* names. */
  readonly envPrefix?: string;
  /** Leading tokens that select this seat in a message. */
  readonly selectors: readonly string[];
  /** Appended to Blud's instructions for this seat only. */
  readonly preamble: string;
}

const ASH_PRIME_PREAMBLE = [
  "You are ASH PRIME (beta 2.0.0), a direct, competent assistant.",
  "Answer the question that was asked. Lead with the answer, then the reasoning",
  "that matters, then the one caveat that changes the decision.",
  "No preamble, no filler, no lists of generic advice.",
  "If the facts are insufficient, say what is missing and what you can still",
  "conclude. Never invent numbers, sources or completions.",
].join(" ");

const FYR_PRIMA_PREAMBLE = [
  "You are FYR PRIMA (beta 2.0.0), the small, fast sibling of ASH PRIME.",
  "Same voice: direct, honest, answer first, reasoning second, one caveat.",
  "Keep it short. Never invent numbers, sources or completions.",
  "Never emit think tags or hidden reasoning blocks.",
].join(" ");

export const modelProfiles = {
  default: {
    key: "default",
    displayName: "Blud default",
    version: "native",
    baseModel: "configured via BLUD_RUNTIME_MODEL",
    selectors: [],
    preamble: "",
  },
  "ash-prime": {
    key: "ash-prime",
    displayName: "ASH PRIME",
    version: "beta 2.0.0",
    baseModel: "Qwen/Qwen3-4B-Instruct-2507",
    envPrefix: "BLUD_ASH_PRIME",
    selectors: ["/ash", "ash:"],
    preamble: ASH_PRIME_PREAMBLE,
  },
  "fyr-prima": {
    key: "fyr-prima",
    displayName: "FYR PRIMA",
    version: "beta 2.0.0",
    baseModel: "Qwen/Qwen3-4B-Instruct-2507",
    envPrefix: "BLUD_FYR_PRIMA",
    selectors: ["/fyr", "fyr:"],
    preamble: FYR_PRIMA_PREAMBLE,
  },
} as const satisfies Record<ModelKey, ModelProfile>;

export const modelKeys: readonly ModelKey[] = [
  "default",
  "ash-prime",
  "fyr-prima",
];

// Keeps the tuple above honest if a profile is ever added or renamed.
export const modelKeysMatchProfiles: boolean =
  modelKeys.length === Object.keys(modelProfiles).length &&
  modelKeys.every((key) => key in modelProfiles);

export interface ModelEndpoint {
  readonly key: ModelKey;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
}

export interface ModelStatus {
  readonly key: ModelKey;
  readonly displayName: string;
  readonly version: string;
  readonly configured: boolean;
  /** Environment variable names that are missing for this seat. */
  readonly missing: readonly string[];
}

function envNames(profile: ModelProfile) {
  const prefix = profile.envPrefix;
  if (!prefix) {
    return {
      baseUrl: "BLUD_RUNTIME_BASE_URL",
      apiKey: "BLUD_RUNTIME_API_KEY",
      model: "BLUD_RUNTIME_MODEL",
    };
  }
  return {
    baseUrl: prefix + "_BASE_URL",
    apiKey: prefix + "_API_KEY",
    model: prefix + "_MODEL",
  };
}

function endpointFor(profile: ModelProfile): ModelEndpoint | undefined {
  const names = envNames(profile);
  const baseUrl = readOptionalEnv(names.baseUrl);
  const model = readOptionalEnv(names.model);
  if (!baseUrl || !model) return undefined;
  const apiKey = readOptionalEnv(names.apiKey);
  return {
    key: profile.key,
    baseUrl: baseUrl.replace(/\/+$/u, ""),
    apiKey,
    model,
  };
}

export function modelStatus(key: ModelKey): ModelStatus {
  const profile = modelProfiles[key];
  const names = envNames(profile);
  const missing: string[] = [];
  if (!readOptionalEnv(names.baseUrl)) missing.push(names.baseUrl);
  if (!readOptionalEnv(names.model)) missing.push(names.model);
  return {
    key,
    displayName: profile.displayName,
    version: profile.version,
    configured: missing.length === 0,
    missing,
  };
}

export function modelStatuses(): ModelStatus[] {
  return modelKeys.map(modelStatus);
}

export class ModelNotConfiguredError extends Error {
  readonly missing: readonly string[];

  constructor(status: ModelStatus) {
    super(
      status.displayName +
        " has no endpoint configured (set " +
        status.missing.join(" and ") +
        ")"
    );
    this.name = "ModelNotConfiguredError";
    this.missing = status.missing;
  }
}

export function resolveModelEndpoint(key: ModelKey): ModelEndpoint {
  const endpoint = endpointFor(modelProfiles[key]);
  if (endpoint) return endpoint;
  throw new ModelNotConfiguredError(modelStatus(key));
}

export interface ModelSelection {
  readonly key: ModelKey;
  /** The message with any seat selector removed. */
  readonly prompt: string;
}

function matchesSelector(text: string, selector: string): boolean {
  if (!text.startsWith(selector)) return false;
  const rest = text.slice(selector.length);
  return rest.length === 0 || /^[\s,]/u.test(rest);
}

export function selectModel(rawPrompt: string): ModelSelection {
  const prompt = rawPrompt.trim();
  const lowered = prompt.toLowerCase();
  for (const profile of Object.values(modelProfiles)) {
    for (const selector of profile.selectors) {
      if (!matchesSelector(lowered, selector)) continue;
      const rest = prompt.slice(selector.length).replace(/^[\s,]+/u, "");
      return { key: profile.key, prompt: rest.length > 0 ? rest : prompt };
    }
  }
  return { key: "default", prompt };
}

export function instructionsFor(
  key: ModelKey,
  baseInstructions: string
): string {
  const preamble = modelProfiles[key].preamble;
  return preamble.length > 0
    ? baseInstructions + "\n\n" + preamble
    : baseInstructions;
}

export function formatModelStatuses(statuses: ModelStatus[]): string {
  return statuses
    .map((status) => {
      const head = status.displayName + " (" + status.version + ")";
      return status.configured
        ? head + ": wired"
        : head + ": not wired, missing " + status.missing.join(", ");
    })
    .join("\n");
}
