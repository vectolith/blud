import { describe, it, expect, vi } from "vitest";
import {
  NativeTurnStateCoordinator,
  type NativeTurnRecord,
  type NativeTurnStateStore,
} from "./turn-state";
function store(): NativeTurnStateStore {
  let value: NativeTurnRecord = {
    id: "t",
    sessionId: "s",
    workspaceId: "w",
    status: "pending",
    revision: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    get: async () => value,
    create: async () => {},
    transition: async (id, revision, status, patch) => {
      if (revision !== value.revision) return null;
      value = { ...value, ...patch, status, revision: revision + 1 };
      return value;
    },
  };
}
describe("turn state", () => {
  it("starts and completes through revision transitions", async () => {
    const c = new NativeTurnStateCoordinator(store());
    expect((await c.start("t")).status).toBe("running");
    expect((await c.complete("t", "ok")).result).toBe("ok");
  });
  it("rejects invalid transitions", async () => {
    const c = new NativeTurnStateCoordinator(store());
    await expect(c.complete("t", "bad")).rejects.toThrow(
      "Invalid turn transition"
    );
  });
  it("rejects conflict", async () => {
    const s = store();
    const transition = vi.fn(async () => null);
    const c = new NativeTurnStateCoordinator({ ...s, transition });
    await expect(c.start("t")).rejects.toThrow("conflict");
  });
});
