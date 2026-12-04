/**
 * Native runtime configuration (any OpenAI-compatible chat-completions server).
 * Resolved per call so a restarted worker picks up a new endpoint or model.
 */
/**
 * Reads a trimmed environment variable, treating blank values as unset. Kept
 * here because env modules are the only place allowed to touch process.env.
 */
export function readOptionalEnv(name: string): string | undefined {
  const raw = process.env[name];
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

const readString = readOptionalEnv;

export function runtimeBaseUrl(): string | undefined {
  return readString("BLUD_RUNTIME_BASE_URL");
}

export function runtimeApiKey(): string | undefined {
  return readString("BLUD_RUNTIME_API_KEY");
}

export function runtimeModel(): string | undefined {
  return readString("BLUD_RUNTIME_MODEL");
}
