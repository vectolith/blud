/**
 * OAuth 2.0 authorization-code layer for connectors: the provider
 * registry (authorize/token endpoints, proper read+write scopes
 * matching the tools in connectors.ts, operator env names, developer-app page),
 * authorize-URL building (PKCE S256, Shopify {shop} substitution),
 * code exchange / refresh / revoke over the ConnectorFetch seam, and
 * the v3 stored-credential envelope ({v:3, oauth:{...}, fields})
 * that decodeConnectorCredential understands.
 *
 * Honesty notes, per platform:
 * - openai_compatible (user endpoint + key), plaid (Plaid Link,
 *   not redirect OAuth) and render (API keys
 *   only — Render offers no third-party OAuth for API access; its
 *   CLI device flow is first-party) have no registry entry. Trello
 *   has genuine OAuth 2.0 (Atlassian 3LO, confidential client) and
 *   is registered below. Telegram has OIDC login with the
 *   telegram:bot_access scope: the user consents to the operator's
 *   bot DMing them, so it is registered below too (operator bot
 *   token in TELEGRAM_BOT_TOKEN, like Discord). Connectors are
 *   OAuth only, so the three without a flow are legacyOnly: they take no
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
 * - Secret-optional providers (secretOptional: Linear, Trello,
 *   Calendly, Todoist) document a public-client PKCE route where
 *   the client secret may be omitted at token exchange/refresh:
 *   Linear marks client_secret optional under PKCE (exchange and
 *   refresh); Calendly requires S256 PKCE and only asks servers to
 *   also send the secret (its refresh example sends client_id
 *   only); Trello public clients have no secret and are not
 *   required to pass one to authorize or refresh; Todoist's
 *   authorization-server metadata lists token_endpoint_auth_method
 *   "none" with S256 PKCE. For these, the catalog offers the
 *   connector with the client ID alone and PKCE is mandatory;
 *   when a secret IS configured it is still sent (confidential
 *   route unchanged). Trello/Todoist apps must be registered as
 *   public clients for the secretless route to be accepted.
 * - Scopes give proper read+write access for the existing tools
 *   (audited tool-by-tool 2026-12-27); read-only connectors stay
 *   read-only where no write tool exists. Where a platform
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
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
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
  /** Provider documents a public-client PKCE route: with no secret
   * configured, exchange/refresh/revoke send client_id only (PKCE
   * verifier mandatory at exchange). A configured secret is still
   * sent exactly as before. Requires pkce: true. */
  secretOptional?: true;
  extraAuthParams?: Record<string, string>;
  /** Authorize/token URLs contain a {shop} placeholder (Shopify). */
  needsShop?: boolean;
  revokeUrl?: string;
  /** Revoke verb/shape when not a plain form POST of token+client. */
  revokeMethod?: "POST" | "DELETE";
  /** "bearer" sends the token as Authorization with no body;
   * "stripe" deauthorizes by connected-account id; "github" deletes
   * the app token; "supabase" posts client credentials +
   * refresh_token; "atlassian" posts JSON client credentials +
   * token; "dropbox" revokes with an access token (minting one
   * from the refresh token first when that is what was passed). */
  revokeAuth?: "client" | "bearer" | "stripe" | "github" | "meta" | "supabase" | "atlassian" | "dropbox";
  /** Env holding a Facebook-Login-for-Business configuration id;
   * when set, authorize uses config_id instead of raw scope. */
  configIdEnv?: string;
  /** Assumed access-token lifetime when the grant omits expires_in. */
  defaultTtlSeconds?: number;
}

/**
 * Gmail/Calendar/Drive/YouTube share ONE Google OAuth client and
 * therefore ONE grant: Google keeps a single refresh token per
 * (client, user, scope-set), so a separate consent per connector
 * invalidates the siblings' refresh tokens (live-proven 2026-12-30:
 * connecting YouTube expired Gmail/Calendar/Drive). Every Google
 * connector therefore requests the UNION of all four scope sets
 * with include_granted_scopes, and the runtime stores the resulting
 * grant as one shared credential across the family (connecting any
 * one connects all four; disconnecting any one disconnects all).
 *
 * Meta (facebook/instagram/messenger/whatsapp) shares a client too
 * but is NOT a shared grant: each connector captures different
 * credential fields at connect (Page token/id, IG business id,
 * WhatsApp phone/WABA ids), Login-for-Business config_ids scope
 * each dialog separately, and the stored long-lived/Page tokens do
 * not rotate through a shared refresh token, so per-connector rows
 * stay correct. Grant-wide revocation there is still guarded
 * (runtime hasSharedClientSibling).
 */
