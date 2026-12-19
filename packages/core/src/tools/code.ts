import { execCommand, type ExecResult } from "@blud/computer/exec.js";
import { operatorOnlyUnjailedRefusal } from "@blud/computer/jail.js";
import { PathGuardError, resolveWithinReal } from "@blud/computer/fs.js";
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { hasExecPrivilege, numberArg, stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Code tools (lazy "code" group): the agent as a full-stack developer.
 *
 * repo_map / code_search / symbol_search orient in an existing codebase,
 * file_edit makes precise, reviewable edits (exact find/replace, create,
 * or a unified diff — always returning the diff that was applied),
 * diagnostics / test_run verify, and git_* covers local version control.
 * There is deliberately NO git push tool: pushing needs credentials and
 * user confirmation, so it stays a console/UI action.
 *
 * Confinement: every path is resolved inside ctx.workspaceDir (already
 * scoped per account) with the symlink-aware guard from @blud/computer,
 * and every subprocess goes through the shared jailed execCommand
 * (bubblewrap, env scrubbed, network off unless the operator enabled
 * BLUD_EXEC_NETWORK; git runs with network forced off). Secret-looking
 * files (.env, *.pem, *.key, ...) are never read into results, edited,
 * or committed.
 */

export const CODE_GROUP = "code";
export const CODE_TOOL_NAMES = [
  "repo_map",
  "code_search",
  "symbol_search",
  "file_edit",
  "diagnostics",
  "test_run",
  "git_status",
  "git_diff",
  "git_commit",
  "git_log"
] as const;

const MAX_WALK_FILES = 20000;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_EDIT_BYTES = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv",
  ".next", ".nuxt", ".cache", "coverage", ".tmp", ".npm", ".pytest_cache", ".mypy_cache"
]);
const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz",
  ".tar", ".xz", ".bz2", ".7z", ".exe", ".dll", ".so", ".dylib", ".o", ".a",
  ".class", ".jar", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3",
  ".mp4", ".mov", ".wav", ".ogg", ".webm", ".bin", ".dat", ".db", ".sqlite",
  ".sqlite3", ".pyc", ".wasm", ".DS_Store"
]);
const LANGUAGES: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".jsx": "JavaScript",
  ".py": "Python", ".rb": "Ruby", ".go": "Go", ".rs": "Rust", ".java": "Java",
  ".kt": "Kotlin", ".swift": "Swift", ".c": "C", ".h": "C", ".cpp": "C++",
  ".cc": "C++", ".hpp": "C++", ".cs": "C#", ".php": "PHP", ".html": "HTML",
  ".css": "CSS", ".scss": "CSS", ".json": "JSON", ".md": "Markdown",
  ".yml": "YAML", ".yaml": "YAML", ".toml": "TOML", ".sh": "Shell",
  ".bash": "Shell", ".sql": "SQL", ".vue": "Vue", ".svelte": "Svelte"
};

const CODE_KEYWORDS = [
  "code", "coding", "program", "programming", "developer", "debug", "bug",
  "fix the", "refactor", "repository", "repo", "codebase", "source code",
  "function", "class", "compile", "typescript", "javascript", "python",
  "run tests", "test suite", "unit test", "git", "commit", "diff",
  "full-stack", "fullstack", "backend", "frontend", "api endpoint", "script",
  "clone", "npm", "yarn", "pnpm", "install", "lint", "eslint", "tsc",
  "typecheck", "build", "check the", "pull"
];

