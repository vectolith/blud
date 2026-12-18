/**
 * Connectors: real, per-account links to external platforms (Notion,
 * Slack, Telegram, Discord, Spotify, Google, Hugging Face, an
 * OpenAI-compatible endpoint, and GitHub via tools/github.ts).
 *
 * Honesty rules, enforced here and in the runtime's connector service:
 * - A connector is "connected" only after a live API call with the
 *   user's own credential succeeded; the credential is stored
 *   encrypted by the runtime and only ever resolved for the account
 *   that owns the turn (ToolContext.connectionToken).
 * - Platforms that need an operator-registered OAuth app for a durable
 *   sign-in (Spotify, Google) report needs_setup until that app is
 *   configured. A user-pasted access token still works and is verified
 *   live, but setupSteps say plainly that it expires (~1 hour) — it is
 *   never presented as a durable OAuth connection.
 * - Every request goes to a fixed provider host, except the
 *   OpenAI-compatible connector whose base URL the user supplies.
 *   That one is https-only and every request rides fetchLimited
 *   (SSRF-guarded, DNS-pinned, credential headers dropped on
 *   cross-origin redirects), so private/loopback/metadata addresses
 *   are refused at connect, test and tool time alike.
 * - Credentials never appear in tool results, errors or logs. The
 *   Telegram bot token rides in the request path (that is Telegram's
 *   API shape), so error detail here never includes a request URL.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { isIP } from "node:net";
import { fetchLimited, isBlockedAddress, type FetchResult } from "@blud/computer/http.js";
import { ToolError, numberArg, stringArg, type ToolContext, type ToolRegistry } from "../tools.js";

export type ConnectorId =
  | "github"
  | "notion"
  | "slack"
  | "telegram"
  | "discord"
  | "spotify"
  | "google_gmail"
  | "google_calendar"
  | "google_drive"
  | "huggingface"
  | "openai_compatible";

export type ConnectorAuth = "oauth" | "api_key" | "token" | "bot_token";

export interface ConnectorDefinition {
  id: ConnectorId;
  name: string;
  description: string;
  /** Icon key for clients (they map it to their own icon set). */
  icon: string;
  auth: ConnectorAuth;
  /** Agent tools this connector provides once connected. */
  tools: string[];
  /** Exact steps to connect, shown by clients verbatim. */
  setupSteps: string[];
  /**
   * Operator env vars that must be set for a durable OAuth sign-in.
   * When any is missing (and the account has not connected with a
   * pasted token) the connector reports needs_setup, never available.
   */
  operatorEnv?: string[];
  /** A user-pasted token/key can connect this today (verified live). */
  tokenPaste: boolean;
}

export const GITHUB_CONNECTOR_TOOLS = [
  "github_whoami",
  "github_list_repos",
  "github_search_repos",
  "github_list_issues",
  "github_get_issue",
  "github_create_issue",
  "github_add_comment",
  "github_list_pull_requests",
  "github_create_pull_request",
  "github_create_or_update_file",
  "github_api"
];

const GOOGLE_OPERATOR_ENV = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"];
const GOOGLE_TOKEN_STEPS = (api: string, scope: string): string[] => [
  "Durable sign-in needs an operator-registered Google OAuth app: in Google Cloud Console create an OAuth client (Web application), enable the " +
    api +
    ", and set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET on the server. \"Sign in with Google\" alone does not grant " +
    api +
    " access — it only proves identity, and no Google API token is stored from it.",
  "You can connect today by pasting a Google access token with the " +
    scope +
    " scope (e.g. from Google's OAuth Playground). It is verified live and stored encrypted, but Google access tokens expire after about an hour, after which you reconnect with a fresh one."
];

export const CONNECTOR_CATALOG: ConnectorDefinition[] = [
  {
    id: "github",
    name: "GitHub",
    description: "Repositories, issues and pull requests on your GitHub account.",
    icon: "github",
    auth: "oauth",
    tools: GITHUB_CONNECTOR_TOOLS,
    setupSteps: [
      "Use \"Connect GitHub\" in Settings (device sign-in, when the operator has set GITHUB_CLIENT_ID), or",
      "Paste a personal access token from github.com/settings/tokens. It is verified against GitHub before it is stored encrypted."
    ],
    tokenPaste: true
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search and read pages in Notion workspaces you share with the integration.",
    icon: "notion",
    auth: "token",
    tools: ["notion_search", "notion_get_page"],
    setupSteps: [
      "In Notion, open Settings → Connections → Develop or manage integrations and create an internal integration.",
      "Copy its Internal Integration Secret (starts with ntn_ or secret_) and paste it here.",
      "Share each page/database you want Blud to see with that integration (page ••• menu → Connections). Unshared pages stay invisible."
    ],
    tokenPaste: true
  },
  {
    id: "slack",
    name: "Slack",
    description: "List channels, read recent history and post messages as your Slack bot.",
    icon: "slack",
    auth: "bot_token",
    tools: ["slack_list_channels", "slack_channel_history", "slack_post_message"],
    setupSteps: [
      "Create a Slack app at api.slack.com/apps for your workspace.",
      "Under OAuth & Permissions add bot scopes: channels:read, groups:read, channels:history, groups:history, chat:write — then install the app to the workspace.",
      "Copy the Bot User OAuth Token (starts with xoxb-) and paste it here. Invite the bot to private channels it should read or post in."
    ],
    tokenPaste: true
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "Send messages as your Telegram bot and see recent chats it received.",
    icon: "telegram",
    auth: "bot_token",
    tools: ["telegram_bot_info", "telegram_get_updates", "telegram_send_message"],
    setupSteps: [
      "Message @BotFather in Telegram, run /newbot and copy the bot token it gives you.",
      "Paste the token here. The bot can only message chats that have started it (or groups it was added to) — telegram_get_updates shows those chat ids."
    ],
    tokenPaste: true
  },
  {
    id: "discord",
    name: "Discord",
    description: "List servers/channels your Discord bot is in and post messages as it.",
    icon: "discord",
    auth: "bot_token",
    tools: ["discord_list_guilds", "discord_list_channels", "discord_send_message"],
    setupSteps: [
      "Create an application at discord.com/developers/applications, add a Bot, and copy its token.",
      "Invite the bot to your server with View Channel + Send Messages permissions (OAuth2 URL Generator, scope bot).",
      "Paste the bot token here. It only sees servers it was invited to."
    ],
    tokenPaste: true
  },
  {
    id: "spotify",
    name: "Spotify",
    description: "Your Spotify profile, top tracks and catalog search.",
    icon: "spotify",
    auth: "oauth",
    tools: ["spotify_me", "spotify_top_tracks", "spotify_search"],
    setupSteps: [
      "Durable sign-in needs an operator-registered Spotify app: create one at developer.spotify.com/dashboard and set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET on the server.",
      "You can connect today by pasting a Spotify user access token with the user-read-private and user-top-read scopes. It is verified live and stored encrypted, but Spotify access tokens expire after about an hour, after which you reconnect with a fresh one."
    ],
    operatorEnv: ["SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET"],
    tokenPaste: true
  },
  {
    id: "google_gmail",
    name: "Gmail",
    description: "Search/read message headers and send mail from your Gmail account.",
    icon: "gmail",
    auth: "oauth",
    tools: ["gmail_search", "gmail_send"],
    setupSteps: GOOGLE_TOKEN_STEPS("Gmail API", "gmail.readonly + gmail.send"),
    operatorEnv: GOOGLE_OPERATOR_ENV,
    tokenPaste: true
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    description: "List upcoming events on your primary calendar and create events.",
    icon: "google-calendar",
    auth: "oauth",
    tools: ["google_calendar_list_events", "google_calendar_create_event"],
    setupSteps: GOOGLE_TOKEN_STEPS("Google Calendar API", "calendar.events"),
    operatorEnv: GOOGLE_OPERATOR_ENV,
    tokenPaste: true
  },
  {
    id: "google_drive",
    name: "Google Drive",
    description: "Search files in your Google Drive.",
    icon: "google-drive",
    auth: "oauth",
    tools: ["google_drive_search"],
    setupSteps: GOOGLE_TOKEN_STEPS("Google Drive API", "drive.readonly"),
    operatorEnv: GOOGLE_OPERATOR_ENV,
    tokenPaste: true
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    description:
      "Search and inspect models, datasets, Spaces, papers and collections on the Hugging Face Hub, and create, upload to and manage your repos, discussions, collections and Spaces.",
    icon: "huggingface",
    auth: "token",
    tools: [
      "hf_search_models",
      "hf_model_info",
      "hf_search_datasets",
      "hf_dataset_info",
      "hf_search_spaces",
      "hf_create_repo",
      "hf_upload_file",
      "hf_update_repo_settings",
      "hf_delete_file",
      "hf_delete_repo",
      "hf_search_papers",
      "hf_paper_info",
      "hf_search_collections",
      "hf_collection_info",
      "hf_create_collection",
      "hf_add_collection_item",
      "hf_remove_collection_item",
      "hf_delete_collection",
      "hf_move_repo",
      "hf_duplicate_repo",
      "hf_list_files",
      "hf_read_file",
      "hf_list_refs",
      "hf_create_branch",
      "hf_delete_branch",
      "hf_create_tag",
      "hf_delete_tag",
      "hf_list_discussions",
      "hf_create_discussion",
      "hf_comment_discussion",
      "hf_close_discussion",
      "hf_merge_discussion",
      "hf_list_access_requests",
      "hf_handle_access_request",
      "hf_like_repo",
      "hf_follow",
      "hf_space_runtime",
      "hf_restart_space",
      "hf_pause_space",
      "hf_space_variables",
      "hf_space_secrets",
      "hf_org_members",
      "hf_org_member_role"
    ],
    setupSteps: [
      "Create an access token at huggingface.co/settings/tokens with write access — a fine-grained token with write (or admin) permissions over your personal repos and any org repos blud should manage, or a classic write token.",
      "Paste the token (starts with hf_) here. It is verified live against Hugging Face (whoami) before it is stored encrypted, and is never shown again. Blud detects and shows the token's actual access level (read, write or admin).",
      "A read-only token still connects for search and inspection, but creating repos, uploading and changing settings need write/admin — blud warns plainly when the token is read-only. Blud never runs models on your Hugging Face account."
    ],
    tokenPaste: true
  },
  {
    id: "openai_compatible",
    name: "OpenAI-compatible endpoint",
    description: "List models and chat through any OpenAI-compatible API you supply (your key, your endpoint).",
    icon: "openai",
    auth: "api_key",
    tools: ["openai_list_models", "openai_chat"],
    setupSteps: [
      "Enter the provider's https base URL (for example https://api.openai.com/v1) and your API key for it.",
      "The endpoint must be publicly reachable over https — private, loopback and link-local addresses are refused. The key is verified by listing models, then stored encrypted."
    ],
    tokenPaste: true
  }
];

export const CONNECTOR_IDS = CONNECTOR_CATALOG.map((definition) => definition.id);

export function connectorDefinition(id: string): ConnectorDefinition | undefined {
  return CONNECTOR_CATALOG.find((definition) => definition.id === id);
}

/** Tool name -> connector that must be connected for it to be offered. */
export const CONNECTOR_TOOL_PROVIDERS: ReadonlyMap<string, ConnectorId> = new Map(
  CONNECTOR_CATALOG.flatMap((definition) =>
    definition.tools.map((tool) => [tool, definition.id] as [string, ConnectorId])
  )
);

/* ------------------------------------------------------------ credentials */

