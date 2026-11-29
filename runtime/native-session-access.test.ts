import { describe, it, expect, vi } from "vitest";
import { NativeSessionAccess } from "./native-session-access";
describe("native session access", () => {
  it("enforces ownership", async () => {
    const access = new NativeSessionAccess({
      isOwned: async () => true,
      claim: async () => {},
    });
    await expect(
      access.assertOwned({ userId: "u", workspaceId: "w" }, "s")
    ).resolves.toBeUndefined();
  });
  it("does not disclose missing sessions", async () => {
    const access = new NativeSessionAccess({
      isOwned: async () => false,
      claim: vi.fn(),
    });
    await expect(
      access.assertOwned({ userId: "u", workspaceId: "w" }, "s")
    ).rejects.toThrow("Session not found");
  });
  it("validates scope before store calls", async () => {
    const isOwned = vi.fn();
    const access = new NativeSessionAccess({ isOwned, claim: async () => {} });
    await expect(
      access.assertOwned({ userId: "", workspaceId: "w" }, "s")
    ).rejects.toThrow("scope");
    expect(isOwned).not.toHaveBeenCalled();
  });
});
