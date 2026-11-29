import { describe, expect, it, vi } from "vitest";
import { resolveNativeModel } from "./model-routing";
const scope = { userId: "u1", workspaceId: "w1" };
describe("native model routing", () => {
  it("resolves the workspace model for an authenticated identity", async () => {
    const resolveWorkspaceModel = vi.fn(async () => "provider/model");
    expect(
      await resolveNativeModel(
        { authenticator: "authjs" },
        { scopeFromIdentity: () => scope, resolveWorkspaceModel }
      )
    ).toBe("provider/model");
    expect(resolveWorkspaceModel).toHaveBeenCalledWith(scope);
  });
  it("blocks scheduled runs without a valid lease", async () => {
    const resolveWorkspaceModel = vi.fn(async () => "model");
    await expect(
      resolveNativeModel(
        { authenticator: "scheduled-worker" },
        {
          scopeFromIdentity: () => scope,
          resolveWorkspaceModel,
          scheduledLeaseIsActive: async () => false,
        }
      )
    ).rejects.toThrow("lease");
    expect(resolveWorkspaceModel).not.toHaveBeenCalled();
  });
  it("requires identity", async () =>
    await expect(
      resolveNativeModel(undefined, {
        scopeFromIdentity: () => scope,
        resolveWorkspaceModel: async () => "m",
      })
    ).rejects.toThrow("Authenticated"));
});
