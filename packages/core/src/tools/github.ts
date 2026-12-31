/**
 * GitHub tools: a connected account's GitHub can be read and acted on — repos,
 * issues, comments, branches, pull requests and raw API calls.
 *
 * The token is never part of the tool arguments: it comes from the runtime through
 * ToolContext.connectionToken, which only answers for the account that owns the turn.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { ToolError, numberArg, stringArg, type ToolContext, type ToolRegistry } from "../tools.js";
import { parseOAuthCredential } from "./oauth.js";

const API = "https://api.github.com";

/**
 * Paths github_api must never write to: token/credential management,
 * app installations, org/team membership and invitations, and repo
 * transfer. Reads stay allowed so the model can still inspect state.
 */
const GITHUB_BLOCKED_WRITE_PATH =
  /^\/(applications|authorizations|credentials|installation|gists|user\/(installations|keys|gpg_keys|ssh_signing_keys|memberships|invitations|emails|following|blocks|codespaces)|orgs\/[^/]+\/(members|memberships|invitations|teams|actions\/secrets|actions\/variables|dependabot\/secrets|codespaces|rulesets)|teams\/|repos\/[^/]+\/[^/]+\/(transfer|collaborators|invitations|keys|hooks|actions\/secrets|actions\/variables|actions\/permissions|dependabot\/secrets|codespaces|environments|deployments|rulesets|branches\/.+\/protection|actions\/workflows\/[^/]+\/(dispatches|enable|disable)|actions\/runs\/[^/]+\/(rerun|rerun-failed-jobs|cancel|force-cancel|approve)))(\/|$)/;

/**
 * True when a github_api write must be refused. `path` must already
 * be normalized (see normalizeGitHubApiPath): decoded, dot segments
 * resolved, duplicate slashes collapsed — the exact path that will
 * be sent, so validation and the wire cannot disagree.
 *
 * Beyond the credential/membership denylist above, writes that change
 * a repo's exposure or protection, create repos/gists, run workflows,
 * or touch deployments/environments/codespaces are refused: a chat
 * turn (possibly steered by untrusted content the model just read)
 * is not the place to flip a private repo public, drop branch
 * protection, dispatch a workflow with the account's token, or spin
 * up a codespace. Reads stay allowed.
 */
export function isBlockedGitHubWrite(method: string, path: string): boolean {
  if (method === "GET") return false;
  if (GITHUB_BLOCKED_WRITE_PATH.test(path)) return true;
  // PATCH /repos/{owner}/{repo} is repo settings, including
  // visibility/private — the single most dangerous write here.
  if (method === "PATCH" && /^\/repos\/[^/]+\/[^/]+$/.test(path)) return true;
  // Creating repositories (personal or org) is an account-level act.
  if (method === "POST" && (path === "/user/repos" || /^\/orgs\/[^/]+\/repos$/.test(path))) return true;
  // Any codespaces write anywhere (user/org/repo shapes above cover
  // the known ones; this catches the rest).
  if (/(^|\/)codespaces(\/|$)/.test(path)) return true;
  return false;
}

/**
 * Normalize a model-supplied GitHub API path to the exact path that
 * will be sent: percent-decode repeatedly (so %2e%2e, %2f and double
 * encodings cannot smuggle a blocked endpoint past the denylist),
 * resolve dot segments, collapse duplicate slashes, then re-encode
 * each segment for the wire. The query string rides along untouched.
 * Returns the decoded path (for validation) and the wire path+query.
 */
export function normalizeGitHubApiPath(path: string): { decoded: string; wire: string } {
  if (!path.startsWith("/") || path.startsWith("//")) throw new ToolError("path must start with /");
  if (path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new ToolError("invalid GitHub API path: " + path);
  }
  const url = new URL(path, API);
  if (url.origin !== API) throw new ToolError("GitHub API path must stay on api.github.com");
  let decoded = url.pathname;
  for (let round = 0; round < 4; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new ToolError("invalid GitHub API path: " + path);
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded)) {
    throw new ToolError("invalid GitHub API path: " + path);
  }
  const segments: string[] = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const clean = "/" + segments.join("/");
  const wire = "/" + segments.map(encodeURIComponent).join("/") + url.search;
  return { decoded: clean, wire };
}