/** True for files whose contents must never enter results or a commit. */
export function isSecretPath(path: string): boolean {
  const name = basename(path);
  if (/^\.env($|\.)/.test(name) && !/\.(example|sample|template|dist)$/.test(name)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/i.test(name)) return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/.test(name)) return true;
  if (/^(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i.test(name)) return true;
  if (name === ".netrc" || name === ".npmrc") return true;
  return false;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/** Glob (*, **, ?) matched against a posix rel path; no-slash globs match the basename. */
export function globMatch(glob: string, path: string): boolean {
  const target = glob.includes("/") ? path : basename(path);
  let re = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i] as string;
    if (char === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (char === "?") re += "[^/]";
    else re += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(re + "$").test(target);
}

interface WalkedFile {
  /** Posix path relative to the walk root. */
  rel: string;
  abs: string;
  size: number;
}

interface WalkResult {
  files: WalkedFile[];
  dirs: string[];
  truncated: boolean;
  skippedDirs: string[];
}

/**
 * Bounded recursive walk. Skips dependency/VCS/cache dirs, never follows
 * symlinks (a planted link must not pull another tenant's files into
 * results), and stops at MAX_WALK_FILES.
 */
async function walk(
  rootAbs: string,
  maxFiles = MAX_WALK_FILES,
  options: { skipAccountsAtRoot?: boolean } = {}
): Promise<WalkResult> {
  const files: WalkedFile[] = [];
  const dirs: string[] = [];
  const skippedDirs: string[] = [];
  let truncated = false;
  const queue: { dir: string; depth: number }[] = [{ dir: rootAbs, depth: 0 }];
  let queueIndex = 0;
  while (queueIndex < queue.length) {
    const { dir, depth } = queue[queueIndex++] as { dir: string; depth: number };
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = toPosix(relative(rootAbs, abs));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        // Operator scope at the workspace root: accounts/ holds every
        // tenant's workspace. Never walk it (repo_map/code_search/
        // symbol_search/diagnostics/test detection would otherwise
        // read tenant code into the operator's results).
        if (options.skipAccountsAtRoot && depth === 0 && entry.name === "accounts") {
          skippedDirs.push(rel);
          continue;
        }
        if (SKIP_DIRS.has(entry.name)) { skippedDirs.push(rel); continue; }
        if (depth >= 24 || dirs.length >= 5000) { truncated = true; continue; }
        dirs.push(rel);
        queue.push({ dir: abs, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) { truncated = true; continue; }
        const info = await lstat(abs).catch(() => undefined);
        files.push({ rel, abs, size: info?.size ?? 0 });
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  dirs.sort();
  return { files, dirs, truncated, skippedDirs };
}

/** Read a walked file as text; undefined for binary/oversized/secret files. */
async function readWalked(file: WalkedFile): Promise<string | undefined> {
  if (file.size > MAX_READ_BYTES) return undefined;
  if (BINARY_EXTS.has(extname(file.rel).toLowerCase())) return undefined;
  if (isSecretPath(file.rel)) return undefined;
  const buffer = await readFile(file.abs).catch(() => undefined);
  if (!buffer) return undefined;
  if (buffer.subarray(0, 8192).includes(0)) return undefined;
  return buffer.toString("utf8");
}

/** Resolve an optional project subdir inside the workspace; must be a directory. */
async function resolveProjectDir(
  ctx: ToolContext,
  args: Record<string, unknown>
): Promise<{ abs: string; rel: string }> {
  const requested = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
  let abs: string;
  try {
    abs = await resolveWithinReal(ctx.workspaceDir, requested, { maskAccounts: !ctx.accountId });
  } catch (error) {
    if (error instanceof PathGuardError) throw new ToolError(error.message);
    throw error;
  }
  const info = await stat(abs).catch(() => undefined);
  if (!info) throw new ToolError("path does not exist in the workspace: " + requested);
  if (!info.isDirectory()) throw new ToolError("path is not a directory: " + requested);
  return { abs, rel: requested === "." ? "." : toPosix(requested.replace(/\/+$/, "")) };
}

/** Operator turn whose project dir IS the workspace root (accounts/ lives there). */
function isOperatorRoot(ctx: ToolContext, projectAbs: string): boolean {
  return !ctx.accountId && resolve(projectAbs) === resolve(ctx.workspaceDir);
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.floor(value) || min, min), max);
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

interface RunOptions {
  timeoutMs?: number;
  network?: boolean;
  env?: Record<string, string>;
}

/** Subprocess seam (tests script git/checker outcomes; production is the jailed execCommand). */
export type CodeExecFn = typeof execCommand;

/** Jailed subprocess in `cwd` (inside the workspace), timeout clamped to operator ceiling. */
async function runJailed(
  ctx: ToolContext, cwd: string, command: string, options: RunOptions = {},
  execFn: CodeExecFn = execCommand
): Promise<ExecResult> {
  // Unjailed under BLUD_ALLOW_UNJAILED=1 is operator/owner-only
  // (host-wide subprocess); other signed-in accounts get a 403-style
  // tool error. This covers diagnostics/test_run/git_* — any
  // unjailed subprocess is the same host access as exec. The owner
  // keeps its account workspace; maskDirs below stays operator-only.
  // See @blud/computer jail.ts.
  const refusal = operatorOnlyUnjailedRefusal(hasExecPrivilege(ctx));
  if (refusal) throw new ToolError(refusal);
  const timeoutMs = clampInt(
    options.timeoutMs ?? ctx.config.exec.timeoutMs, 1000, ctx.config.exec.maxTimeoutMs
  );
  await mkdir(ctx.workspaceDir, { recursive: true });
  return execFn(command, {
    cwd,
    timeoutMs,
    maxBytes: ctx.config.exec.maxBytes,
    maxConcurrent: ctx.config.exec.maxConcurrent,
    network: options.network ?? ctx.config.exec.network,
    signal: ctx.signal,
    operator: hasExecPrivilege(ctx),
    // Operator scope: mask tenant workspaces. The jail only masks
    // dirs inside the bound cwd, so this bites exactly when cwd is
    // the workspace root; a subdirectory project cannot see accounts/
    // either way (it is outside the bind).
    ...(!ctx.accountId ? { maskDirs: [join(ctx.workspaceDir, "accounts")] } : {}),
    ...(options.env ? { env: options.env } : {})
  });
}

export interface CodeSymbol {
  name: string;
  kind: "function" | "class" | "method" | "variable" | "type" | "export";
  line: number;
}

const SYMBOL_PATTERNS: { exts: string[]; patterns: { re: RegExp; kind: CodeSymbol["kind"] }[] }[] = [
  {
    exts: [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".vue", ".svelte"],
    patterns: [
      { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: "function" },
      { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
      { re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "type" },
      { re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: "type" },
      { re: /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "type" },
      { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, kind: "function" },
      { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: "export" },
      { re: /^\s*(?:public|private|protected|static|async|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{/, kind: "method" }
    ]
  },
  {
    exts: [".py"],
    patterns: [
      { re: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: "function" },
      { re: /^(\s*)class\s+([A-Za-z_]\w*)/, kind: "class" }
    ]
  },
  {
    exts: [".go"],
    patterns: [
      { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: "function" },
      { re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, kind: "type" }
    ]
  },
  {
    exts: [".rs"],
    patterns: [
      { re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function" },
      { re: /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, kind: "type" }
    ]
  },
  {
    exts: [".rb"],
    patterns: [
      { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/, kind: "method" },
      { re: /^\s*(?:class|module)\s+([A-Z]\w*)/, kind: "class" }
    ]
  },
  {
    exts: [".java", ".kt", ".cs", ".php", ".swift"],
    patterns: [
      { re: /^\s*(?:public|private|protected|internal|open|final|abstract|static|\s)*(?:class|interface|enum|struct|object)\s+([A-Za-z_]\w*)/, kind: "class" },
      { re: /^\s*(?:public|private|protected|static|final|async|fun|func|function|\s)+([A-Za-z_]\w*)\s*\(/, kind: "method" }
    ]
  },
  {
    exts: [".c", ".h", ".cpp", ".cc", ".hpp"],
    patterns: [
      { re: /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/, kind: "class" },
      { re: /^[A-Za-z_][\w:*&<>\s]*?\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: "function" }
    ]
  }
];

const JS_METHOD_STOP = new Set(["if", "for", "while", "switch", "catch", "return", "function", "constructor"]);

/** Regex symbol extraction (definitions only). Approximate by design; bounded. */
export function extractSymbols(relPath: string, content: string, cap = 100): CodeSymbol[] {
  const ext = extname(relPath).toLowerCase();
  const group = SYMBOL_PATTERNS.find((entry) => entry.exts.includes(ext));
  if (!group) return [];
  const symbols: CodeSymbol[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length && symbols.length < cap; i += 1) {
    const line = (lines[i] as string).slice(0, MAX_LINE_CHARS);
    for (const { re, kind } of group.patterns) {
      const match = re.exec(line);
      if (!match) continue;
      // Python patterns capture indent first; others capture the name first.
      const name = ext === ".py" ? match[2] : match[1];
      if (!name || JS_METHOD_STOP.has(name)) break;
      const resolvedKind: CodeSymbol["kind"] =
        ext === ".py" && (match[1] ?? "").length > 0 && kind === "function" ? "method" : kind;
      if (!symbols.some((s) => s.name === name && s.line === i + 1)) {
        symbols.push({ name, kind: resolvedKind, line: i + 1 });
      }
      break;
    }
  }
  return symbols;
}

/** Import specifiers referenced by a file (JS/TS, Python, Go, Rust). */
export function extractImports(relPath: string, content: string): string[] {
  const ext = extname(relPath).toLowerCase();
  const out: string[] = [];
  const push = (value: string | undefined) => {
    if (value && out.length < 100 && !out.includes(value)) out.push(value);
  };
  for (const rawLine of content.split("\n")) {
    const line = rawLine.slice(0, MAX_LINE_CHARS);
    if ([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"].includes(ext)) {
      push(/(?:from\s+|import\s*\(?\s*|require\s*\(\s*)["']([^"']+)["']/.exec(line)?.[1]);
    } else if (ext === ".py") {
      push(/^\s*from\s+([\w.]+)\s+import/.exec(line)?.[1]);
      const plain = /^\s*import\s+([\w.]+)/.exec(line)?.[1];
      if (plain) push(plain);
    } else if (ext === ".go") {
      push(/^\s*(?:[\w.]+\s+)?"([^"]+)"/.exec(line)?.[1]);
    } else if (ext === ".rs") {
      push(/^\s*(?:pub\s+)?use\s+([\w:]+)/.exec(line)?.[1]);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* repo_map                                                            */
/* ------------------------------------------------------------------ */

function buildTree(dirs: string[], files: WalkedFile[], maxLines: number, maxDepth: number): string {
  const lines: string[] = [];
  const entries = [
    ...dirs.map((rel) => ({ rel, dir: true })),
    ...files.map((file) => ({ rel: file.rel, dir: false }))
  ].sort((a, b) => a.rel.localeCompare(b.rel));
  let omitted = 0;
  for (const entry of entries) {
    const depth = entry.rel.split("/").length - 1;
    if (depth > maxDepth) { omitted += 1; continue; }
    if (lines.length >= maxLines) { omitted += 1; continue; }
    lines.push("  ".repeat(depth) + basename(entry.rel) + (entry.dir ? "/" : ""));
  }
  if (omitted > 0) lines.push("… (" + omitted + " more entries omitted)");
  return lines.join("\n");
}

interface EntryPoint {
  path: string;
  kind: string;
  name?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: string[];
  devDependencies?: string[];
}

async function collectEntryPoints(rootAbs: string, files: WalkedFile[]): Promise<EntryPoint[]> {
  const entries: EntryPoint[] = [];
  const byRel = new Map(files.map((file) => [file.rel, file]));
  for (const file of files) {
    if (entries.length >= 12) break;
    const name = basename(file.rel);
    if (name === "package.json" && file.size <= MAX_READ_BYTES) {
      try {
        const pkg = JSON.parse(await readFile(file.abs, "utf8")) as Record<string, unknown>;
        const scripts = pkg.scripts && typeof pkg.scripts === "object"
          ? Object.fromEntries(
              Object.entries(pkg.scripts as Record<string, unknown>)
                .filter(([, v]) => typeof v === "string")
                .slice(0, 20)
                .map(([k, v]) => [k, String(v).slice(0, 200)])
            )
          : undefined;
        const deps = (key: string) =>
          pkg[key] && typeof pkg[key] === "object"
            ? Object.keys(pkg[key] as Record<string, unknown>).slice(0, 40)
            : undefined;
        entries.push({
          path: file.rel, kind: "package.json",
          ...(typeof pkg.name === "string" ? { name: pkg.name } : {}),
          ...(typeof pkg.main === "string" ? { main: pkg.main } : {}),
          ...(scripts && Object.keys(scripts).length ? { scripts } : {}),
          ...(deps("dependencies")?.length ? { dependencies: deps("dependencies") } : {}),
          ...(deps("devDependencies")?.length ? { devDependencies: deps("devDependencies") } : {})
        });
      } catch {
        entries.push({ path: file.rel, kind: "package.json (unparseable)" });
      }
    } else if (["pyproject.toml", "Cargo.toml", "go.mod", "Dockerfile", "docker-compose.yml", "Makefile"].includes(name)) {
      entries.push({ path: file.rel, kind: name });
    } else if (/^(main|index|app|server|cli)\.(ts|tsx|js|mjs|cjs|py|go|rs|rb)$/.test(name) && !file.rel.includes("/test")) {
      entries.push({ path: file.rel, kind: "entry file" });
    }
  }
  void rootAbs;
  void byRel;
  return entries;
}

async function repoMap(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const maxFiles = clampInt(numberArg(args, "max_files", 5000), 10, MAX_WALK_FILES);
  const maxDepth = clampInt(numberArg(args, "max_depth", 6), 1, 12);
  const includeSymbols = args.include_symbols !== false;
  const { files, dirs, truncated, skippedDirs } = await walk(project.abs, maxFiles, {
    skipAccountsAtRoot: isOperatorRoot(ctx, project.abs)
  });

  const languages = new Map<string, { language: string; files: number; lines: number; bytes: number }>();
  const symbolFiles: { file: string; symbols: CodeSymbol[] }[] = [];
  let symbolTotal = 0;
  const internalEdges: { from: string; to: string }[] = [];
  const external = new Map<string, number>();
  let totalBytes = 0;

  for (const file of files) {
    totalBytes += file.size;
    const language = LANGUAGES[extname(file.rel).toLowerCase()] ?? "Other";
    const statEntry = languages.get(language) ?? { language, files: 0, lines: 0, bytes: 0 };
    statEntry.files += 1;
    statEntry.bytes += file.size;
    languages.set(language, statEntry);

    const content = await readWalked(file);
    if (content === undefined) continue;
    statEntry.lines += content === "" ? 0 : content.split("\n").length;
    if (includeSymbols && symbolTotal < 250) {
      const symbols = extractSymbols(file.rel, content, 40);
      if (symbols.length > 0) {
        symbolFiles.push({ file: file.rel, symbols });
        symbolTotal += symbols.length;
      }
    }
    for (const spec of extractImports(file.rel, content)) {
      if (spec.startsWith(".") || spec.startsWith("/")) {
        if (internalEdges.length < 60) internalEdges.push({ from: file.rel, to: spec });
      } else {
        const top = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] as string);
        external.set(top, (external.get(top) ?? 0) + 1);
      }
    }
  }

  return {
    root: project.rel,
    totalFiles: files.length,
    totalDirs: dirs.length,
    totalBytes,
    ...(truncated ? { truncated: true, note: "file walk capped at " + maxFiles + "; pass path to map a subdirectory" } : {}),
    ...(skippedDirs.length ? { skippedDirs: skippedDirs.slice(0, 20) } : {}),
    languages: [...languages.values()].sort((a, b) => b.lines - a.lines || b.files - a.files),
    tree: buildTree(dirs, files, 300, maxDepth),
    entryPoints: await collectEntryPoints(project.abs, files),
    ...(includeSymbols ? { symbols: symbolFiles.slice(0, 60), symbolCount: symbolTotal } : {}),
    imports: {
      internalSample: internalEdges,
      external: [...external.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 40)
    }
  };
}

/* ------------------------------------------------------------------ */
/* code_search / symbol_search                                         */
/* ------------------------------------------------------------------ */

interface SearchMatch {
  file: string;
  line: number;
  column: number;
  text: string;
  before?: string[];
  after?: string[];
}

function compilePattern(pattern: string, useRegex: boolean, caseSensitive: boolean): RegExp {
  if (!pattern) throw new ToolError("pattern must not be empty");
  if (pattern.length > 500) throw new ToolError("pattern too long (max 500 chars)");
  if (useRegex) {
    // A model-supplied regex runs synchronously over thousands of
    // files; catastrophic-backtracking shapes would wedge the whole
    // process (no timeout can interrupt a single exec). Refuse the
    // classic nested-quantifier and backreference shapes.
    if (/\\[1-9]/.test(pattern) || /\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\d)/.test(pattern) ||
        /(\+\+|\*\*|\+\*|\*\+)/.test(pattern.replace(/\\./g, ""))) {
      throw new ToolError("regex pattern refused: nested quantifiers/backreferences can hang the search; simplify it");
    }
  }
  const source = useRegex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(source, caseSensitive ? "" : "i");
  } catch (error) {
    throw new ToolError("invalid regex: " + (error instanceof Error ? error.message : String(error)));
  }
}

async function searchFiles(
  projectAbs: string,
  regex: RegExp,
  options: { glob?: string; context: number; maxResults: number; skipAccountsAtRoot?: boolean }
): Promise<{ matches: SearchMatch[]; filesSearched: number; truncated: boolean }> {
  const { files } = await walk(projectAbs, MAX_WALK_FILES, {
    skipAccountsAtRoot: options.skipAccountsAtRoot
  });
  const matches: SearchMatch[] = [];
  let filesSearched = 0;
  let truncated = false;
  for (const file of files) {
    if (options.glob && !globMatch(options.glob, file.rel)) continue;
    const content = await readWalked(file);
    if (content === undefined) continue;
    filesSearched += 1;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = (lines[i] as string).slice(0, MAX_LINE_CHARS);
      const match = regex.exec(line);
      if (!match) continue;
      if (matches.length >= options.maxResults) { truncated = true; break; }
      const trim = (value: string) => value.trim().slice(0, 300);
      matches.push({
        file: file.rel,
        line: i + 1,
        column: match.index + 1,
        text: trim(line),
        ...(options.context > 0
          ? {
              before: lines.slice(Math.max(0, i - options.context), i).map(trim),
              after: lines.slice(i + 1, i + 1 + options.context).map(trim)
            }
          : {})
      });
    }
    if (truncated) break;
  }
  return { matches, filesSearched, truncated };
}

async function codeSearch(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const pattern = stringArg(args, "pattern");
  const regex = compilePattern(pattern, args.regex === true, args.case_sensitive === true);
  const glob = typeof args.glob === "string" && args.glob ? args.glob : undefined;
  const context = clampInt(numberArg(args, "context", 0), 0, 5);
  const maxResults = clampInt(numberArg(args, "max_results", 100), 1, 500);
  const result = await searchFiles(project.abs, regex, {
    ...(glob ? { glob } : {}), context, maxResults,
    skipAccountsAtRoot: isOperatorRoot(ctx, project.abs)
  });
  return {
    root: project.rel,
    pattern,
    regex: args.regex === true,
    matchCount: result.matches.length,
    filesSearched: result.filesSearched,
    ...(result.truncated ? { truncated: true, note: "more matches exist; narrow pattern/glob/path" } : {}),
    matches: result.matches
  };
}

async function symbolSearch(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const symbol = stringArg(args, "symbol").trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(symbol)) {
    throw new ToolError("symbol must be a plain identifier: " + JSON.stringify(symbol));
  }
  const glob = typeof args.glob === "string" && args.glob ? args.glob : undefined;
  const maxResults = clampInt(numberArg(args, "max_results", 100), 1, 500);

  const { files } = await walk(project.abs, MAX_WALK_FILES, {
    skipAccountsAtRoot: isOperatorRoot(ctx, project.abs)
  });
  const definitions: { file: string; line: number; kind: string }[] = [];
  const definitionKeys = new Set<string>();
  for (const file of files) {
    if (glob && !globMatch(glob, file.rel)) continue;
    const content = await readWalked(file);
    if (content === undefined) continue;
    for (const found of extractSymbols(file.rel, content, 500)) {
      if (found.name === symbol) {
        definitions.push({ file: file.rel, line: found.line, kind: found.kind });
        definitionKeys.add(file.rel + ":" + found.line);
      }
    }
  }
  const word = new RegExp("\\b" + symbol.replace(/\$/g, "\\$") + "\\b");
  const { matches, truncated } = await searchFiles(project.abs, word, {
    ...(glob ? { glob } : {}), context: 0, maxResults: maxResults + definitions.length,
    skipAccountsAtRoot: isOperatorRoot(ctx, project.abs)
  });
  const references = matches
    .filter((match) => !definitionKeys.has(match.file + ":" + match.line))
    .slice(0, maxResults);
  return {
    root: project.rel,
    symbol,
    definitions: definitions.slice(0, maxResults),
    references,
    referenceCount: references.length,
    ...(truncated ? { truncated: true } : {})
  };
}

/* ------------------------------------------------------------------ */
/* file_edit                                                           */
/* ------------------------------------------------------------------ */

function splitLines(text: string): string[] {
  return text.split("\n");
}

/**
 * Unified diff between two texts (LCS-based, 3 context lines, output
 * capped). Falls back to a coarse whole-file diff for very large inputs
 * so the console always has something reviewable.
 */
export function makeUnifiedDiff(path: string, before: string, after: string, maxLines = 400): string {
  if (before === after) return "";
  const a = splitLines(before);
  const b = splitLines(after);
  const header = ["--- a/" + path, "+++ b/" + path];
  if (a.length * b.length > 4_000_000) {
    const body = [
      "@@ -1," + a.length + " +1," + b.length + " @@",
      ...a.slice(0, 100).map((line) => "-" + line),
      ...b.slice(0, 100).map((line) => "+" + line),
      "… (diff truncated)"
    ];
    return [...header, ...body].join("\n");
  }
  // LCS lengths table.
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? (dp[i + 1]![j + 1] as number) + 1 : Math.max(dp[i + 1]![j] as number, dp[i]![j + 1] as number);
    }
  }
  type Op = { tag: " " | "-" | "+"; line: string; aIndex: number; bIndex: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { ops.push({ tag: " ", line: a[i] as string, aIndex: i, bIndex: j }); i += 1; j += 1; }
    else if ((dp[i + 1]![j] as number) >= (dp[i]![j + 1] as number)) {
      ops.push({ tag: "-", line: a[i] as string, aIndex: i, bIndex: j }); i += 1;
    } else { ops.push({ tag: "+", line: b[j] as string, aIndex: i, bIndex: j }); j += 1; }
  }
  while (i < a.length) { ops.push({ tag: "-", line: a[i] as string, aIndex: i, bIndex: j }); i += 1; }
  while (j < b.length) { ops.push({ tag: "+", line: b[j] as string, aIndex: i, bIndex: j }); j += 1; }

  const context = 3;
  const changed = ops.map((op, index) => (op.tag !== " " ? index : -1)).filter((index) => index >= 0);
  if (changed.length === 0) return "";
  const hunks: { start: number; end: number }[] = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }
  const out = [...header];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const aStart = (slice[0]?.aIndex ?? 0) + 1;
    const bStart = (slice[0]?.bIndex ?? 0) + 1;
    const aCount = slice.filter((op) => op.tag !== "+").length;
    const bCount = slice.filter((op) => op.tag !== "-").length;
    out.push("@@ -" + aStart + "," + aCount + " +" + bStart + "," + bCount + " @@");
    for (const op of slice) out.push(op.tag + op.line);
    if (out.length > maxLines) {
      out.length = maxLines;
      out.push("… (diff truncated)");
      break;
    }
  }
  return out.join("\n");
}

interface PlannedEdit {
  path: string;
  action: "create" | "modify" | "delete";
  before: string;
  after: string | undefined; // undefined = delete
}

async function resolveEditPath(ctx: ToolContext, requested: string): Promise<string> {
  if (!requested.trim()) throw new ToolError("edit path must not be empty");
  if (isSecretPath(requested)) {
    throw new ToolError("refusing to edit a secret-looking file: " + requested);
  }
  let abs: string;
  try {
    abs = await resolveWithinReal(ctx.workspaceDir, requested, { maskAccounts: !ctx.accountId });
  } catch (error) {
    if (error instanceof PathGuardError) throw new ToolError(error.message);
    throw error;
  }
  // Symlink spelling: notes.txt -> .env must refuse like .env itself.
  const real = await realpath(abs).catch(() => abs);
  if (isSecretPath(real)) {
    throw new ToolError("refusing to edit a secret-looking file: " + requested);
  }
  return abs;
}

async function readExisting(abs: string, requested: string): Promise<string | undefined> {
  const info = await stat(abs).catch(() => undefined);
  if (!info) return undefined;
  if (!info.isFile()) throw new ToolError("not a regular file: " + requested);
  if (info.size > MAX_EDIT_BYTES) throw new ToolError("file too large to edit: " + requested);
  const buffer = await readFile(abs);
  if (buffer.subarray(0, 8192).includes(0)) throw new ToolError("refusing to edit a binary file: " + requested);
  return buffer.toString("utf8");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + Math.max(needle.length, 1));
  }
  return count;
}