/** What the user supplies at connect time (never echoed back). */
export interface ConnectorCredentialInput {
  token?: string;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * The stored form of a credential (encrypted at rest by the runtime).
 * Plain tokens store as themselves; the OpenAI-compatible connector
 * stores a small JSON envelope so its base URL travels with the key
 * under the same encryption. The base URL is configuration, not a
 * secret, but keeping one encrypted blob means disconnect deletes
 * everything and nothing about the endpoint leaks through status.
 */
export function encodeConnectorCredential(
  id: ConnectorId,
  input: ConnectorCredentialInput
): string {
  if (id === "openai_compatible") {
    const baseUrl = validateOpenAiBaseUrl(input.baseUrl ?? "");
    return JSON.stringify({ v: 1, baseUrl, apiKey: (input.apiKey ?? input.token ?? "").trim() });
  }
  const token = (input.token ?? input.apiKey ?? "").trim();
  if (!token) {
    throw new ConnectorProblem(
      "connector_credential_required",
      "Paste a token to connect " + (connectorDefinition(id)?.name ?? id) + ".",
      { retryable: false }
    );
  }
  if (token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw new ConnectorProblem(
      "connector_credential_invalid",
      "That does not look like a token — paste the token only, with no spaces.",
      { retryable: false }
    );
  }
  if (id === "huggingface" && !token.startsWith("hf_")) {
    throw new ConnectorProblem(
      "connector_credential_invalid",
      "Hugging Face access tokens start with hf_ — paste one from huggingface.co/settings/tokens.",
      { retryable: false }
    );
  }
  return token;
}

export interface DecodedCredential {
  token: string;
  baseUrl?: string;
}

export function decodeConnectorCredential(id: ConnectorId, stored: string): DecodedCredential {
  if (id !== "openai_compatible") return { token: stored };
  try {
    const parsed = JSON.parse(stored) as { baseUrl?: unknown; apiKey?: unknown };
    if (typeof parsed.baseUrl === "string" && parsed.baseUrl) {
      return {
        token: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
        baseUrl: validateOpenAiBaseUrl(parsed.baseUrl)
      };
    }
  } catch (error) {
    if (error instanceof ConnectorProblem) throw error;
    /* fall through to the corrupt-credential problem below */
  }
  throw new ConnectorProblem(
    "openai_compatible_reconnect",
    "Your OpenAI-compatible endpoint connection needs to be reconnected in Settings.",
    { retryable: false, authFailure: true, action: "reconnect_openai_compatible" }
  );
}

/**
 * Validate a user-supplied OpenAI-compatible base URL. https only, no
 * embedded credentials/query/fragment, no localhost/private names, no
 * private/loopback/link-local IP literals (isBlockedAddress covers
 * metadata 169.254.169.254 and IPv6 embeddings). Hostnames are
 * additionally resolved, validated and pinned per request by
 * fetchLimited, so a public name resolving to a private address is
 * refused at request time too. Returns the normalized base (no
 * trailing slash).
 */
export function validateOpenAiBaseUrl(raw: string): string {
  const blocked = (message: string): ConnectorProblem =>
    new ConnectorProblem("connector_endpoint_blocked", message, { retryable: false });
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw blocked("Enter a valid https base URL, for example https://api.openai.com/v1.");
  }
  if (url.protocol !== "https:") {
    throw blocked("The endpoint base URL must start with https:// — plain http would expose your API key.");
  }
  if (url.username || url.password) {
    throw blocked("The base URL must not contain a username or password; put the key in the API key field.");
  }
  if (url.search || url.hash) {
    throw blocked("The base URL must not contain a query string or fragment.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw blocked("The base URL has no host.");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !host.includes(".")
  ) {
    throw blocked("That endpoint host is not a public address, so it cannot be connected.");
  }
  if (isIP(host) && isBlockedAddress(host)) {
    throw blocked("That endpoint address is private or reserved, so it cannot be connected.");
  }
  const port = url.port ? Number(url.port) : 443;
  if (port !== 443 && port < 1024) {
    throw blocked("That endpoint port is not allowed; use 443 or a port above 1023.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return "https://" + url.host + path;
}

/* ---------------------------------------------------------------- errors */

/**
 * A classified connector failure. `message` is the only user-facing
 * text; `detail` is operator-log material (provider status/error code,
 * never a credential or a credential-bearing URL). authFailure means
 * the stored credential itself was rejected: the connection is marked
 * stale and the recovery is reconnecting, not retrying.
 */
export class ConnectorProblem extends Error {
  readonly code: string;
  readonly action?: string;
  readonly retryable: boolean;
  readonly authFailure: boolean;
  readonly detail?: string;

  constructor(
    code: string,
    message: string,
    options: { action?: string; retryable?: boolean; authFailure?: boolean; detail?: string } = {}
  ) {
    super(message);
    this.name = "ConnectorProblem";
    this.code = code;
    if (options.action) this.action = options.action;
    this.retryable = options.retryable ?? true;
    this.authFailure = options.authFailure ?? false;
    if (options.detail) this.detail = options.detail;
  }

  toToolError(): ToolError {
    return new ToolError(this.message, {
      code: this.code,
      ...(this.action ? { action: this.action } : {}),
      retryable: this.retryable,
      ...(this.detail ? { detail: this.detail } : {})
    });
  }
}

function reconnectProblem(id: ConnectorId, detail: string): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_reconnect",
    "Your " + name + " connection has expired or was rejected — reconnect it in Settings to continue.",
    { action: "reconnect_" + id, retryable: false, authFailure: true, detail }
  );
}

function notConnectedProblem(id: ConnectorId): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_not_connected",
    name + " is not connected for this account. Connect it in Settings first.",
    { action: "connect_" + id, retryable: false }
  );
}

/* ------------------------------------------------------------- transport */

