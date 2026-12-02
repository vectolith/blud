import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { getAuthSession } from "@db/services/auth/session";
import { proxy } from "../proxy";

const auth = vi.hoisted(() => ({
  getSession: vi.fn<typeof getAuthSession>(),
}));
vi.mock("@db/services/auth/session", () => ({
  getAuthSession: auth.getSession,
}));

describe("proxy authentication exemptions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.getSession.mockResolvedValue(null);
  });

  it("lets the signed contact route validate provider downloads without a cookie", async () => {
    const response = await proxy(
      new NextRequest("https://example.com/contacts/blud.vcf?signature=opaque")
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it.each([
    "/contacts/private.vcf",
    "/contacts/blud.vcf/other",
    "/api/slack/events/other",
    "/vault",
  ])("keeps %s authenticated", async (path) => {
    const response = await proxy(new NextRequest(`https://example.com${path}`));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://example.com/sign-in?callbackUrl=${encodeURIComponent(path)}`
    );
  });

  it("lets the internal browser worker reach its own service-key authentication gate", async () => {
    const response = await proxy(
      new NextRequest("https://example.com/api/internal/browser-worker", {
        method: "POST",
        headers: {
          "x-blud-key": "test-service-key-that-is-not-used-by-the-proxy",
        },
      })
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("lets external monitors check application readiness without a session", async () => {
    const response = await proxy(
      new NextRequest("https://example.com/api/health")
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("leaves tRPC requests to their own authentication without redirecting POST bodies", async () => {
    const response = await proxy(
      new NextRequest("https://example.com/api/trpc/vault.create", {
        method: "POST",
      })
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("leaves Slack event authentication to its signature-verifying route", async () => {
    const response = await proxy(
      new NextRequest("https://example.com/api/slack/events", {
        method: "POST",
      })
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it.each([
    ["/sendblue/webhook", "/eve/v1/sendblue/webhook"],
    ["/internal/scheduled-run/report", "/eve/v1/scheduled-run/report"],
    ["/internal/scheduled-run/respond", "/eve/v1/scheduled-run/respond"],
  ])("forwards the legacy %s route to Eve", async (path, target) => {
    const response = await proxy(
      new NextRequest(`https://example.com${path}?source=test`, {
        method: "POST",
      })
    );
    expect(response.headers.get("x-middleware-rewrite")).toBe(
      `https://example.com${target}?source=test`
    );
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it.each([
    "/eve/v1/sendblue/webhook",
    "/eve/v1/scheduled-run/report",
    "/eve/v1/scheduled-run/respond",
  ])("leaves %s to its own authentication", async (path) => {
    const response = await proxy(new NextRequest(`https://example.com${path}`));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(auth.getSession).not.toHaveBeenCalled();
  });
});
