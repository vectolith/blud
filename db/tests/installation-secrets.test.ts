import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DATABASE_URL", "postgresql://user:password@example.com/database");
  vi.stubEnv("KERNEL_API_KEY", "test-kernel-key");
  vi.stubEnv("BETTER_AUTH_SECRET", "");
  vi.stubEnv("SECRET_ENCRYPTION_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("installation secrets", () => {
  it("uses the explicitly configured installation secrets", async () => {
    const betterAuthSecret = Buffer.alloc(32, 4).toString("base64");
    const secretEncryptionKey = Buffer.alloc(32, 5).toString("base64");
    vi.stubEnv("BETTER_AUTH_SECRET", betterAuthSecret);
    vi.stubEnv("SECRET_ENCRYPTION_KEY", secretEncryptionKey);

    const { getInstallationSecrets } =
      await import("@db/services/installation-secrets");
    await expect(getInstallationSecrets()).resolves.toEqual({
      betterAuthSecret,
      secretEncryptionKey,
      version: 1,
    });
  });

  it.each([
    ["", ""],
    [Buffer.alloc(32, 4).toString("base64"), ""],
    ["", Buffer.alloc(32, 5).toString("base64")],
  ])(
    "fails closed when either installation secret is missing",
    async (auth, key) => {
      vi.stubEnv("BETTER_AUTH_SECRET", auth);
      vi.stubEnv("SECRET_ENCRYPTION_KEY", key);
      const { getInstallationSecrets } =
        await import("@db/services/installation-secrets");
      await expect(getInstallationSecrets()).rejects.toThrow(
        "Existing installations must recover their original secrets before upgrading."
      );
    }
  );
});