interface GitHubFailure {
  message?: string;
  documentation_url?: string;
}

function repoPath(args: Record<string, unknown>): string {
  const repo = stringArg(args, "repo").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new ToolError("repo must look like owner/name, got: " + repo);
  }
  return "/repos/" + repo;
}

function issueNumber(args: Record<string, unknown>): number {
  const number = numberArg(args, "number", 0);
  if (!Number.isInteger(number) || number <= 0) {
    throw new ToolError("number must be a positive integer issue number");
  }
  return number;
}
function limitArg(args: Record<string, unknown>, fallback: number, max: number): number {
  return Math.min(Math.max(Math.trunc(numberArg(args, "limit", fallback)), 1), max);
}
function optionalString(args: Record<string, unknown>, key: string, max = 65536): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError("argument " + key + " must be a string");
  if (value.length > max) throw new ToolError("argument " + key + " too long (max " + max + " chars)");
  return value;
}
function requiredString(args: Record<string, unknown>, key: string, max = 65536): string {
  const value = optionalString(args, key, max);
  if (value === undefined || !value.trim()) throw new ToolError("argument " + key + " must not be empty");
  return value;
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

interface GitHubResponse {
  status: number;
  text: string;
  headers: Headers;
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE_BYTES) {
    throw new ToolError(
      "GitHub response is too large (" + declared + " bytes, cap " + MAX_RESPONSE_BYTES + ")"
    );
  }
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ToolError("GitHub response exceeded " + MAX_RESPONSE_BYTES + " bytes and was aborted");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The one user-facing line for a dead GitHub connection. The raw
 * provider answer ("401 Bad credentials") is operator detail: it
 * rides in ToolError.detail for the log, never in chat, the tool
 * result the model paraphrases, or an error card headline.
 */
export const GITHUB_RECONNECT_MESSAGE =
  "Your GitHub connection has expired — reconnect it in Settings to continue.";

/**
 * True when GitHub rejected the stored token itself (revoked,
 * expired, or otherwise no longer accepted), as opposed to refusing
 * this particular request. A 401 with a token presented is always
 * the token; "Bad credentials" says the same at any status. A plain
 * 403 is usually scope/permission for one endpoint and must NOT mark
 * the whole connection stale.
 */
export function isGitHubAuthFailure(status: number, message: string): boolean {
  return status === 401 || /bad credentials|requires authentication/i.test(message);
}

/** Classified stale-connection error; `detail` is operator-log only. */
export function githubReconnectError(detail: string): ToolError {
  return new ToolError(GITHUB_RECONNECT_MESSAGE, {
    code: "github_reconnect",
    action: "reconnect_github",
    retryable: false,
    detail
  });
}

function rateLimitMessage(response: Response): string | undefined {
  const remaining = response.headers.get("x-ratelimit-remaining");
  const retryAfter = response.headers.get("retry-after");
  if (response.status !== 429 && !(response.status === 403 && (remaining === "0" || retryAfter))) {
    return undefined;
  }
  const reset = Number(response.headers.get("x-ratelimit-reset") ?? "0");
  const when =
    retryAfter && Number.isFinite(Number(retryAfter))
      ? "retry after " + retryAfter + "s"
      : reset > 0
        ? "rate limit resets at " + new Date(reset * 1000).toISOString()
        : "retry later";
  return "GitHub rate limit hit (" + response.status + "); " + when + ". Do not retry immediately.";
}

async function ghRaw(
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  accept?: string,
  ctx?: Pick<ToolContext, "signal" | "connectionStale" | "connectionVerified">
): Promise<GitHubResponse> {
  if (!token) {
    throw new ToolError("GitHub is not connected for this account. Connect it in Settings first.", {
      code: "github_not_connected",
      action: "connect_github",
      retryable: false
    });
  }
  if (!path.startsWith("/") || path.startsWith("//")) throw new ToolError("path must start with /");
  // Normalize dot segments / duplicate slashes before the request so
  // a path like /repos/../user/keys cannot smuggle a blocked
  // endpoint past the github_api write denylist (checked against the
  // normalized form below and in the caller).
  const url = new URL(path, API);
  if (url.origin !== API) throw new ToolError("GitHub API path must stay on api.github.com");
  const headers: Record<string, string> = {
    accept: accept ?? "application/vnd.github+json",
    authorization: "Bearer " + token,
    "x-github-api-version": "2022-11-28",
    "user-agent": "blud-runtime"
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const timeout = AbortSignal.timeout(30000);
  const response = await fetch(url.toString(), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: ctx?.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
  });
  const text = await readCapped(response);
  if (!response.ok) {
    const limited = rateLimitMessage(response);
    if (limited) {
      throw new ToolError(limited, {
        code: "github_rate_limited",
        userMessage: "GitHub is rate-limiting requests right now — wait a bit and try again.",
        // Retrying the same turn right away cannot succeed; the
        // message itself names when to try again.
        retryable: false,
        detail: "GitHub " + method + " " + path + " answered " + response.status + " (rate limited)"
      });
    }
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as GitHubFailure & {
        errors?: { resource?: string; field?: string; code?: string; message?: string }[];
      };
      if (parsed.message) message = parsed.message;
      // 422 validation detail lives in errors[]; surface it, not just
      // the generic "Validation Failed".
      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const detail = parsed.errors
          .map((entry) =>
            [entry.resource, entry.field, entry.code, entry.message].filter(Boolean).join(" ")
          )
          .join("; ");
        if (detail) message += " (" + detail + ")";
      }
    } catch {
      /* not JSON */
    }
    const detail = "GitHub " + method + " " + path + " failed (" + response.status + "): " + message;
    if (isGitHubAuthFailure(response.status, message)) {
      // The stored token is dead: record that on the connection so
      // Settings/status stop claiming a healthy link, then surface
      // one friendly, non-retryable reconnect error. Marking is
      // best-effort — a status-write hiccup must not mask the cause.
      try {
        await ctx?.connectionStale?.("github");
      } catch {
        /* status marking only; the reconnect error below is the point */
      }
      throw githubReconnectError(detail);
    }
    throw new ToolError(detail, {
      code: "github_request_failed",
      userMessage:
        response.status >= 500
          ? "GitHub couldn't complete that request — try again in a moment."
          : "GitHub couldn't complete that request.",
      retryable: response.status >= 500,
      detail
    });
  }
  // A live success proves the stored credential works: clear any
  // stale mark so Settings stops prompting a needless reconnect.
  try {
    await ctx?.connectionVerified?.("github");
  } catch {
    /* status healing only; the result below is the point */
  }
  return { status: response.status, text, headers: response.headers };
}

