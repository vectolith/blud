/**
 * OAuth 2.0 authorization-code layer for connectors: the provider
 * registry (authorize/token endpoints, minimal scopes matching the
 * tools in connectors.ts, operator env names, developer-app page),
 * authorize-URL building (PKCE S256, Shopify {shop} substitution),
 * code exchange / refresh / revoke over the ConnectorFetch seam, and
 * the v3 stored-credential envelope ({v:3, oauth:{...}, fields})
 * that decodeConnectorCredential understands.
 *
 * Honesty notes, per platform:
 * - telegram (bot token), openai_compatible (user endpoint + key),
 *   plaid (Plaid Link, not redirect OAuth), trello (key + token;
 *   its authorize flow is OAuth 1.0a-style token approval, not an
 *   authorization-code exchange) and render (API keys only — Render
 *   offers no third-party OAuth for API access; its CLI device flow
 *   is first-party) have no registry entry. Connectors are OAuth
 *   only, so those five are legacyOnly in the catalog: they take no
 *   new connections, and an already-stored credential keeps working
 *   until disconnected. Every other catalog connector has an entry
 *   here and is offered only when its operator env is configured
 *   (GitHub also via device sign-in with GITHUB_CLIENT_ID alone).
 * - Meta (facebook/instagram/messenger/whatsapp) tokens from the
 *   dialog are short-lived user tokens. enrichOAuthGrant (below,
 *   called by the runtime callback before verify/store) exchanges
 *   one for a long-lived token (fb_exchange_token), then captures
 *   what the tools actually use into credential fields: the Page
 *   token + pageId (facebook/messenger), plus the
 *   instagram_business_account id (instagram), or the discovered
 *   WhatsApp phoneNumberId/wabaId (whatsapp, via debug_token
 *   granular scopes, falling back to /me/businesses). When no Page
 *   or WhatsApp number exists the connect fails honestly and
 *   nothing is stored. WhatsApp's real onboarding is Embedded
 *   Signup; the registry entry registers the Facebook dialog with
 *   WhatsApp scopes as the closest plain-OAuth shape, and the
 *   discovery above is what makes that grant usable. Threads
 *   short-lived tokens are likewise exchanged (th_exchange_token).
 * - Discord's exchange returns a user token plus the guild the bot
 *   was installed into; it does not return the bot token the tools
 *   use. The operator must set DISCORD_BOT_TOKEN (the bot token
 *   from the Discord developer portal, same app as
 *   DISCORD_OAUTH_CLIENT_ID/SECRET) on the server: the catalog
 *   only offers Discord when it is set, and the callback stores it
 *   (encrypted at rest with the rest of the credential) in
 *   fields.botToken beside the guild id. Without it Discord is
 *   hidden, never a dead Connect. Slack's
 *   top-level access_token is
 *   the bot token (what the tools use); authed_user.access_token
 *   is only a fallback when no bot token was granted.
 * - Several providers issue non-expiring tokens with no refresh
 *   (GitHub OAuth apps, Slack bots, Shopify offline, Stripe
 *   Connect, Todoist, Meta). refreshOAuthToken still attempts the
 *   standard grant and surfaces the provider's refusal as a
 *   classified ConnectorProblem rather than guessing.
 * - Scopes are minimal for the existing tools. Where a platform
 *   fixes permissions on the app/integration itself (Notion,
 *   Vercel, Asana, Calendly, Supabase) scopes is empty or advisory
 *   and the operator selects the matching permissions when
 *   creating the app at appUrl.
 *
 * Credentials never appear in errors: detail carries only the HTTP
 * status and a sanitized provider error code.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { fetchLimited } from "@blud/computer/http.js";
import {
  ConnectorProblem,
  connectorDefinition,
  type ConnectorFetch,
  type ConnectorId
} from "./connectors.js";

export interface OAuthProvider {
  authorizeUrl: string;
  tokenUrl: string;
  /** Space- or comma-separated per platform convention; "" = app-fixed. */
  scopes: string;
  pkce: boolean;
  /** Exact developer page where the operator creates the OAuth app. */
  appUrl: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  /** How client credentials ride the token request. Default "body". */
  tokenAuth?: "body" | "basic";
  extraAuthParams?: Record<string, string>;
  /** Authorize/token URLs contain a {shop} placeholder (Shopify). */
  needsShop?: boolean;
  revokeUrl?: string;
}

const GOOGLE = {
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  pkce: true,
  appUrl: "https://console.cloud.google.com/apis/credentials",
  clientIdEnv: "GOOGLE_OAUTH_CLIENT_ID",
  clientSecretEnv: "GOOGLE_OAUTH_CLIENT_SECRET",
  extraAuthParams: { access_type: "offline", prompt: "consent" },
  revokeUrl: "https://oauth2.googleapis.com/revoke"
};

