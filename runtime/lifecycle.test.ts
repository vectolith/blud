import { describe, expect, it, vi } from "vitest";
import {
  SessionLifecycleCoordinator,
  type NativeSessionLifecycle,
} from "./lifecycle";

function fixture() {
  let session = {
    id: "s1",
    workspaceId: "w1",
    principalId: "p1",
    createdAt: new Date(),
    state: "created" as const,
  };
  const lifecycle: NativeSessionLifecycle = {
    create: vi.fn(async (input) => {
      session = { ...session, ...input };
      return session;
    }),
    activate: vi.fn(async () => {
      session = { ...session, state: "active" };
      return session;
    }),
    close: vi.fn(async () => {
      session = { ...session, state: "closed" };
      return session;
    }),
    get: vi.fn(async () => session),
  };
  return {
    lifecycle,
    coordinator: new SessionLifecycleCoordinator(lifecycle),
    get session() {
      return session;
    },
  };
}

describe("SessionLifecycleCoordinator", () => {
  it("validates creation identity and delegates creation", async () => {
    const f = fixture();
    await expect(
      f.coordinator.create({ id: "s1", workspaceId: "w1", principalId: "p1" })
    ).resolves.toMatchObject({ id: "s1" });
    await expect(
      f.coordinator.create({ id: "", workspaceId: "w1", principalId: "p1" })
    ).rejects.toThrow();
  });
  it("activates created sessions and is idempotent for active sessions", async () => {
    const f = fixture();
    await f.coordinator.activate("s1");
    await f.coordinator.activate("s1");
    expect(f.lifecycle.activate).toHaveBeenCalledTimes(1);
  });
  it("rejects activation after closure", async () => {
    const f = fixture();
    await f.coordinator.close("s1");
    await expect(f.coordinator.activate("s1")).rejects.toThrow(
      "cannot be activated"
    );
  });
  it("makes close idempotent", async () => {
    const f = fixture();
    await f.coordinator.close("s1");
    await f.coordinator.close("s1");
    expect(f.lifecycle.close).toHaveBeenCalledTimes(1);
  });
  it("rejects unknown sessions", async () => {
    const f = fixture();
    f.lifecycle.get = vi.fn(async () => null);
    await expect(f.coordinator.activate("missing")).rejects.toThrow(
      "Session not found"
    );
  });
});