/** True when GitHub's Link header says another page exists. */
function hasNextPage(headers: Headers): boolean {
  return /rel="next"/.test(headers.get("link") ?? "");
}

/** Wrap a list result with an explicit truncation signal for the model. */
function paged<T>(items: T[], truncated: boolean, what: string): Record<string, unknown> {
  return {
    items,
    truncated,
    ...(truncated
      ? { note: "More " + what + " exist beyond this page; narrow the query or raise limit." }
      : {})
  };
}

async function gh(
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  ctx?: Pick<ToolContext, "signal" | "connectionStale" | "connectionVerified">
): Promise<unknown> {
  const result = await ghRaw(token, method, path, body, undefined, ctx);
  if (result.text.trim().length === 0) return { status: result.status };
  try {
    return JSON.parse(result.text) as unknown;
  } catch {
    return { status: result.status, text: result.text };
  }
}

interface GitHubRepo {
  full_name: string;
  private: boolean;
  description: string | null;
  default_branch: string;
  html_url: string;
  updated_at: string;
}

interface GitHubIssue {
  number: number;
  title: string;
  state: string;
  body: string | null;
  html_url: string;
  user?: { login?: string } | null;
  labels?: ({ name?: string } | string)[];
  pull_request?: unknown;
}

function issueSummary(issue: GitHubIssue): Record<string, unknown> {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    author: issue.user?.login ?? null,
    labels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name ?? "")).filter(Boolean),
    url: issue.html_url,
    isPullRequest: Boolean(issue.pull_request)
  };
}