const META_DIALOG = {
  authorizeUrl: "https://www.facebook.com/v22.0/dialog/oauth",
  tokenUrl: "https://graph.facebook.com/v22.0/oauth/access_token",
  pkce: false,
  appUrl: "https://developers.facebook.com/apps/creation/",
  clientIdEnv: "META_OAUTH_CLIENT_ID",
  clientSecretEnv: "META_OAUTH_CLIENT_SECRET"
};

export const OAUTH_PROVIDERS: Partial<Record<ConnectorId, OAuthProvider>> = {
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: "repo read:user",
    pkce: false,
    appUrl: "https://github.com/settings/applications/new",
    clientIdEnv: "GITHUB_CLIENT_ID",
    clientSecretEnv: "GITHUB_CLIENT_SECRET"
  },
  notion: {
    authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    scopes: "",
    pkce: false,
    appUrl: "https://www.notion.so/my-integrations",
    clientIdEnv: "NOTION_OAUTH_CLIENT_ID",
    clientSecretEnv: "NOTION_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    extraAuthParams: { owner: "user" }
  },
  slack: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    scopes: "channels:read,groups:read,channels:history,groups:history,chat:write",
    pkce: false,
    appUrl: "https://api.slack.com/apps",
    clientIdEnv: "SLACK_OAUTH_CLIENT_ID",
    clientSecretEnv: "SLACK_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://slack.com/api/auth.revoke"
  },
  discord: {
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    scopes: "bot identify guilds",
    pkce: false,
    appUrl: "https://discord.com/developers/applications",
    clientIdEnv: "DISCORD_OAUTH_CLIENT_ID",
    clientSecretEnv: "DISCORD_OAUTH_CLIENT_SECRET",
    // View Channel + Send Messages + Read Message History.
    extraAuthParams: { permissions: "68608" },
    revokeUrl: "https://discord.com/api/oauth2/token/revoke"
  },
  spotify: {
    authorizeUrl: "https://accounts.spotify.com/authorize",
    tokenUrl: "https://accounts.spotify.com/api/token",
    scopes: "user-read-private user-top-read",
    pkce: true,
    appUrl: "https://developer.spotify.com/dashboard/create",
    clientIdEnv: "SPOTIFY_OAUTH_CLIENT_ID",
    clientSecretEnv: "SPOTIFY_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic"
  },
  google_gmail: {
    ...GOOGLE,
    scopes:
      "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send"
  },
  google_calendar: {
    ...GOOGLE,
    scopes: "https://www.googleapis.com/auth/calendar.events"
  },
  google_drive: {
    ...GOOGLE,
    scopes: "https://www.googleapis.com/auth/drive.readonly"
  },
  huggingface: {
    authorizeUrl: "https://huggingface.co/oauth/authorize",
    tokenUrl: "https://huggingface.co/oauth/token",
    // Hub read/write/manage only — never inference.
    scopes: "openid profile read-repos write-repos manage-repos",
    pkce: true,
    appUrl: "https://huggingface.co/settings/applications/new",
    clientIdEnv: "HUGGINGFACE_OAUTH_CLIENT_ID",
    clientSecretEnv: "HUGGINGFACE_OAUTH_CLIENT_SECRET"
  },
  instagram: {
    ...META_DIALOG,
    scopes:
      "instagram_basic,instagram_content_publish,instagram_manage_comments,pages_show_list,pages_read_engagement"
  },
  facebook: {
    ...META_DIALOG,
    scopes: "pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_engagement"
  },
  threads: {
    authorizeUrl: "https://threads.net/oauth/authorize",
    tokenUrl: "https://graph.threads.net/oauth/access_token",
    scopes:
      "threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies,threads_manage_insights",
    pkce: false,
    appUrl: "https://developers.facebook.com/apps/creation/",
    clientIdEnv: "META_OAUTH_CLIENT_ID",
    clientSecretEnv: "META_OAUTH_CLIENT_SECRET"
  },
  whatsapp: {
    // Embedded Signup is not plain OAuth (see header); this is the
    // Facebook dialog with WhatsApp scopes.
    ...META_DIALOG,
    scopes: "whatsapp_business_management,whatsapp_business_messaging,business_management"
  },
  messenger: {
    ...META_DIALOG,
    scopes: "pages_messaging,pages_manage_metadata,pages_show_list,pages_read_engagement"
  },
  shopify: {
    authorizeUrl: "https://{shop}/admin/oauth/authorize",
    tokenUrl: "https://{shop}/admin/oauth/access_token",
    scopes: "read_products,write_products,read_orders,read_customers,read_inventory",
    pkce: false,
    appUrl: "https://partners.shopify.com/",
    clientIdEnv: "SHOPIFY_OAUTH_CLIENT_ID",
    clientSecretEnv: "SHOPIFY_OAUTH_CLIENT_SECRET",
    needsShop: true
  },
  stripe: {
    // Stripe Connect OAuth; the connected account id arrives as
    // stripe_user_id in extra. Deauthorize needs that id, not the
    // token, so there is no generic revokeUrl.
    authorizeUrl: "https://connect.stripe.com/oauth/authorize",
    tokenUrl: "https://connect.stripe.com/oauth/token",
    scopes: "read_write",
    pkce: false,
    appUrl: "https://dashboard.stripe.com/settings/connect",
    clientIdEnv: "STRIPE_OAUTH_CLIENT_ID",
    clientSecretEnv: "STRIPE_OAUTH_CLIENT_SECRET"
  },
  x: {
    authorizeUrl: "https://x.com/i/oauth2/authorize",
    tokenUrl: "https://api.x.com/2/oauth2/token",
    scopes: "tweet.read tweet.write users.read offline.access",
    pkce: true,
    appUrl: "https://developer.x.com/en/portal/projects-and-apps",
    clientIdEnv: "X_OAUTH_CLIENT_ID",
    clientSecretEnv: "X_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://api.x.com/2/oauth2/revoke"
  },
  reddit: {
    authorizeUrl: "https://www.reddit.com/api/v1/authorize",
    tokenUrl: "https://www.reddit.com/api/v1/access_token",
    scopes: "identity read submit edit",
    pkce: false,
    appUrl: "https://www.reddit.com/prefs/apps",
    clientIdEnv: "REDDIT_OAUTH_CLIENT_ID",
    clientSecretEnv: "REDDIT_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    extraAuthParams: { duration: "permanent" },
    revokeUrl: "https://www.reddit.com/api/v1/revoke_token"
  },
  youtube: {
    ...GOOGLE,
    scopes: "https://www.googleapis.com/auth/youtube.readonly"
  },
  twitch: {
    authorizeUrl: "https://id.twitch.tv/oauth2/authorize",
    tokenUrl: "https://id.twitch.tv/oauth2/token",
    scopes: "user:read:email",
    pkce: false,
    appUrl: "https://dev.twitch.tv/console/apps/create",
    clientIdEnv: "TWITCH_OAUTH_CLIENT_ID",
    clientSecretEnv: "TWITCH_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://id.twitch.tv/oauth2/revoke"
  },
  linear: {
    authorizeUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    scopes: "read write",
    pkce: false,
    appUrl: "https://linear.app/settings/api",
    clientIdEnv: "LINEAR_OAUTH_CLIENT_ID",
    clientSecretEnv: "LINEAR_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://api.linear.app/oauth/revoke"
  },
  airtable: {
    authorizeUrl: "https://airtable.com/oauth2/v1/authorize",
    tokenUrl: "https://airtable.com/oauth2/v1/token",
    scopes: "data.records:read data.records:write schema.bases:read",
    pkce: true,
    appUrl: "https://airtable.com/create/oauth",
    clientIdEnv: "AIRTABLE_OAUTH_CLIENT_ID",
    clientSecretEnv: "AIRTABLE_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://airtable.com/oauth2/v1/revoke"
  },
  supabase: {
    authorizeUrl: "https://api.supabase.com/v1/oauth/authorize",
    tokenUrl: "https://api.supabase.com/v1/oauth/token",
    // Advisory: Supabase fixes scopes on the app; select these there.
    scopes:
      "organizations:read projects:read projects:write database:read secrets:read edge_functions:read",
    pkce: true,
    appUrl: "https://supabase.com/dashboard/org/_/settings/oauth-apps",
    clientIdEnv: "SUPABASE_OAUTH_CLIENT_ID",
    clientSecretEnv: "SUPABASE_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://api.supabase.com/v1/oauth/revoke"
  },
  vercel: {
    // Integration OAuth; permissions are chosen in the integrations
    // console, and the exchange returns team_id/installation_id.
    authorizeUrl: "https://vercel.com/oauth/authorize",
    tokenUrl: "https://api.vercel.com/v2/oauth/access_token",
    scopes: "",
    pkce: false,
    appUrl: "https://vercel.com/dashboard/integrations/console",
    clientIdEnv: "VERCEL_OAUTH_CLIENT_ID",
    clientSecretEnv: "VERCEL_OAUTH_CLIENT_SECRET"
  },
  cloudflare: {
    authorizeUrl: "https://dash.cloudflare.com/oauth2/auth",
    tokenUrl: "https://dash.cloudflare.com/oauth2/token",
    scopes:
      "account-settings.read zone.read dns.read dns.write workers-scripts.read page.read cache.purge offline_access",
    pkce: true,
    appUrl: "https://dash.cloudflare.com/?to=/:account/oauth-clients",
    clientIdEnv: "CLOUDFLARE_OAUTH_CLIENT_ID",
    clientSecretEnv: "CLOUDFLARE_OAUTH_CLIENT_SECRET",
    // Operator must pick client_secret_basic when creating the client.
    tokenAuth: "basic",
    revokeUrl: "https://dash.cloudflare.com/oauth2/revoke"
  },
  gitlab: {
    // gitlab.com only; self-hosted instances cannot connect (an
    // already-stored legacy token for one keeps working).
    authorizeUrl: "https://gitlab.com/oauth/authorize",
    tokenUrl: "https://gitlab.com/oauth/token",
    scopes: "api read_user",
    pkce: true,
    appUrl: "https://gitlab.com/-/user_settings/applications",
    clientIdEnv: "GITLAB_OAUTH_CLIENT_ID",
    clientSecretEnv: "GITLAB_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://gitlab.com/oauth/revoke"
  },
  bitbucket: {
    authorizeUrl: "https://bitbucket.org/site/oauth2/authorize",
    tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
    scopes: "account repository pullrequest pullrequest:write pipeline",
    pkce: false,
    appUrl: "https://bitbucket.org/account/settings/oauth-consumers",
    clientIdEnv: "BITBUCKET_OAUTH_CLIENT_ID",
    clientSecretEnv: "BITBUCKET_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic"
  },
  jira: {
    authorizeUrl: "https://auth.atlassian.com/authorize",
    tokenUrl: "https://auth.atlassian.com/oauth/token",
    scopes: "read:jira-work write:jira-work read:jira-user offline_access",
    pkce: false,
    appUrl: "https://developer.atlassian.com/console/myapps/create-3lo-app/",
    clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
    clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
    extraAuthParams: { audience: "api.atlassian.com", prompt: "consent" }
  },
  asana: {
    authorizeUrl: "https://app.asana.com/-/oauth_authorize",
    tokenUrl: "https://app.asana.com/-/oauth_token",
    scopes: "",
    pkce: false,
    appUrl: "https://app.asana.com/0/my-apps",
    clientIdEnv: "ASANA_OAUTH_CLIENT_ID",
    clientSecretEnv: "ASANA_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://app.asana.com/-/oauth_revoke"
  },
  todoist: {
    authorizeUrl: "https://todoist.com/oauth/authorize",
    tokenUrl: "https://todoist.com/oauth/access_token",
    scopes: "data:read_write data:delete",
    pkce: false,
    appUrl: "https://developer.todoist.com/appconsole.html",
    clientIdEnv: "TODOIST_OAUTH_CLIENT_ID",
    clientSecretEnv: "TODOIST_OAUTH_CLIENT_SECRET"
  },
  dropbox: {
    authorizeUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    scopes: "account_info.read files.metadata.read files.content.read files.content.write",
    pkce: false,
    appUrl: "https://www.dropbox.com/developers/apps/create",
    clientIdEnv: "DROPBOX_OAUTH_CLIENT_ID",
    clientSecretEnv: "DROPBOX_OAUTH_CLIENT_SECRET",
    extraAuthParams: { token_access_type: "offline" }
  },
  box: {
    // User-context OAuth. An already-stored service-account (CCG)
    // credential keeps working through the legacy decode path.
    authorizeUrl: "https://account.box.com/api/oauth2/authorize",
    tokenUrl: "https://api.box.com/oauth2/token",
    scopes: "root_readwrite",
    pkce: false,
    appUrl: "https://app.box.com/developers/console",
    clientIdEnv: "BOX_OAUTH_CLIENT_ID",
    clientSecretEnv: "BOX_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://api.box.com/oauth2/revoke"
  },
  zoom: {
    authorizeUrl: "https://zoom.us/oauth/authorize",
    tokenUrl: "https://zoom.us/oauth/token",
    scopes: "meeting:read meeting:write user:read",
    pkce: false,
    appUrl: "https://marketplace.zoom.us/develop/create",
    clientIdEnv: "ZOOM_OAUTH_CLIENT_ID",
    clientSecretEnv: "ZOOM_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://zoom.us/oauth/revoke"
  },
  calendly: {
    authorizeUrl: "https://auth.calendly.com/oauth/authorize",
    tokenUrl: "https://auth.calendly.com/oauth/token",
    scopes: "",
    pkce: false,
    appUrl: "https://calendly.com/integrations/api_webhooks",
    clientIdEnv: "CALENDLY_OAUTH_CLIENT_ID",
    clientSecretEnv: "CALENDLY_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://auth.calendly.com/oauth/revoke"
  }
};

