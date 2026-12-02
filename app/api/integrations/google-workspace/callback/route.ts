import { getAuthSession } from "@db/services/auth/session";
import {
  consumeAuthorizationAttempt,
  failAuthorizationAttempt,
} from "@db/services/integrations/authorization";
import { saveGoogleConnection } from "@db/services/integrations/google-workspace";
import { getIntegrationCredentialKeyring } from "../../../../../integrations/credential-keyring";
import {
  exchangeGoogleCode,
  fetchGoogleAccount,
} from "../../../../../integrations/google-workspace/oauth";
import { env } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";

const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};

export async function GET(request: Request) {
  const session = await getAuthSession(request.headers);
  if (!session)
    return new Response("Sign in again to connect Google.", {
      status: 401,
      headers,
    });
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET) {
    return new Response("Google Workspace is not configured.", {
      status: 503,
      headers,
    });
  }
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!state)
    return new Response("Google authorization failed.", {
      status: 400,
      headers,
    });
  let attemptId: string | undefined;
  try {
    const keyring = await getIntegrationCredentialKeyring();
    const attempt = await consumeAuthorizationAttempt({
      ownerUserId: session.user.id,
      providerKey: "google_workspace",
      state,
      keyring,
    });
    if (!attempt)
      return new Response("Google authorization failed.", {
        status: 400,
        headers,
      });
    attemptId = attempt.id;
    const expected = new URL(
      "/api/integrations/google-workspace/callback",
      applicationOrigin()
    ).href;
    if (
      attempt.redirectUri !== expected ||
      url.searchParams.has("error") ||
      !code ||
      code.length > 2048
    ) {
      await failAuthorizationAttempt({
        ownerUserId: session.user.id,
        providerKey: "google_workspace",
        attemptId,
      });
      return new Response("Google authorization failed.", {
        status: 400,
        headers,
      });
    }
    const token = await exchangeGoogleCode({
      clientId: env.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      code,
      redirectUri: attempt.redirectUri,
      codeVerifier: attempt.codeVerifier,
    });
    const account = await fetchGoogleAccount(token.access_token);
    await saveGoogleConnection({
      ownerUserId: session.user.id,
      account,
      token,
      keyring,
    });
    return new Response(null, {
      status: 303,
      headers: {
        ...headers,
        location: new URL("/?google=connected", applicationOrigin()).href,
      },
    });
  } catch (error) {
    if (attemptId) {
      await failAuthorizationAttempt({
        ownerUserId: session.user.id,
        providerKey: "google_workspace",
        attemptId,
      });
    }
    console.error(
      "Google authorization failed.",
      error instanceof Error ? error.name : "UnknownError"
    );
    return new Response("Google authorization failed.", {
      status: 503,
      headers,
    });
  }
}
