import { describe, expect, it, vi } from "vitest";
import {
  exchangeGoogleCode,
  fetchGoogleAccount,
  googleAuthorizationUrl,
  refreshGoogleToken,
  revokeGoogleToken,
} from "./oauth";
import { googleWorkspaceScopes } from "@shared/google-workspace/connection";

const token = {
  access_token: "access",
  refresh_token: "refresh",
  expires_in: 3600,
  scope: googleWorkspaceScopes.join(" "),
  token_type: "Bearer",
};

describe("Google Workspace OAuth", () => {
  it("uses state, PKCE, offline access and the configured scopes", () => {
    const url = googleAuthorizationUrl({
      clientId: "client",
      redirectUri: "https://blud.example/callback",
      state: "state",
      codeChallenge: "challenge",
    });
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("scope")).toBe(googleWorkspaceScopes.join(" "));
  });

  it("exchanges and refreshes tokens without exposing credentials in URLs", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(token));
    await expect(
      exchangeGoogleCode({
        clientId: "client",
        clientSecret: "secret",
        code: "code",
        redirectUri: "https://blud.example/callback",
        codeVerifier: "verifier",
        fetcher,
      })
    ).resolves.toEqual(token);
    await refreshGoogleToken({
      clientId: "client",
      clientSecret: "secret",
      refreshToken: "refresh",
      fetcher,
    });
    expect(
      fetcher.mock.calls.every(
        ([url]) => url === "https://oauth2.googleapis.com/token"
      )
    ).toBe(true);
    const body = fetcher.mock.calls[0]?.[1]?.body;
    expect(body).toBeInstanceOf(URLSearchParams);
    if (!(body instanceof URLSearchParams))
      throw new Error("Missing token request body.");
    expect(body.get("code_verifier")).toBe("verifier");
  });

  it("distinguishes revoked grants from transient failures", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: "invalid_grant" }, { status: 400 })
      );
    await expect(
      refreshGoogleToken({
        clientId: "client",
        clientSecret: "secret",
        refreshToken: "refresh",
        fetcher,
      })
    ).rejects.toMatchObject({ reauthorizationRequired: true });
    fetcher.mockResolvedValue(
      Response.json({ error: "server_error" }, { status: 503 })
    );
    await expect(
      refreshGoogleToken({
        clientId: "client",
        clientSecret: "secret",
        refreshToken: "refresh",
        fetcher,
      })
    ).rejects.toMatchObject({ reauthorizationRequired: false });
  });

  it("requires a verified account and confirms remote revocation", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        sub: "subject",
        email: "person@example.com",
        email_verified: true,
      })
    );
    await expect(fetchGoogleAccount("access", fetcher)).resolves.toMatchObject({
      sub: "subject",
    });
    fetcher.mockResolvedValue(
      Response.json({
        sub: "subject",
        email: "person@example.com",
        email_verified: false,
      })
    );
    await expect(fetchGoogleAccount("access", fetcher)).rejects.toThrow(
      "invalid"
    );
    fetcher.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(
      revokeGoogleToken("refresh", fetcher)
    ).resolves.toBeUndefined();
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(
      "https://oauth2.googleapis.com/revoke"
    );
  });
});