export function oauthProvider(id: string): OAuthProvider | undefined {
  return OAUTH_PROVIDERS[id as ConnectorId];
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt?: number;
  scope?: string;
  /** Whitelisted id-ish response fields (shop, workspace_id, …). */
  extra?: Record<string, string>;
}

const defaultFetch: ConnectorFetch = (url, options) => fetchLimited(url, options);

function oauthProblem(id: string, detail: string, retryable: boolean): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_oauth_failed",
    "Connecting " + name + " didn't complete — try again.",
    { action: "connect_" + id, retryable, detail }
  );
}

function providerOrThrow(id: string): OAuthProvider {
  const provider = oauthProvider(id);
  if (!provider) throw oauthProblem(id, "no oauth provider registered", false);
  return provider;
}

/** Normalize a shop host for {shop} substitution; throws when unusable. */
function normalizeShop(id: string, shop: string | undefined): string {
  const host = (shop ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(host)) {
    throw oauthProblem(id, "shop domain required", false);
  }
  return host;
}

function substituteShop(id: string, url: string, shop: string | undefined): string {
  if (!url.includes("{shop}")) return url;
  return url.replaceAll("{shop}", normalizeShop(id, shop));
}

export function buildAuthorizeUrl(
  id: string,
  opts: { clientId: string; redirectUri: string; state: string; codeChallenge?: string; shop?: string }
): string {
  const provider = providerOrThrow(id);
  const url = new URL(substituteShop(id, provider.authorizeUrl, opts.shop));
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", opts.state);
  if (provider.scopes) url.searchParams.set("scope", provider.scopes);
  for (const [key, value] of Object.entries(provider.extraAuthParams ?? {})) {
    url.searchParams.set(key, value);
  }
  if (provider.pkce && opts.codeChallenge) {
    url.searchParams.set("code_challenge", opts.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

/** Id-ish token-response fields worth keeping beside the token. */
const EXTRA_KEYS = [
  "shop",
  "workspace_id",
  "workspace_name",
  "bot_id",
  "team_id",
  "team_name",
  "guild_id",
  "stripe_user_id",
  "user_id",
  "installation_id",
  "account_id",
  "organization_id",
  "org_id",
  "cloud_id",
  "site_id",
  "enterprise_id",
  "bot_user_id",
  "app_id",
  "owner_id"
];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseTokenBody(text: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    // GitHub answers form-encoded unless JSON was requested.
    return Object.fromEntries(new URLSearchParams(text));
  }
}

function providerErrorCode(payload: Record<string, unknown>): string {
  const error = payload.error;
  const raw =
    typeof error === "string"
      ? error
      : typeof asRecord(error).code === "string"
        ? (asRecord(error).code as string)
        : typeof payload.error_code === "string"
          ? payload.error_code
          : "";
  return raw.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 80);
}

function tokensFromPayload(
  id: string,
  status: number,
  payload: Record<string, unknown>,
  seedExtra: Record<string, string>
): OAuthTokens {
  const errorCode = providerErrorCode(payload);
  if (status >= 400 || errorCode || payload.ok === false) {
    throw oauthProblem(
      id,
      "status " + status + (errorCode ? " " + errorCode : ""),
      status >= 500
    );
  }
  const authedUser = asRecord(payload.authed_user);
  const accessToken =
    typeof payload.access_token === "string" && payload.access_token
      ? payload.access_token
      : typeof authedUser.access_token === "string"
        ? authedUser.access_token
        : "";
  if (!accessToken) throw oauthProblem(id, "status " + status + " no access token", false);
  const tokens: OAuthTokens = { accessToken };
  if (typeof payload.refresh_token === "string" && payload.refresh_token) {
    tokens.refreshToken = payload.refresh_token;
  }
  const expiresIn = Number(payload.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    tokens.expiresAt = Date.now() + expiresIn * 1000;
  }
  if (typeof payload.scope === "string" && payload.scope) tokens.scope = payload.scope;
  const extra: Record<string, string> = { ...seedExtra };
  for (const key of EXTRA_KEYS) {
    const value = payload[key];
    if (typeof value === "string" && value) extra[key] = value;
    else if (typeof value === "number") extra[key] = String(value);
  }
  // Nested id objects: Slack team, Discord guild, Slack authed_user.
  const team = asRecord(payload.team);
  if (typeof team.id === "string") extra.team_id = team.id;
  if (typeof team.name === "string") extra.team_name = team.name;
  const guild = asRecord(payload.guild);
  if (typeof guild.id === "string") extra.guild_id = guild.id;
  if (typeof authedUser.id === "string") extra.authed_user_id = authedUser.id;
  if (Object.keys(extra).length) tokens.extra = extra;
  return tokens;
}

interface ClientOpts {
  clientId: string;
  clientSecret: string;
  fetchFn?: ConnectorFetch;
}

async function tokenRequest(
  id: string,
  params: Record<string, string>,
  opts: ClientOpts & { shop?: string }
): Promise<OAuthTokens> {
  const provider = providerOrThrow(id);
  const url = substituteShop(id, provider.tokenUrl, opts.shop);
  const body: Record<string, string> = { ...params };
  const headers: Record<string, string> = { accept: "application/json" };
  if (provider.tokenAuth === "basic") {
    headers.authorization =
      "Basic " + Buffer.from(opts.clientId + ":" + opts.clientSecret).toString("base64");
  } else {
    body.client_id = opts.clientId;
    body.client_secret = opts.clientSecret;
  }
  // Notion's token endpoint is JSON-only; everyone else takes form.
  const json = id === "notion";
  headers["content-type"] = json ? "application/json" : "application/x-www-form-urlencoded";
  const fetchFn = opts.fetchFn ?? defaultFetch;
  let reply;
  try {
    reply = await fetchFn(url, {
      timeoutMs: 15000,
      maxBytes: 65536,
      method: "POST",
      headers,
      body: json ? JSON.stringify(body) : new URLSearchParams(body).toString()
    });
  } catch {
    throw oauthProblem(id, "network", true);
  }
  const seedExtra: Record<string, string> =
    provider.needsShop && opts.shop ? { shop: normalizeShop(id, opts.shop) } : {};
  return tokensFromPayload(id, reply.status, parseTokenBody(reply.text), seedExtra);
}

export async function exchangeOAuthCode(
  id: string,
  opts: ClientOpts & {
    code: string;
    redirectUri: string;
    codeVerifier?: string;
    shop?: string;
  }
): Promise<OAuthTokens> {
  const params: Record<string, string> = {
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: opts.redirectUri
  };
  if (opts.codeVerifier) params.code_verifier = opts.codeVerifier;
  return tokenRequest(id, params, opts);
}

export async function refreshOAuthToken(
  id: string,
  opts: ClientOpts & { refreshToken: string }
): Promise<OAuthTokens> {
  return tokenRequest(
    id,
    { grant_type: "refresh_token", refresh_token: opts.refreshToken },
    opts
  );
}

/**
 * Best-effort revocation. False when the platform has no generic
 * revoke endpoint or refuses; network failure is a classified
 * retryable problem so callers can tell "unreachable" from "refused".
 */
export async function revokeOAuthToken(
  id: string,
  opts: ClientOpts & { token: string }
): Promise<boolean> {
  const provider = providerOrThrow(id);
  if (!provider.revokeUrl) return false;
  const body: Record<string, string> = { token: opts.token, client_id: opts.clientId };
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded"
  };
  if (provider.tokenAuth === "basic") {
    headers.authorization =
      "Basic " + Buffer.from(opts.clientId + ":" + opts.clientSecret).toString("base64");
  } else {
    body.client_secret = opts.clientSecret;
  }
  const fetchFn = opts.fetchFn ?? defaultFetch;
  let reply;
  try {
    reply = await fetchFn(provider.revokeUrl, {
      timeoutMs: 15000,
      maxBytes: 65536,
      method: "POST",
      headers,
      body: new URLSearchParams(body).toString()
    });
  } catch {
    throw oauthProblem(id, "network", true);
  }
  return reply.status >= 200 && reply.status < 300;
}


