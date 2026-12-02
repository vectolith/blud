// Disable Next.js CLI telemetry before the CLI is loaded.
// oxlint-disable-next-line eslint/no-restricted-properties, turbo/no-undeclared-env-vars
process.env.NEXT_TELEMETRY_DISABLED = "1";
await import("next/dist/bin/next");
