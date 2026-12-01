/**
 * Native runtime configuration (any OpenAI-compatible chat-completions server).
 * Resolved per call so a restarted worker picks up a new endpoint or model.
 */
function readString(name: string): string | undefined {
  const raw = process.env[name];
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export function runtimeBaseUrl(): string | undefined {
  return readString("BLUD_RUNTIME_BASE_URL");
}

export function runtimeApiKey(): string | undefined {
  return readString("BLUD_RUNTIME_API_KEY");
}

export function runtimeModel(): string | undefined {
  return readString("BLUD_RUNTIME_MODEL");
}