/* Grant enrichment -------------------------------------------------------- */

/**
 * What enrichOAuthGrant returns: possibly-replaced tokens (Meta /
 * Threads long-lived exchange) plus credential fields captured at
 * connect time (Page token/id, WhatsApp ids, Jira cloudId, Twitch
 * client id, Discord bot token) that verify/tools read beside the
 * envelope token.
 */
export interface OAuthGrantEnrichment {
  tokens: OAuthTokens;
  fields: Record<string, string>;
}

function grantRefusal(id: string, message: string, detail: string): ConnectorProblem {
  return new ConnectorProblem(id + "_oauth_failed", message, {
    action: "connect_" + id,
    retryable: false,
    detail
  });
}

function grantStr(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function grantRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
      )
    : [];
}

/** One enrichment GET. Detail carries status only — never the URL
 * (Meta exchange URLs carry tokens in the query by Meta's design). */
async function grantGet(
  id: string,
  fetchFn: ConnectorFetch,
  url: string,
  token?: string
): Promise<{ status: number; data: unknown; payload: Record<string, unknown> }> {
  let reply;
  try {
    reply = await fetchFn(url, {
      timeoutMs: 15000,
      maxBytes: 262144,
      method: "GET",
      headers: {
        accept: "application/json",
        ...(token ? { authorization: "Bearer " + token } : {})
      }
    });
  } catch {
    throw oauthProblem(id, "network", true);
  }
  let data: unknown = null;
  try {
    data = JSON.parse(reply.text) as unknown;
  } catch {
    data = null;
  }
  return { status: reply.status, data, payload: asRecord(data) };
}

