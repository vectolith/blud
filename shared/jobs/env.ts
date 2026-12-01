/**
 * Job queue configuration, resolved per call so tests and long-running workers
 * can point the queue at a different directory without a reload.
 */
function readString(name: string): string | undefined {
  const raw = process.env[name];
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export function jobsDirOverride(): string | undefined {
  return readString("BLUD_JOBS_DIR");
}
