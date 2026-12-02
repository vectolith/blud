import { z } from "zod";
import { googleWorkspaceScopes } from "@shared/google-workspace/connection";

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().min(1),
  token_type: z.string().regex(/^bearer$/iu),
});

const accountSchema = z.object({
  sub: z.string().min(1),
  email: z.email(),
  email_verified: z.literal(true),
});

export type GoogleToken = z.infer<typeof tokenSchema>;
export type GoogleAccount = z.infer<typeof accountSchema>;

export class GoogleOAuthError extends Error {
  constructor(
    message: string,
    readonly reauthorizationRequired = false,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "GoogleOAuthError";
  }
}

export function googleAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: googleWorkspaceScopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url;
}

export async function exchangeGoogleCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetcher?: typeof fetch;
}) {
  return requestToken(
    new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      grant_type: "authorization_code",
    }),
    input.fetcher ?? fetch
  );
}

export async function refreshGoogleToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}) {
  return requestToken(
    new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      refresh_token: input.refreshToken,
      grant_type: "refresh_token",
    }),
    input.fetcher ?? fetch,
    input.signal
  );
}

async function requestToken(
  body: URLSearchParams,
  fetcher: typeof fetch,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetcher("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      cache: "no-store",
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new GoogleOAuthError("Google token service is unavailable.", false, {
      cause: error,
    });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new GoogleOAuthError(
      "Google returned an invalid token response.",
      false,
      {
        cause: error,
      }
    );
  }
  if (!response.ok) {
    const parsedError = z.object({ error: z.string() }).safeParse(payload);
    throw new GoogleOAuthError(
      "Google rejected the token request.",
      parsedError.success && parsedError.data.error === "invalid_grant"
    );
  }
  const parsed = tokenSchema.safeParse(payload);
  if (!parsed.success) {
    throw new GoogleOAuthError("Google returned an invalid token response.");
  }
  return parsed.data;
}

export async function fetchGoogleAccount(
  token: string,
  fetcher: typeof fetch = fetch
) {
  const response = await fetcher(
    "https://openidconnect.googleapis.com/v1/userinfo",
    {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    }
  );
  if (!response.ok)
    throw new GoogleOAuthError("Google account verification failed.");
  const payload: unknown = await response.json();
  const parsed = accountSchema.safeParse(payload);
  if (!parsed.success)
    throw new GoogleOAuthError("Google account response is invalid.");
  return parsed.data;
}

export async function revokeGoogleToken(
  token: string,
  fetcher: typeof fetch = fetch
) {
  const response = await fetcher("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new GoogleOAuthError("Google did not confirm revocation.");
}