const META_GRAPH = "https://graph.facebook.com/v22.0";

/**
 * Make an exchanged grant usable by the connector tools, before
 * verify-before-store. Platforms whose tools need more than the
 * dialog token capture it here; a grant that cannot be made usable
 * (no Page, no WhatsApp number, no Jira site, no Discord bot token
 * configured) throws a classified ConnectorProblem and the caller
 * stores nothing. Every other platform passes through unchanged.
 */
export async function enrichOAuthGrant(
  id: string,
  tokens: OAuthTokens,
  opts: {
    clientId: string;
    clientSecret: string;
    fetchFn?: ConnectorFetch;
    /** Operator bot token (DISCORD_BOT_TOKEN), Discord only. */
    discordBotToken?: string;
  }
): Promise<OAuthGrantEnrichment> {
  const fetchFn = opts.fetchFn ?? defaultFetch;
  const fields: Record<string, string> = {};
  if (id === "twitch") {
    // Helix requires Client-Id beside the Bearer token; the client
    // id is public, so it rides in credential fields.
    fields.clientId = opts.clientId;
    return { tokens, fields };
  }
  if (id === "discord") {
    if (!opts.discordBotToken) {
      throw grantRefusal(
        id,
        "Discord needs the operator bot token (DISCORD_BOT_TOKEN) set on the server before it can connect.",
        "DISCORD_BOT_TOKEN not configured"
      );
    }
    fields.botToken = opts.discordBotToken;
    if (tokens.extra?.guild_id) fields.guildId = tokens.extra.guild_id;
    return { tokens, fields };
  }
  if (id === "jira") {
    const resources = await grantGet(
      id,
      fetchFn,
      "https://api.atlassian.com/oauth/token/accessible-resources",
      tokens.accessToken
    );
    const first = grantRows(resources.data)[0];
    const cloudId = grantStr(first?.id);
    if (!cloudId) {
      throw grantRefusal(
        id,
        "No Jira site was granted in that sign-in — try again and choose your Jira site.",
        "accessible-resources returned no site (status " + resources.status + ")"
      );
    }
    fields.cloud_id = cloudId;
    fields.cloudId = cloudId;
    const siteUrl = grantStr(first?.url);
    if (siteUrl) fields.site = siteUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    return { tokens, fields };
  }
  if (id === "threads") {
    const url =
      "https://graph.threads.net/access_token?" +
      new URLSearchParams({
        grant_type: "th_exchange_token",
        client_secret: opts.clientSecret,
        access_token: tokens.accessToken
      }).toString();
    const reply = await grantGet(id, fetchFn, url);
    const longLived = grantStr(reply.payload.access_token);
    if (!longLived) {
      throw oauthProblem(id, "status " + reply.status + " long-lived exchange failed", reply.status >= 500);
    }
    const expiresIn = Number(reply.payload.expires_in);
    return {
      tokens: {
        ...tokens,
        accessToken: longLived,
        ...(Number.isFinite(expiresIn) && expiresIn > 0
          ? { expiresAt: Date.now() + expiresIn * 1000 }
          : {})
      },
      fields
    };
  }
  if (!["facebook", "instagram", "messenger", "whatsapp"].includes(id)) {
    return { tokens, fields };
  }
  // Meta: short-lived dialog token -> long-lived user token.
  const exchangeUrl =
    META_GRAPH +
    "/oauth/access_token?" +
    new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      fb_exchange_token: tokens.accessToken
    }).toString();
  const exchange = await grantGet(id, fetchFn, exchangeUrl);
  const longLived = grantStr(exchange.payload.access_token);
  if (!longLived) {
    throw oauthProblem(
      id,
      "status " + exchange.status + " long-lived exchange failed",
      exchange.status >= 500
    );
  }
  const expiresIn = Number(exchange.payload.expires_in);
  const next: OAuthTokens = {
    ...tokens,
    accessToken: longLived,
    ...(Number.isFinite(expiresIn) && expiresIn > 0
      ? { expiresAt: Date.now() + expiresIn * 1000 }
      : {})
  };
  if (id === "whatsapp") {
    return { tokens: next, fields: await discoverWhatsApp(id, fetchFn, longLived, opts) };
  }
  // Facebook / Messenger / Instagram act as a Page: capture the
  // Page token (which does not expire while the grant lives).
  const accounts = await grantGet(
    id,
    fetchFn,
    META_GRAPH + "/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}",
    longLived
  );
  const pages = grantRows(accounts.payload.data);
  const page =
    id === "instagram"
      ? pages.find((entry) => grantStr(asRecord(entry.instagram_business_account).id))
      : pages[0];
  const pageId = grantStr(page?.id);
  const pageToken = grantStr(page?.access_token);
  if (!pageId || !pageToken) {
    throw grantRefusal(
      id,
      id === "instagram"
        ? "No Instagram professional account linked to a Facebook Page was found in that sign-in. Link one to your Page, then try again."
        : "No Facebook Page was granted in that sign-in — try again and choose your Page.",
      "me/accounts returned no usable page (status " + accounts.status + ")"
    );
  }
  fields.pageId = pageId;
  fields.pageToken = pageToken;
  fields.token = pageToken;
  if (id === "instagram") {
    const igId = grantStr(asRecord(page?.instagram_business_account).id) as string;
    fields.instagramBusinessAccountId = igId;
    fields.igId = igId;
  }
  return { tokens: next, fields };
}