/** One {path, find, replace} / {path, create} edit, computed in memory. */
async function planSingleEdit(
  ctx: ToolContext,
  edit: Record<string, unknown>,
  planned: Map<string, PlannedEdit>
): Promise<void> {
  const path = stringArg(edit, "path");
  const abs = await resolveEditPath(ctx, path);
  // Key by resolved path: "a.txt", "./a.txt" and "sub/../a.txt" are
  // one file and must compose, not overwrite each other on disk.
  const prior = planned.get(abs);
  const before = prior ? (prior.after ?? "") : await readExisting(abs, path);

  const createContent =
    typeof edit.create === "string" ? edit.create
    : edit.create === true && typeof edit.content === "string" ? edit.content
    : undefined;
  if (createContent !== undefined) {
    if (before !== undefined && !prior) {
      throw new ToolError("create refused, file already exists: " + path + " (use find/replace to modify)");
    }
    if (createContent.length > MAX_EDIT_BYTES) throw new ToolError("create content too large: " + path);
    planned.set(abs, {
      path: prior?.path ?? path, action: prior?.action ?? "create", before: prior?.before ?? "", after: createContent
    });
    return;
  }
  if (typeof edit.find !== "string" || typeof edit.replace !== "string") {
    throw new ToolError("each edit needs {path, find, replace} or {path, create}");
  }
  if (edit.find.length === 0) throw new ToolError("find must not be empty (" + path + ")");
  if (before === undefined) throw new ToolError("file does not exist: " + path + " (use create for new files)");
  const occurrences = countOccurrences(before, edit.find);
  if (occurrences === 0) {
    throw new ToolError("find text not found in " + path + " — re-read the file and copy the exact text");
  }
  if (occurrences > 1 && edit.replace_all !== true) {
    throw new ToolError(
      "find text is ambiguous in " + path + " (" + occurrences +
      " occurrences) — include more surrounding context or set replace_all: true"
    );
  }
  const after = edit.replace_all === true
    ? before.split(edit.find).join(edit.replace)
    : before.replace(edit.find, edit.replace);
  if (after.length > MAX_EDIT_BYTES) throw new ToolError("result too large: " + path);
  planned.set(abs, {
    path: prior?.path ?? path,
    action: prior?.action === "create" ? "create" : "modify",
    before: prior?.before ?? before,
    after
  });
}