export const GOOGLE_SHARED_FAMILY = [
  "google_gmail",
  "google_calendar",
  "google_drive",
  "youtube"
] as const;

const GOOGLE_UNION_SCOPES = [
  // gmail.modify covers read/compose/send/labels/trash (not
  // permanent delete); same restricted tier as readonly.
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  // Full calendar scope: events CRUD + calendar list/create.
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/drive.activity.readonly",
  "https://www.googleapis.com/auth/drive.appdata",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/yt-analytics.readonly"
].join(" ");

const GOOGLE = {
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scopes: GOOGLE_UNION_SCOPES,
  pkce: true,
  appUrl: "https://console.cloud.google.com/auth/clients",
  clientIdEnv: "GOOGLE_OAUTH_CLIENT_ID",
  clientSecretEnv: "GOOGLE_OAUTH_CLIENT_SECRET",
  extraAuthParams: {
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true"
  },
  revokeUrl: "https://oauth2.googleapis.com/revoke"
};

const META_DIALOG = {
  authorizeUrl: "https://www.facebook.com/v22.0/dialog/oauth",
  tokenUrl: "https://graph.facebook.com/v22.0/oauth/access_token",
  pkce: false,
  appUrl: "https://developers.facebook.com/apps/creation/",
  clientIdEnv: "META_OAUTH_CLIENT_ID",
  clientSecretEnv: "META_OAUTH_CLIENT_SECRET",
  revokeUrl: "https://graph.facebook.com/v22.0/me/permissions",
  revokeAuth: "meta" as const,
  revokeMethod: "DELETE" as const,
  defaultTtlSeconds: 60 * 24 * 3600
};