/**
 * Find the WhatsApp Business phone number behind a grant:
 * debug_token granular scopes name the granted WABA ids; failing
 * that, /me/businesses lists them. First phone number wins.
 */
async function discoverWhatsApp(
  id: string,
  fetchFn: ConnectorFetch,
  longLived: string,
  opts: { clientId: string; clientSecret: string }
): Promise<Record<string, string>> {
  const wabaIds: string[] = [];
  try {
    const debug = await grantGet(
      id,
      fetchFn,
      META_GRAPH +
        "/debug_token?" +
        new URLSearchParams({
          input_token: longLived,
          access_token: opts.clientId + "|" + opts.clientSecret
        }).toString()
    );
    for (const scope of grantRows(asRecord(debug.payload.data).granular_scopes)) {
      if ((grantStr(scope.scope) ?? "").startsWith("whatsapp_")) {
        for (const target of Array.isArray(scope.target_ids) ? scope.target_ids : []) {
          if (typeof target === "string" && target) wabaIds.push(target);
        }
      }
    }
  } catch {
    /* debug_token is best-effort; businesses below is the fallback */
  }
  if (!wabaIds.length) {
    const businesses = await grantGet(
      id,
      fetchFn,
      META_GRAPH +
        "/me/businesses?fields=id,name,whatsapp_business_accounts{id,name}," +
        "owned_whatsapp_business_accounts{id,name},client_whatsapp_business_accounts{id,name}",
      longLived
    );
    for (const business of grantRows(businesses.payload.data)) {
      for (const key of [
        "whatsapp_business_accounts",
        "owned_whatsapp_business_accounts",
        "client_whatsapp_business_accounts"
      ]) {
        for (const account of grantRows(asRecord(business[key]).data)) {
          const wabaId = grantStr(account.id);
          if (wabaId) wabaIds.push(wabaId);
        }
      }
    }
  }
  for (const wabaId of [...new Set(wabaIds)]) {
    const phones = await grantGet(
      id,
      fetchFn,
      META_GRAPH +
        "/" +
        encodeURIComponent(wabaId) +
        "/phone_numbers?fields=id,display_phone_number,verified_name",
      longLived
    );
    const phoneNumberId = grantStr(grantRows(phones.payload.data)[0]?.id);
    if (phoneNumberId) {
      return { phoneNumberId, wabaId, token: longLived };
    }
  }
  throw grantRefusal(
    id,
    "No WhatsApp Business phone number was found for that sign-in. Add a number to your WhatsApp Business account in Meta Business settings, then try again.",
    "whatsapp discovery found no phone number"
  );
}