interface DiffFile {
  oldPath: string;
  newPath: string;
  hunks: { oldStart: number; lines: { tag: " " | "-" | "+"; text: string }[] }[];
}

/** Parse a unified diff (git-style a/ b/ prefixes, /dev/null create/delete). */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let hunk: DiffFile["hunks"][number] | undefined;
  let hunkOldLeft = 0;
  let hunkNewLeft = 0;
  const stripPrefix = (value: string) => value.replace(/^[ab]\//, "").trim();
  for (const raw of diff.split("\n")) {
    // Inside a hunk with lines still owed, ---/+++ are removed/added
    // content, not file headers.
    if (hunk && (hunkOldLeft > 0 || hunkNewLeft > 0) &&
        (raw.startsWith(" ") || raw.startsWith("-") || raw.startsWith("+") || raw === "")) {
      const tag = raw === "" ? " " : raw[0] as " " | "-" | "+";
      hunk.lines.push({ tag, text: raw === "" ? "" : raw.slice(1) });
      if (tag !== "+") hunkOldLeft -= 1;
      if (tag !== "-") hunkNewLeft -= 1;
      continue;
    }
    if (raw.startsWith("--- ")) {
      current = { oldPath: stripPrefix(raw.slice(4).split("\t")[0] as string), newPath: "", hunks: [] };
      files.push(current);
      hunk = undefined;
    } else if (raw.startsWith("+++ ") && current) {
      current.newPath = stripPrefix(raw.slice(4).split("\t")[0] as string);
    } else if (raw.startsWith("@@") && current) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (!match) throw new ToolError("malformed diff hunk header: " + raw);
      hunk = { oldStart: Number(match[1]), lines: [] };
      hunkOldLeft = match[2] === undefined ? 1 : Number(match[2]);
      hunkNewLeft = match[4] === undefined ? 1 : Number(match[4]);
      current.hunks.push(hunk);
    } else if (hunk && (raw.startsWith(" ") || raw.startsWith("-") || raw.startsWith("+"))) {
      hunk.lines.push({ tag: raw[0] as " " | "-" | "+", text: raw.slice(1) });
    } else if (raw.startsWith("\\")) {
      continue; // "\ No newline at end of file" — treated leniently
    } else if (raw.trim() === "" || raw.startsWith("diff --git") || raw.startsWith("index ") ||
               raw.startsWith("new file") || raw.startsWith("deleted file") ||
               raw.startsWith("old mode") || raw.startsWith("new mode") ||
               raw.startsWith("similarity") || raw.startsWith("rename ")) {
      continue;
    } else if (hunk && raw === "") {
      hunk.lines.push({ tag: " ", text: "" });
    } else {
      throw new ToolError("unparseable diff line: " + raw.slice(0, 120));
    }
  }
  const usable = files.filter((file) => file.hunks.length > 0 && (file.oldPath || file.newPath));
  if (usable.length === 0) throw new ToolError("no file hunks found in diff");
  return usable;
}

/** Apply one parsed diff file to its current content (exact context match). */
export function applyDiffToContent(path: string, before: string, file: DiffFile): string {
  const lines = splitLines(before);
  // A trailing newline shows up as a final "" element; hunks address real
  // lines, so work without it and restore it afterwards.
  const trailingNewline = before.endsWith("\n") || before === "";
  const work = trailingNewline && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  let offset = 0;
  for (const hunk of file.hunks) {
    const oldBlock = hunk.lines.filter((line) => line.tag !== "+").map((line) => line.text);
    const newBlock = hunk.lines.filter((line) => line.tag !== "-").map((line) => line.text);
    let at = hunk.oldStart - 1 + offset;
    const matchesAt = (index: number) =>
      index >= 0 && oldBlock.every((text, k) => work[index + k] === text);
    if (!matchesAt(at)) {
      // Context drifted: accept only a unique exact match elsewhere.
      const candidates: number[] = [];
      for (let index = 0; index + oldBlock.length <= work.length; index += 1) {
        if (matchesAt(index)) candidates.push(index);
      }
      if (candidates.length === 0) {
        throw new ToolError(
          "diff does not apply to " + path + " (context mismatch near line " + hunk.oldStart +
          ") — re-read the file and regenerate the diff"
        );
      }
      if (candidates.length > 1) {
        throw new ToolError("diff hunk is ambiguous in " + path + " near line " + hunk.oldStart);
      }
      at = candidates[0] as number;
    }
    work.splice(at, oldBlock.length, ...newBlock);
    offset += newBlock.length - oldBlock.length;
  }
  return work.join("\n") + (trailingNewline && work.length > 0 ? "\n" : "");
}

