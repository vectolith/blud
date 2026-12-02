import { beforeEach, describe, expect, it, vi } from "vitest";
import * as route from "@app/api/health/route";

const database = vi.hoisted(() => ({
  execute: vi.fn<() => Promise<void>>(),
}));
vi.mock("@db", () => ({ db: database }));

describe("health route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports healthy only after the database responds", async () => {
    database.execute.mockResolvedValue(undefined);

    const response = await route.GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ status: "healthy" });
  });

  it("returns an opaque unavailable response and logs a sanitized failure", async () => {
    database.execute.mockRejectedValue(new Error("secret connection details"));
    const logError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const response = await route.GET();

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ status: "unavailable" });
    expect(logError).toHaveBeenCalledWith("[health] readiness check failed", {
      dependency: "database",
      error: "Error",
    });
  });
});