export const OAUTH_PROVIDERS: Partial<Record<ConnectorId, OAuthProvider>> = {
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes: "repo workflow read:org write:org user gist notifications delete_repo project read:packages",
    // GitHub supports PKCE (S256) on the web flow since 2025-07; the
    // device flow ignores it. Confidential secret still sent.
    pkce: true,
    appUrl: "https://github.com/settings/applications/new",
    clientIdEnv: "GITHUB_CLIENT_ID",
    clientSecretEnv: "GITHUB_CLIENT_SECRET",
    revokeUrl: "https://api.github.com/applications/{client_id}/token",
    revokeMethod: "DELETE",
    revokeAuth: "github"
  },
  notion: {
    authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    scopes: "",
    pkce: false,
    appUrl: "https://app.notion.com/developers/connections",
    clientIdEnv: "NOTION_OAUTH_CLIENT_ID",
    clientSecretEnv: "NOTION_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    extraAuthParams: { owner: "user" },
    revokeUrl: "https://api.notion.com/v1/oauth/revoke"
  },
  slack: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    scopes:
      "channels:read,groups:read,channels:history,groups:history,chat:write,chat:write.public,users:read,users:read.email,users.profile:read,channels:manage,channels:join,groups:write,reactions:read,reactions:write,pins:read,pins:write,im:read,im:history,im:write,mpim:read,mpim:history,mpim:write,files:read,files:write,bookmarks:read,bookmarks:write,usergroups:read,usergroups:write,team:read,emoji:read",
    pkce: false,
    appUrl: "https://api.slack.com/apps",
    clientIdEnv: "SLACK_OAUTH_CLIENT_ID",
    clientSecretEnv: "SLACK_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://slack.com/api/auth.revoke"
  },
  discord: {
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    scopes: "bot identify guilds guilds.members.read",
    pkce: true,
    appUrl: "https://discord.com/developers/applications",
    clientIdEnv: "DISCORD_OAUTH_CLIENT_ID",
    clientSecretEnv: "DISCORD_OAUTH_CLIENT_SECRET",
    // View/send/embed/history/reactions/attach + manage
    // messages/channels/threads + invite + external emoji/stickers.
    // No admin/kick/ban/roles/mention-everyone (consent poison).
    extraAuthParams: { permissions: "532576332881" },
    revokeUrl: "https://discord.com/api/oauth2/token/revoke"
  },
  telegram: {
    // Telegram Login OIDC (authorization code + PKCE, Basic client
    // auth). telegram:bot_access lets the operator's bot DM the
    // consenting user; the ID token (JWKS-verified in
    // enrichOAuthGrant) carries their Telegram user id, stored as
    // the only chat the tools may message for OAuth connections.
    authorizeUrl: "https://oauth.telegram.org/auth",
    tokenUrl: "https://oauth.telegram.org/token",
    scopes: "openid profile telegram:bot_access",
    pkce: true,
    appUrl: "https://t.me/BotFather",
    clientIdEnv: "TELEGRAM_OAUTH_CLIENT_ID",
    clientSecretEnv: "TELEGRAM_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic"
    // No revoke endpoint: disconnect is local; the user can block
    // the bot / remove Web Login access in Telegram/BotFather.
  },
  spotify: {
    authorizeUrl: "https://accounts.spotify.com/authorize",
    tokenUrl: "https://accounts.spotify.com/api/token",
    scopes:
      "user-read-private user-read-email user-top-read playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-library-read user-library-modify user-read-recently-played user-read-playback-state user-read-currently-playing user-read-playback-position user-modify-playback-state user-follow-read user-follow-modify ugc-image-upload",
    pkce: true,
    appUrl: "https://developer.spotify.com/dashboard/create",
    clientIdEnv: "SPOTIFY_OAUTH_CLIENT_ID",
    clientSecretEnv: "SPOTIFY_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://accounts.spotify.com/api/token/revoke"
  },
  // Google family: identical shared grant (see GOOGLE above).
  google_gmail: { ...GOOGLE },
  google_calendar: { ...GOOGLE },
  google_drive: { ...GOOGLE },
  huggingface: {
    authorizeUrl: "https://huggingface.co/oauth/authorize",
    tokenUrl: "https://huggingface.co/oauth/token",
    // Hub read/write/manage + collections/discussions/memberships — never inference.
    scopes:
      "openid profile email read-memberships read-repos gated-repos write-repos manage-repos write-collections write-discussions webhooks",
    pkce: true,
    // HF confidential apps authenticate token requests with Basic
    // (docs: Authorization: Basic client_id:client_secret); secret in
    // body alone is rejected on refresh once the access token ages out.
    tokenAuth: "basic",
    appUrl: "https://huggingface.co/settings/applications/new",
    clientIdEnv: "HUGGINGFACE_OAUTH_CLIENT_ID",
    clientSecretEnv: "HUGGINGFACE_OAUTH_CLIENT_SECRET"
  },
  instagram: {
    ...META_DIALOG,
    configIdEnv: "META_INSTAGRAM_CONFIG_ID",
    scopes:
      "instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_insights,instagram_manage_messages,pages_show_list,pages_read_engagement,pages_read_user_content"
  },
  facebook: {
    ...META_DIALOG,
    configIdEnv: "META_FACEBOOK_CONFIG_ID",
    scopes:
      "pages_show_list,pages_read_engagement,pages_read_user_content,pages_manage_posts,pages_manage_engagement,pages_manage_metadata,read_insights"
  },
  threads: {
    // Threads has its own app id/secret, separate from the Meta app.
    authorizeUrl: "https://threads.com/oauth/authorize",
    tokenUrl: "https://graph.threads.net/oauth/access_token",
    scopes:
      "threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies,threads_delete,threads_manage_insights,threads_manage_mentions,threads_keyword_search,threads_profile_discovery",
    pkce: false,
    appUrl: "https://developers.facebook.com/apps/creation/",
    clientIdEnv: "THREADS_OAUTH_CLIENT_ID",
    clientSecretEnv: "THREADS_OAUTH_CLIENT_SECRET",
    defaultTtlSeconds: 60 * 24 * 3600
  },
  whatsapp: {
    // Embedded Signup is not plain OAuth (see header); this is the
    // Facebook dialog with WhatsApp scopes.
    ...META_DIALOG,
    configIdEnv: "META_WHATSAPP_CONFIG_ID",
    scopes: "whatsapp_business_management,whatsapp_business_messaging,business_management"
  },
  messenger: {
    ...META_DIALOG,
    configIdEnv: "META_MESSENGER_CONFIG_ID",
    scopes: "pages_messaging,pages_manage_metadata,pages_show_list,pages_read_engagement"
  },
  shopify: {
    authorizeUrl: "https://{shop}/admin/oauth/authorize",
    tokenUrl: "https://{shop}/admin/oauth/access_token",
    scopes:
      "read_products,write_products,read_orders,write_orders,read_customers,write_customers,read_inventory,write_inventory,read_locations,write_draft_orders,read_discounts,write_discounts,write_content",
    pkce: false,
    appUrl: "https://dev.shopify.com/dashboard",
    clientIdEnv: "SHOPIFY_OAUTH_CLIENT_ID",
    clientSecretEnv: "SHOPIFY_OAUTH_CLIENT_SECRET",
    needsShop: true
  },
  stripe: {
    // Stripe Connect OAuth; the connected account id arrives as
    // stripe_user_id in extra and deauthorize uses that id.
    authorizeUrl: "https://connect.stripe.com/oauth/authorize",
    tokenUrl: "https://connect.stripe.com/oauth/token",
    scopes: "read_write",
    pkce: false,
    appUrl: "https://dashboard.stripe.com/settings/connect",
    clientIdEnv: "STRIPE_OAUTH_CLIENT_ID",
    clientSecretEnv: "STRIPE_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://connect.stripe.com/oauth/deauthorize",
    revokeAuth: "stripe"
  },
  x: {
    authorizeUrl: "https://x.com/i/oauth2/authorize",
    tokenUrl: "https://api.x.com/2/oauth2/token",
    scopes:
      "tweet.read tweet.write tweet.moderate.write users.read follows.read follows.write like.read like.write bookmark.read bookmark.write list.read list.write mute.read mute.write block.read block.write dm.read dm.write offline.access",
    pkce: true,
    appUrl: "https://console.x.com",
    clientIdEnv: "X_OAUTH_CLIENT_ID",
    clientSecretEnv: "X_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    revokeUrl: "https://api.x.com/2/oauth2/revoke"
  },
  reddit: {
    authorizeUrl: "https://www.reddit.com/api/v1/authorize",
    tokenUrl: "https://www.reddit.com/api/v1/access_token",
    scopes: "identity read submit vote save edit subscribe history privatemessages mysubreddits",
    pkce: false,
    appUrl: "https://www.reddit.com/prefs/apps",
    clientIdEnv: "REDDIT_OAUTH_CLIENT_ID",
    clientSecretEnv: "REDDIT_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    extraAuthParams: { duration: "permanent" },
    revokeUrl: "https://www.reddit.com/api/v1/revoke_token"
  },
  youtube: { ...GOOGLE },
  twitch: {
    authorizeUrl: "https://id.twitch.tv/oauth2/authorize",
    tokenUrl: "https://id.twitch.tv/oauth2/token",
    scopes:
      "user:read:email user:read:follows user:read:subscriptions user:read:emotes clips:edit channel:manage:broadcast channel:manage:videos channel:manage:polls channel:manage:raids user:write:chat moderator:read:followers moderator:read:chatters moderator:manage:banned_users moderator:manage:chat_messages channel:read:subscriptions",
    pkce: true,
    appUrl: "https://dev.twitch.tv/console/apps/create",
    clientIdEnv: "TWITCH_OAUTH_CLIENT_ID",
    clientSecretEnv: "TWITCH_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://id.twitch.tv/oauth2/revoke"
  },
  linear: {
    authorizeUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    scopes: "read,write",
    pkce: true,
    appUrl: "https://linear.app/settings/api",
    clientIdEnv: "LINEAR_OAUTH_CLIENT_ID",
    clientSecretEnv: "LINEAR_OAUTH_CLIENT_SECRET",
    // Linear docs: under PKCE client_secret is optional at exchange
    // and refresh (pass client_id only).
    secretOptional: true,
    revokeUrl: "https://api.linear.app/oauth/revoke"
  },
  trello: {
    // Atlassian OAuth 2.0 (3LO). The operator registers a
    // non-Power-Up app ("My app doesn't use Power-Up capabilities")
    // so board scopes are not workspace-restricted, enables the
    // scopes below in the client config, and registers the
    // callback. Confidential client + secret when configured;
    // secretless route needs the app's security type set to public
    // (public clients have no secret and pass none to authorize or
    // refresh). Access tokens last 1h; offline_access gives a
    // rotating 90-day refresh token. Tools send Bearer when the
    // credential is an OAuth envelope (legacy key+token still works).
    authorizeUrl: "https://auth.atlassian.com/authorize",
    tokenUrl: "https://auth.atlassian.com/oauth/token",
    scopes: "read:member:trello write:member:trello read:board:trello write:board:trello read:organization:trello write:organization:trello write:board:membership:trello offline_access",
    pkce: true,
    appUrl: "https://trello.com/power-ups/admin",
    clientIdEnv: "TRELLO_OAUTH_CLIENT_ID",
    clientSecretEnv: "TRELLO_OAUTH_CLIENT_SECRET",
    secretOptional: true,
    extraAuthParams: { prompt: "consent" }
  },
  airtable: {
    authorizeUrl: "https://airtable.com/oauth2/v1/authorize",
    tokenUrl: "https://airtable.com/oauth2/v1/token",
    scopes:
      "data.records:read data.records:write data.recordComments:read data.recordComments:write schema.bases:read schema.bases:write workspacesAndBases:read user.email:read",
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
    // Supabase fixes scopes on the app (the authorize scope param is
    // deprecated); the operator selects them in the dashboard:
    // Read+Write for Auth, Database, Domains, Edge Functions,
    // Environment, Projects, Rest, Secrets, Storage, plus
    // Organizations Read (Write is N/A). Database token access is
    // Trusted-Partner-only and not used by the tools.
    scopes: "",
    pkce: true,
    appUrl: "https://supabase.com/dashboard/org/_/settings/oauth-apps",
    clientIdEnv: "SUPABASE_OAUTH_CLIENT_ID",
    clientSecretEnv: "SUPABASE_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic",
    // Revoke takes client_id/client_secret/refresh_token in the
    // form body (not Basic, not a generic token field).
    revokeUrl: "https://api.supabase.com/v1/oauth/revoke",
    revokeAuth: "supabase"
  },
  vercel: {
    // Integration OAuth; API scopes are chosen in the integrations
    // console (User/Team Read, Projects/Deployments/Domain/Global
    // Project Environment Variables/Integration Configuration
    // Read-Write for the tools), and the exchange returns
    // team_id/installation_id. No refresh token is issued; the
    // integration token is long-lived until revoked/uninstalled.
    authorizeUrl: "https://vercel.com/oauth/authorize",
    tokenUrl: "https://api.vercel.com/v2/oauth/access_token",
    scopes: "",
    pkce: false,
    appUrl: "https://vercel.com/dashboard/integrations/console",
    clientIdEnv: "VERCEL_OAUTH_CLIENT_ID",
    clientSecretEnv: "VERCEL_OAUTH_CLIENT_SECRET",
    // Best-effort: delete the token this request authenticates
    // with. If Vercel refuses for an integration token, disconnect
    // still deletes locally and the user uninstalls in Vercel.
    revokeUrl: "https://api.vercel.com/v3/user/tokens/current",
    revokeMethod: "DELETE",
    revokeAuth: "bearer"
  },
  cloudflare: {
    authorizeUrl: "https://dash.cloudflare.com/oauth2/auth",
    tokenUrl: "https://dash.cloudflare.com/oauth2/token",
    scopes:
      "user-details.read account-settings.read memberships.read zone.read dns.read dns.write workers-scripts.read workers-scripts.write workers-routes.read workers-routes.write page.read page.write cache.purge offline_access",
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
    // Permissions are fixed on the OAuth consumer itself (private
    // consumer, in a workspace the operator admins); the scope
    // param can only narrow them, so the consumer must tick the
    // matching Account/Repositories/Pull requests/Pipelines/
    // Projects permissions. Bitbucket has no token-revoke API:
    // disconnect is local, users revoke in Bitbucket account
    // settings (Access management > OAuth).
    authorizeUrl: "https://bitbucket.org/site/oauth2/authorize",
    tokenUrl: "https://bitbucket.org/site/oauth2/access_token",
    scopes: "account email repository repository:write pullrequest pullrequest:write pipeline pipeline:write project",
    pkce: false,
    appUrl: "https://bitbucket.org/{workspace}/workspace/settings/oauth-consumers",
    clientIdEnv: "BITBUCKET_OAUTH_CLIENT_ID",
    clientSecretEnv: "BITBUCKET_OAUTH_CLIENT_SECRET",
    tokenAuth: "basic"
  },
  jira: {
    authorizeUrl: "https://auth.atlassian.com/authorize",
    tokenUrl: "https://auth.atlassian.com/oauth/token",
    scopes: "read:jira-work write:jira-work read:jira-user manage:jira-project offline_access",
    pkce: false,
    appUrl: "https://developer.atlassian.com/console/myapps/",
    clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
    clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
    extraAuthParams: { audience: "api.atlassian.com", prompt: "consent" },
    // Undocumented but live-verified Atlassian endpoint: JSON
    // {client_id, client_secret, token} revokes that token family.
    // Best-effort only; failure never blocks local disconnect.
    revokeUrl: "https://auth.atlassian.com/oauth/revoke",
    revokeAuth: "atlassian"
  },
  asana: {
    authorizeUrl: "https://app.asana.com/-/oauth_authorize",
    tokenUrl: "https://app.asana.com/-/oauth_token",
    // Granular scopes; the operator creates a granular app and
    // selects the same set there.
    scopes:
      "users:read projects:read projects:write tasks:read tasks:write tasks:delete stories:read stories:write attachments:read",
    pkce: true,
    appUrl: "https://app.asana.com/0/my-apps",
    clientIdEnv: "ASANA_OAUTH_CLIENT_ID",
    clientSecretEnv: "ASANA_OAUTH_CLIENT_SECRET",
    revokeUrl: "https://app.asana.com/-/oauth_revoke"
  },
  todoist: {
    authorizeUrl: "https://app.todoist.com/oauth/authorize",
    tokenUrl: "https://api.todoist.com/oauth/access_token",
    scopes: "data:read_write,data:delete,project:delete",
    // Todoist metadata: S256 PKCE + token_endpoint_auth_method
    // "none" for public clients; the app must be registered as a
    // public client (or via dynamic registration) for secretless.
    pkce: true,
    appUrl: "https://developer.todoist.com/appconsole.html",
    clientIdEnv: "TODOIST_OAUTH_CLIENT_ID",
    clientSecretEnv: "TODOIST_OAUTH_CLIENT_SECRET",
    secretOptional: true,
    revokeUrl: "https://api.todoist.com/oauth/revoke"
  },
  dropbox: {
    authorizeUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    scopes:
      "account_info.read files.metadata.read files.metadata.write files.content.read files.content.write sharing.read sharing.write",
    // Dropbox documents PKCE S256 for the code flow; the
    // confidential secret is still sent at exchange.
    pkce: true,
    appUrl: "https://www.dropbox.com/developers/apps/create",
    clientIdEnv: "DROPBOX_OAUTH_CLIENT_ID",
    clientSecretEnv: "DROPBOX_OAUTH_CLIENT_SECRET",
    extraAuthParams: { token_access_type: "offline" },
    revokeUrl: "https://api.dropboxapi.com/2/auth/token/revoke",
    revokeAuth: "dropbox"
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
    // Granular scopes for new Marketplace apps; also selected in
    // the app config (Zoom reads scopes from there).
    scopes:
      "user:read:user meeting:read:list_meetings meeting:read:meeting meeting:write:meeting meeting:update:meeting meeting:delete:meeting meeting:read:list_past_participants meeting:read:list_registrants meeting:write:registrant cloud_recording:read:list_user_recordings cloud_recording:read:list_recording_files",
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
    // Calendly requires S256 PKCE and scoped apps get no API access
    // until scopes are both selected on the app and requested.
    scopes:
      "users:read organizations:read event_types:read event_types:write availability:read scheduled_events:read scheduled_events:write scheduling_links:write shares:write",
    pkce: true,
    appUrl: "https://developer.calendly.com",
    clientIdEnv: "CALENDLY_OAUTH_CLIENT_ID",
    clientSecretEnv: "CALENDLY_OAUTH_CLIENT_SECRET",
    // Calendly: S256 PKCE mandatory; secret sent via Basic only
    // when configured ("if your app runs on a server, also send").
    secretOptional: true,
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
  /** OIDC ID token when issued (Telegram); never stored. */
  idToken?: string;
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
  opts: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge?: string;
    shop?: string;
    /** Facebook-Login-for-Business configuration id (Meta only). */
    configId?: string;
  }
): string {
  const provider = providerOrThrow(id);
  if (provider.pkce && !opts.codeChallenge) {
    throw oauthProblem(id, "pkce challenge missing", false);
  }
  const url = new URL(substituteShop(id, provider.authorizeUrl, opts.shop));
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", opts.state);
  if (opts.configId) {
    // Login for Business: permissions live in the dashboard
    // configuration; raw scope is rejected alongside config_id.
    url.searchParams.set("config_id", opts.configId);
    url.searchParams.set("override_default_response_type", "true");
  } else if (provider.scopes) {
    url.searchParams.set("scope", provider.scopes);
  }
  for (const [key, value] of Object.entries(provider.extraAuthParams ?? {})) {
    url.searchParams.set(key, value);
  }
  if (provider.pkce) {
    url.searchParams.set("code_challenge", opts.codeChallenge as string);
    url.searchParams.set("code_challenge_method", "S256");
  }
  // Asana (and RFC 6749) want %20 between scopes, not +.
  return url.toString().replaceAll("+", "%20");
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
  "owner_id",
  "project_refs"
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
    // Provider error_description is operator gold (Google says e.g.
    // "redirect_uri_mismatch" / "The provided client secret is
    // invalid."): keep a sanitized, capped copy in the detail so
    // logs name the exact fault. Never echo credential-shaped text.
    const rawDescription =
      typeof payload.error_description === "string"
        ? payload.error_description
        : typeof asRecord(payload.error).message === "string"
          ? (asRecord(payload.error).message as string)
          : "";
    const description = rawDescription
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\b(client_secret|access_token|refresh_token|code)=[^\s&]+/gi, "$1=<redacted>")
      .trim()
      .slice(0, 200);
    throw oauthProblem(
      id,
      "status " + status + (errorCode ? " " + errorCode : "") +
        (description ? ": " + description : ""),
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
  const refreshToken =
    typeof payload.refresh_token === "string" && payload.refresh_token
      ? payload.refresh_token
      : typeof authedUser.refresh_token === "string" && authedUser.refresh_token
        ? authedUser.refresh_token
        : "";
  if (refreshToken) tokens.refreshToken = refreshToken;
  const expiresIn = Number(payload.expires_in ?? authedUser.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    tokens.expiresAt = Date.now() + expiresIn * 1000;
  } else {
    const ttl = oauthProvider(id)?.defaultTtlSeconds;
    if (ttl) tokens.expiresAt = Date.now() + ttl * 1000;
  }
  if (typeof payload.scope === "string" && payload.scope) tokens.scope = payload.scope;
  if (typeof payload.id_token === "string" && payload.id_token) tokens.idToken = payload.id_token;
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
  const headers: Record<string, string> = {
    accept: "application/json",
    // Reddit and others reject generic user agents.
    "user-agent": "blud/1.1 (personal AI assistant; +https://blud.up.railway.app)"
  };
  if (!opts.clientSecret && provider.secretOptional) {
    // Public-client PKCE route: identify by client_id only, never
    // an empty secret or empty-password Basic header.
    body.client_id = opts.clientId;
  } else if (provider.tokenAuth === "basic") {
    headers.authorization =
      "Basic " +
      Buffer.from(
        encodeURIComponent(opts.clientId) + ":" + encodeURIComponent(opts.clientSecret)
      ).toString("base64");
    // HF's token endpoint also expects client_id in the form body.
    if (id === "huggingface") body.client_id = opts.clientId;
  } else {
    body.client_id = opts.clientId;
    body.client_secret = opts.clientSecret;
  }
  // Notion and Atlassian (Trello/Jira) token endpoints take JSON
  // (Atlassian rejects form bodies); everyone else form.
  const json = id === "notion" || id === "trello" || id === "jira";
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
  const provider = providerOrThrow(id);
  if (provider.secretOptional && !opts.clientSecret && !opts.codeVerifier) {
    // Secretless exchange is only safe as public-client PKCE.
    throw oauthProblem(id, "pkce verifier missing for secretless exchange", false);
  }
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
  opts: ClientOpts & { refreshToken: string; shop?: string }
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
  opts: ClientOpts & {
    token: string;
    /** Connected-account id (Stripe stripe_user_id). */
    accountId?: string;
    shop?: string;
  }
): Promise<boolean> {
  const provider = providerOrThrow(id);
  if (!provider.revokeUrl) return false;
  const url = substituteShop(id, provider.revokeUrl, opts.shop).replace(
    "{client_id}",
    encodeURIComponent(opts.clientId)
  );
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": "blud/1.1 (personal AI assistant; +https://blud.up.railway.app)"
  };
  let body: string | undefined;
  const form = (entries: Record<string, string>) => {
    headers["content-type"] = "application/x-www-form-urlencoded";
    return new URLSearchParams(entries).toString();
  };
  const basic =
    "Basic " +
    Buffer.from(
      encodeURIComponent(opts.clientId) + ":" + encodeURIComponent(opts.clientSecret)
    ).toString("base64");
  if (provider.revokeAuth === "dropbox") {
    // Dropbox revokes the access token used to authenticate (and
    // its refresh token with it). Callers pass the refresh token
    // when one is stored, so mint a fresh access token from it
    // first; if that fails the passed token may already be an
    // access token, so try it directly.
    let accessToken = opts.token;
    try {
      accessToken = (
        await refreshOAuthToken(id, {
          clientId: opts.clientId,
          clientSecret: opts.clientSecret,
          refreshToken: opts.token,
          ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {})
        })
      ).accessToken;
    } catch {
      /* fall through with the passed token */
    }
    headers.authorization = "Bearer " + accessToken;
  } else if (provider.revokeAuth === "bearer") {
    headers.authorization = "Bearer " + opts.token;
  } else if (provider.revokeAuth === "supabase") {
    body = form({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      refresh_token: opts.token
    });
  } else if (provider.revokeAuth === "atlassian") {
    headers["content-type"] = "application/json";
    body = JSON.stringify({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      token: opts.token
    });
  } else if (provider.revokeAuth === "stripe") {
    if (!opts.accountId) return false;
    headers.authorization = "Bearer " + opts.clientSecret;
    body = form({ client_id: opts.clientId, stripe_user_id: opts.accountId });
  } else if (provider.revokeAuth === "github") {
    headers.authorization = basic;
    headers["content-type"] = "application/json";
    body = JSON.stringify({ access_token: opts.token });
  } else if (provider.revokeAuth === "meta") {
    body = form({ access_token: opts.token });
  } else if (!opts.clientSecret && provider.secretOptional) {
    body = form({ token: opts.token, client_id: opts.clientId });
  } else if (provider.tokenAuth === "basic") {
    headers.authorization = basic;
    body = form({ token: opts.token, token_type_hint: "refresh_token" });
  } else {
    body = form({
      token: opts.token,
      client_id: opts.clientId,
      client_secret: opts.clientSecret
    });
  }
  const fetchFn = opts.fetchFn ?? defaultFetch;
  let reply;
  try {
    reply = await fetchFn(url, {
      timeoutMs: 15000,
      maxBytes: 65536,
      method: provider.revokeMethod ?? "POST",
      headers,
      body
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
 * Verify a Telegram OIDC ID token against Telegram's JWKS (RS256),
 * checking issuer, audience (the operator bot/client id) and expiry.
 * Returns the claims; any failure is a classified refusal and the
 * caller stores nothing. Claims are never trusted unverified.
 */
async function verifyTelegramIdToken(
  id: string,
  fetchFn: ConnectorFetch,
  idToken: string | undefined,
  clientId: string
): Promise<Record<string, unknown>> {
  const refuse = (detail: string) =>
    grantRefusal(id, "Telegram sign-in could not be verified — try again.", detail);
  if (!idToken) throw refuse("token response carried no id_token");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw refuse("id_token is not a JWT");
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = asRecord(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as unknown);
    claims = asRecord(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown);
  } catch {
    throw refuse("id_token is not decodable");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw refuse("id_token alg/kid not accepted");
  }
  const jwks = await grantGet(id, fetchFn, "https://oauth.telegram.org/.well-known/jwks.json");
  const key = grantRows(jwks.payload.keys).find((entry) => entry.kid === header.kid);
  if (!key) throw refuse("no JWKS key for id_token kid (status " + jwks.status + ")");
  let valid = false;
  try {
    valid = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(parts[0] + "." + parts[1]),
      createPublicKey({ key: key as never, format: "jwk" }),
      Buffer.from(parts[2], "base64url")
    );
  } catch {
    valid = false;
  }
  if (!valid) throw refuse("id_token signature invalid");
  if (claims.iss !== "https://oauth.telegram.org") throw refuse("id_token issuer mismatch");
  if (String(claims.aud ?? "") !== clientId) throw refuse("id_token audience mismatch");
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
    throw refuse("id_token expired");
  }
  if (typeof claims.id !== "number") throw refuse("id_token carried no user id");
  return claims;
}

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
    /** Operator bot token (TELEGRAM_BOT_TOKEN), Telegram only. */
    telegramBotToken?: string;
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
  if (id === "telegram") {
    if (!opts.telegramBotToken) {
      throw grantRefusal(
        id,
        "Telegram needs the operator bot token (TELEGRAM_BOT_TOKEN) set on the server before it can connect.",
        "TELEGRAM_BOT_TOKEN not configured"
      );
    }
    const claims = await verifyTelegramIdToken(id, fetchFn, tokens.idToken, opts.clientId);
    fields.botToken = opts.telegramBotToken;
    fields.chatId = String(claims.id);
    const username = grantStr(claims.preferred_username);
    if (username) fields.username = username;
    const name = grantStr(claims.name);
    if (name) fields.name = name;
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
  if (id === "vercel") {
    // Exchange returns team_id; tools read fields.teamId.
    const teamId = tokens.extra?.team_id;
    if (teamId) fields.teamId = teamId;
    const installationId = tokens.extra?.installation_id;
    if (installationId) fields.installationId = installationId;
    return { tokens, fields };
  }
  if (id === "cloudflare") {
    const accounts = await grantGet(
      id,
      fetchFn,
      "https://api.cloudflare.com/client/v4/accounts",
      tokens.accessToken
    );
    const accountId = grantStr(grantRows(accounts.payload.result)[0]?.id);
    if (!accountId) {
      throw grantRefusal(
        id,
        "No Cloudflare account was granted in that sign-in — try again and choose your account.",
        "accounts returned none (status " + accounts.status + ")"
      );
    }
    fields.accountId = accountId;
    return { tokens, fields };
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
  // Declined permissions must not store as a healthy connection.
  const permissions = await grantGet(
    id,
    fetchFn,
    META_GRAPH + "/me/permissions",
    longLived
  );
  const granted = new Set(
    grantRows(permissions.payload.data)
      .filter((entry) => entry.status === "granted")
      .map((entry) => grantStr(entry.permission))
  );
  if (granted.size) {
    const required = (oauthProvider(id)?.scopes ?? "").split(",").filter(Boolean);
    const missing = required.filter((scope) => !granted.has(scope));
    if (missing.length) {
      throw grantRefusal(
        id,
        "Some permissions blud needs were not granted (" +
          missing.join(", ") +
          ") — try again and allow them all.",
        "declined permissions: " + missing.join(",")
      );
    }
  }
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