async function planDiff(
  ctx: ToolContext,
  diff: string,
  planned: Map<string, PlannedEdit>
): Promise<void> {
  for (const file of parseUnifiedDiff(diff)) {
    const isCreate = file.oldPath === "/dev/null";
    const isDelete = file.newPath === "/dev/null";
    const path = isDelete ? file.oldPath : file.newPath;
    if (!path || path === "/dev/null") throw new ToolError("diff file entry has no usable path");
    if (file.oldPath && file.newPath && file.oldPath !== file.newPath &&
        !isCreate && !isDelete) {
      throw new ToolError("diff renames are not supported (" + file.oldPath + " -> " + file.newPath + ")");
    }
    const abs = await resolveEditPath(ctx, path);
    const prior = planned.get(abs);
    const existing = prior ? prior.after : await readExisting(abs, path);
    if (isCreate && existing !== undefined && existing !== "") {
      throw new ToolError("diff creates " + path + " but it already exists");
    }
    if (!isCreate && existing === undefined) {
      throw new ToolError("diff modifies " + path + " but it does not exist");
    }
    const before = existing ?? "";
    const after = isDelete ? undefined : applyDiffToContent(path, before, file);
    planned.set(abs, {
      path: prior?.path ?? path,
      action: isDelete ? "delete" : isCreate ? "create" : prior?.action ?? "modify",
      before: prior?.before ?? before,
      after
    });
  }
}

async function fileEdit(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const planned = new Map<string, PlannedEdit>();
  const hasDiff = typeof args.diff === "string" && args.diff.trim().length > 0;
  const edits = Array.isArray(args.edits) ? args.edits : undefined;
  const hasSingle = typeof args.path === "string";
  const modes = [hasDiff, edits !== undefined, hasSingle].filter(Boolean).length;
  if (modes !== 1) {
    throw new ToolError("provide exactly one of: diff, edits (array), or a single {path, find, replace} / {path, create}");
  }
  if (hasDiff) await planDiff(ctx, args.diff as string, planned);
  else if (edits) {
    if (edits.length === 0 || edits.length > 50) throw new ToolError("edits must contain 1-50 entries");
    for (const edit of edits) {
      if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
        throw new ToolError("each edit must be an object {path, find, replace} or {path, create}");
      }
      await planSingleEdit(ctx, edit as Record<string, unknown>, planned);
    }
  } else {
    await planSingleEdit(ctx, args, planned);
  }

  // Everything validated in memory first; only now touch disk, so a bad
  // edit in a batch never leaves a half-applied change behind.
  const results: Record<string, unknown>[] = [];
  let added = 0;
  let removed = 0;
  for (const edit of planned.values()) {
    const abs = await resolveEditPath(ctx, edit.path);
    if (edit.after === undefined) {
      await rm(abs, { force: true });
    } else {
      await mkdir(dirname(abs), { recursive: true });
      await resolveEditPath(ctx, edit.path); // re-check after mkdir (symlink swap)
      await writeFile(abs, edit.after, "utf8");
    }
    const diff = makeUnifiedDiff(edit.path, edit.before, edit.after ?? "");
    const fileAdded = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const fileRemoved = diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    added += fileAdded;
    removed += fileRemoved;
    results.push({
      path: edit.path, action: edit.action,
      addedLines: fileAdded, removedLines: fileRemoved, diff
    });
  }
  return {
    files: results,
    summary: results.length + " file(s) changed, +" + added + " -" + removed + " lines"
  };
}

/* ------------------------------------------------------------------ */
/* diagnostics                                                         */
/* ------------------------------------------------------------------ */

interface Diagnostic {
  file: string;
  line?: number;
  column?: number;
  message: string;
  source: "json" | "node" | "python" | "typescript";
}

function parseNodeCheckError(file: string, output: string): Diagnostic {
  const lineMatch = new RegExp(
    "(?:^|\\n)(?:[^\\n]*[/\\\\])?" +
    basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ":(\\d+)"
  ).exec(output);
  const message =
    /(SyntaxError:[^\n]*|Error:[^\n]*)/.exec(output)?.[1] ??
    output.trim().split("\n").filter(Boolean).slice(-1)[0] ??
    "node --check failed";
  return {
    file, source: "node", message: message.slice(0, 300),
    ...(lineMatch ? { line: Number(lineMatch[1]) } : {})
  };
}

function parsePythonError(file: string, output: string): Diagnostic {
  const lineMatch = /line (\d+)/.exec(output);
  const message =
    /((?:SyntaxError|IndentationError|TabError):[^\n]*)/.exec(output)?.[1] ??
    output.trim().split("\n").filter(Boolean).slice(-1)[0] ??
    "py_compile failed";
  return {
    file, source: "python", message: message.slice(0, 300),
    ...(lineMatch ? { line: Number(lineMatch[1]) } : {})
  };
}

/**
 * Run a checker over many files in ONE jailed shell invocation, with
 * index markers so each failure is attributed to its file. Returns a
 * map of file -> checker output for failures only.
 */
async function checkFilesBatched(
  ctx: ToolContext,
  cwd: string,
  files: string[],
  checkerCommand: string,
  timeoutMs: number,
  env?: Record<string, string>,
  execFn: CodeExecFn = execCommand
): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  if (files.length === 0) return failures;
  const list = files.map((file, index) => index + ":" + file).join("\n");
  void list;
  const script = files
    .map((file, index) =>
      "out=$(" + checkerCommand + " " + shellQuote(file) + " 2>&1) || " +
      "{ echo '===BLUD-CHECK-" + index + "==='; printf '%s\\n' \"$out\"; }"
    )
    .join("\n");
  const result = await runJailed(ctx, cwd, script, {
    timeoutMs, ...(env ? { env } : {})
  }, execFn);
  const combined = result.stdout + "\n" + result.stderr;
  const parts = combined.split(/===BLUD-CHECK-(\d+)===/);
  for (let i = 1; i < parts.length; i += 2) {
    const file = files[Number(parts[i])];
    if (file) failures.set(file, (parts[i + 1] ?? "").trim());
  }
  if (result.timedOut) {
    for (const file of files) {
      if (!failures.has(file)) failures.set(file, "diagnostics timed out");
    }
  }
  return failures;
}

