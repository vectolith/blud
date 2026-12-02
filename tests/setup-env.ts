import { vi } from "vitest";

const testEnvironment = {
  BETTER_AUTH_SECRET: "test-auth-secret-0123456789abcdefghijklmnop",
  BLUD_INTERNAL_KEY: "test-internal-key-0123456789abcdefghijklmnop",
  BLUD_RUNTIME_BASE_URL: "http://127.0.0.1:9/v1",
  BLUD_RUNTIME_CONTEXT_WINDOW_TOKENS: "64000",
  BETTER_AUTH_URL: "https://example.com",
  // The integration suite signs phone users in without an SMS provider.
  BLUD_ALLOW_LOCAL_PHONE_AUTH_BYPASS: "true",
  DATABASE_URL: "postgresql://user:password@example.com/database",
  KERNEL_API_KEY: "test-kernel-key",
  SECRET_ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
};

for (const [name, value] of Object.entries(testEnvironment)) {
  vi.stubEnv(name, value);
}