/** The fetch seam: fetchLimited's shape (SSRF-guarded, DNS-pinned). */
export type ConnectorFetch = (
  url: string,
  options: {
    timeoutMs: number;
    maxBytes: number;
    method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<FetchResult>;

const defaultFetch: ConnectorFetch = (url, options) => fetchLimited(url, options);

interface ProviderReply {
  status: number;
  text: string;
  json: Record<string, unknown>;
  /** Parsed body whatever its shape (Hub list endpoints answer arrays). */
  data: unknown;
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * One provider request. Network/SSRF failures become classified
 * problems; HTTP status handling is the caller's (each provider
 * signals auth failure differently). Detail never carries the URL —
 * Telegram's path contains the bot token.
 */
async function providerRequest(
  id: ConnectorId,
  fetchFn: ConnectorFetch,
  url: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
    headers?: Record<string, string>;
    body?: unknown;
    contentType?: string;
    signal?: AbortSignal;
    maxBytes?: number;
  } = {}
): Promise<ProviderReply> {
  const name = connectorDefinition(id)?.name ?? id;
  let result: FetchResult;
  try {
    result = await fetchFn(url, {
      timeoutMs: 20_000,
      maxBytes: options.maxBytes ?? 1024 * 1024,
      method: options.method ?? "GET",
      headers: {
        accept: "application/json",
        "user-agent": "blud-runtime",
        ...(options.body !== undefined
          ? { "content-type": options.contentType ?? "application/json" }
          : {}),
        ...(options.headers ?? {})
      },
      ...(options.body !== undefined
        ? { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }
        : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    if (/non-public address|embedded credentials|only http and https/i.test(raw)) {
      throw new ConnectorProblem(
        "connector_endpoint_blocked",
        "That endpoint resolves to a private or reserved address, so it cannot be connected.",
        { retryable: false, detail: name + " request refused: " + raw }
      );
    }
    throw new ConnectorProblem(
      id + "_unreachable",
      name + " could not be reached just now — try again in a moment.",
      { retryable: true, detail: name + " request failed: " + raw }
    );
  }
  let data: unknown = null;
  try {
    data = JSON.parse(result.text) as unknown;
  } catch {
    data = null;
  }
  return { status: result.status, text: result.text, json: parseJsonObject(result.text), data };
}

function bearer(token: string): Record<string, string> {
  return { authorization: "Bearer " + token };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function limitOf(args: Record<string, unknown>, fallback: number, max: number): number {
  return Math.min(Math.max(Math.trunc(numberArg(args, "limit", fallback)), 1), max);
}

/* ------------------------------------------------------- provider clients */

export interface ConnectorVerifyResult {
  /** Human label for the connected account (login, bot name, email…). */
  accountLabel: string;
  scopes: string[];
}

interface ClientOptions {
  fetchFn?: ConnectorFetch;
  signal?: AbortSignal;
}

/** Generic non-auth provider failure (5xx, unexpected 4xx). */
function requestFailed(id: ConnectorId, status: number, providerError?: string): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_request_failed",
    status >= 500
      ? name + " couldn't complete that request — try again in a moment."
      : name + " couldn't complete that request.",
    {
      retryable: status >= 500 || status === 429,
      detail:
        name + " answered " + status + (providerError ? " (" + providerError.slice(0, 200) + ")" : "")
    }
  );
}

/* Notion ------------------------------------------------------------------ */

const NOTION_API = "https://api.notion.com/v1";
const NOTION_HEADERS = { "notion-version": "2022-06-28" };

async function notionRequest(
  token: string,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const reply = await providerRequest("notion", options.fetchFn ?? defaultFetch, NOTION_API + path, {
    method,
    headers: { ...bearer(token), ...NOTION_HEADERS },
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  if (reply.status === 401 || reply.json.code === "unauthorized") {
    throw reconnectProblem("notion", "Notion answered " + reply.status + " (unauthorized)");
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("notion", reply.status, str(reply.json.code) ?? str(reply.json.message));
  }
  return reply.json;
}

function notionTitle(page: Record<string, unknown>): string {
  const properties = page.properties;
  if (properties && typeof properties === "object") {
    for (const value of Object.values(properties as Record<string, unknown>)) {
      const prop = value as { type?: unknown; title?: unknown };
      if (prop?.type === "title" && Array.isArray(prop.title)) {
        const text = prop.title
          .map((part) => str((part as { plain_text?: unknown }).plain_text) ?? "")
          .join("")
          .trim();
        if (text) return text;
      }
    }
  }
  const childPage = page.child_page as { title?: unknown } | undefined;
  return str(childPage?.title) ?? str(page.title) ?? "(untitled)";
}

function notionPageSummary(page: Record<string, unknown>): Record<string, unknown> {
  return {
    id: str(page.id) ?? null,
    object: str(page.object) ?? null,
    title: notionTitle(page),
    url: str(page.url) ?? null,
    lastEditedTime: str(page.last_edited_time) ?? null
  };
}

/* Slack ------------------------------------------------------------------- */

const SLACK_API = "https://slack.com/api";
const SLACK_AUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "org_login_required"
]);

async function slackRequest(
  token: string,
  method: string,
  params: Record<string, string> | undefined,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const query = params ? "?" + new URLSearchParams(params).toString() : "";
  const reply = await providerRequest(
    "slack",
    options.fetchFn ?? defaultFetch,
    SLACK_API + "/" + method + query,
    {
      method: body !== undefined ? "POST" : "GET",
      headers: bearer(token),
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    }
  );
  const error = str(reply.json.error);
  if (reply.status === 401 || (error && SLACK_AUTH_ERRORS.has(error))) {
    throw reconnectProblem("slack", "Slack answered " + reply.status + " (" + (error ?? "unauthorized") + ")");
  }
  if (reply.json.ok !== true) {
    if (error === "missing_scope") {
      throw new ConnectorProblem(
        "slack_missing_scope",
        "Your Slack bot is missing a permission for that. Add the scopes listed in Settings → Connectors → Slack, reinstall the app, then reconnect.",
        { action: "reconnect_slack", retryable: false, detail: "Slack missing_scope on " + method }
      );
    }
    throw requestFailed("slack", reply.status >= 400 ? reply.status : 400, error);
  }
  return reply.json;
}

/* Telegram ---------------------------------------------------------------- */

async function telegramRequest(
  token: string,
  method: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  // The token is in the path by Telegram's design; it must never reach
  // an error detail or log, so nothing below formats the URL.
  const reply = await providerRequest(
    "telegram",
    options.fetchFn ?? defaultFetch,
    "https://api.telegram.org/bot" + token + "/" + method,
    {
      method: body !== undefined ? "POST" : "GET",
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    }
  );
  if (reply.status === 401 || reply.json.error_code === 401) {
    throw reconnectProblem("telegram", "Telegram answered 401 (unauthorized bot token)");
  }
  if (reply.json.ok !== true) {
    throw requestFailed(
      "telegram",
      reply.status >= 400 ? reply.status : 400,
      str(reply.json.description)
    );
  }
  const result = reply.json.result;
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : { result: result ?? null };
}

/* Discord ----------------------------------------------------------------- */

const DISCORD_API = "https://discord.com/api/v10";

async function discordRequest(
  token: string,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<unknown> {
  const reply = await providerRequest("discord", options.fetchFn ?? defaultFetch, DISCORD_API + path, {
    method,
    headers: { authorization: "Bot " + token },
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  if (reply.status === 401) {
    throw reconnectProblem("discord", "Discord answered 401 (unauthorized bot token)");
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("discord", reply.status, str(reply.json.message));
  }
  // List endpoints answer a bare JSON array, which parseJsonObject
  // drops; callers that need arrays use discordList below.
  return reply.json;
}

async function discordList(
  token: string,
  path: string,
  options: ClientOptions
): Promise<Record<string, unknown>[]> {
  const fetchFn = options.fetchFn ?? defaultFetch;
  let result: FetchResult;
  try {
    result = await fetchFn(DISCORD_API + path, {
      timeoutMs: 20_000,
      maxBytes: 1024 * 1024,
      method: "GET",
      headers: { accept: "application/json", authorization: "Bot " + token },
      ...(options.signal ? { signal: options.signal } : {})
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new ConnectorProblem("discord_unreachable", "Discord could not be reached just now — try again in a moment.", {
      retryable: true,
      detail: "Discord request failed: " + raw
    });
  }
  if (result.status === 401) {
    throw reconnectProblem("discord", "Discord answered 401 (unauthorized bot token)");
  }
  if (result.status < 200 || result.status >= 300) {
    throw requestFailed("discord", result.status, str(parseJsonObject(result.text).message));
  }
  try {
    const parsed = JSON.parse(result.text) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
        )
      : [];
  } catch {
    return [];
  }
}

/* Spotify / Google (Bearer access-token APIs) ------------------------------ */

async function bearerApiRequest(
  id: ConnectorId,
  token: string,
  method: "GET" | "POST",
  url: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const reply = await providerRequest(id, options.fetchFn ?? defaultFetch, url, {
    method,
    headers: bearer(token),
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  const errorObject = reply.json.error as { status?: unknown; message?: unknown } | string | undefined;
  const providerMessage =
    typeof errorObject === "string" ? errorObject : str(errorObject?.message);
  if (reply.status === 401) {
    throw reconnectProblem(id, (connectorDefinition(id)?.name ?? id) + " answered 401 (token expired or rejected)");
  }
  if (reply.status === 403 && /insufficient|scope|permission/i.test(providerMessage ?? "")) {
    const name = connectorDefinition(id)?.name ?? id;
    throw new ConnectorProblem(
      id + "_missing_scope",
      "That " + name + " token does not include the permission this needs. Reconnect in Settings with a token that has the scopes listed there.",
      { action: "reconnect_" + id, retryable: false, detail: name + " answered 403: " + (providerMessage ?? "") }
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed(id, reply.status, providerMessage);
  }
  return reply.json;
}

const SPOTIFY_API = "https://api.spotify.com/v1";
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const DRIVE_API = "https://www.googleapis.com/drive/v3";

/* Hugging Face ------------------------------------------------------------- */

const HF_API = "https://huggingface.co/api";

function hfErrorMessage(json: Record<string, unknown>): string | undefined {
  const error = json.error as { message?: unknown } | string | undefined;
  if (typeof error === "string") return error;
  return str(error?.message) ?? str(json.message);
}

/**
 * One Hugging Face Hub API request (fixed host). Auth, permission,
 * rate-limit, conflict and not-found failures each get their own
 * honest copy; the token only ever rides the Authorization header.
 */
async function hfRequest(
  token: string,
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  url: string,
  body: unknown,
  options: ClientOptions,
  contentType?: string
): Promise<ProviderReply> {
  const reply = await providerRequest("huggingface", options.fetchFn ?? defaultFetch, url, {
    method,
    headers: bearer(token),
    ...(body !== undefined ? { body } : {}),
    ...(contentType ? { contentType } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: 2 * 1024 * 1024
  });
  const providerMessage = hfErrorMessage(reply.json);
  if (reply.status === 401) {
    throw reconnectProblem(
      "huggingface",
      "Hugging Face answered 401 (token rejected)" +
        (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
    );
  }
  if (reply.status === 403) {
    throw new ConnectorProblem(
      "huggingface_missing_permission",
      "That Hugging Face token does not have the write/admin access this needs. Create a token at huggingface.co/settings/tokens with write (or admin) permissions over the repo, then reconnect in Settings.",
      {
        action: "reconnect_huggingface",
        retryable: false,
        detail: "Hugging Face answered 403" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem(
      "huggingface_rate_limited",
      "Hugging Face is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Hugging Face answered 429" }
    );
  }
  if (reply.status === 409) {
    throw new ConnectorProblem(
      "huggingface_conflict",
      "Hugging Face reports a conflict — that repo may already exist, or the branch moved. Check the repo and try again.",
      {
        retryable: false,
        detail: "Hugging Face answered 409" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status === 404) {
    throw new ConnectorProblem(
      "huggingface_not_found",
      "Hugging Face could not find that — check the id, or it may be private/gated for your account.",
      {
        retryable: false,
        detail: "Hugging Face answered 404" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("huggingface", reply.status, providerMessage);
  }
  return reply;
}

function hfList(reply: ProviderReply): Record<string, unknown>[] {
  return Array.isArray(reply.data)
    ? reply.data.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
      )
    : [];
}

function hfLicense(entry: Record<string, unknown>): string | null {
  const card = entry.cardData as { license?: unknown } | undefined;
  const fromCard = str(card?.license);
  if (fromCard) return fromCard;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  const tag = tags.find(
    (value): value is string => typeof value === "string" && value.startsWith("license:")
  );
  return tag ? tag.slice("license:".length) : null;
}

function hfTags(entry: Record<string, unknown>): string[] {
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  return tags
    .filter((value): value is string => typeof value === "string")
    .slice(0, 20);
}

function hfCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hfModelSummary(model: Record<string, unknown>): Record<string, unknown> {
  const id = str(model.id) ?? str(model.modelId) ?? null;
  return {
    id,
    author: str(model.author) ?? null,
    pipeline: str(model.pipeline_tag) ?? null,
    downloads: hfCount(model.downloads),
    likes: hfCount(model.likes),
    license: hfLicense(model),
    gated: model.gated === true || (typeof model.gated === "string" && model.gated !== "false"),
    private: model.private === true,
    lastModified: str(model.lastModified) ?? null,
    url: id ? "https://huggingface.co/" + id : null
  };
}

function hfDatasetSummary(dataset: Record<string, unknown>): Record<string, unknown> {
  const id = str(dataset.id) ?? null;
  return {
    id,
    author: str(dataset.author) ?? null,
    downloads: hfCount(dataset.downloads),
    likes: hfCount(dataset.likes),
    license: hfLicense(dataset),
    gated: dataset.gated === true || (typeof dataset.gated === "string" && dataset.gated !== "false"),
    private: dataset.private === true,
    lastModified: str(dataset.lastModified) ?? null,
    url: id ? "https://huggingface.co/datasets/" + id : null
  };
}

function hfFiles(entry: Record<string, unknown>): {
  fileCount: number;
  totalBytes: number | null;
  files: { name: string | null; bytes: number | null }[];
} {
  const siblings = Array.isArray(entry.siblings) ? entry.siblings : [];
  const files = siblings
    .filter(
      (sibling): sibling is Record<string, unknown> =>
        Boolean(sibling) && typeof sibling === "object" && !Array.isArray(sibling)
    )
    .map((sibling) => ({
      name: str(sibling.rfilename) ?? null,
      bytes: hfCount(sibling.size)
    }));
  const sized = files.filter((file) => file.bytes !== null);
  return {
    fileCount: files.length,
    totalBytes: sized.length
      ? sized.reduce((sum, file) => sum + (file.bytes ?? 0), 0)
      : null,
    files: files.slice(0, 100)
  };
}

/* OpenAI-compatible -------------------------------------------------------- */

async function openAiRequest(
  credential: DecodedCredential,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const baseUrl = credential.baseUrl ?? "";
  const reply = await providerRequest(
    "openai_compatible",
    options.fetchFn ?? defaultFetch,
    baseUrl + path,
    {
      method,
      headers: credential.token ? bearer(credential.token) : {},
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    }
  );
  const errorObject = reply.json.error as { message?: unknown } | string | undefined;
  const providerMessage =
    typeof errorObject === "string" ? errorObject : str(errorObject?.message);
  if (reply.status === 401 || reply.status === 403) {
    throw reconnectProblem(
      "openai_compatible",
      "endpoint answered " + reply.status + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("openai_compatible", reply.status, providerMessage);
  }
  return reply.json;
}

function openAiModels(json: Record<string, unknown>): string[] {
  const data = Array.isArray(json.data) ? json.data : [];
  return data
    .map((entry) => str((entry as { id?: unknown }).id))
    .filter((id): id is string => Boolean(id))
    .slice(0, 200);
}

/* Verify (connect + test) -------------------------------------------------- */

/**
 * Live-verify a credential against its provider and resolve the
 * account label. Throws ConnectorProblem on any failure — callers
 * store nothing unless this returns. GitHub is verified by the
 * runtime's existing GitHub seam, not here.
 */
export type HfAccessLevel = "read" | "write" | "admin";

/**
 * The token's actual Hub access level, from whoami-v2: classic token
 * role (read/write), fine-grained permission strings wherever the
 * reply nests them, and org roles. Unknown shapes read as "read" —
 * the safe claim; write tools then surface HF's own 403 honestly.
 */
export function hfAccessLevel(who: Record<string, unknown>): HfAccessLevel {
  const auth = who.auth as
    | { accessToken?: { role?: unknown; fineGrained?: unknown } }
    | undefined;
  const role = (str(auth?.accessToken?.role) ?? "").toLowerCase();
  if (role === "admin") return "admin";
  if (role === "write") return "write";
  const permissions: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === "string") {
      permissions.push(value.toLowerCase());
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) collect(item, depth + 1);
    }
  };
  collect(auth?.accessToken?.fineGrained, 0);
  const orgs = Array.isArray(who.orgs) ? who.orgs : [];
  const orgRoles = orgs
    .map((org) =>
      org && typeof org === "object"
        ? (str((org as Record<string, unknown>).roleInOrg) ?? "").toLowerCase()
        : ""
    )
    .filter(Boolean);
  if (
    permissions.some((permission) => permission.includes("admin")) ||
    orgRoles.includes("admin")
  ) {
    return "admin";
  }
  if (
    permissions.some(
      (permission) => permission.includes("write") || permission.includes("create")
    ) ||
    orgRoles.includes("write")
  ) {
    return "write";
  }
  return "read";
}

export async function verifyConnectorCredential(
  id: ConnectorId,
  storedCredential: string,
  options: ClientOptions = {}
): Promise<ConnectorVerifyResult> {
  const credential = decodeConnectorCredential(id, storedCredential);
  const token = credential.token;
  switch (id) {
    case "notion": {
      const me = await notionRequest(token, "GET", "/users/me", undefined, options);
      return { accountLabel: str(me.name) ?? "Notion integration", scopes: [] };
    }
    case "slack": {
      const auth = await slackRequest(token, "auth.test", undefined, undefined, options);
      const team = str(auth.team);
      const user = str(auth.user);
      return {
        accountLabel: [user, team].filter(Boolean).join(" @ ") || "Slack bot",
        scopes: []
      };
    }
    case "telegram": {
      const me = await telegramRequest(token, "getMe", undefined, options);
      const username = str(me.username);
      return {
        accountLabel: username ? "@" + username : (str(me.first_name) ?? "Telegram bot"),
        scopes: []
      };
    }
    case "discord": {
      const me = (await discordRequest(token, "GET", "/users/@me", undefined, options)) as Record<
        string,
        unknown
      >;
      return { accountLabel: str(me.username) ?? "Discord bot", scopes: [] };
    }
    case "spotify": {
      const me = await bearerApiRequest("spotify", token, "GET", SPOTIFY_API + "/me", undefined, options);
      return { accountLabel: str(me.display_name) ?? str(me.id) ?? "Spotify account", scopes: [] };
    }
    case "google_gmail": {
      const profile = await bearerApiRequest(
        "google_gmail",
        token,
        "GET",
        GMAIL_API + "/profile",
        undefined,
        options
      );
      return { accountLabel: str(profile.emailAddress) ?? "Gmail account", scopes: [] };
    }
    case "google_calendar": {
      const primary = await bearerApiRequest(
        "google_calendar",
        token,
        "GET",
        CALENDAR_API + "/users/me/calendarList/primary",
        undefined,
        options
      );
      return { accountLabel: str(primary.id) ?? str(primary.summary) ?? "Google Calendar", scopes: [] };
    }
    case "google_drive": {
      const about = await bearerApiRequest(
        "google_drive",
        token,
        "GET",
        DRIVE_API + "/about?fields=user(displayName,emailAddress)",
        undefined,
        options
      );
      const user = about.user as { displayName?: unknown; emailAddress?: unknown } | undefined;
      return {
        accountLabel: str(user?.emailAddress) ?? str(user?.displayName) ?? "Google Drive",
        scopes: []
      };
    }
    case "huggingface": {
      const who = (await hfRequest(token, "GET", HF_API + "/whoami-v2", undefined, options)).json;
      const name = str(who.name) ?? str(who.fullname);
      if (!name) {
        throw reconnectProblem("huggingface", "Hugging Face whoami-v2 returned no account name");
      }
      const type = str(who.type);
      const access = hfAccessLevel(who);
      const auth = who.auth as
        | { accessToken?: { role?: unknown; displayName?: unknown } }
        | undefined;
      const role = str(auth?.accessToken?.role);
      return {
        accountLabel:
          (type ? name + " (" + type + ")" : name) + " · " + access + " access",
        scopes: ["access:" + access, ...(role ? [role] : [])]
      };
    }
    case "openai_compatible": {
      const models = openAiModels(await openAiRequest(credential, "GET", "/models", undefined, options));
      const host = new URL(credential.baseUrl ?? "").host;
      return {
        accountLabel: host + (models.length ? " (" + models.length + " models)" : ""),
        scopes: []
      };
    }
    case "github":
      throw new ConnectorProblem(
        "github_verify_via_runtime",
        "GitHub is verified through its own sign-in flow.",
        { retryable: false }
      );
  }
}

/* ------------------------------------------------------------ agent tools */

function textArg(args: Record<string, unknown>, key: string, max: number): string {
  const value = stringArg(args, key).trim();
  if (!value) throw new ToolError("argument " + key + " must not be empty");
  if (value.length > max) {
    throw new ToolError("argument " + key + " is too long (max " + max + " chars); split it into smaller pieces");
  }
  return value;
}

function optionalTextArg(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError("argument " + key + " must be a string");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ToolError("argument " + key + " is too long (max " + max + " chars)");
  return trimmed || undefined;
}

/**
 * Registers every connector tool except GitHub's (tools/github.ts).
 * Tools are grouped by connector id for lazy loading; the agent only
 * offers a connector's tools when that account has it connected, and
 * each tool re-checks at call time (a disconnect mid-turn must not
 * leave a usable credential path). Auth failures mark the stored
 * connection stale so Settings can prompt a reconnect.
 */
export function registerConnectorTools(
  registry: ToolRegistry,
  fetchFn: ConnectorFetch = defaultFetch
): void {
  const credentialOf = async (
    id: ConnectorId,
    ctx: ToolContext
  ): Promise<DecodedCredential> => {
    if (!ctx.connectionToken) throw notConnectedProblem(id).toToolError();
    let stored: string | undefined;
    try {
      stored = await ctx.connectionToken(id);
    } catch (error) {
      // Unreadable stored credential (corrupt row / rotated key): a
      // stale connection with friendly copy, raw detail stays out.
      try {
        await ctx.connectionStale?.(id);
      } catch {
        /* best-effort status marking */
      }
      throw reconnectProblem(
        id,
        "stored credential could not be read: " +
          (error instanceof Error ? error.message : String(error))
      ).toToolError();
    }
    if (!stored) throw notConnectedProblem(id).toToolError();
    try {
      return decodeConnectorCredential(id, stored);
    } catch (error) {
      if (error instanceof ConnectorProblem && error.authFailure) {
        try {
          await ctx.connectionStale?.(id);
        } catch {
          /* best-effort */
        }
      }
      throw error instanceof ConnectorProblem ? error.toToolError() : error;
    }
  };

  /** Run a provider call, translating problems + stale-marking auth failures. */
  const run = async <T>(
    id: ConnectorId,
    ctx: ToolContext,
    call: (credential: DecodedCredential, options: ClientOptions) => Promise<T>
  ): Promise<T> => {
    const credential = await credentialOf(id, ctx);
    try {
      return await call(credential, {
        fetchFn,
        ...(ctx.signal ? { signal: ctx.signal } : {})
      });
    } catch (error) {
      if (error instanceof ConnectorProblem) {
        if (error.authFailure) {
          try {
            await ctx.connectionStale?.(id);
          } catch {
            /* best-effort status marking */
          }
        }
        throw error.toToolError();
      }
      throw error;
    }
  };

  const keywords = (id: ConnectorId, extra: string[]): string[] => [
    id.replace(/_/g, " "),
    ...extra
  ];

  /* Notion */
  registry.register({
    name: "notion_search",
    group: "notion",
    keywords: keywords("notion", ["notion page", "notion database", "workspace pages"]),
    description:
      "Search the connected Notion workspace (only pages/databases shared with the integration) by title text. Empty query lists recently edited pages.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Title text to search for (optional)." },
        limit: { type: "number", description: "Max results (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      return run("notion", ctx, async (credential, options) => {
        const json = await notionRequest(
          credential.token,
          "POST",
          "/search",
          {
            ...(query ? { query } : {}),
            page_size: limitOf(args, 10, 50),
            sort: { direction: "descending", timestamp: "last_edited_time" }
          },
          options
        );
        const results = Array.isArray(json.results) ? json.results : [];
        return {
          results: results
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(notionPageSummary),
          hasMore: json.has_more === true
        };
      });
    }
  });

  registry.register({
    name: "notion_get_page",
    group: "notion",
    keywords: keywords("notion", ["notion page"]),
    description: "Read one Notion page's title, properties summary and URL by page id (from notion_search).",
    parameters: {
      type: "object",
      properties: { pageId: { type: "string", description: "Notion page id." } },
      required: ["pageId"]
    },
    async run(args, ctx) {
      const pageId = textArg(args, "pageId", 64);
      if (!/^[0-9a-fA-F-]{32,36}$/.test(pageId)) {
        throw new ToolError("pageId must be a Notion page id (uuid), got: " + pageId);
      }
      return run("notion", ctx, async (credential, options) => {
        const page = await notionRequest(
          credential.token,
          "GET",
          "/pages/" + encodeURIComponent(pageId),
          undefined,
          options
        );
        const properties: Record<string, string> = {};
        const rawProperties = page.properties;
        if (rawProperties && typeof rawProperties === "object") {
          for (const [name, value] of Object.entries(rawProperties as Record<string, unknown>)) {
            const prop = value as Record<string, unknown>;
            const type = str(prop.type) ?? "";
            if (type === "title" || type === "rich_text") {
              const parts = Array.isArray(prop[type]) ? (prop[type] as unknown[]) : [];
              properties[name] = parts
                .map((part) => str((part as { plain_text?: unknown }).plain_text) ?? "")
                .join("")
                .slice(0, 500);
            } else if (type === "select") {
              properties[name] = str((prop.select as { name?: unknown } | null)?.name) ?? "";
            } else if (type === "checkbox") {
              properties[name] = prop.checkbox === true ? "true" : "false";
            } else if (type === "url" || type === "email" || type === "phone_number") {
              properties[name] = str(prop[type]) ?? "";
            }
          }
        }
        return { ...notionPageSummary(page), properties };
      });
    }
  });

  /* Slack */
  registry.register({
    name: "slack_list_channels",
    group: "slack",
    keywords: keywords("slack", ["slack channel", "slack workspace"]),
    description: "List Slack channels the connected bot can see (public and private it belongs to).",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max channels (default 50, max 200)." } },
      required: []
    },
    async run(args, ctx) {
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "conversations.list",
          {
            types: "public_channel,private_channel",
            limit: String(limitOf(args, 50, 200)),
            exclude_archived: "true"
          },
          undefined,
          options
        );
        const channels = Array.isArray(json.channels) ? json.channels : [];
        return {
          channels: channels
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((channel) => ({
              id: str(channel.id) ?? null,
              name: str(channel.name) ?? null,
              isPrivate: channel.is_private === true,
              isMember: channel.is_member === true,
              topic: str((channel.topic as { value?: unknown } | undefined)?.value) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "slack_channel_history",
    group: "slack",
    keywords: keywords("slack", ["slack messages", "slack history", "slack channel"]),
    description: "Read recent messages in a Slack channel by channel id (from slack_list_channels). The bot must be a member.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Slack channel id, e.g. C0123456789." },
        limit: { type: "number", description: "Max messages (default 20, max 100)." }
      },
      required: ["channel"]
    },
    async run(args, ctx) {
      const channel = textArg(args, "channel", 64);
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "conversations.history",
          { channel, limit: String(limitOf(args, 20, 100)) },
          undefined,
          options
        );
        const messages = Array.isArray(json.messages) ? json.messages : [];
        return {
          channel,
          messages: messages
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((message) => ({
              user: str(message.user) ?? str(message.username) ?? null,
              text: (str(message.text) ?? "").slice(0, 2000),
              ts: str(message.ts) ?? null
            }))
            .reverse()
        };
      });
    }
  });

  registry.register({
    name: "slack_post_message",
    group: "slack",
    keywords: keywords("slack", ["post to slack", "slack message", "send slack"]),
    description: "Post a message to a Slack channel as the connected bot. Confirm with the user before posting anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Slack channel id (from slack_list_channels) or #channel-name." },
        text: { type: "string", description: "Message text (Slack mrkdwn)." }
      },
      required: ["channel", "text"]
    },
    async run(args, ctx) {
      const channel = textArg(args, "channel", 128);
      const text = textArg(args, "text", 8000);
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "chat.postMessage",
          undefined,
          { channel, text },
          options
        );
        return { posted: true, channel: str(json.channel) ?? channel, ts: str(json.ts) ?? null };
      });
    }
  });

  /* Telegram */
  registry.register({
    name: "telegram_bot_info",
    group: "telegram",
    keywords: keywords("telegram", ["telegram bot"]),
    description: "Show the connected Telegram bot's identity (username, name).",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("telegram", ctx, async (credential, options) => {
        const me = await telegramRequest(credential.token, "getMe", undefined, options);
        return {
          id: typeof me.id === "number" ? me.id : null,
          username: str(me.username) ?? null,
          firstName: str(me.first_name) ?? null,
          canJoinGroups: me.can_join_groups === true
        };
      });
    }
  });

  registry.register({
    name: "telegram_get_updates",
    group: "telegram",
    keywords: keywords("telegram", ["telegram chats", "telegram messages", "telegram chat id"]),
    description:
      "List recent messages the Telegram bot received, with chat ids usable by telegram_send_message. Note: polling updates conflicts with a webhook set on the same bot.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max updates (default 10, max 50)." } },
      required: []
    },
    async run(args, ctx) {
      return run("telegram", ctx, async (credential, options) => {
        // getUpdates answers an array in result; telegramRequest wraps
        // non-object results as { result }.
        const wrapped = await telegramRequest(
          credential.token,
          "getUpdates",
          { limit: limitOf(args, 10, 50), timeout: 0, allowed_updates: ["message"] },
          options
        );
        const updates = Array.isArray(wrapped.result) ? wrapped.result : [];
        return {
          updates: updates
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((update) => {
              const message = (update.message ?? {}) as Record<string, unknown>;
              const chat = (message.chat ?? {}) as Record<string, unknown>;
              const from = (message.from ?? {}) as Record<string, unknown>;
              return {
                updateId: typeof update.update_id === "number" ? update.update_id : null,
                chatId: typeof chat.id === "number" ? chat.id : null,
                chatType: str(chat.type) ?? null,
                chatTitle: str(chat.title) ?? str(chat.username) ?? null,
                from: str(from.username) ?? str(from.first_name) ?? null,
                text: (str(message.text) ?? "").slice(0, 1000)
              };
            })
        };
      });
    }
  });

  registry.register({
    name: "telegram_send_message",
    group: "telegram",
    keywords: keywords("telegram", ["send telegram", "telegram message"]),
    description:
      "Send a Telegram message as the connected bot to a chat id (from telegram_get_updates) or @channelusername. The bot can only reach chats that started it or groups it is in. Confirm with the user before sending anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        chatId: { type: "string", description: "Numeric chat id or @channelusername." },
        text: { type: "string", description: "Message text (max 4096 chars)." }
      },
      required: ["chatId", "text"]
    },
    async run(args, ctx) {
      const chatIdRaw = textArg(args, "chatId", 64);
      const text = textArg(args, "text", 4096);
      const chatId: number | string = /^-?\d+$/.test(chatIdRaw) ? Number(chatIdRaw) : chatIdRaw;
      if (typeof chatId === "string" && !/^@[A-Za-z0-9_]{4,}$/.test(chatId)) {
        throw new ToolError("chatId must be a numeric chat id or @channelusername, got: " + chatIdRaw);
      }
      return run("telegram", ctx, async (credential, options) => {
        const sent = await telegramRequest(
          credential.token,
          "sendMessage",
          { chat_id: chatId, text },
          options
        );
        const chat = (sent.chat ?? {}) as Record<string, unknown>;
        return {
          sent: true,
          messageId: typeof sent.message_id === "number" ? sent.message_id : null,
          chatId: typeof chat.id === "number" ? chat.id : chatId
        };
      });
    }
  });

  /* Discord */
  registry.register({
    name: "discord_list_guilds",
    group: "discord",
    keywords: keywords("discord", ["discord server", "discord guild"]),
    description: "List Discord servers (guilds) the connected bot belongs to.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("discord", ctx, async (credential, options) => {
        const guilds = await discordList(credential.token, "/users/@me/guilds", options);
        return {
          guilds: guilds.slice(0, 100).map((guild) => ({
            id: str(guild.id) ?? null,
            name: str(guild.name) ?? null
          }))
        };
      });
    }
  });

  registry.register({
    name: "discord_list_channels",
    group: "discord",
    keywords: keywords("discord", ["discord channel", "discord server"]),
    description: "List text channels in a Discord server by guild id (from discord_list_guilds).",
    parameters: {
      type: "object",
      properties: { guildId: { type: "string", description: "Discord guild (server) id." } },
      required: ["guildId"]
    },
    async run(args, ctx) {
      const guildId = textArg(args, "guildId", 32);
      if (!/^\d{5,25}$/.test(guildId)) throw new ToolError("guildId must be a numeric Discord id");
      return run("discord", ctx, async (credential, options) => {
        const channels = await discordList(
          credential.token,
          "/guilds/" + guildId + "/channels",
          options
        );
        return {
          guildId,
          channels: channels
            .filter((channel) => channel.type === 0 || channel.type === 5)
            .slice(0, 200)
            .map((channel) => ({
              id: str(channel.id) ?? null,
              name: str(channel.name) ?? null,
              topic: str(channel.topic) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "discord_send_message",
    group: "discord",
    keywords: keywords("discord", ["send discord", "discord message", "post to discord"]),
    description:
      "Post a message to a Discord channel as the connected bot (channel id from discord_list_channels). Confirm with the user before posting anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        channelId: { type: "string", description: "Discord channel id." },
        text: { type: "string", description: "Message text (max 2000 chars)." }
      },
      required: ["channelId", "text"]
    },
    async run(args, ctx) {
      const channelId = textArg(args, "channelId", 32);
      if (!/^\d{5,25}$/.test(channelId)) throw new ToolError("channelId must be a numeric Discord id");
      const text = textArg(args, "text", 2000);
      return run("discord", ctx, async (credential, options) => {
        const sent = (await discordRequest(
          credential.token,
          "POST",
          "/channels/" + channelId + "/messages",
          { content: text },
          options
        )) as Record<string, unknown>;
        return { sent: true, messageId: str(sent.id) ?? null, channelId };
      });
    }
  });

  /* Spotify */
  registry.register({
    name: "spotify_me",
    group: "spotify",
    keywords: keywords("spotify", ["spotify profile", "spotify account"]),
    description: "Show the connected Spotify account's profile.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("spotify", ctx, async (credential, options) => {
        const me = await bearerApiRequest("spotify", credential.token, "GET", SPOTIFY_API + "/me", undefined, options);
        return {
          id: str(me.id) ?? null,
          displayName: str(me.display_name) ?? null,
          email: str(me.email) ?? null,
          product: str(me.product) ?? null,
          followers:
            typeof (me.followers as { total?: unknown } | undefined)?.total === "number"
              ? ((me.followers as { total: number }).total)
              : null
        };
      });
    }
  });

  const trackSummary = (track: Record<string, unknown>): Record<string, unknown> => ({
    id: str(track.id) ?? null,
    name: str(track.name) ?? null,
    artists: (Array.isArray(track.artists) ? track.artists : [])
      .map((artist) => str((artist as { name?: unknown }).name))
      .filter(Boolean),
    album: str((track.album as { name?: unknown } | undefined)?.name) ?? null,
    url: str((track.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null
  });

  registry.register({
    name: "spotify_top_tracks",
    group: "spotify",
    keywords: keywords("spotify", ["top tracks", "spotify listening", "my music"]),
    description: "List the connected Spotify account's top tracks.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max tracks (default 10, max 50)." },
        timeRange: {
          type: "string",
          enum: ["short_term", "medium_term", "long_term"],
          description: "short_term ≈ 4 weeks, medium_term ≈ 6 months, long_term ≈ years."
        }
      },
      required: []
    },
    async run(args, ctx) {
      const timeRange = optionalTextArg(args, "timeRange", 32) ?? "medium_term";
      if (!["short_term", "medium_term", "long_term"].includes(timeRange)) {
        throw new ToolError("timeRange must be short_term, medium_term or long_term");
      }
      return run("spotify", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "spotify",
          credential.token,
          "GET",
          SPOTIFY_API +
            "/me/top/tracks?limit=" +
            limitOf(args, 10, 50) +
            "&time_range=" +
            encodeURIComponent(timeRange),
          undefined,
          options
        );
        const items = Array.isArray(json.items) ? json.items : [];
        return {
          tracks: items
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(trackSummary)
        };
      });
    }
  });

  registry.register({
    name: "spotify_search",
    group: "spotify",
    keywords: keywords("spotify", ["search spotify", "find song", "find artist"]),
    description: "Search Spotify's catalog for tracks and artists.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text." },
        limit: { type: "number", description: "Max results per type (default 5, max 20)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = textArg(args, "query", 500);
      return run("spotify", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "spotify",
          credential.token,
          "GET",
          SPOTIFY_API +
            "/search?type=track,artist&limit=" +
            limitOf(args, 5, 20) +
            "&q=" +
            encodeURIComponent(query),
          undefined,
          options
        );
        const tracks = (json.tracks as { items?: unknown } | undefined)?.items;
        const artists = (json.artists as { items?: unknown } | undefined)?.items;
        return {
          tracks: (Array.isArray(tracks) ? tracks : [])
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(trackSummary),
          artists: (Array.isArray(artists) ? artists : [])
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((artist) => ({
              id: str(artist.id) ?? null,
              name: str(artist.name) ?? null,
              genres: Array.isArray(artist.genres) ? artist.genres.slice(0, 5) : [],
              url: str((artist.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null
            }))
        };
      });
    }
  });

  /* Gmail */
  registry.register({
    name: "gmail_search",
    group: "google_gmail",
    keywords: keywords("google_gmail", ["gmail", "email inbox", "search email", "my email"]),
    description:
      "Search the connected Gmail account (Gmail search syntax, e.g. from:alice newer_than:7d) and return sender/subject/date/snippet for each match.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Gmail search query (optional; empty = most recent)." },
        limit: { type: "number", description: "Max messages (default 5, max 10)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 1000);
      const limit = limitOf(args, 5, 10);
      return run("google_gmail", ctx, async (credential, options) => {
        const list = await bearerApiRequest(
          "google_gmail",
          credential.token,
          "GET",
          GMAIL_API +
            "/messages?maxResults=" +
            limit +
            (query ? "&q=" + encodeURIComponent(query) : ""),
          undefined,
          options
        );
        const stubs = (Array.isArray(list.messages) ? list.messages : [])
          .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
          .slice(0, limit);
        const messages: Record<string, unknown>[] = [];
        for (const stub of stubs) {
          const id = str(stub.id);
          if (!id) continue;
          const full = await bearerApiRequest(
            "google_gmail",
            credential.token,
            "GET",
            GMAIL_API +
              "/messages/" +
              encodeURIComponent(id) +
              "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date",
            undefined,
            options
          );
          const headers = (
            (full.payload as { headers?: unknown } | undefined)?.headers ?? []
          ) as { name?: unknown; value?: unknown }[];
          const header = (name: string): string | null =>
            str(headers.find((entry) => str(entry.name)?.toLowerCase() === name)?.value) ?? null;
          messages.push({
            id,
            from: header("from"),
            subject: header("subject"),
            date: header("date"),
            snippet: (str(full.snippet) ?? "").slice(0, 300)
          });
        }
        return { messages };
      });
    }
  });

  registry.register({
    name: "gmail_send",
    group: "google_gmail",
    keywords: keywords("google_gmail", ["gmail", "send email", "email someone"]),
    description:
      "Send an email from the connected Gmail account. Confirm recipient, subject and body with the user before sending anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient email address." },
        subject: { type: "string", description: "Subject line." },
        body: { type: "string", description: "Plain-text body." }
      },
      required: ["to", "subject", "body"]
    },
    async run(args, ctx) {
      const to = textArg(args, "to", 320);
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) {
        throw new ToolError("to must be an email address, got: " + to);
      }
      const subject = textArg(args, "subject", 500).replace(/[\r\n]+/g, " ");
      const body = textArg(args, "body", 20000);
      return run("google_gmail", ctx, async (credential, options) => {
        const raw = Buffer.from(
          "To: " + to + "\r\nSubject: " + subject + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + body,
          "utf8"
        ).toString("base64url");
        const sent = await bearerApiRequest(
          "google_gmail",
          credential.token,
          "POST",
          GMAIL_API + "/messages/send",
          { raw },
          options
        );
        return { sent: true, id: str(sent.id) ?? null, to };
      });
    }
  });

  /* Google Calendar */
  registry.register({
    name: "google_calendar_list_events",
    group: "google_calendar",
    keywords: keywords("google_calendar", ["google calendar", "my calendar", "upcoming events", "agenda"]),
    description: "List upcoming events on the connected account's primary Google Calendar.",
    parameters: {
      type: "object",
      properties: {
        timeMin: { type: "string", description: "ISO start bound (default: now)." },
        timeMax: { type: "string", description: "ISO end bound (optional)." },
        limit: { type: "number", description: "Max events (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const timeMin = optionalTextArg(args, "timeMin", 64) ?? new Date().toISOString();
      const timeMax = optionalTextArg(args, "timeMax", 64);
      for (const [key, value] of [["timeMin", timeMin], ["timeMax", timeMax]] as const) {
        if (value && Number.isNaN(Date.parse(value))) {
          throw new ToolError(key + " must be an ISO datetime, got: " + value);
        }
      }
      return run("google_calendar", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "google_calendar",
          credential.token,
          "GET",
          CALENDAR_API +
            "/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=" +
            limitOf(args, 10, 50) +
            "&timeMin=" +
            encodeURIComponent(new Date(timeMin).toISOString()) +
            (timeMax ? "&timeMax=" + encodeURIComponent(new Date(timeMax).toISOString()) : ""),
          undefined,
          options
        );
        const items = Array.isArray(json.items) ? json.items : [];
        return {
          events: items
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((event) => ({
              id: str(event.id) ?? null,
              summary: str(event.summary) ?? "(no title)",
              start:
                str((event.start as { dateTime?: unknown; date?: unknown } | undefined)?.dateTime) ??
                str((event.start as { date?: unknown } | undefined)?.date) ??
                null,
              end:
                str((event.end as { dateTime?: unknown; date?: unknown } | undefined)?.dateTime) ??
                str((event.end as { date?: unknown } | undefined)?.date) ??
                null,
              location: str(event.location) ?? null,
              url: str(event.htmlLink) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "google_calendar_create_event",
    group: "google_calendar",
    keywords: keywords("google_calendar", ["google calendar", "create event", "add to calendar", "schedule meeting"]),
    description: "Create an event on the connected account's primary Google Calendar.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Event title." },
        start: { type: "string", description: "ISO start datetime." },
        end: { type: "string", description: "ISO end datetime." },
        description: { type: "string", description: "Optional description." },
        location: { type: "string", description: "Optional location." }
      },
      required: ["summary", "start", "end"]
    },
    async run(args, ctx) {
      const summary = textArg(args, "summary", 500);
      const start = textArg(args, "start", 64);
      const end = textArg(args, "end", 64);
      if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) {
        throw new ToolError("start and end must be ISO datetimes");
      }
      if (Date.parse(end) <= Date.parse(start)) throw new ToolError("end must be after start");
      const description = optionalTextArg(args, "description", 4000);
      const location = optionalTextArg(args, "location", 500);
      return run("google_calendar", ctx, async (credential, options) => {
        const created = await bearerApiRequest(
          "google_calendar",
          credential.token,
          "POST",
          CALENDAR_API + "/calendars/primary/events",
          {
            summary,
            start: { dateTime: new Date(start).toISOString() },
            end: { dateTime: new Date(end).toISOString() },
            ...(description ? { description } : {}),
            ...(location ? { location } : {})
          },
          options
        );
        return {
          created: true,
          id: str(created.id) ?? null,
          summary,
          url: str(created.htmlLink) ?? null
        };
      });
    }
  });

  /* Google Drive */
  registry.register({
    name: "google_drive_search",
    group: "google_drive",
    keywords: keywords("google_drive", ["google drive", "drive files", "search drive"]),
    description: "Search files in the connected Google Drive by name text (empty query lists recent files).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name text to search for (optional)." },
        limit: { type: "number", description: "Max files (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      return run("google_drive", ctx, async (credential, options) => {
        const driveQuery = query
          ? "name contains '" + query.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "' and trashed = false"
          : "trashed = false";
        const json = await bearerApiRequest(
          "google_drive",
          credential.token,
          "GET",
          DRIVE_API +
            "/files?pageSize=" +
            limitOf(args, 10, 50) +
            "&orderBy=modifiedTime desc&fields=" +
            encodeURIComponent("files(id,name,mimeType,modifiedTime,size,webViewLink)") +
            "&q=" +
            encodeURIComponent(driveQuery),
          undefined,
          options
        );
        const files = Array.isArray(json.files) ? json.files : [];
        return {
          files: files
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((file) => ({
              id: str(file.id) ?? null,
              name: str(file.name) ?? null,
              mimeType: str(file.mimeType) ?? null,
              modifiedTime: str(file.modifiedTime) ?? null,
              size: str(file.size) ?? null,
              url: str(file.webViewLink) ?? null
            }))
        };
      });
    }
  });

  /* Hugging Face */
  const hfId = (args: Record<string, unknown>, key: string): string => {
    const id = textArg(args, key, 256);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(id)) {
      throw new ToolError(key + " must be a Hugging Face id like owner/name, got: " + id);
    }
    return id;
  };
  const hfSort = (
    args: Record<string, unknown>,
    allowed: string[],
    fallback: string
  ): string => {
    const sort = optionalTextArg(args, "sort", 32) ?? fallback;
    if (!allowed.includes(sort)) {
      throw new ToolError("sort must be one of " + allowed.join(", ") + ", got: " + sort);
    }
    return sort;
  };

  registry.register({
    name: "hf_search_models",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face", "hf models", "model hub", "search models", "find a model"]),
    description:
      "Search Hugging Face Hub models by text, optionally filtered by task/pipeline (e.g. text-generation, image-classification), sorted by downloads or likes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        task: { type: "string", description: "Pipeline/task filter, e.g. text-generation (optional)." },
        sort: { type: "string", description: "downloads (default), likes, lastModified or trendingScore." },
        limit: { type: "number", description: "Max models (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const task = optionalTextArg(args, "task", 100);
      if (task && !/^[a-z0-9-]+$/.test(task)) {
        throw new ToolError("task must be a pipeline tag like text-generation, got: " + task);
      }
      const sort = hfSort(args, ["downloads", "likes", "lastModified", "trendingScore"], "downloads");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      if (task) params.set("pipeline_tag", task);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/models?" + params.toString(),
          undefined,
          options
        );
        return { models: hfList(reply).map(hfModelSummary) };
      });
    }
  });

  registry.register({
    name: "hf_model_info",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face model", "model card", "model info"]),
    description:
      "Inspect one Hugging Face model by id (owner/name): card metadata, license and files summary.",
    parameters: {
      type: "object",
      properties: { model: { type: "string", description: "Model id, e.g. meta-llama/Llama-3.1-8B-Instruct." } },
      required: ["model"]
    },
    async run(args, ctx) {
      const model = hfId(args, "model");
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/models/" + model.split("/").map(encodeURIComponent).join("/") + "?blobs=true",
          undefined,
          options
        );
        const entry = reply.json;
        const card = (entry.cardData ?? {}) as Record<string, unknown>;
        return {
          ...hfModelSummary(entry),
          tags: hfTags(entry),
          card: {
            license: hfLicense(entry),
            language: Array.isArray(card.language) ? card.language.slice(0, 10) : (str(card.language) ?? null),
            datasets: Array.isArray(card.datasets) ? card.datasets.slice(0, 10) : null,
            baseModel: str(card.base_model) ?? null
          },
          files: hfFiles(entry)
        };
      });
    }
  });

  registry.register({
    name: "hf_search_datasets",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face datasets", "search datasets", "find a dataset"]),
    description: "Search Hugging Face Hub datasets by text, sorted by downloads or likes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        sort: { type: "string", description: "downloads (default), likes or lastModified." },
        limit: { type: "number", description: "Max datasets (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const sort = hfSort(args, ["downloads", "likes", "lastModified"], "downloads");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/datasets?" + params.toString(),
          undefined,
          options
        );
        return { datasets: hfList(reply).map(hfDatasetSummary) };
      });
    }
  });

  registry.register({
    name: "hf_dataset_info",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face dataset", "dataset card", "dataset info"]),
    description: "Inspect one Hugging Face dataset by id (owner/name): card metadata, license and files summary.",
    parameters: {
      type: "object",
      properties: { dataset: { type: "string", description: "Dataset id, e.g. squad." } },
      required: ["dataset"]
    },
    async run(args, ctx) {
      const dataset = hfId(args, "dataset");
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/datasets/" + dataset.split("/").map(encodeURIComponent).join("/") + "?full=true",
          undefined,
          options
        );
        const entry = reply.json;
        const card = (entry.cardData ?? {}) as Record<string, unknown>;
        return {
          ...hfDatasetSummary(entry),
          tags: hfTags(entry),
          card: {
            license: hfLicense(entry),
            taskCategories: Array.isArray(card.task_categories) ? card.task_categories.slice(0, 10) : null,
            sizeCategories: Array.isArray(card.size_categories) ? card.size_categories.slice(0, 10) : null,
            language: Array.isArray(card.language) ? card.language.slice(0, 10) : (str(card.language) ?? null)
          },
          files: hfFiles(entry)
        };
      });
    }
  });

  registry.register({
    name: "hf_search_spaces",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face spaces", "search spaces", "gradio space"]),
    description: "Search Hugging Face Spaces (hosted demos/apps) by text, sorted by likes or recent activity.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        sort: { type: "string", description: "likes (default), lastModified or createdAt." },
        limit: { type: "number", description: "Max Spaces (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const sort = hfSort(args, ["likes", "lastModified", "createdAt"], "likes");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/spaces?" + params.toString(),
          undefined,
          options
        );
        return {
          spaces: hfList(reply).map((space) => {
            const id = str(space.id) ?? null;
            const card = (space.cardData ?? {}) as Record<string, unknown>;
            const runtime = (space.runtime ?? {}) as Record<string, unknown>;
            return {
              id,
              author: str(space.author) ?? null,
              title: str(card.title) ?? null,
              sdk: str(space.sdk) ?? null,
              likes: hfCount(space.likes),
              stage: str(runtime.stage) ?? null,
              private: space.private === true,
              lastModified: str(space.lastModified) ?? null,
              url: id ? "https://huggingface.co/spaces/" + id : null
            };
          })
        };
      });
    }
  });


  /* Hugging Face write tools (Hub API only; destructive = confirm-gated) */
  const hfRepoType = (args: Record<string, unknown>): "model" | "dataset" | "space" => {
    const type = optionalTextArg(args, "repoType", 16) ?? "model";
    if (type !== "model" && type !== "dataset" && type !== "space") {
      throw new ToolError("repoType must be model, dataset or space, got: " + type);
    }
    return type;
  };
  const hfPlural = (type: "model" | "dataset" | "space"): string =>
    type === "model" ? "models" : type === "dataset" ? "datasets" : "spaces";
  const hfRepoUrl = (type: "model" | "dataset" | "space", repo: string): string =>
    "https://huggingface.co/" +
    (type === "dataset" ? "datasets/" : type === "space" ? "spaces/" : "") +
    repo;
  const hfRequireConfirm = (args: Record<string, unknown>, action: string): void => {
    if (args.confirm !== true) {
      throw new ToolError(
        "Refusing to " + action + " without explicit confirmation. Ask the user to confirm, " +
          "then call again with confirm: true.",
        { code: "confirmation_required", retryable: false }
      );
    }
  };
  const hfPathInRepo = (args: Record<string, unknown>): string => {
    const path = textArg(args, "path", 512);
    if (
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").some((segment) => segment === ".." || segment === "." || segment === "")
    ) {
      throw new ToolError("path must be a clean repo-relative path like docs/README.md, got: " + path);
    }
    return path;
  };
  const hfCommit = async (
    credential: DecodedCredential,
    options: ClientOptions,
    type: "model" | "dataset" | "space",
    repo: string,
    revision: string,
    summary: string,
    operations: Record<string, unknown>[]
  ): Promise<Record<string, unknown>> => {
    const lines = [
      JSON.stringify({ key: "header", value: { summary } }),
      ...operations.map((operation) => JSON.stringify(operation))
    ];
    const reply = await hfRequest(
      credential.token,
      "POST",
      HF_API + "/" + hfPlural(type) + "/" +
        repo.split("/").map(encodeURIComponent).join("/") +
        "/commit/" + encodeURIComponent(revision),
      lines.join("\n"),
      options,
      "application/x-ndjson"
    );
    return {
      repo,
      repoType: type,
      revision,
      commit: str(reply.json.commitOid) ?? str(reply.json.oid) ?? null,
      url: hfRepoUrl(type, repo)
    };
  };

  registry.register({
    name: "hf_create_repo",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face create repo", "new hub repo", "create model repo", "create dataset", "create space"]),
    description:
      "Create a Hugging Face repo (model, dataset or Space) with the connected write/admin token. Repo is owner/name; spaces default to the gradio SDK.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name (owner = user or org)." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        private: { type: "boolean", description: "Create private (default false)." },
        sdk: { type: "string", description: "Space SDK: gradio (default), streamlit, docker or static." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      if (!repo.includes("/")) {
        throw new ToolError("repo must be owner/name so the namespace is explicit, got: " + repo);
      }
      const type = hfRepoType(args);
      const sdk = optionalTextArg(args, "sdk", 32) ?? "gradio";
      if (type === "space" && !["gradio", "streamlit", "docker", "static"].includes(sdk)) {
        throw new ToolError("sdk must be gradio, streamlit, docker or static, got: " + sdk);
      }
      const [organization, name] = repo.split("/") as [string, string];
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "POST",
          HF_API + "/repos/create",
          {
            type,
            name,
            organization,
            private: args.private === true,
            ...(type === "space" ? { sdk } : {})
          },
          options
        );
        return {
          repo,
          repoType: type,
          private: args.private === true,
          url: str(reply.json.url) ?? hfRepoUrl(type, repo)
        };
      });
    }
  });

  registry.register({
    name: "hf_upload_file",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face upload", "upload to hub", "commit file hub", "push file hugging face"]),
    description:
      "Upload one file to a Hugging Face repo as a commit (text content, or base64 for binary; max 5 MB). Needs a write/admin token.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        path: { type: "string", description: "Path in repo, e.g. README.md or data/train.jsonl." },
        content: { type: "string", description: "File content as text (omit when using contentBase64)." },
        contentBase64: { type: "string", description: "File content base64-encoded (binary)." },
        message: { type: "string", description: "Commit summary (optional)." },
        revision: { type: "string", description: "Branch (default main)." }
      },
      required: ["repo", "path"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const summary = optionalTextArg(args, "message", 200) ?? "Upload " + path + " via blud";
      const text = typeof args.content === "string" ? args.content : undefined;
      const base64 = optionalTextArg(args, "contentBase64", 8 * 1024 * 1024);
      if ((text === undefined) === (base64 === undefined)) {
        throw new ToolError("provide exactly one of content (text) or contentBase64 (binary)");
      }
      let encoded: string;
      if (base64 !== undefined) {
        if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
          throw new ToolError("contentBase64 is not valid base64");
        }
        encoded = base64.replace(/\s+/g, "");
      } else {
        encoded = Buffer.from(text ?? "", "utf8").toString("base64");
      }
      if (encoded.length > 7 * 1024 * 1024) {
        throw new ToolError("file is too large for one upload (max 5 MB); split it or use git/LFS");
      }
      return run("huggingface", ctx, async (credential, options) => {
        const result = await hfCommit(credential, options, type, repo, revision, summary, [
          { key: "file", value: { path, encoding: "base64", content: encoded } }
        ]);
        return { ...result, path };
      });
    }
  });

  registry.register({
    name: "hf_update_repo_settings",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face settings", "repo visibility", "make private", "make public", "gated repo"]),
    description:
      "Update Hugging Face repo settings: visibility (private true/false) and/or gating (auto, manual, false). Making a repo public needs confirm: true. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        private: { type: "boolean", description: "true = private, false = public (public needs confirm)." },
        gated: { description: "auto, manual, or false to disable gating." },
        confirm: { type: "boolean", description: "Must be true when making the repo public." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const body: Record<string, unknown> = {};
      if (typeof args.private === "boolean") body.private = args.private;
      if (args.gated === "auto" || args.gated === "manual" || args.gated === false) {
        body.gated = args.gated;
      } else if (args.gated !== undefined) {
        throw new ToolError('gated must be "auto", "manual" or false');
      }
      if (!Object.keys(body).length) {
        throw new ToolError("nothing to update: pass private and/or gated");
      }
      if (body.private === false) {
        hfRequireConfirm(args, "make " + repo + " public");
      }
      return run("huggingface", ctx, async (credential, options) => {
        await hfRequest(
          credential.token,
          "PUT",
          HF_API + "/" + hfPlural(type) + "/" +
            repo.split("/").map(encodeURIComponent).join("/") + "/settings",
          body,
          options
        );
        return { repo, repoType: type, settings: body, url: hfRepoUrl(type, repo) };
      });
    }
  });

  registry.register({
    name: "hf_delete_file",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face delete file", "remove file hub"]),
    description:
      "Delete one file from a Hugging Face repo as a commit. Destructive: needs confirm: true after the user agrees. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        path: { type: "string", description: "Path in repo to delete." },
        message: { type: "string", description: "Commit summary (optional)." },
        revision: { type: "string", description: "Branch (default main)." },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." }
      },
      required: ["repo", "path"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      hfRequireConfirm(args, "delete " + path + " from " + repo);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const summary = optionalTextArg(args, "message", 200) ?? "Delete " + path + " via blud";
      return run("huggingface", ctx, async (credential, options) => {
        const result = await hfCommit(credential, options, type, repo, revision, summary, [
          { key: "deletedFile", value: { path } }
        ]);
        return { ...result, deletedPath: path };
      });
    }
  });

  registry.register({
    name: "hf_delete_repo",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face delete repo", "remove hub repo"]),
    description:
      "Delete a whole Hugging Face repo. Irreversible: needs confirm: true AND confirmRepo exactly matching the repo id, only after explicit user confirmation. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." },
        confirmRepo: { type: "string", description: "Must exactly repeat the repo id." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      if (!repo.includes("/")) {
        throw new ToolError("repo must be owner/name, got: " + repo);
      }
      const type = hfRepoType(args);
      hfRequireConfirm(args, "delete the repo " + repo);
      if (args.confirmRepo !== repo) {
        throw new ToolError(
          "Refusing to delete " + repo + ": confirmRepo must exactly repeat the repo id.",
          { code: "confirmation_required", retryable: false }
        );
      }
      const [organization, name] = repo.split("/") as [string, string];
      return run("huggingface", ctx, async (credential, options) => {
        await hfRequest(
          credential.token,
          "DELETE",
          HF_API + "/repos/delete",
          { type, name, organization },
          options
        );
        return { repo, repoType: type, deleted: true };
      });
    }
  });

  /* OpenAI-compatible */
  registry.register({
    name: "openai_list_models",
    group: "openai_compatible",
    keywords: keywords("openai_compatible", ["openai models", "list models", "custom endpoint"]),
    description: "List models available on the connected OpenAI-compatible endpoint.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("openai_compatible", ctx, async (credential, options) => {
        const json = await openAiRequest(credential, "GET", "/models", undefined, options);
        return { baseUrl: credential.baseUrl ?? null, models: openAiModels(json) };
      });
    }
  });

  registry.register({
    name: "openai_chat",
    group: "openai_compatible",
    keywords: keywords("openai_compatible", ["openai chat", "ask openai", "custom model", "chat completions"]),
    description:
      "Send one chat completion to the connected OpenAI-compatible endpoint (model from openai_list_models) and return its reply text. This spends the user's own API quota on that endpoint.",
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model id on the endpoint." },
        prompt: { type: "string", description: "User prompt." },
        system: { type: "string", description: "Optional system prompt." },
        maxTokens: { type: "number", description: "Max reply tokens (default 1024, max 8192)." },
        temperature: { type: "number", description: "Sampling temperature 0-2 (optional)." }
      },
      required: ["model", "prompt"]
    },
    async run(args, ctx) {
      const model = textArg(args, "model", 256);
      const prompt = textArg(args, "prompt", 32000);
      const system = optionalTextArg(args, "system", 8000);
      const maxTokens = Math.min(
        Math.max(Math.trunc(numberArg(args, "maxTokens", 1024)), 1),
        8192
      );
      const temperature =
        typeof args.temperature === "number" && Number.isFinite(args.temperature)
          ? Math.min(Math.max(args.temperature, 0), 2)
          : undefined;
      return run("openai_compatible", ctx, async (credential, options) => {
        const json = await openAiRequest(
          credential,
          "POST",
          "/chat/completions",
          {
            model,
            messages: [
              ...(system ? [{ role: "system", content: system }] : []),
              { role: "user", content: prompt }
            ],
            max_tokens: maxTokens,
            ...(temperature !== undefined ? { temperature } : {})
          },
          options
        );
        const choices = Array.isArray(json.choices) ? json.choices : [];
        const first = (choices[0] ?? {}) as {
          message?: { content?: unknown };
          finish_reason?: unknown;
        };
        const usage = json.usage as
          | { prompt_tokens?: unknown; completion_tokens?: unknown }
          | undefined;
        return {
          model: str(json.model) ?? model,
          reply: (str(first.message?.content) ?? "").slice(0, 16000),
          finishReason: str(first.finish_reason) ?? null,
          usage: {
            promptTokens: typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : null,
            completionTokens:
              typeof usage?.completion_tokens === "number" ? usage.completion_tokens : null
          }
        };
      });
    }
  });

  /* Hugging Face full Hub surface (no inference, no paid compute) */
  const hfEnc = (value: string): string =>
    value.split("/").map(encodeURIComponent).join("/");
  const hfRepoPath = (type: "model" | "dataset" | "space", repo: string): string =>
    HF_API + "/" + hfPlural(type) + "/" + hfEnc(repo);
  const hfName = (args: Record<string, unknown>, key: string): string => {
    const value = textArg(args, key, 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
      throw new ToolError(key + " must be a plain name, got: " + value);
    }
    return value;
  };
  const hfSlug = (args: Record<string, unknown>): string => {
    const slug = textArg(args, "slug", 256);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
      throw new ToolError("slug must be owner/collection-slug, got: " + slug);
    }
    return slug;
  };
  type HfHandler = (
    args: Record<string, unknown>,
    credential: DecodedCredential,
    options: ClientOptions
  ) => Promise<unknown>;
  const hfTool = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    handler: HfHandler
  ): void => {
    registry.register({
      name,
      group: "huggingface",
      keywords: keywords("huggingface", ["hugging face", "hf " + name.replace(/^hf_/, "").replace(/_/g, " ")]),
      description,
      parameters: { type: "object", properties, required },
      async run(args, ctx) {
        return run("huggingface", ctx, (credential, options) => handler(args, credential, options));
      }
    });
  };
  const repoProps = {
    repo: { type: "string", description: "Repo id owner/name." },
    repoType: { type: "string", description: "model (default), dataset or space." }
  };
  const confirmProp = {
    confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." }
  };

  hfTool(
    "hf_search_papers",
    "Search Hugging Face papers by keyword.",
    { query: { type: "string", description: "Search text." }, limit: { type: "number", description: "Max papers (default 10, max 50)." } },
    ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 250);
      const params = new URLSearchParams({ q: query, limit: String(limitOf(args, 10, 50)) });
      const reply = await hfRequest(credential.token, "GET", HF_API + "/papers/search?" + params.toString(), undefined, options);
      return {
        papers: hfList(reply).map((paper) => ({
          id: str(paper.id) ?? null,
          title: str(paper.title) ?? null,
          upvotes: hfCount(paper.upvotes),
          publishedAt: str(paper.publishedAt) ?? null,
          url: str(paper.id) ? "https://huggingface.co/papers/" + str(paper.id) : null
        }))
      };
    }
  );
  hfTool(
    "hf_paper_info",
    "Inspect one Hugging Face paper by arXiv id: title, authors, abstract, links.",
    { paper: { type: "string", description: "arXiv id, e.g. 1706.03762." } },
    ["paper"],
    async (args, credential, options) => {
      const paper = textArg(args, "paper", 64);
      if (!/^[0-9]{4}\.[0-9]{4,5}(v[0-9]+)?$/.test(paper)) {
        throw new ToolError("paper must be an arXiv id like 1706.03762, got: " + paper);
      }
      const reply = await hfRequest(credential.token, "GET", HF_API + "/papers/" + encodeURIComponent(paper), undefined, options);
      const entry = reply.json;
      const authors = Array.isArray(entry.authors)
        ? entry.authors
            .map((author) =>
              author && typeof author === "object"
                ? str((author as Record<string, unknown>).name) ?? null
                : str(author) ?? null
            )
            .filter(Boolean)
            .slice(0, 30)
        : [];
      return {
        id: str(entry.id) ?? paper,
        title: str(entry.title) ?? null,
        authors,
        summary: (str(entry.summary) ?? "").slice(0, 4000) || null,
        upvotes: hfCount(entry.upvotes),
        publishedAt: str(entry.publishedAt) ?? null,
        url: "https://huggingface.co/papers/" + paper
      };
    }
  );
  hfTool(
    "hf_search_collections",
    "Search Hugging Face collections, optionally by owner.",
    {
      query: { type: "string", description: "Search text (optional)." },
      owner: { type: "string", description: "Owner user/org (optional)." },
      limit: { type: "number", description: "Max collections (default 10, max 50)." }
    },
    [],
    async (args, credential, options) => {
      const params = new URLSearchParams({ limit: String(limitOf(args, 10, 50)) });
      const query = optionalTextArg(args, "query", 250);
      const owner = optionalTextArg(args, "owner", 128);
      if (query) params.set("q", query);
      if (owner) params.set("owner", owner);
      const reply = await hfRequest(credential.token, "GET", HF_API + "/collections?" + params.toString(), undefined, options);
      const items = Array.isArray(reply.json.items) ? reply.json.items : hfList(reply);
      return {
        collections: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({
            slug: str(item.slug) ?? null,
            title: str(item.title) ?? null,
            description: str(item.description) ?? null,
            private: item.private === true,
            upvotes: hfCount(item.upvotes),
            url: str(item.slug) ? "https://huggingface.co/collections/" + str(item.slug) : null
          }))
      };
    }
  );
  hfTool(
    "hf_collection_info",
    "Inspect one collection by slug (owner/slug): metadata and items with their item ids.",
    { slug: { type: "string", description: "Collection slug owner/name-id." } },
    ["slug"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const reply = await hfRequest(credential.token, "GET", HF_API + "/collections/" + hfEnc(slug), undefined, options);
      const entry = reply.json;
      const items = Array.isArray(entry.items) ? entry.items : [];
      return {
        slug: str(entry.slug) ?? slug,
        title: str(entry.title) ?? null,
        description: str(entry.description) ?? null,
        private: entry.private === true,
        items: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .slice(0, 100)
          .map((item) => ({
            itemObjectId: str(item._id) ?? str(item.id) ?? null,
            type: str(item.type) ?? null,
            id: str(item.id) ?? null,
            note: str(item.note) ?? null
          })),
        url: "https://huggingface.co/collections/" + slug
      };
    }
  );
  hfTool(
    "hf_create_collection",
    "Create a Hugging Face collection. Needs write/admin.",
    {
      title: { type: "string", description: "Collection title." },
      description: { type: "string", description: "Description (optional)." },
      private: { type: "boolean", description: "Create private (default false)." },
      owner: { type: "string", description: "Owner org (optional; default your account)." }
    },
    ["title"],
    async (args, credential, options) => {
      const body: Record<string, unknown> = {
        title: textArg(args, "title", 200),
        private: args.private === true
      };
      const description = optionalTextArg(args, "description", 2000);
      const owner = optionalTextArg(args, "owner", 128);
      if (description) body.description = description;
      if (owner) body.namespace = owner;
      const reply = await hfRequest(credential.token, "POST", HF_API + "/collections", body, options);
      const slug = str(reply.json.slug) ?? null;
      return { slug, title: body.title, url: slug ? "https://huggingface.co/collections/" + slug : null };
    }
  );
  hfTool(
    "hf_add_collection_item",
    "Add a model/dataset/Space/paper to a collection. Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      itemType: { type: "string", description: "model, dataset, space or paper." },
      itemId: { type: "string", description: "Item id (owner/name, or arXiv id for papers)." },
      note: { type: "string", description: "Note on the item (optional)." }
    },
    ["slug", "itemType", "itemId"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const itemType = textArg(args, "itemType", 16);
      if (!["model", "dataset", "space", "paper"].includes(itemType)) {
        throw new ToolError("itemType must be model, dataset, space or paper, got: " + itemType);
      }
      const body: Record<string, unknown> = {
        item: { type: itemType, id: textArg(args, "itemId", 256) }
      };
      const note = optionalTextArg(args, "note", 500);
      if (note) body.note = note;
      await hfRequest(credential.token, "POST", HF_API + "/collections/" + hfEnc(slug) + "/items", body, options);
      return { slug, added: body.item, url: "https://huggingface.co/collections/" + slug };
    }
  );
  hfTool(
    "hf_remove_collection_item",
    "Remove an item from a collection by its itemObjectId (from hf_collection_info). Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      itemObjectId: { type: "string", description: "Item object id from hf_collection_info." }
    },
    ["slug", "itemObjectId"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const itemObjectId = textArg(args, "itemObjectId", 128);
      await hfRequest(
        credential.token,
        "DELETE",
        HF_API + "/collections/" + hfEnc(slug) + "/items/" + encodeURIComponent(itemObjectId),
        undefined,
        options
      );
      return { slug, removedItemObjectId: itemObjectId };
    }
  );
  hfTool(
    "hf_delete_collection",
    "Delete a whole collection. Destructive: needs confirm: true AND confirmSlug exactly matching. Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      ...confirmProp,
      confirmSlug: { type: "string", description: "Must exactly repeat the slug." }
    },
    ["slug"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      hfRequireConfirm(args, "delete the collection " + slug);
      if (args.confirmSlug !== slug) {
        throw new ToolError("Refusing to delete " + slug + ": confirmSlug must exactly repeat the slug.", {
          code: "confirmation_required",
          retryable: false
        });
      }
      await hfRequest(credential.token, "DELETE", HF_API + "/collections/" + hfEnc(slug), undefined, options);
      return { slug, deleted: true };
    }
  );
  hfTool(
    "hf_move_repo",
    "Rename/move a repo to a new owner/name. Destructive: needs confirm: true. Needs write/admin.",
    {
      repo: repoProps.repo,
      repoType: repoProps.repoType,
      toRepo: { type: "string", description: "New repo id owner/name." },
      ...confirmProp
    },
    ["repo", "toRepo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const toRepo = hfId(args, "toRepo");
      const type = hfRepoType(args);
      hfRequireConfirm(args, "move " + repo + " to " + toRepo);
      await hfRequest(
        credential.token,
        "POST",
        HF_API + "/repos/move",
        { fromRepo: repo, toRepo, type },
        options
      );
      return { repo: toRepo, repoType: type, url: hfRepoUrl(type, toRepo) };
    }
  );
  hfTool(
    "hf_duplicate_repo",
    "Duplicate a repo (Space, model or dataset) to a new owner/name. Needs write/admin; no paid hardware is requested.",
    {
      repo: repoProps.repo,
      repoType: repoProps.repoType,
      toRepo: { type: "string", description: "New repo id owner/name." },
      private: { type: "boolean", description: "Make the copy private (default false)." }
    },
    ["repo", "toRepo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const toRepo = hfId(args, "toRepo");
      const type = hfRepoType(args);
      const reply = await hfRequest(
        credential.token,
        "POST",
        hfRepoPath(type, repo) + "/duplicate",
        { repository: toRepo, private: args.private === true },
        options
      );
      return {
        repo: toRepo,
        repoType: type,
        url: str(reply.json.url) ?? hfRepoUrl(type, toRepo),
        filesCopyPending: reply.json.filesCopyPending === true
      };
    }
  );
  hfTool(
    "hf_list_files",
    "List files in a repo tree (optionally a subfolder, recursive).",
    {
      ...repoProps,
      path: { type: "string", description: "Subfolder (optional)." },
      revision: { type: "string", description: "Branch (default main)." },
      recursive: { type: "boolean", description: "Recurse into subfolders." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const path = optionalTextArg(args, "path", 512);
      const params = new URLSearchParams();
      if (args.recursive === true) params.set("recursive", "true");
      const url =
        hfRepoPath(type, repo) + "/tree/" + encodeURIComponent(revision) +
        (path ? "/" + hfEnc(path) : "") +
        (params.toString() ? "?" + params.toString() : "");
      const reply = await hfRequest(credential.token, "GET", url, undefined, options);
      return {
        repo,
        repoType: type,
        revision,
        files: hfList(reply).slice(0, 200).map((file) => ({
          type: str(file.type) ?? null,
          path: str(file.path) ?? null,
          size: hfCount(file.size)
        }))
      };
    }
  );
  hfTool(
    "hf_read_file",
    "Read a text file from a repo (capped at 64 KB of text).",
    {
      ...repoProps,
      path: { type: "string", description: "Path in repo." },
      revision: { type: "string", description: "Branch (default main)." }
    },
    ["repo", "path"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const prefix = type === "dataset" ? "datasets/" : type === "space" ? "spaces/" : "";
      const url =
        "https://huggingface.co/" + prefix + hfEnc(repo) +
        "/resolve/" + encodeURIComponent(revision) + "/" + hfEnc(path);
      const reply = await hfRequest(credential.token, "GET", url, undefined, options);
      const text = reply.text;
      return {
        repo,
        repoType: type,
        path,
        revision,
        truncated: text.length > 65536,
        content: text.slice(0, 65536)
      };
    }
  );
  hfTool(
    "hf_list_refs",
    "List branches and tags of a repo.",
    { ...repoProps },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const reply = await hfRequest(credential.token, "GET", hfRepoPath(type, repo) + "/refs", undefined, options);
      const names = (value: unknown): string[] =>
        Array.isArray(value)
          ? value
              .map((entry) =>
                entry && typeof entry === "object"
                  ? str((entry as Record<string, unknown>).name) ?? null
                  : str(entry) ?? null
              )
              .filter((entry): entry is string => Boolean(entry))
          : [];
      return { repo, repoType: type, branches: names(reply.json.branches), tags: names(reply.json.tags) };
    }
  );
  const hfRefTool = (
    name: string,
    kind: "branch" | "tag",
    action: "create" | "delete"
  ): void => {
    hfTool(
      name,
      (action === "create" ? "Create" : "Delete") + " a " + kind + " on a repo." +
        (action === "delete" ? " Destructive: needs confirm: true." : "") + " Needs write/admin.",
      {
        ...repoProps,
        [kind]: { type: "string", description: kind === "branch" ? "Branch name." : "Tag name." },
        ...(action === "create"
          ? { revision: { type: "string", description: "Start from revision (default main)." } }
          : confirmProp)
      },
      ["repo", kind],
      async (args, credential, options) => {
        const repo = hfId(args, "repo");
        const type = hfRepoType(args);
        const ref = textArg(args, kind, 128);
        if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes("..")) {
          throw new ToolError(kind + " name is not valid: " + ref);
        }
        if (action === "delete") hfRequireConfirm(args, "delete " + kind + " " + ref + " from " + repo);
        const revision = optionalTextArg(args, "revision", 128);
        await hfRequest(
          credential.token,
          action === "create" ? "POST" : "DELETE",
          hfRepoPath(type, repo) + "/" + kind + "/" + hfEnc(ref),
          action === "create" && revision ? { revision } : undefined,
          options
        );
        return { repo, repoType: type, [kind]: ref, [action === "create" ? "created" : "deleted"]: true };
      }
    );
  };
  hfRefTool("hf_create_branch", "branch", "create");
  hfRefTool("hf_delete_branch", "branch", "delete");
  hfRefTool("hf_create_tag", "tag", "create");
  hfRefTool("hf_delete_tag", "tag", "delete");

  const hfDiscussionSummary = (entry: Record<string, unknown>): Record<string, unknown> => ({
    num: hfCount(entry.num),
    title: str(entry.title) ?? null,
    status: str(entry.status) ?? null,
    isPullRequest: entry.isPullRequest === true,
    author: str(entry.author) ?? null,
    createdAt: str(entry.createdAt) ?? null
  });
  hfTool(
    "hf_list_discussions",
    "List discussions and pull requests on a repo.",
    {
      ...repoProps,
      status: { type: "string", description: "open (default), closed, merged or all." },
      limit: { type: "number", description: "Max discussions (default 20, max 100)." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const status = optionalTextArg(args, "status", 16) ?? "open";
      if (!["open", "closed", "merged", "all"].includes(status)) {
        throw new ToolError("status must be open, closed, merged or all, got: " + status);
      }
      const params = new URLSearchParams({ status, limit: String(limitOf(args, 20, 100)) });
      const reply = await hfRequest(
        credential.token, "GET",
        hfRepoPath(type, repo) + "/discussions?" + params.toString(), undefined, options
      );
      const items = Array.isArray(reply.json.discussions) ? reply.json.discussions : hfList(reply);
      return {
        repo,
        discussions: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map(hfDiscussionSummary)
      };
    }
  );
  hfTool(
    "hf_create_discussion",
    "Open a discussion on a repo. Needs write/admin (or contribute access).",
    {
      ...repoProps,
      title: { type: "string", description: "Discussion title." },
      description: { type: "string", description: "Opening message (markdown)." }
    },
    ["repo", "title", "description"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const reply = await hfRequest(
        credential.token, "POST", hfRepoPath(type, repo) + "/discussions",
        { title: textArg(args, "title", 500), description: textArg(args, "description", 20000) },
        options
      );
      return { repo, ...hfDiscussionSummary(reply.json) };
    }
  );
  hfTool(
    "hf_comment_discussion",
    "Comment on a discussion or pull request by number. Needs write/contribute access.",
    {
      ...repoProps,
      num: { type: "number", description: "Discussion/PR number." },
      content: { type: "string", description: "Comment (markdown)." }
    },
    ["repo", "num", "content"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive discussion number");
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/comment",
        { content: textArg(args, "content", 20000) }, options
      );
      return { repo, num, commented: true };
    }
  );
  hfTool(
    "hf_close_discussion",
    "Close (or reopen) a discussion/PR by number. Needs write/admin.",
    {
      ...repoProps,
      num: { type: "number", description: "Discussion/PR number." },
      status: { type: "string", description: "closed (default) or open." }
    },
    ["repo", "num"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive discussion number");
      const status = optionalTextArg(args, "status", 16) ?? "closed";
      if (status !== "closed" && status !== "open") {
        throw new ToolError("status must be closed or open, got: " + status);
      }
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/status",
        { status }, options
      );
      return { repo, num, status };
    }
  );
  hfTool(
    "hf_merge_discussion",
    "Merge a pull request by number. Destructive: needs confirm: true. Needs write/admin.",
    { ...repoProps, num: { type: "number", description: "PR number." }, ...confirmProp },
    ["repo", "num"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive PR number");
      hfRequireConfirm(args, "merge PR #" + num + " on " + repo);
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/merge",
        {}, options
      );
      return { repo, num, merged: true };
    }
  );
  hfTool(
    "hf_list_access_requests",
    "List gated-repo access requests by status (pending, accepted, rejected). Needs write/admin on the repo.",
    {
      ...repoProps,
      status: { type: "string", description: "pending (default), accepted or rejected." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      if (type === "space") throw new ToolError("gated access requests apply to model/dataset repos");
      const status = optionalTextArg(args, "status", 16) ?? "pending";
      if (!["pending", "accepted", "rejected"].includes(status)) {
        throw new ToolError("status must be pending, accepted or rejected, got: " + status);
      }
      const reply = await hfRequest(
        credential.token, "GET",
        hfRepoPath(type, repo) + "/user-access-request/" + status, undefined, options
      );
      return {
        repo,
        status,
        requests: hfList(reply).slice(0, 100).map((request) => ({
          requestId: str(request.requestId) ?? str(request._id) ?? null,
          user: str(request.user) ?? str(request.username) ?? null,
          timestamp: str(request.timestamp) ?? null
        }))
      };
    }
  );
  hfTool(
    "hf_handle_access_request",
    "Accept, cancel or reject a gated access request, or grant a user access. Reject/cancel need confirm: true. Needs write/admin.",
    {
      ...repoProps,
      action: { type: "string", description: "accept, cancel, reject or grant." },
      user: { type: "string", description: "Username the request belongs to." },
      reason: { type: "string", description: "Reason shown to the user (optional, max 200 chars)." },
      ...confirmProp
    },
    ["repo", "action", "user"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      if (type === "space") throw new ToolError("gated access requests apply to model/dataset repos");
      const action = textArg(args, "action", 16);
      if (!["accept", "cancel", "reject", "grant"].includes(action)) {
        throw new ToolError("action must be accept, cancel, reject or grant, got: " + action);
      }
      const user = hfName(args, "user");
      if (action === "reject" || action === "cancel") {
        hfRequireConfirm(args, action + " " + user + "'s access to " + repo);
      }
      const reason = optionalTextArg(args, "reason", 200);
      if (action === "grant") {
        await hfRequest(
          credential.token, "POST",
          hfRepoPath(type, repo) + "/user-access-request/grant",
          { user }, options
        );
      } else {
        const status = action === "accept" ? "accepted" : action === "reject" ? "rejected" : "reset";
        await hfRequest(
          credential.token, "POST",
          hfRepoPath(type, repo) + "/user-access-request/handle",
          {
            user,
            status,
            ...(reason && action === "reject" ? { rejectionReason: reason } : {}),
            ...(reason && action === "cancel" ? { resetReason: reason } : {})
          },
          options
        );
      }
      return { repo, user, action, done: true };
    }
  );
  hfTool(
    "hf_like_repo",
    "Like or unlike a repo.",
    { ...repoProps, like: { type: "boolean", description: "true = like (default), false = unlike." } },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const like = args.like !== false;
      await hfRequest(
        credential.token, like ? "POST" : "DELETE",
        hfRepoPath(type, repo) + "/like", like ? {} : undefined, options
      );
      return { repo, repoType: type, liked: like };
    }
  );
  hfTool(
    "hf_follow",
    "Follow or unfollow a user or organization.",
    {
      name: { type: "string", description: "Username or org name." },
      kind: { type: "string", description: "user (default) or org." },
      follow: { type: "boolean", description: "true = follow (default), false = unfollow." }
    },
    ["name"],
    async (args, credential, options) => {
      const name = hfName(args, "name");
      const kind = optionalTextArg(args, "kind", 8) ?? "user";
      if (kind !== "user" && kind !== "org") throw new ToolError("kind must be user or org");
      const follow = args.follow !== false;
      const base = kind === "org" ? HF_API + "/organizations/" : HF_API + "/users/";
      await hfRequest(
        credential.token, follow ? "POST" : "DELETE",
        base + encodeURIComponent(name) + "/follow", follow ? {} : undefined, options
      );
      return { name, kind, following: follow };
    }
  );
  const hfSpaceRepo = (args: Record<string, unknown>): string => hfId(args, "repo");
  hfTool(
    "hf_space_runtime",
    "Get a Space's runtime stage and hardware.",
    { repo: repoProps.repo },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      const reply = await hfRequest(
        credential.token, "GET",
        HF_API + "/spaces/" + hfEnc(repo) + "/runtime", undefined, options
      );
      const hardware = (reply.json.hardware ?? {}) as Record<string, unknown>;
      return {
        repo,
        stage: str(reply.json.stage) ?? null,
        hardware: str(hardware.current) ?? null,
        url: hfRepoUrl("space", repo)
      };
    }
  );
  hfTool(
    "hf_restart_space",
    "Restart a Space. Needs write/admin.",
    { repo: repoProps.repo },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      await hfRequest(credential.token, "POST", HF_API + "/spaces/" + hfEnc(repo) + "/restart", {}, options);
      return { repo, restarted: true };
    }
  );
  hfTool(
    "hf_pause_space",
    "Pause a Space (it stays down until restarted). Destructive: needs confirm: true. Needs write/admin.",
    { repo: repoProps.repo, ...confirmProp },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      hfRequireConfirm(args, "pause the Space " + repo);
      await hfRequest(credential.token, "POST", HF_API + "/spaces/" + hfEnc(repo) + "/pause", {}, options);
      return { repo, paused: true };
    }
  );
  const hfSpaceEnvTool = (name: string, kind: "variables" | "secrets"): void => {
    hfTool(
      name,
      kind === "variables"
        ? "List, set or delete Space variables (values are visible). Needs write/admin."
        : "List secret keys (never values), set or delete Space secrets. Changing/deleting a secret needs confirm: true. Needs write/admin.",
      {
        repo: repoProps.repo,
        action: { type: "string", description: "list (default), set or delete." },
        key: { type: "string", description: "Variable/secret key (for set/delete)." },
        value: { type: "string", description: "Value (for set; secrets are write-only)." },
        ...confirmProp
      },
      ["repo"],
      async (args, credential, options) => {
        const repo = hfSpaceRepo(args);
        const action = optionalTextArg(args, "action", 8) ?? "list";
        if (!["list", "set", "delete"].includes(action)) {
          throw new ToolError("action must be list, set or delete, got: " + action);
        }
        const url = HF_API + "/spaces/" + hfEnc(repo) + "/" + kind;
        if (action === "list") {
          const reply = await hfRequest(credential.token, "GET", url, undefined, options);
          const entries = Object.entries(reply.json).map(([key, value]) => {
            const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
            return kind === "variables"
              ? { key, value: str(record.value) ?? null }
              : { key, updatedAt: str(record.updatedAt) ?? null };
          });
          return { repo, [kind]: entries };
        }
        const key = textArg(args, "key", 128);
        if (!/^[A-Za-z][_A-Za-z0-9]*$/.test(key)) {
          throw new ToolError("key must be an env-style name like HF_TOKEN, got: " + key);
        }
        if (kind === "secrets") {
          hfRequireConfirm(args, action + " the secret " + key + " on " + repo);
        }
        if (action === "set") {
          const value = typeof args.value === "string" ? args.value : undefined;
          if (value === undefined || value.length > 8192) {
            throw new ToolError("value is required (max 8192 chars)");
          }
          await hfRequest(credential.token, "POST", url, { key, value }, options);
          return { repo, key, set: true };
        }
        await hfRequest(credential.token, "DELETE", url, { key }, options);
        return { repo, key, deleted: true };
      }
    );
  };
  hfSpaceEnvTool("hf_space_variables", "variables");
  hfSpaceEnvTool("hf_space_secrets", "secrets");
  hfTool(
    "hf_org_members",
    "List members of an organization (admin tokens see roles).",
    { org: { type: "string", description: "Organization name." } },
    ["org"],
    async (args, credential, options) => {
      const org = hfName(args, "org");
      const reply = await hfRequest(
        credential.token, "GET",
        HF_API + "/organizations/" + encodeURIComponent(org) + "/members", undefined, options
      );
      const items = Array.isArray(reply.json.members) ? reply.json.members : hfList(reply);
      return {
        org,
        members: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .slice(0, 200)
          .map((item) => ({
            user: str(item.user) ?? str(item.name) ?? null,
            role: str(item.roleInOrg) ?? str(item.role) ?? null
          }))
      };
    }
  );
  hfTool(
    "hf_org_member_role",
    "Change an org member's role (admin/write/contributor/read). Needs org admin; HF may require a paid org plan.",
    {
      org: { type: "string", description: "Organization name." },
      user: { type: "string", description: "Member username." },
      role: { type: "string", description: "admin, write, contributor or read." }
    },
    ["org", "user", "role"],
    async (args, credential, options) => {
      const org = hfName(args, "org");
      const user = hfName(args, "user");
      const role = textArg(args, "role", 16);
      if (!["admin", "write", "contributor", "read"].includes(role)) {
        throw new ToolError("role must be admin, write, contributor or read, got: " + role);
      }
      await hfRequest(
        credential.token, "PUT",
        HF_API + "/organizations/" + encodeURIComponent(org) +
          "/members/" + encodeURIComponent(user) + "/role",
        { role }, options
      );
      return { org, user, role };
    }
  );

}