async function diagnostics(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  // path may name a single file or a project directory.
  let projectAbs: string;
  let projectRel: string;
  let onlyFile: string | undefined;
  const requested = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
  let abs: string;
  try {
    abs = await resolveWithinReal(ctx.workspaceDir, requested, { maskAccounts: !ctx.accountId });
  } catch (error) {
    if (error instanceof PathGuardError) throw new ToolError(error.message);
    throw error;
  }
  const info = await stat(abs).catch(() => undefined);
  if (!info) throw new ToolError("path does not exist in the workspace: " + requested);
  if (info.isFile()) {
    if (isSecretPath(requested)) throw new ToolError("refusing to inspect a secret-looking file: " + requested);
    projectAbs = dirname(abs);
    projectRel = toPosix(dirname(requested)) === "." ? "." : toPosix(dirname(requested));
    onlyFile = basename(requested);
  } else {
    projectAbs = abs;
    projectRel = requested === "." ? "." : toPosix(requested.replace(/\/+$/, ""));
  }

  const timeoutMs = clampInt(
    numberArg(args, "timeout_ms", ctx.config.exec.timeoutMs), 1000, ctx.config.exec.maxTimeoutMs
  );
  const { files } = onlyFile
    ? { files: [{ rel: onlyFile, abs, size: info.size }] }
    : await walk(projectAbs, 2000, { skipAccountsAtRoot: isOperatorRoot(ctx, projectAbs) });

  const errors: Diagnostic[] = [];
  const checked = { json: 0, node: 0, python: 0, typescript: 0 };
  const skipped: string[] = [];
  const jsFiles: string[] = [];
  const pyFiles: string[] = [];
  let hasTypeScript = false;

  for (const file of files) {
    const ext = extname(file.rel).toLowerCase();
    if (ext === ".json" && !isSecretPath(file.rel)) {
      if (file.size > MAX_READ_BYTES) { skipped.push(file.rel + " (too large)"); continue; }
      checked.json += 1;
      try {
        JSON.parse(await readFile(file.abs, "utf8"));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const position = /position (\d+)/.exec(message);
        let line: number | undefined;
        if (position) {
          const text = await readFile(file.abs, "utf8").catch(() => "");
          line = text.slice(0, Number(position[1])).split("\n").length;
        }
        errors.push({
          file: file.rel, source: "json", message: message.slice(0, 300),
          ...(line ? { line } : {})
        });
      }
    } else if ([".js", ".mjs", ".cjs"].includes(ext)) {
      if (jsFiles.length < 100) jsFiles.push(file.rel);
      else skipped.push(file.rel + " (check cap)");
    } else if (ext === ".py") {
      if (pyFiles.length < 100) pyFiles.push(file.rel);
      else skipped.push(file.rel + " (check cap)");
    } else if ([".ts", ".tsx", ".mts", ".cts"].includes(ext)) {
      hasTypeScript = true;
    }
  }

  checked.node = jsFiles.length;
  for (const [file, output] of await checkFilesBatched(ctx, projectAbs, jsFiles, "node --check", timeoutMs, undefined, execFn)) {
    errors.push(parseNodeCheckError(file, output));
  }
  checked.python = pyFiles.length;
  for (const [file, output] of await checkFilesBatched(
    ctx, projectAbs, pyFiles, "python3 -m py_compile", timeoutMs,
    { PYTHONPYCACHEPREFIX: join(projectAbs, ".tmp", "pycache") }, execFn
  )) {
    errors.push(parsePythonError(file, output));
  }

  if (hasTypeScript) {
    // Only the workspace's own tsc — never install anything implicitly.
    const tscBin = join(projectAbs, "node_modules", ".bin", "tsc");
    const tsconfig = join(projectAbs, "tsconfig.json");
    const [tscInfo, tsconfigInfo] = await Promise.all([
      stat(tscBin).catch(() => undefined),
      stat(tsconfig).catch(() => undefined)
    ]);
    if (tscInfo && tsconfigInfo) {
      checked.typescript = 1;
      const result = await runJailed(
        ctx, projectAbs, "./node_modules/.bin/tsc --noEmit -p tsconfig.json",
        { timeoutMs }, execFn
      );
      const output = result.stdout + "\n" + result.stderr;
      for (const line of output.split("\n")) {
        const match = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+:\s+.*)$/.exec(line.trim());
        if (match) {
          errors.push({
            file: toPosix(match[1] as string), line: Number(match[2]),
            column: Number(match[3]), message: (match[4] as string).slice(0, 300),
            source: "typescript"
          });
          if (errors.length >= 100) break;
        }
      }
      if (result.code !== 0 && !errors.some((e) => e.source === "typescript")) {
        errors.push({
          file: "tsconfig.json", source: "typescript",
          message: (output.trim().split("\n").filter(Boolean)[0] ?? "tsc failed").slice(0, 300)
        });
      }
    } else {
      skipped.push("TypeScript files present but no workspace tsc/tsconfig.json — type check skipped");
    }
  }

  errors.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  return {
    root: projectRel,
    ok: errors.length === 0,
    checked,
    errorCount: errors.length,
    errors: errors.slice(0, 100),
    ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {})
  };
}

/* ------------------------------------------------------------------ */
/* test_run                                                            */
/* ------------------------------------------------------------------ */

function summarizeTestOutput(output: string, code: number | null, timedOut: boolean): {
  summary: string;
  failingExcerpts: string[];
} {
  const counts: string[] = [];
  const patterns: [RegExp, string][] = [
    [/ℹ pass (\d+)/, "pass"], [/ℹ fail (\d+)/, "fail"],
    [/# pass (\d+)/, "pass"], [/# fail (\d+)/, "fail"],
    [/(\d+) passed/, "passed"], [/(\d+) failed/, "failed"],
    [/(\d+) error(?:s)?\b/, "errors"]
  ];
  const seen = new Set<string>();
  for (const [re, label] of patterns) {
    const match = re.exec(output);
    if (match && !seen.has(label)) {
      seen.add(label);
      counts.push(match[1] + " " + label);
    }
  }
  const summary = timedOut
    ? "timed out"
    : counts.length > 0
      ? counts.join(", ")
      : code === 0 ? "passed (exit 0)" : "failed (exit " + String(code) + ")";

  const lines = output.split("\n");
  const excerpts: string[] = [];
  for (let i = 0; i < lines.length && excerpts.length < 5; i += 1) {
    const line = lines[i] as string;
    if (/^\s*(✖|✗|FAIL\b|FAILED\b|not ok\b|AssertionError|Error:)/.test(line) ||
        /^\s*✖/.test(line)) {
      excerpts.push(lines.slice(i, i + 6).join("\n").slice(0, 800));
      i += 5;
    }
  }
  return { summary, failingExcerpts: excerpts };
}

async function testRun(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const script = typeof args.script === "string" && args.script.trim() ? args.script.trim() : "test";
  if (!/^[A-Za-z0-9:_-]+$/.test(script)) throw new ToolError("invalid script name: " + script);
  const timeoutMs = clampInt(
    numberArg(args, "timeout_ms", ctx.config.exec.maxTimeoutMs), 1000, ctx.config.exec.maxTimeoutMs
  );

  let command: string | undefined;
  let availableScripts: string[] = [];
  const pkgPath = join(project.abs, "package.json");
  const pkgText = await readFile(pkgPath, "utf8").catch(() => undefined);
  if (pkgText !== undefined) {
    let pkg: Record<string, unknown> = {};
    try {
      pkg = JSON.parse(pkgText) as Record<string, unknown>;
    } catch {
      throw new ToolError("package.json is not valid JSON — run diagnostics");
    }
    const scripts = pkg.scripts && typeof pkg.scripts === "object"
      ? (pkg.scripts as Record<string, unknown>) : {};
    availableScripts = Object.keys(scripts);
    if (typeof scripts[script] === "string") {
      command = "npm run --silent " + shellQuote(script);
    }
  }
  if (!command && script === "test") {
    // pytest fallback: test files or pytest config present.
    const { files } = await walk(project.abs, 2000, {
      skipAccountsAtRoot: isOperatorRoot(ctx, project.abs)
    });
    const hasPytest = files.some((file) =>
      /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(file.rel) ||
      ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"].includes(basename(file.rel))
    );
    if (hasPytest) command = "python3 -m pytest -q";
  }
  if (!command) {
    throw new ToolError(
      "no runnable '" + script + "' found in " + project.rel +
      (availableScripts.length
        ? "; package.json scripts: " + availableScripts.join(", ")
        : "; no package.json script and no pytest tests detected")
    );
  }

  const result = await runJailed(ctx, project.abs, command, { timeoutMs }, execFn);
  const output = (result.stdout + (result.stderr ? "\n" + result.stderr : "")).trim();
  const tail = output.length > 8000 ? "…\n" + output.slice(-8000) : output;
  const { summary, failingExcerpts } = summarizeTestOutput(output, result.code, result.timedOut);
  return {
    root: project.rel,
    command,
    ok: result.code === 0 && !result.timedOut,
    code: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    summary,
    ...(failingExcerpts.length ? { failingExcerpts } : {}),
    output: tail,
    ...(result.truncated ? { truncated: true } : {})
  };
}

/* ------------------------------------------------------------------ */
/* git (local only — no push, no credentials)                          */
/* ------------------------------------------------------------------ */

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  // A planted global/system gitconfig (in the workspace HOME or the
  // host /etc) must not inject hooks, fsmonitor, textconv drivers or
  // credential helpers into tool git runs: both config layers are
  // /dev/null, and the -c flags in git() pin the dangerous knobs
  // regardless of repo-local config too.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1"
};

/** Jail scratch dirs (TMPDIR/npm cache live in the workspace): never status noise, never committed. */
/** Tenant workspaces under the operator root: never listed, diffed or committed. */
function isAccountsPath(path: string): boolean {
  return path === "accounts" || path.startsWith("accounts/");
}

function isScratchPath(path: string): boolean {
  return path === ".tmp" || path.startsWith(".tmp/") || path === ".npm" || path.startsWith(".npm/");
}

async function git(
  ctx: ToolContext,
  cwd: string,
  gitArgs: string[],
  options: { timeoutMs?: number } = {},
  execFn: CodeExecFn = execCommand
) {
  // safe.directory: the bubblewrap user namespace can make the tenant's
  // own repo look foreign-owned to git; the workspace is per-account and
  // jailed, so trusting exactly this directory is the correct scope.
  const command =
    "git --literal-pathspecs -c " + shellQuote("safe.directory=" + cwd) +
    // Hooks/fsmonitor/textconv/external-diff are code execution from
    // repo contents: a cloned repo's .git/config + .gitattributes
    // must not run anything when the agent merely inspects or
    // commits it. Pin them off on every git invocation.
    " -c core.hooksPath=/dev/null -c core.fsmonitor=false" +
    " -c core.untrackedCache=false -c core.attributesFile=/dev/null" +
    " -c diff.external= -c credential.helper= " +
    gitArgs.map(shellQuote).join(" ");
  return runJailed(ctx, cwd, command, {
    network: false, // local operations only, even if exec network is on
    env: GIT_ENV,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
  }, execFn);
}

/**
 * "repo" when git works here, "not-repo" when there is no repository,
 * otherwise git's own error — a broken git/jail combination must not be
 * misreported to the user as "not a repository".
 */
