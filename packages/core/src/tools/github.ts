/**
 * GitHub tools: a connected account's GitHub can be read and acted on — repos,
 * issues, comments, branches, pull requests and raw API calls.
 *
 * The token is never part of the tool arguments: it comes from the runtime through
 * ToolContext.connectionToken, which only answers for the account that owns the turn.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { ToolError, numberArg, stringArg, type ToolRegistry } from "../tools.js";

const API = "https://api.github.com";

/**
 * Paths github_api must never write to: token/credential management,
 * app installations, org/team membership and invitations, and repo
 * transfer. Reads stay allowed so the model can still inspect state.
 */
const GITHUB_BLOCKED_WRITE_PATH =
  /^\/(applications|authorizations|credentials|installation|user\/installations|user\/keys|user\/gpg_keys|user\/ssh_signing_keys|user\/memberships|user\/invitations|orgs\/[^/]+\/(members|memberships|invitations|teams)|teams\/|repos\/[^/]+\/[^/]+\/(transfer|collaborators|invitations|keys|hooks))(\/|$|\?)/;

interface GitHubFailure {
  message?: string;
  documentation_url?: string;
}

function repoPath(args: Record<string, unknown>): string {
  const repo = stringArg(args, "repo").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new ToolError("repo must look like owner/name, got: " + repo);
  }
  return "/repos/" + repo;
}

async function ghRaw(
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  accept?: string
): Promise<{ status: number; text: string }> {
  if (!token) {
    throw new ToolError("GitHub is not connected for this account. Connect it in Settings -> Connections first.");
  }
  if (!path.startsWith("/")) throw new ToolError("path must start with /");
  const headers: Record<string, string> = {
    accept: accept ?? "application/vnd.github+json",
    authorization: "Bearer " + token,
    "x-github-api-version": "2022-11-28",
    "user-agent": "blud-runtime"
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(API + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000)
  });
  const text = await response.text();
  if (!response.ok) {
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as GitHubFailure;
      if (parsed.message) message = parsed.message;
    } catch {
      /* not JSON */
    }
    throw new ToolError("GitHub " + method + " " + path + " failed (" + response.status + "): " + message);
  }
  return { status: response.status, text };
}