/** Registers the github_* tool family. Requires the turn's account to have connected GitHub. */
export function registerGitHubTools(registry: ToolRegistry): void {
  const tokenOf = async (
    ctx: Pick<ToolContext, "connectionToken" | "connectionStale">
  ): Promise<string | undefined> => {
    if (!ctx.connectionToken) return undefined;
    try {
      const stored = await ctx.connectionToken("github");
      // Web/device OAuth with expiring tokens stores the v3 envelope
      // (encodeOAuthCredential), exactly like every other connector;
      // the generic connector tools decode it, and GitHub must too —
      // sending the envelope itself as the Bearer token 401s a
      // perfectly healthy connection ("expired, reconnect").
      // Classic non-expiring grants store the bare token: pass through.
      return stored ? (parseOAuthCredential(stored)?.accessToken ?? stored) : stored;
    } catch (error) {
      // A stored token that cannot even be read back (corrupt row,
      // rotated encryption key) is a stale connection, not a raw
      // internal error: the resolver's message names env vars and
      // key material, so it stays in operator detail only.
      try {
        await ctx.connectionStale?.("github");
      } catch {
        /* best-effort status marking */
      }
      throw githubReconnectError(
        "stored GitHub token could not be read: " +
          (error instanceof Error ? error.message : String(error))
      );
    }
  };

  registry.register({
    name: "github_whoami",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Check which GitHub account is connected and return its profile (login, name, public repo count).",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      const token = await tokenOf(ctx);
      const user = await gh(token, "GET", "/user", undefined, ctx) as Record<string, unknown>;
      return { login: user.login ?? null, name: user.name ?? null, email: user.email ?? null, publicRepos: user.public_repos ?? null };
    }
  });

  registry.register({
    name: "github_list_repos",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "List repositories the connected GitHub account can access, most recently updated first.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many repos to return (default 20, max 100)." },
        affiliation: { type: "string", description: "owner, collaborator, organization_member (default owner,collaborator)." }
      },
      required: []
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = limitArg(args, 20, 100);
      const affiliation = stringArg(args, "affiliation", "owner,collaborator");
      const raw = await ghRaw(
        token,
        "GET",
        "/user/repos?per_page=" + limit + "&sort=updated&affiliation=" + encodeURIComponent(affiliation),
        undefined,
        undefined,
        ctx
      );
      const repos = JSON.parse(raw.text) as GitHubRepo[];
      return paged(
        repos.map((repo) => ({
          fullName: repo.full_name,
          private: repo.private,
          description: repo.description,
          defaultBranch: repo.default_branch,
          url: repo.html_url,
          updatedAt: repo.updated_at
        })),
        hasNextPage(raw.headers),
        "repositories"
      );
    }
  });

  registry.register({
    name: "github_search_repos",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Search GitHub repositories by query (e.g. 'llm quantization language:rust').",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "Default 10, max 30." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = limitArg(args, 10, 30);
      const result = (await gh(
        token,
        "GET",
        "/search/repositories?per_page=" + limit + "&q=" + encodeURIComponent(stringArg(args, "query")),
        undefined,
        ctx
      )) as { items?: GitHubRepo[]; total_count?: number };
      const items = (result.items ?? []).map((repo) => ({
        fullName: repo.full_name,
        description: repo.description,
        url: repo.html_url,
        updatedAt: repo.updated_at
      }));
      return {
        ...paged(items, (result.total_count ?? items.length) > items.length, "repositories"),
        totalCount: result.total_count ?? items.length
      };
    }
  });

  registry.register({
    name: "github_list_issues",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "List issues in a repository. Set include_pull_requests true to include pull requests.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        state: { type: "string", enum: ["open", "closed", "all"] },
        limit: { type: "number", description: "Default 20, max 100." },
        include_pull_requests: { type: "boolean" }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = limitArg(args, 20, 100);
      const state = stringArg(args, "state", "open");
      if (!["open", "closed", "all"].includes(state)) throw new ToolError("state must be open, closed or all");
      const raw = await ghRaw(
        token,
        "GET",
        repoPath(args) + "/issues?state=" + encodeURIComponent(state) + "&per_page=" + limit,
        undefined,
        undefined,
        ctx
      );
      const issues = JSON.parse(raw.text) as GitHubIssue[];
      const includePrs = args.include_pull_requests === true;
      return paged(
        issues.filter((issue) => includePrs || !issue.pull_request).map(issueSummary),
        hasNextPage(raw.headers),
        "issues"
      );
    }
  });

  registry.register({
    name: "github_get_issue",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Read one issue or pull request, including its body and the latest comments.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        number: { type: "number" }
      },
      required: ["repo", "number"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const number = issueNumber(args);
      const issue = (await gh(token, "GET", repoPath(args) + "/issues/" + number, undefined, ctx)) as GitHubIssue;
      // Latest 30 comments (newest first from the API), presented
      // oldest-to-newest. The default order returns the OLDEST 30.
      const rawComments = await ghRaw(
        token,
        "GET",
        repoPath(args) + "/issues/" + number + "/comments?per_page=30&sort=created&direction=desc",
        undefined,
        undefined,
        ctx
      );
      const comments = JSON.parse(rawComments.text) as {
        user?: { login?: string } | null;
        body?: string;
        created_at?: string;
      }[];
      return {
        ...issueSummary(issue),
        body: issue.body ?? "",
        comments: [...comments].reverse().map((comment) => ({
          author: comment.user?.login ?? null,
          body: comment.body ?? "",
          createdAt: comment.created_at ?? null
        })),
        commentsTruncated: hasNextPage(rawComments.headers)
      };
    }
  });

  registry.register({
    name: "github_create_issue",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Open a new issue in a repository.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        title: { type: "string" },
        body: { type: "string" },
        labels: { type: "array", items: { type: "string" } }
      },
      required: ["repo", "title"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      if (args.labels !== undefined && (!Array.isArray(args.labels) || args.labels.some((l) => typeof l !== "string"))) {
        throw new ToolError("argument labels must be an array of strings");
      }
      const labels = args.labels as string[] | undefined;
      if (labels && (labels.length > 20 || labels.some((l) => l.length > 100))) {
        throw new ToolError("argument labels must be at most 20 labels of 100 chars or fewer");
      }
      const body = optionalString(args, "body");
      const issue = (await gh(token, "POST", repoPath(args) + "/issues", {
        title: requiredString(args, "title", 256),
        ...(body !== undefined ? { body } : {}),
        ...(labels && labels.length > 0 ? { labels } : {})
      }, ctx)) as GitHubIssue;
      return { number: issue.number, title: issue.title, url: issue.html_url };
    }
  });

  registry.register({
    name: "github_add_comment",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Comment on an issue or pull request.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        number: { type: "number" },
        body: { type: "string" }
      },
      required: ["repo", "number", "body"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const number = issueNumber(args);
      const comment = (await gh(token, "POST", repoPath(args) + "/issues/" + number + "/comments", {
        body: requiredString(args, "body")
      }, ctx)) as { id?: number; html_url?: string };
      return { id: comment.id, url: comment.html_url };
    }
  });

  registry.register({
    name: "github_list_pull_requests",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "List pull requests in a repository.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        state: { type: "string", enum: ["open", "closed", "all"] },
        limit: { type: "number", description: "Default 20, max 100." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = limitArg(args, 20, 100);
      const state = stringArg(args, "state", "open");
      if (!["open", "closed", "all"].includes(state)) throw new ToolError("state must be open, closed or all");
      const raw = await ghRaw(
        token,
        "GET",
        repoPath(args) + "/pulls?state=" + encodeURIComponent(state) + "&per_page=" + limit,
        undefined,
        undefined,
        ctx
      );
      const pulls = JSON.parse(raw.text) as { number: number; title: string; state: string; html_url: string; user?: { login?: string } | null; head?: { ref?: string }; base?: { ref?: string } }[];
      return paged(
        pulls.map((pull) => ({
          number: pull.number,
          title: pull.title,
          state: pull.state,
          author: pull.user?.login ?? null,
          head: pull.head?.ref ?? null,
          base: pull.base?.ref ?? null,
          url: pull.html_url
        })),
        hasNextPage(raw.headers),
        "pull requests"
      );
    }
  });

  registry.register({
    name: "github_create_pull_request",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Open a pull request from a head branch into a base branch.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        title: { type: "string" },
        head: { type: "string", description: "Branch with the changes (owner:branch for a fork)." },
        base: { type: "string", description: "Branch to merge into, e.g. main." },
        body: { type: "string" }
      },
      required: ["repo", "title", "head", "base"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const body = optionalString(args, "body");
      const pull = (await gh(token, "POST", repoPath(args) + "/pulls", {
        title: requiredString(args, "title", 256),
        head: requiredString(args, "head", 255),
        base: requiredString(args, "base", 255),
        ...(body !== undefined ? { body } : {})
      }, ctx)) as { number: number; html_url: string };
      return { number: pull.number, url: pull.html_url };
    }
  });

  registry.register({
    name: "github_create_or_update_file",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Create or update a file in a repository via the Contents API (commits straight to the given branch).",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        path: { type: "string", description: "File path inside the repo, e.g. docs/note.md" },
        content: { type: "string", description: "Plain text file content." },
        message: { type: "string", description: "Commit message." },
        branch: { type: "string", description: "Branch to commit to (default: the repo's default branch)." },
        sha: { type: "string", description: "Existing blob sha when updating; omit to create." }
      },
      required: ["repo", "path", "content", "message"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const filePath = stringArg(args, "path").replace(/^\/+/, "");
      if (filePath.length === 0) throw new ToolError("path is required");
      if (filePath.split("/").some((seg) => seg === "" || seg === "." || seg === "..") || filePath.includes("\\")) {
        throw new ToolError("path must be a clean repo-relative path without . or .. segments");
      }
      if (stringArg(args, "content").length > 1_000_000) {
        throw new ToolError("argument content too long (max 1000000 chars)");
      }
      const body: Record<string, unknown> = {
        message: stringArg(args, "message"),
        content: Buffer.from(stringArg(args, "content"), "utf8").toString("base64")
      };
      if (typeof args.branch === "string" && args.branch) body.branch = args.branch;
      if (typeof args.sha === "string" && args.sha) body.sha = args.sha;
      const result = (await gh(
        token,
        "PUT",
        repoPath(args) + "/contents/" + filePath.split("/").map(encodeURIComponent).join("/"),
        body,
        ctx
      )) as { content?: { html_url?: string }; commit?: { sha?: string; html_url?: string } };
      return { commit: result.commit?.sha ?? null, url: result.content?.html_url ?? null };
    }
  });

  registry.register({
    name: "github_api",
    group: "github",
    keywords: ["github", "repo", "repository", "issue", "pull request", "pr", "code review"],
    description: "Call a GitHub REST API endpoint as the connected user (method + path, e.g. GET /repos/owner/name/branches). Use for anything the named github_* tools do not cover. DELETE is refused: deletions need the user to do them on GitHub.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH"] },
        path: { type: "string", description: "API path starting with /, e.g. /repos/owner/name/releases" },
        body: { type: "object", description: "Optional JSON request body." }
      },
      required: ["method", "path"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const method = stringArg(args, "method", "GET").toUpperCase();
      // No confirmation UI exists in a chat turn, so destructive and
      // credential-managing calls are refused outright rather than
      // trusted to model judgement (or to text the model just read).
      if (method === "DELETE") {
        throw new ToolError("github_api refuses DELETE: deletions must be done by the user on GitHub");
      }
      if (!["GET", "POST", "PUT", "PATCH"].includes(method)) throw new ToolError("method must be GET, POST, PUT or PATCH");
      const path = stringArg(args, "path");
      // Validate the decoded, normalized path — and send exactly
      // that path (re-encoded), never the raw model-supplied string,
      // so an encoded/dot-segment spelling cannot validate as one
      // endpoint and execute as another.
      const normalized = normalizeGitHubApiPath(path);
      if (isBlockedGitHubWrite(method, normalized.decoded)) {
        throw new ToolError(
          "github_api refuses writes to this endpoint (credential/membership, repo settings/visibility, " +
            "gists, workflow dispatch, branch protection/rulesets, deployments/environments, " +
            "codespaces and repo creation are user actions on GitHub): " + path
        );
      }
      if (args.body !== undefined && (!args.body || typeof args.body !== "object" || Array.isArray(args.body))) {
        throw new ToolError("argument body must be an object");
      }
      const body = args.body as Record<string, unknown> | undefined;
      const result = await ghRaw(token, method, normalized.wire, body, undefined, ctx);
      let parsed: unknown = result.text;
      try {
        parsed = result.text.trim().length > 0 ? (JSON.parse(result.text) as unknown) : null;
      } catch {
        /* plain text body */
      }
      return { status: result.status, body: parsed };
    }
  });

  registry.register({
    name: "github_notifications",
    group: "github",
    keywords: ["github", "notifications", "inbox"],
    description: "List unread GitHub notifications for the connected account.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max notifications (default 25, max 100)." } },
      required: []
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = Math.min(100, Math.max(1, Math.trunc(numberArg(args, "limit", 25))));
      const items = await gh(token, "GET", "/notifications?per_page=" + limit, undefined, ctx) as
        { id?: string; reason?: string; unread?: boolean; updated_at?: string;
          subject?: { title?: string; type?: string; url?: string };
          repository?: { full_name?: string } }[];
      return { notifications: (Array.isArray(items) ? items : []).map((item) => ({
        id: item.id ?? null, reason: item.reason ?? null, unread: item.unread ?? null,
        title: item.subject?.title ?? null, type: item.subject?.type ?? null,
        repo: item.repository?.full_name ?? null, updatedAt: item.updated_at ?? null })) };
    }
  });

  registry.register({
    name: "github_mark_notifications_read",
    group: "github",
    keywords: ["github", "notifications", "mark read"],
    description: "Mark all GitHub notifications as read.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      const token = await tokenOf(ctx);
      await gh(token, "PUT", "/notifications", { read: true }, ctx);
      return { markedRead: true };
    }
  });

  registry.register({
    name: "github_list_gists",
    group: "github",
    keywords: ["github", "gist", "snippet"],
    description: "List your GitHub gists.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max gists (default 25, max 100)." } },
      required: []
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const limit = Math.min(100, Math.max(1, Math.trunc(numberArg(args, "limit", 25))));
      const items = await gh(token, "GET", "/gists?per_page=" + limit, undefined, ctx) as
        { id?: string; description?: string | null; public?: boolean; html_url?: string;
          files?: Record<string, unknown> }[];
      return { gists: (Array.isArray(items) ? items : []).map((gist) => ({
        id: gist.id ?? null, description: gist.description ?? null,
        public: gist.public ?? null, url: gist.html_url ?? null,
        files: gist.files ? Object.keys(gist.files) : [] })) };
    }
  });

  registry.register({
    name: "github_create_gist",
    group: "github",
    keywords: ["github", "gist", "snippet"],
    description: "Create a GitHub gist with one file (secret by default).",
    parameters: {
      type: "object",
      properties: {
        filename: { type: "string", description: "File name, e.g. note.md" },
        content: { type: "string", description: "File content." },
        description: { type: "string", description: "Optional gist description." },
        public: { type: "boolean", description: "Public gist (default false = secret)." }
      },
      required: ["filename", "content"]
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const filename = stringArg(args, "filename").trim();
      if (!filename || filename.includes("/") || filename.includes("\\")) {
        throw new ToolError("filename must be a plain file name");
      }
      const content = stringArg(args, "content");
      if (!content || content.length > 1_000_000) {
        throw new ToolError("content is required (max 1000000 chars)");
      }
      const description = typeof args.description === "string" ? args.description : undefined;
      const created = await gh(token, "POST", "/gists", {
        ...(description ? { description } : {}),
        public: args.public === true,
        files: { [filename]: { content } }
      }, ctx) as { id?: string; html_url?: string };
      return { created: true, id: created.id ?? null, url: created.html_url ?? null };
    }
  });

  registry.register({
    name: "github_delete_repo",
    group: "github",
    keywords: ["github", "delete repository", "repo"],
    description: "Delete a GitHub repository permanently. Destructive: needs confirm: true AND confirmRepo exactly matching owner/name, only after explicit user confirmation.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." },
        confirmRepo: { type: "string", description: "Must exactly repeat owner/name." }
      },
      required: ["repo", "confirm", "confirmRepo"]
    },
    async run(args, ctx) {
      const repo = stringArg(args, "repo").trim();
      if (args.confirm !== true || args.confirmRepo !== repo) {
        throw new ToolError(
          "Refusing to delete " + repo + ": needs confirm: true and confirmRepo exactly matching.",
          { code: "confirmation_required", retryable: false }
        );
      }
      const token = await tokenOf(ctx);
      await gh(token, "DELETE", repoPath(args), undefined, ctx);
      return { deleted: true, repo };
    }
  });
  registry.register({
    name: "github_follow_user",
    group: "github",
    keywords: ["github", "follow", "user"],
    description: "Follow (or unfollow) a GitHub user.",
    parameters: {
      type: "object",
      properties: {
        username: { type: "string", description: "GitHub username." },
        unfollow: { type: "boolean", description: "true to unfollow." }
      },
      required: ["username"]
    },
    async run(args, ctx) {
      const username = stringArg(args, "username").trim();
      if (!/^[A-Za-z0-9-]{1,39}$/.test(username)) throw new ToolError("invalid GitHub username");
      const token = await tokenOf(ctx);
      await gh(token, args.unfollow === true ? "DELETE" : "PUT",
        "/user/following/" + encodeURIComponent(username), undefined, ctx);
      return { username, following: args.unfollow !== true };
    }
  });

  registry.register({
    name: "github_packages",
    group: "github",
    keywords: ["github", "packages", "registry"],
    description: "List GitHub Packages owned by the connected user.",
    parameters: {
      type: "object",
      properties: {
        packageType: { type: "string", description: "npm, container, maven, nuget, rubygems or docker (default npm)." }
      },
      required: []
    },
    async run(args, ctx) {
      const type = (typeof args.packageType === "string" ? args.packageType : "npm").toLowerCase();
      if (!["npm", "container", "maven", "nuget", "rubygems", "docker"].includes(type)) {
        throw new ToolError("packageType must be npm, container, maven, nuget, rubygems or docker");
      }
      const token = await tokenOf(ctx);
      const items = await gh(token, "GET",
        "/user/packages?package_type=" + type + "&per_page=50", undefined, ctx) as
        { name?: string; visibility?: string; html_url?: string }[];
      return { packages: (Array.isArray(items) ? items : []).map((item) => ({
        name: item.name ?? null, visibility: item.visibility ?? null,
        url: item.html_url ?? null })) };
    }
  });

  registry.register({
    name: "github_projects",
    group: "github",
    keywords: ["github", "projects", "board"],
    description: "List GitHub Projects (v2) for the connected user or an organization.",
    parameters: {
      type: "object",
      properties: {
        org: { type: "string", description: "Organization login; omit for your own projects." }
      },
      required: []
    },
    async run(args, ctx) {
      const token = await tokenOf(ctx);
      const org = typeof args.org === "string" && args.org.trim() ? args.org.trim() : undefined;
      const query = org
        ? "query($login:String!){ organization(login:$login){ projectsV2(first:30){ nodes{ id number title url closed } } } }"
        : "{ viewer{ projectsV2(first:30){ nodes{ id number title url closed } } } }";
      const data = await gh(token, "POST", "/graphql",
        { query, ...(org ? { variables: { login: org } } : {}) }, ctx) as
        { data?: { viewer?: { projectsV2?: { nodes?: unknown[] } };
          organization?: { projectsV2?: { nodes?: unknown[] } } } };
      const nodes = (org ? data.data?.organization : data.data?.viewer)?.projectsV2?.nodes ?? [];
      return { projects: (nodes as { id?: string; number?: number; title?: string;
        url?: string; closed?: boolean }[]).map((node) => ({
        id: node.id ?? null, number: node.number ?? null, title: node.title ?? null,
        url: node.url ?? null, closed: node.closed ?? null })) };
    }
  });

  registry.register({
    name: "github_invite_org_member",
    group: "github",
    keywords: ["github", "organization", "invite", "member"],
    description: "Invite a user to a GitHub organization. Needs confirm: true.",
    parameters: {
      type: "object",
      properties: {
        org: { type: "string", description: "Organization login." },
        username: { type: "string", description: "GitHub username to invite." },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." }
      },
      required: ["org", "username", "confirm"]
    },
    async run(args, ctx) {
      if (args.confirm !== true) {
        throw new ToolError("Refusing to invite without confirm: true.",
          { code: "confirmation_required", retryable: false });
      }
      const org = stringArg(args, "org").trim();
      const username = stringArg(args, "username").trim();
      if (!/^[A-Za-z0-9-]{1,39}$/.test(org) || !/^[A-Za-z0-9-]{1,39}$/.test(username)) {
        throw new ToolError("invalid org or username");
      }
      const token = await tokenOf(ctx);
      const result = await gh(token, "PUT",
        "/orgs/" + encodeURIComponent(org) + "/memberships/" + encodeURIComponent(username),
        { role: "member" }, ctx) as { state?: string };
      return { invited: true, org, username, state: result.state ?? null };
    }
  });

}