async function repoState(
  ctx: ToolContext, cwd: string, execFn: CodeExecFn = execCommand
): Promise<"repo" | "not-repo" | string> {
  const result = await git(ctx, cwd, ["rev-parse", "--is-inside-work-tree"], {}, execFn);
  if (result.code === 0 && result.stdout.trim() === "true") return "repo";
  const hasGitDir = await stat(join(cwd, ".git")).then(() => true, () => false);
  if (!hasGitDir) return "not-repo";
  const detail = (result.stderr || result.stdout).trim().split("\n").filter(Boolean).slice(-1)[0];
  return "git failed in this directory" + (detail ? ": " + detail.slice(0, 300) : "");
}

async function requireRepo(
  ctx: ToolContext, cwd: string, rel: string, execFn: CodeExecFn = execCommand
): Promise<void> {
  const state = await repoState(ctx, cwd, execFn);
  if (state === "repo") return;
  throw new ToolError(state === "not-repo" ? "not a git repository: " + rel : state);
}

async function gitStatus(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const operatorRoot = isOperatorRoot(ctx, project.abs);
  const state = await repoState(ctx, project.abs, execFn);
  if (state !== "repo") {
    return {
      root: project.rel, isRepo: false,
      ...(state === "not-repo"
        ? { note: "not a git repository — git init via exec if the user wants version control here" }
        : { error: state })
    };
  }
  const branchResult = await git(ctx, project.abs, ["branch", "--show-current"], {}, execFn);
  const statusResult = await git(ctx, project.abs, ["status", "--porcelain=v1", "--branch"], {}, execFn);
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  let ahead = 0;
  let behind = 0;
  for (const line of statusResult.stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      ahead = Number(/ahead (\d+)/.exec(line)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(line)?.[1] ?? 0);
      continue;
    }
    const x = line[0] as string;
    const y = line[1] as string;
    const path = line.slice(3);
    if (isScratchPath(path)) continue;
    if (operatorRoot && isAccountsPath(path.replace(/^"|"$/g, ""))) continue;
    if (x === "?" && y === "?") untracked.push(path);
    else {
      if (x !== " " && x !== "?") staged.push(path);
      if (y !== " ") unstaged.push(path);
    }
  }
  const cap = (list: string[]) => list.slice(0, 100);
  return {
    root: project.rel,
    isRepo: true,
    branch: branchResult.stdout.trim() || "(detached HEAD)",
    ...(ahead || behind ? { ahead, behind } : {}),
    clean: staged.length + unstaged.length + untracked.length === 0,
    staged: cap(staged),
    unstaged: cap(unstaged),
    untracked: cap(untracked),
    counts: { staged: staged.length, unstaged: unstaged.length, untracked: untracked.length }
  };
}

async function gitDiff(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const operatorRoot = isOperatorRoot(ctx, project.abs);
  await requireRepo(ctx, project.abs, project.rel, execFn);
  const staged = args.staged === true;
  const maxChars = clampInt(numberArg(args, "max_chars", 24000), 500, 120000);
  const pathspec: string[] = [];
  if (typeof args.file === "string" && args.file) {
    // Validate confinement; the pathspec itself is relative to the repo dir.
    await resolveEditPath(ctx, join(project.rel === "." ? "" : project.rel, args.file));
    pathspec.push("--", args.file);
  }
  const base = ["diff", "--no-ext-diff", "--no-textconv", ...(staged ? ["--cached"] : [])];
  // Secret-looking files never enter results: enumerate changed
  // files first and diff only the non-secret ones explicitly.
  let effectivePathspec = pathspec;
  let excludedSecrets: string[] = [];
  if (pathspec.length === 0) {
    const names = await git(ctx, project.abs, [...base, "--name-only", "-z"], {}, execFn);
    const changed = names.stdout.split("\0").filter(Boolean);
    excludedSecrets = changed.filter((file) => isSecretPath(file));
    const visible = changed.filter(
      (file) =>
        !isSecretPath(file) && !isScratchPath(file) && !(operatorRoot && isAccountsPath(file))
    );
    if (visible.length > 0) effectivePathspec = ["--", ...visible.slice(0, 500)];
    else if (changed.length > 0) effectivePathspec = ["--", ":(literal).blud-no-visible-files"];
  }
  const statResult = await git(ctx, project.abs, [...base, "--stat", ...effectivePathspec], {}, execFn);
  const diffResult = await git(ctx, project.abs, [...base, ...effectivePathspec], {}, execFn);
  const diff = diffResult.stdout;
  return {
    root: project.rel,
    staged,
    stat: statResult.stdout.trim(),
    diff: diff.length > maxChars ? diff.slice(0, maxChars) + "\n… (diff truncated)" : diff,
    ...(diff.length > maxChars ? { truncated: true } : {}),
    ...(excludedSecrets.length ? { excludedSecretFiles: excludedSecrets } : {}),
    empty: diff.trim().length === 0
  };
}

