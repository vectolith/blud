/* oxlint-disable vitest/require-mock-type-parameters -- These mocks implement only the callback boundaries. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  consume: vi.fn(),
  fail: vi.fn(),
  save: vi.fn(),
  exchange: vi.fn(),
  account: vi.fn(),
}));
vi.mock("@db/services/auth/session", () => ({ getAuthSession: mocks.session }));
vi.mock("@db/services/integrations/authorization", () => ({
  consumeAuthorizationAttempt: mocks.consume,
  failAuthorizationAttempt: mocks.fail,
}));
vi.mock("@db/services/integrations/google-workspace", () => ({
  saveGoogleConnection: mocks.save,
}));
vi.mock("../../../../../integrations/credential-keyring", () => ({
  getIntegrationCredentialKeyring: async () => ({}),
}));
vi.mock("../../../../../integrations/google-workspace/oauth", () => ({
  exchangeGoogleCode: mocks.exchange,
  fetchGoogleAccount: mocks.account,
}));
vi.mock("@shared/environment", () => ({
  env: {
    GOOGLE_OAUTH_CLIENT_ID: "client",
    GOOGLE_OAUTH_CLIENT_SECRET: "secret",
  },
}));
vi.mock("@shared/environment/origin", () => ({
  applicationOrigin: () => "https://blud.example",
}));

import { GET } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ user: { id: "alice" } });
  mocks.consume.mockResolvedValue({
    id: "attempt",
    redirectUri:
      "https://blud.example/api/integrations/google-workspace/callback",
    codeVerifier: "verifier",
  });
  mocks.exchange.mockResolvedValue({ access_token: "access" });
  mocks.account.mockResolvedValue({ sub: "subject" });
});

describe("Google authorization callback", () => {
  it("binds the consumed state to the signed-in user and saves the verified account", async () => {
    const response = await GET(
      new Request(
        "https://blud.example/api/integrations/google-workspace/callback?state=state&code=code"
      )
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "https://blud.example/?google=connected"
    );
    expect(mocks.consume).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: "alice",
        providerKey: "google_workspace",
        state: "state",
      })
    );
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUserId: "alice" })
    );
    expect(mocks.exchange).toHaveBeenCalledWith(
      expect.objectContaining({ codeVerifier: "verifier" })
    );
  });

  it("rejects reused state and provider denial without exchanging a code", async () => {
    mocks.consume.mockResolvedValueOnce(null);
    expect(
      (
        await GET(
          new Request("https://blud.example/callback?state=state&code=code")
        )
      ).status
    ).toBe(400);
    expect(
      (
        await GET(
          new Request(
            "https://blud.example/callback?state=state&error=access_denied"
          )
        )
      ).status
    ).toBe(400);
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: "alice",
        providerKey: "google_workspace",
        attemptId: "attempt",
      })
    );
  });

  it("rejects a mismatched redirect URI and unauthenticated callbacks", async () => {
    mocks.consume.mockResolvedValueOnce({
      id: "attempt",
      redirectUri: "https://attacker.example",
      codeVerifier: "verifier",
    });
    expect(
      (
        await GET(
          new Request("https://blud.example/callback?state=state&code=code")
        )
      ).status
    ).toBe(400);
    expect(mocks.exchange).not.toHaveBeenCalled();
    mocks.session.mockResolvedValueOnce(null);
    expect(
      (
        await GET(
          new Request("https://blud.example/callback?state=state&code=code")
        )
      ).status
    ).toBe(401);
  });
});
