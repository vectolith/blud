import { describe, expect, it, vi } from "vitest";
import {
  SessionLifecycleCoordinator,
  type NativeSession,
  type NativeSessionLifecycle,
  type NativeSessionScope,
} from "./lifecycle";

const scope: NativeSessionScope = {
  sessionId: "s1",
  workspaceId: "w1",
  principalId: "p1",
};

function fixture() {
  let session: NativeSession = {
    id: "s1",
    workspaceId: "w1",
    principalId: "p1",
    createdAt: new Date(),
    state: "created",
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
    get: vi.fn(async (requested) =>
      requested.workspaceId === session.workspaceId &&
      requested.principalId === session.principalId
        ? session
        : null,
    ),
  };
  return { lifecycle, coordinator: new SessionLifecycleCoordinator(lifecycle) };
}

describe("SessionLifecycleCoordinator", () => {
  it("validates creation identity and delegates creation", async () => {
    const f = fixture();
    await expect(
      f.coordinator.create({ id: "s1", workspaceId: "w1", principalId: "p1" }),
    ).resolves.toMatchObject({ id: "s1" });
    await expect(
      f.coordinator.create({ id: "", workspaceId: "w1", principalId: "p1" }),
    ).rejects.toThrow();
  });

  it("activates created sessions and is idempotent for active sessions", async () => {
    const f = fixture();
    await f.coordinator.activate(scope);
    await f.coordinator.activate(scope);
    expect(f.lifecycle.activate).toHaveBeenCalledTimes(1);
  });

  it("rejects activation after closure", async () => {
    const f = fixture();
    await f.coordinator.close(scope);
    await expect(f.coordinator.activate(scope)).rejects.toThrow(
      "cannot be activated",
    );
  });

  it("makes close idempotent", async () => {
    const f = fixture();
    await f.coordinator.close(scope);
    await f.coordinator.close(scope);
    expect(f.lifecycle.close).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown sessions", async () => {
    const f = fixture();
    f.lifecycle.get = vi.fn(async () => null);
    await expect(f.coordinator.activate(scope)).rejects.toThrow(
      "Session not found",
    );
  });

  it("rejects cross-workspace and cross-principal access", async () => {
    const f = fixture();
    await expect(
      f.coordinator.get({ ...scope, workspaceId: "w2" }),
    ).resolves.toBeNull();
    await expect(
      f.coordinator.get({ ...scope, principalId: "p2" }),
    ).resolves.toBeNull();
    await expect(
      f.coordinator.activate({ ...scope, workspaceId: "w2" }),
    ).rejects.toThrow("Session not found");
    await expect(
      f.coordinator.close({ ...scope, principalId: "p2" }),
    ).rejects.toThrow("Session not found");
  });
});