async function gitCommit(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  const operatorRoot = isOperatorRoot(ctx, project.abs);
  const message = stringArg(args, "message").trim();
  if (!message) throw new ToolError("commit message must not be empty");
  if (message.length > 2000) throw new ToolError("commit message too long (max 2000 chars)");
  await requireRepo(ctx, project.abs, project.rel, execFn);

  let paths: string[] | undefined;
  if (args.paths !== undefined) {
    if (!Array.isArray(args.paths) || args.paths.some((p) => typeof p !== "string")) {
      throw new ToolError("paths must be an array of strings");
    }
    paths = args.paths as string[];
    if (paths.length === 0) throw new ToolError("paths must not be empty (omit it to commit all changes)");
    for (const path of paths) {
      if (operatorRoot && isAccountsPath(path.replace(/^\.\//, ""))) {
        throw new ToolError("refusing to commit tenant workspace files: " + path);
      }
      if (isSecretPath(path)) throw new ToolError("refusing to commit a secret-looking file: " + path);
      await resolveEditPath(ctx, join(project.rel === "." ? "" : project.rel, path));
    }
  } else {
    // add -A would sweep up secrets the user forgot to .gitignore; refuse
    // and let them fix .gitignore (or commit explicit paths) instead.
    const status = await git(ctx, project.abs, ["status", "--porcelain=v1"], {}, execFn);
    const secrets = status.stdout.split("\n")
      .map((line) => line.slice(3).replace(/^"|"$/g, ""))
      .filter(
        (path) =>
          path && !isScratchPath(path) && isSecretPath(path) &&
          !(operatorRoot && isAccountsPath(path))
      );
    if (secrets.length > 0) {
      throw new ToolError(
        "refusing to commit secret-looking file(s): " + secrets.join(", ") +
        " — add them to .gitignore or pass explicit paths"
      );
    }
  }

  // Secrets already staged before this call would ride along in the
  // commit; refuse up front instead of resetting the user's index.
  const preStaged = await git(ctx, project.abs, ["diff", "--cached", "--name-only", "-z"], {}, execFn);
  const preAccounts = operatorRoot
    ? preStaged.stdout.split("\0").filter((file) => file && isAccountsPath(file))
    : [];
  if (preAccounts.length > 0) {
    throw new ToolError(
      "refusing to commit: tenant workspace file(s) already staged: " +
        preAccounts.slice(0, 10).join(", ") + " — unstage them first"
    );
  }
  const preSecrets = preStaged.stdout.split("\0").filter((file) => file && isSecretPath(file));
  if (preSecrets.length > 0) {
    throw new ToolError(
      "refusing to commit: secret-looking file(s) already staged: " + preSecrets.join(", ") +
      " — unstage them first"
    );
  }
  const add = await git(ctx, project.abs, ["add", ...(paths ? ["--", ...paths] : ["-A", "--", "."])], {}, execFn);
  if (add.code !== 0) throw new ToolError("git add failed: " + (add.stderr || add.stdout).trim().slice(0, 500));
  if (!paths) {
    // Jail scratch dirs are never committed (literal pathspecs mean
    // :(exclude) magic is unavailable, so unstage them after add -A).
    // Same for accounts/ at the operator root: tenant workspaces must
    // never ride along in an operator commit.
    await git(ctx, project.abs, [
      "reset", "--quiet", "--", ".tmp", ".npm", ...(operatorRoot ? ["accounts"] : [])
    ], {}, execFn);
  }

  const stagedNames = await git(ctx, project.abs, ["diff", "--cached", "--name-only"], {}, execFn);
  const files = stagedNames.stdout.split("\n").filter(Boolean);
  if (files.length === 0) {
    throw new ToolError("nothing to commit — working tree is clean (or the given paths are unchanged)");
  }
  const stagedAccounts = operatorRoot ? files.filter((path) => isAccountsPath(path)) : [];
  if (stagedAccounts.length > 0) {
    await git(ctx, project.abs, ["reset", "--quiet", "--", ...stagedAccounts], {}, execFn);
    throw new ToolError(
      "refusing to commit tenant workspace file(s): " + stagedAccounts.slice(0, 10).join(", ")
    );
  }
  const stagedSecrets = files.filter((path) => isSecretPath(path));
  if (stagedSecrets.length > 0) {
    // Unstage only the secret paths this add introduced; never wipe
    // the user's whole index.
    await git(ctx, project.abs, ["reset", "--quiet", "--", ...stagedSecrets], {}, execFn);
    throw new ToolError("refusing to commit secret-looking file(s): " + stagedSecrets.join(", "));
  }

  // Fresh workspaces often have no git identity; fall back to a blud
  // identity for this commit only (never writes git config).
  const nameResult = await git(ctx, project.abs, ["config", "user.name"], {}, execFn);
  const emailResult = await git(ctx, project.abs, ["config", "user.email"], {}, execFn);
  const identityArgs: string[] = [];
  let author: string | undefined;
  if (!nameResult.stdout.trim() || !emailResult.stdout.trim()) {
    identityArgs.push("-c", "user.name=blud", "-c", "user.email=blud@localhost");
    author = "blud <blud@localhost> (fallback identity — no git user configured)";
  }
  const commit = await git(ctx, project.abs, [
    ...identityArgs, "-c", "commit.gpgsign=false", "commit", "-m", message
  ], {}, execFn);
  if (commit.code !== 0) {
    throw new ToolError(
      "git commit failed: " + (commit.stderr || commit.stdout).trim().slice(0, 1000)
    );
  }
  const head = await git(ctx, project.abs, ["rev-parse", "--short", "HEAD"], {}, execFn);
  return {
    root: project.rel,
    committed: true,
    commit: head.stdout.trim(),
    message,
    files: files.slice(0, 100),
    ...(author ? { author } : {}),
    note: "committed locally only — pushing is a user-confirmed console action, not a tool"
  };
}

async function gitLog(
  args: Record<string, unknown>, ctx: ToolContext, execFn: CodeExecFn = execCommand
): Promise<unknown> {
  const project = await resolveProjectDir(ctx, args);
  await requireRepo(ctx, project.abs, project.rel, execFn);
  const limit = clampInt(numberArg(args, "limit", 20), 1, 200);
  const result = await git(ctx, project.abs, [
    "log", "--no-ext-diff", "--no-textconv", "-n", String(limit), "--date=iso-strict",
    "--pretty=format:%h%x1f%an%x1f%ad%x1f%s"
  ], {}, execFn);
  if (result.code !== 0) {
    // Empty repo (no commits yet) lands here.
    return { root: project.rel, commits: [], note: "no commits yet" };
  }
  const commits = result.stdout.split("\n").filter(Boolean).map((line) => {
    const [hash, author, date, subject] = line.split("\x1f");
    return { hash, author, date, subject };
  });
  return { root: project.rel, commits };
}

/* ------------------------------------------------------------------ */
/* registration                                                        */
/* ------------------------------------------------------------------ */

const PATH_ARG = {
  type: "string",
  description: "Workspace-relative project directory (default: workspace root)."
} as const;

/** Register the code tools (lazy "code" group). See skills/coding.md. */
export function registerCodeTools(
  registry: ToolRegistry, execFn: CodeExecFn = execCommand
): void {
  registry.register({
    name: "repo_map",
    description:
      "Map a codebase in the workspace before touching it: file tree, language stats (files/lines), entry points (package.json scripts + dependencies, main/index/server files, Docker/Makefile), symbol outline (functions/classes/exports per file) and an imports summary (internal edges sample + external packages). Bounded output; pass path for a subdirectory project.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        path: PATH_ARG,
        max_files: { type: "number", description: "File walk cap (default 5000, max 20000)." },
        max_depth: { type: "number", description: "Tree depth cap (default 6)." },
        include_symbols: { type: "boolean", description: "Include the symbol outline (default true)." }
      },
      required: []
    },
    run: repoMap
  });

  registry.register({
    name: "code_search",
    description:
      "Grep the workspace codebase: literal text by default, or regex with regex:true. Supports a glob filter (e.g. 'src/**/*.ts' or '*.py'), context lines, and result caps. Skips node_modules/.git, binaries and secret files. Use before editing to find every call site.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text (or regex) to search for." },
        regex: { type: "boolean", description: "Treat pattern as a regular expression." },
        case_sensitive: { type: "boolean", description: "Default false." },
        glob: { type: "string", description: "Only search matching files, e.g. 'src/**/*.ts'." },
        context: { type: "number", description: "Context lines around each match (0-5)." },
        max_results: { type: "number", description: "Match cap (default 100, max 500)." },
        path: PATH_ARG
      },
      required: ["pattern"]
    },
    run: codeSearch
  });

  registry.register({
    name: "symbol_search",
    description:
      "Find where a symbol (function/class/variable) is defined and everywhere it is referenced in the workspace. Use before renaming or changing a signature.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Plain identifier, e.g. 'createUser'." },
        glob: { type: "string", description: "Only search matching files." },
        max_results: { type: "number", description: "Reference cap (default 100, max 500)." },
        path: PATH_ARG
      },
      required: ["symbol"]
    },
    run: symbolSearch
  });

  registry.register({
    name: "file_edit",
    description:
      "Precisely edit code files — the way to change existing code (prefer over fs_write). One of: {path, find, replace} exact-text replacement (refuses ambiguous matches unless replace_all:true), {path, create} for a new file, edits:[...] for a multi-file batch (all-or-nothing), or diff: a unified diff to apply (context must match exactly). Returns the applied diff per file for the user to review. Paths are workspace-relative; secret files are refused.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path (single-edit mode)." },
        find: { type: "string", description: "Exact existing text to replace (copy it verbatim, with enough context to be unique)." },
        replace: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence of find." },
        create: { type: "string", description: "Content for a NEW file at path (refused if it exists)." },
        edits: {
          type: "array",
          description: "Batch of {path, find, replace, replace_all?} / {path, create} edits, applied all-or-nothing.",
          items: { type: "object" }
        },
        diff: { type: "string", description: "Unified diff (git-style a/ b/ paths; /dev/null creates/deletes) to apply." }
      },
      required: []
    },
    run: fileEdit
  });

  registry.register({
    name: "diagnostics",
    description:
      "Check code for errors without running it: JSON parse, node --check on JS, python -m py_compile on Python, and tsc --noEmit when the workspace has its own TypeScript + tsconfig. Returns structured errors (file/line/message). Run after every edit. path may be a project directory or a single file.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Project directory or single file (default workspace root)." },
        timeout_ms: { type: "number", description: "Timeout for subprocess checks." }
      },
      required: []
    },
    run: (args, ctx) => diagnostics(args, ctx, execFn)
  });

  registry.register({
    name: "test_run",
    description:
      "Run the project's tests (or build/lint/typecheck script) jailed in the workspace: detects package.json scripts, else pytest. Returns pass/fail summary, failing excerpts and capped output. Iterate on failures until green; never claim tests pass without this result.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description: "package.json script to run: test (default), build, lint, typecheck, check, …"
        },
        path: PATH_ARG,
        timeout_ms: { type: "number", description: "Timeout (clamped to the operator ceiling)." }
      },
      required: []
    },
    run: (args, ctx) => testRun(args, ctx, execFn)
  });

  registry.register({
    name: "git_status",
    description:
      "Git status of a workspace project: branch, ahead/behind, staged/unstaged/untracked files. Local only.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: { type: "object", properties: { path: PATH_ARG }, required: [] },
    run: (args, ctx) => gitStatus(args, ctx, execFn)
  });

  registry.register({
    name: "git_diff",
    description:
      "Show uncommitted changes (or staged with staged:true) as a stat summary plus capped unified diff. Optionally one file.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        path: PATH_ARG,
        staged: { type: "boolean", description: "Diff the index instead of the working tree." },
        file: { type: "string", description: "Only this file (relative to path)." },
        max_chars: { type: "number", description: "Diff cap (default 24000, max 120000)." }
      },
      required: []
    },
    run: (args, ctx) => gitDiff(args, ctx, execFn)
  });

  registry.register({
    name: "git_commit",
    description:
      "Stage and commit locally with a message (all changes, or only the given paths). Refuses secret files (.env, keys). There is no push tool — pushing is user-confirmed in the console. Commit only when the user asked or the workflow calls for it, after tests pass.",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "Commit message (imperative, explains why)." },
        paths: {
          type: "array", items: { type: "string" },
          description: "Only stage these paths (relative to path); default stages everything."
        },
        path: PATH_ARG
      },
      required: ["message"]
    },
    run: (args, ctx) => gitCommit(args, ctx, execFn)
  });

  registry.register({
    name: "git_log",
    description: "Recent local commits (hash, author, date, subject).",
    group: CODE_GROUP,
    keywords: CODE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        path: PATH_ARG,
        limit: { type: "number", description: "Commits to return (default 20, max 200)." }
      },
      required: []
    },
    run: (args, ctx) => gitLog(args, ctx, execFn)
  });
}
