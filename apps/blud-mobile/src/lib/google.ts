/**
 * "Sign in with Google" through Supabase Auth (PKCE), with no SDK: open the
 * Supabase authorize page in the system browser, take the one-time code it
 * redirects back with, trade it for a Supabase access token, and hand that to
 * the runtime's /v1/auth/google. The runtime verifies the token itself.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import * as Crypto from "expo-crypto";
import * as WebBrowser from "expo-web-browser";

/** The Blud Supabase project (public values; the publishable key is meant for clients). */
const SUPABASE_URL = "https://ayckgdgzmpdxeyygirzc.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_2qgsJin2gVk40_7u8RJBzA_JmF8OmG1";

/** Where Supabase sends the browser after Google: the app's own scheme. */
const REDIRECT_URI = "blud://auth-callback";

function base64Url(input: string): string {
  return input.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomVerifier(): string {
  const bytes = Crypto.getRandomBytes(48);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] ?? 0);
  return base64Url(btoa(binary));
}

export class GoogleSignInCancelled extends Error {}

/**
 * Runs the Google consent flow and returns the Supabase access token for the
 * signed-in Google account. Throws GoogleSignInCancelled if the user closes the
 * browser, and an Error with a readable message on any other failure.
 */
export async function getSupabaseOAuthToken(provider: "google" | "github" = "google"): Promise<string> {
  const verifier = randomVerifier();
  const hashed = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, {
    encoding: Crypto.CryptoEncoding.BASE64
  });
  const challenge = base64Url(hashed);

  const authorizeUrl =
    SUPABASE_URL +
    "/auth/v1/authorize?provider=" + provider +
    "&redirect_to=" + encodeURIComponent(REDIRECT_URI) +
    "&code_challenge=" + encodeURIComponent(challenge) +
    "&code_challenge_method=s256";

  const result = await WebBrowser.openAuthSessionAsync(authorizeUrl, REDIRECT_URI);
  if (result.type !== "success") throw new GoogleSignInCancelled("Sign-in was cancelled.");

  let code = "";
  const query = result.url.includes("?") ? result.url.slice(result.url.indexOf("?") + 1) : "";
  const fragment = query.includes("#") ? query.slice(query.indexOf("#") + 1) : "";
  const params = new URLSearchParams(query.split("#")[0] ?? "");
  code = params.get("code") ?? "";
  const errorDescription = params.get("error_description") ?? new URLSearchParams(fragment).get("error_description") ?? "";
  if (code.length === 0) {
    throw new Error(errorDescription.length > 0 ? errorDescription : "Sign-in did not complete.");
  }

  const tokenResponse = await fetch(SUPABASE_URL + "/auth/v1/token?grant_type=pkce", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: SUPABASE_PUBLISHABLE_KEY
    },
    body: JSON.stringify({ auth_code: code, code_verifier: verifier })
  });
  const tokenBody = (await tokenResponse.json().catch(() => null)) as
    | { access_token?: unknown; error_description?: unknown; msg?: unknown }
    | null;
  if (!tokenResponse.ok) {
    const message =
      typeof tokenBody?.error_description === "string"
        ? tokenBody.error_description
        : typeof tokenBody?.msg === "string"
          ? tokenBody.msg
          : "Supabase refused the sign-in (" + tokenResponse.status + ").";
    throw new Error(message);
  }
  const accessToken = typeof tokenBody?.access_token === "string" ? tokenBody.access_token : "";
  if (accessToken.length === 0) throw new Error("Supabase did not return an access token.");
  return accessToken;
}

export const getSupabaseGoogleToken = () => getSupabaseOAuthToken("google");