/** Stored form: JSON {v:3, oauth:{...}, fields} (encrypted at rest). */
export function encodeOAuthCredential(
  tokens: OAuthTokens,
  fields?: Record<string, string>
): string {
  const oauth: Record<string, unknown> = { accessToken: tokens.accessToken };
  if (tokens.refreshToken) oauth.refreshToken = tokens.refreshToken;
  if (tokens.expiresAt) oauth.expiresAt = tokens.expiresAt;
  if (tokens.scope) oauth.scope = tokens.scope;
  if (tokens.extra && Object.keys(tokens.extra).length) oauth.extra = tokens.extra;
  return JSON.stringify({ v: 3, oauth, fields: fields ?? {} });
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(asRecord(value))) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

export function parseOAuthCredential(
  stored: string
): (OAuthTokens & { fields: Record<string, string> }) | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(stored) as unknown);
  } catch {
    return null;
  }
  const oauth = asRecord(parsed.oauth);
  if (parsed.v !== 3 || typeof oauth.accessToken !== "string" || !oauth.accessToken) {
    return null;
  }
  const tokens: OAuthTokens & { fields: Record<string, string> } = {
    accessToken: oauth.accessToken,
    fields: stringRecord(parsed.fields)
  };
  if (typeof oauth.refreshToken === "string" && oauth.refreshToken) {
    tokens.refreshToken = oauth.refreshToken;
  }
  if (typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt)) {
    tokens.expiresAt = oauth.expiresAt;
  }
  if (typeof oauth.scope === "string" && oauth.scope) tokens.scope = oauth.scope;
  const extra = stringRecord(oauth.extra);
  if (Object.keys(extra).length) tokens.extra = extra;
  return tokens;
}
