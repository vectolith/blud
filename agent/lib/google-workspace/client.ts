import { auth } from "@googleapis/gmail";
import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { getGoogleAccessToken } from "@db/services/integrations/google-workspace";
import { getIntegrationCredentialKeyring } from "../../../integrations/credential-keyring";
import { env } from "@shared/environment";
import { betterAuthUserId } from "@shared/identity/access-scope";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";

export async function withGoogleAuth<T>(
  ctx: ToolContext,
  execute: (authClient: InstanceType<typeof auth.OAuth2>) => Promise<T>
) {
  const principal = ctx.session.auth.current;
  if (principal?.principalType !== "user") {
    throw new Error("Google Workspace requires an authenticated Blud user.");
  }
  const { GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET } = env;
  if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET) {
    throw new Error("Google Workspace is not configured.");
  }
  const token = await getGoogleAccessToken({
    ownerUserId: betterAuthUserId(scopeFromPrincipal(principal)),
    clientId: GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: GOOGLE_OAUTH_CLIENT_SECRET,
    keyring: await getIntegrationCredentialKeyring(),
    signal: ctx.abortSignal,
  });
  if (!token)
    throw new Error("Connect Google Workspace before using this tool.");
  const authClient = new auth.OAuth2();
  authClient.setCredentials({ access_token: token });

  try {
    return await execute(authClient);
  } catch (error) {
    if (googleApiErrorStatus(error) === 401) {
      throw new Error(
        "Google Workspace authorization expired. Reconnect the account.",
        { cause: error }
      );
    }
    throw error;
  }
}

const googleApiErrorSchema = z.object({
  response: z.object({ status: z.number() }),
});

export function googleApiErrorStatus(cause: unknown) {
  const result = googleApiErrorSchema.safeParse(cause);
  return result.success ? result.data.response.status : undefined;
}