async function gh(token: string | undefined, method: string, path: string, body?: unknown): Promise<unknown> {
  const result = await ghRaw(token, method, path, body);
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
  const tokenOf = (ctx: { connectionToken?: (provider: string) => Promise<string | undefined> }) =>
    ctx.connectionToken ? ctx.connectionToken("github") : Promise.resolve(undefined);

  registry.register({
    name: "github_whoami",
    description: "Check which GitHub account is connected and return its profile (login, name, public repo count).",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      const token = await tokenOf(ctx);
      const user = await gh(token, "GET", "/user") as Record<string, unknown>;
      return { login: user.login, name: user.name ?? null, email: user.email ?? null, publicRepos: user.public_repos ?? null };
    }
  });

  registry.register({
    name: "github_list_repos",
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
      const limit = Math.min(Math.max(numberArg(args, "limit", 20), 1), 100);
      const affiliation = stringArg(args, "affiliation", "owner,collaborator");
      const repos = (await gh(
        token,
        "GET",
        "/user/repos?per_page=" + limit + "&sort=updated&affiliation=" + encodeURIComponent(affiliation)
      )) as GitHubRepo[];
      return repos.map((repo) => ({
        fullName: repo.full_name,
        private: repo.private,
        description: repo.description,
        defaultBranch: repo.default_branch,
        url: repo.html_url,
        updatedAt: repo.updated_at
      }));
    }
  });

  registry.register({
    name: "github_search_repos",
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
      const limit = Math.min(Math.max(numberArg(args, "limit", 10), 1), 30);
      const result = (await gh(
        token,
        "GET",
        "/search/repositories?per_page=" + limit + "&q=" + encodeURIComponent(stringArg(args, "query"))
      )) as { items?: GitHubRepo[] };
      return (result.items ?? []).map((repo) => ({
        fullName: repo.full_name,
        description: repo.description,
        url: repo.html_url,
        updatedAt: repo.updated_at
      }));
    }
  });

  registry.register({
    name: "github_list_issues",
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
      const limit = Math.min(Math.max(numberArg(args, "limit", 20), 1), 100);
      const state = stringArg(args, "state", "open");
      const issues = (await gh(
        token,
        "GET",
        repoPath(args) + "/issues?state=" + encodeURIComponent(state) + "&per_page=" + limit
      )) as GitHubIssue[];
      const includePrs = args.include_pull_requests === true;
      return issues
        .filter((issue) => includePrs || !issue.pull_request)
        .map(issueSummary);
    }
  });

  registry.register({
    name: "github_get_issue",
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
      const number = numberArg(args, "number", 0);
      if (number <= 0) throw new ToolError("number must be a positive issue number");
      const issue = (await gh(token, "GET", repoPath(args) + "/issues/" + number)) as GitHubIssue;
      const comments = (await gh(
        token,
        "GET",
        repoPath(args) + "/issues/" + number + "/comments?per_page=30"
      )) as { user?: { login?: string } | null; body?: string; created_at?: string }[];
      return {
        ...issueSummary(issue),
        body: issue.body ?? "",
        comments: comments.map((comment) => ({
          author: comment.user?.login ?? null,
          body: comment.body ?? "",
          createdAt: comment.created_at ?? null
        }))
      };
    }
  });

  registry.register({
    name: "github_create_issue",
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
      const labels = Array.isArray(args.labels) ? args.labels.filter((label): label is string => typeof label === "string") : undefined;
      const issue = (await gh(token, "POST", repoPath(args) + "/issues", {
        title: stringArg(args, "title"),
        ...(typeof args.body === "string" ? { body: args.body } : {}),
        ...(labels && labels.length > 0 ? { labels } : {})
      })) as GitHubIssue;
      return { number: issue.number, title: issue.title, url: issue.html_url };
    }
  });

  registry.register({
    name: "github_add_comment",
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
      const number = numberArg(args, "number", 0);
      if (number <= 0) throw new ToolError("number must be a positive issue number");
      const comment = (await gh(token, "POST", repoPath(args) + "/issues/" + number + "/comments", {
        body: stringArg(args, "body")
      })) as { id?: number; html_url?: string };
      return { id: comment.id, url: comment.html_url };
    }
  });

  registry.register({
    name: "github_list_pull_requests",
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
      const limit = Math.min(Math.max(numberArg(args, "limit", 20), 1), 100);
      const state = stringArg(args, "state", "open");
      const pulls = (await gh(
        token,
        "GET",
        repoPath(args) + "/pulls?state=" + encodeURIComponent(state) + "&per_page=" + limit
      )) as { number: number; title: string; state: string; html_url: string; user?: { login?: string } | null; head?: { ref?: string }; base?: { ref?: string } }[];
      return pulls.map((pull) => ({
        number: pull.number,
        title: pull.title,
        state: pull.state,
        author: pull.user?.login ?? null,
        head: pull.head?.ref ?? null,
        base: pull.base?.ref ?? null,
        url: pull.html_url
      }));
    }
  });

  registry.register({
    name: "github_create_pull_request",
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
      const pull = (await gh(token, "POST", repoPath(args) + "/pulls", {
        title: stringArg(args, "title"),
        head: stringArg(args, "head"),
        base: stringArg(args, "base"),
        ...(typeof args.body === "string" ? { body: args.body } : {})
      })) as { number: number; html_url: string };
      return { number: pull.number, url: pull.html_url };
    }
  });

  registry.register({
    name: "github_create_or_update_file",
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
        body
      )) as { content?: { html_url?: string }; commit?: { sha?: string; html_url?: string } };
      return { commit: result.commit?.sha ?? null, url: result.content?.html_url ?? null };
    }
  });

  registry.register({
    name: "github_api",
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
      if (method !== "GET" && GITHUB_BLOCKED_WRITE_PATH.test(path)) {
        throw new ToolError("github_api refuses writes to credential/membership endpoints: " + path);
      }
      const body = args.body && typeof args.body === "object" ? args.body : undefined;
      const result = await ghRaw(token, method, path, body);
      let parsed: unknown = result.text;
      try {
        parsed = result.text.trim().length > 0 ? (JSON.parse(result.text) as unknown) : null;
      } catch {
        /* plain text body */
      }
      return { status: result.status, body: parsed };
    }
  });
}
