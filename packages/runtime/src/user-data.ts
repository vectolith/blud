/**
 * Console user-data shapes + pure helpers behind the /v1 uploads,
 * projects, settings, session-meta, memory/personal panels, artifacts
 * and usage endpoints (routes live in server.ts).
 *
 * Tenancy: every record carries accountId exactly like memories and
 * personal records — absent means operator scope, and the server only
 * ever returns rows whose scope equals the caller's. Session metadata
 * (title/pinned/archived/project) lives in its own "session_meta"
 * collection keyed by session id, so core's SessionRecord and its
 * persist path stay untouched. All collections ride the encrypted
 * SQLite snapshot backup; upload FILES live in the account workspace
 * (uploads/) like documents/ today, so they share the workspace's
 * durability story, not the store's.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { readdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { inflateSync } from "node:zlib";

export const UPLOADS_TABLE = "uploads";
export const PROJECTS_TABLE = "projects";
export const SETTINGS_TABLE = "account_settings";
export const SESSION_META_TABLE = "session_meta";
export const HEARTBEAT_TABLE = "heartbeat_state";

export type UploadKind = "image" | "text" | "pdf";

export interface UploadRecord {
  id: string;
  accountId?: string;
  name: string;
  mime: string;
  size: number;
  kind: UploadKind;
  /** Workspace-relative path, e.g. "uploads/up_x-photo.png". */
  path: string;
  createdAt: string;
  /** Extracted text for text/pdf uploads (bounded); absent when unextracted. */
  text?: string;
  /** PDF only: false when naive extraction found no usable text. */
  extracted?: boolean;
}

export interface ProjectRecord {
  id: string;
  accountId?: string;
  name: string;
  instructions: string;
  createdAt: string;
  updatedAt: string;
}

export type Proactivity = "off" | "quiet" | "proactive";
export type CautionSetting = "cautious" | "balanced" | "autonomous";

export interface SettingsRecord {
  /** Account id, or "operator" for the operator scope. */
  id: string;
  accountId?: string;
  customInstructions: string;
  persona?: string;
  showTools?: boolean;
  /** Name the user gave the assistant (absent = default). */
  assistantName?: string;
  /** Mascot variant key, persisted server-side. Default "classic". */
  mascotVariant?: string;
  /** Heartbeat dial. Default "quiet" (overdue only). */
  proactivity?: Proactivity;
  /** Approval dial. Default "balanced". */
  caution?: CautionSetting;
  /** Daily briefing opt-in. Default false. */
  morningBriefing?: boolean;
  updatedAt: string;
}

export interface SessionMetaRecord {
  /** Session id. */
  id: string;
  accountId?: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  projectId?: string;
  /** "main" = the scope's one persistent main chat; absent = side chat. */
  kind?: "main" | "side";
  /** User tags for organising/filtering chats (normalised, max 8). */
  tags?: string[];
  updatedAt: string;
}

export const FEEDBACK_TABLE = "message_feedback";

/** One thumbs up/down on an assistant reply; id = sessionId:messageKey. */
export interface FeedbackRecord {
  id: string;
  accountId?: string;
  sessionId: string;
  messageKey: string;
  rating: 1 | -1;
  updatedAt: string;
}

/** Normalise user tags: lowercase, trimmed, deduped, max 8 x 24 chars. Null = invalid input. */
export function normalizeTags(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return null;
    const tag = raw.trim().toLocaleLowerCase().replace(/\s+/g, "-").slice(0, 24);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length > 8) return null;
  }
  return out;
}

export interface ImportedMessage { role: "user" | "assistant"; content: string; createdAt?: string }
export interface ImportedConversation { title: string; messages: ImportedMessage[] }

const IMPORT_MAX_CONVERSATIONS = 50;
const IMPORT_MAX_MESSAGES = 500;
const IMPORT_MAX_CHARS = 200_000;

function importText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) =>
      typeof part === "string" ? part
      : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text : ""
    ).filter(Boolean).join("\n");
  }
  return "";
}

/**
 * Parse a conversation export from blud (own JSON export), ChatGPT
 * (conversations.json mapping tree) or Claude (chat_messages) into
 * plain title+messages. Unknown shapes yield no conversations;
 * everything is capped so one import cannot fill the free disk.
 */
export function parseImportedConversations(input: unknown): ImportedConversation[] {
  const list = Array.isArray(input) ? input : input && typeof input === "object" ? [input] : [];
  const out: ImportedConversation[] = [];
  for (const raw of list.slice(0, IMPORT_MAX_CONVERSATIONS)) {
    if (!raw || typeof raw !== "object") continue;
    const conv = raw as Record<string, unknown>;
    const title = (typeof conv.title === "string" ? conv.title
      : typeof conv.name === "string" ? conv.name : "").trim().slice(0, 200);
    const messages: ImportedMessage[] = [];
    let chars = 0;
    const push = (role: unknown, content: string, at?: unknown) => {
      const r = role === "human" ? "user" : role;
      if ((r !== "user" && r !== "assistant") || !content.trim()) return;
      if (messages.length >= IMPORT_MAX_MESSAGES || chars >= IMPORT_MAX_CHARS) return;
      const text = content.slice(0, IMPORT_MAX_CHARS - chars);
      chars += text.length;
      const createdAt = typeof at === "number" && at > 0 ? new Date(at * 1000).toISOString()
        : typeof at === "string" && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : undefined;
      messages.push({ role: r, content: text, ...(createdAt ? { createdAt } : {}) });
    };
    if (Array.isArray(conv.messages)) {
      for (const m of conv.messages) {
        if (!m || typeof m !== "object") continue;
        const msg = m as Record<string, unknown>;
        push(msg.role, importText(msg.content ?? msg.text), msg.createdAt ?? msg.create_time);
      }
    } else if (Array.isArray(conv.chat_messages)) {
      for (const m of conv.chat_messages) {
        if (!m || typeof m !== "object") continue;
        const msg = m as Record<string, unknown>;
        push(msg.sender, importText(msg.text ?? msg.content), msg.created_at);
      }
    } else if (conv.mapping && typeof conv.mapping === "object") {
      const nodes = Object.values(conv.mapping as Record<string, unknown>)
        .filter((n): n is Record<string, unknown> => !!n && typeof n === "object")
        .sort((a, b) => {
          const at = (a.message as { create_time?: number } | undefined)?.create_time ?? 0;
          const bt = (b.message as { create_time?: number } | undefined)?.create_time ?? 0;
          return at - bt;
        });
      for (const node of nodes) {
        const msg = node.message as Record<string, unknown> | undefined;
        if (!msg) continue;
        const author = msg.author as { role?: unknown } | undefined;
        const content = msg.content as { parts?: unknown } | undefined;
        push(author?.role, importText(content?.parts), msg.create_time);
      }
    }
    if (messages.length) out.push({ title: title || "Imported chat", messages });
  }
  return out;
}

export const UPLOAD_LIMITS = {
  image: 4 * 1024 * 1024,
  pdf: 10 * 1024 * 1024,
  text: 4 * 1024 * 1024,
  /** Per-scope totals, so one account cannot fill the free disk. */
  maxFiles: 500,
  maxTotalBytes: 250 * 1024 * 1024
} as const;

/** Stored extracted-text cap; chat attachment text is capped again. */
export const EXTRACTED_TEXT_CAP = 200_000;

const IMAGE_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go",
  ".rs", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".sh",
  ".bash", ".zsh", ".html", ".htm", ".css", ".xml", ".yaml", ".yml",
  ".toml", ".ini", ".sql", ".log"
]);

export interface ClassifiedUpload {
  kind: UploadKind;
  mime: string;
  limit: number;
}

/**
 * Decide what an upload is from its declared mime + filename, or null
 * when the type is not accepted. The caller still verifies magic bytes
 * (verifyUploadBytes) — a declared type is a claim, not proof.
 */
export function classifyUpload(name: string, mime: string): ClassifiedUpload | null {
  const declared = mime.split(";")[0]?.trim().toLocaleLowerCase() ?? "";
  const ext = extname(name).toLocaleLowerCase();
  if (declared in IMAGE_MIMES) return { kind: "image", mime: declared, limit: UPLOAD_LIMITS.image };
  if (declared === "application/pdf" || ext === ".pdf") {
    return { kind: "pdf", mime: "application/pdf", limit: UPLOAD_LIMITS.pdf };
  }
  const textMime =
    declared.startsWith("text/") ||
    declared === "application/json" ||
    declared === "application/javascript" ||
    declared === "application/typescript" ||
    declared === "application/x-sh" ||
    declared === "";
  if (textMime && (TEXT_EXTENSIONS.has(ext) || declared.startsWith("text/") || declared === "application/json")) {
    return { kind: "text", mime: declared || "text/plain", limit: UPLOAD_LIMITS.text };
  }
  return null;
}

/** Magic-byte / decodability check per kind. False = reject the upload. */
export function verifyUploadBytes(kind: UploadKind, mime: string, bytes: Buffer): boolean {
  if (kind === "image") {
    if (mime === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (mime === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8;
    if (mime === "image/gif") return bytes.subarray(0, 4).toString("latin1") === "GIF8";
    if (mime === "image/webp") {
      return bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
    }
    return false;
  }
  if (kind === "pdf") return bytes.subarray(0, 5).toString("latin1") === "%PDF-";
  // Text must be decodable UTF-8 with no NUL bytes (binary in disguise).
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Safe display/stored filename: basename only, no separators or controls. */
export function sanitizeUploadName(name: string, fallbackExt: string): string {
  const cleaned = basename(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : "upload" + fallbackExt;
}

/**
 * Best-effort naive PDF text extraction: inflate FlateDecode streams
 * and pull literal strings out of Tj/TJ text-showing operators. This
 * handles simple generated PDFs; scanned/encoded-font PDFs yield
 * little or nothing, and the caller marks those extracted:false
 * rather than pretending. Returns "" when nothing usable was found.
 */
export function extractPdfText(bytes: Buffer): string {
  const latin = bytes.toString("latin1");
  const pieces: string[] = [];
  let cursor = 0;
  let streams = 0;
  while (cursor < latin.length && streams < 200) {
    streams += 1;
    const start = latin.indexOf("stream", cursor);
    if (start === -1) break;
    // "endstream" contains "stream"; skip those matches.
    if (latin.slice(Math.max(0, start - 3), start) === "end") {
      cursor = start + 6;
      continue;
    }
    let dataStart = start + 6;
    if (latin[dataStart] === "\r") dataStart += 1;
    if (latin[dataStart] === "\n") dataStart += 1;
    const end = latin.indexOf("endstream", dataStart);
    if (end === -1) break;
    let dataEnd = end;
    if (latin[dataEnd - 1] === "\n") dataEnd -= 1;
    if (latin[dataEnd - 1] === "\r") dataEnd -= 1;
    const raw = bytes.subarray(dataStart, dataEnd);
    let content: string;
    try {
      content = inflateSync(raw, { maxOutputLength: 4 * 1024 * 1024 }).toString("latin1");
    } catch {
      content = raw.length <= 4 * 1024 * 1024 ? raw.toString("latin1") : "";
    }
    pieces.push(...pdfStreamText(content));
    cursor = end + 9;
    if (pieces.join(" ").length > EXTRACTED_TEXT_CAP) break;
  }
  return pieces
    .join(" ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, EXTRACTED_TEXT_CAP);
}

function pdfStreamText(content: string): string[] {
  const out: string[] = [];
  // Literal strings: ( ... ) with \-escapes and balanced parens.
  const literal = (from: number): { text: string; next: number } | null => {
    if (content[from] !== "(") return null;
    let depth = 1;
    let text = "";
    let i = from + 1;
    while (i < content.length && depth > 0) {
      const ch = content[i] as string;
      if (ch === "\\") {
        const next = content[i + 1] ?? "";
        if (next === "n") text += "\n";
        else if (next === "r" || next === "t") text += " ";
        else if (next >= "0" && next <= "7") {
          let octal = next;
          for (let k = 2; k <= 3 && content[i + k] >= "0" && content[i + k] <= "7"; k += 1) {
            octal += content[i + k];
          }
          text += String.fromCharCode(parseInt(octal, 8) & 0xff);
          i += octal.length + 1;
          continue;
        } else text += next;
        i += 2;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return { text, next: i + 1 };
      }
      text += ch;
      i += 1;
    }
    return null;
  };
  let i = 0;
  while (i < content.length) {
    if (content[i] === "(") {
      const parsed = literal(i);
      if (!parsed) break;
      // Only keep strings actually shown: followed (after optional
      // array closers/numbers) by Tj, TJ, ' or ".
      const tail = content.slice(parsed.next, parsed.next + 200);
      if (/^\s*(?:\]|\d|[-. ]|\([^)]*\))*\s*(Tj|TJ|'|")/.test(tail) || /^\s*\]/.test(tail)) {
        if (parsed.text.trim().length > 0) out.push(parsed.text);
      }
      i = parsed.next;
      continue;
    }
    // Line-break operators become newlines so paragraphs survive.
    if (content.startsWith("T*", i) || content.startsWith("Td", i) || content.startsWith("TD", i)) {
      out.push("\n");
      i += 2;
      continue;
    }
    i += 1;
  }
  return out;
}

/** Markdown export of a session transcript (user/assistant verbatim). */
export function sessionExportMarkdown(session: {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  messages: { role: string; content: string; name?: string }[];
}): string {
  const lines: string[] = [
    "# " + (session.title?.trim() || "blud conversation"),
    "",
    "_Exported from blud · created " + session.createdAt + " · updated " + session.updatedAt + "_",
    ""
  ];
  for (const message of session.messages) {
    if (message.role === "user") lines.push("## You", "", message.content, "");
    else if (message.role === "assistant") {
      if (message.content.trim().length > 0) lines.push("## blud", "", message.content, "");
    } else if (message.role === "tool") {
      lines.push("_Tool result" + (message.name ? " (" + message.name + ")" : "") + " omitted from export._", "");
    }
    // System messages are operator scaffolding, never exported.
  }
  return lines.join("\n");
}

export type ArtifactKind =
  | "document"
  | "spreadsheet"
  | "page"
  | "chart"
  | "app"
  | "file";

export interface ArtifactEntry {
  path: string;
  name: string;
  kind: ArtifactKind;
  /** Human label derived from the filename (extension stripped). */
  label: string;
  size: number;
  updatedAt: string;
}

const SPREADSHEET_EXT = new Set([".csv", ".tsv", ".xlsx", ".xls", ".ods"]);
const PAGE_EXT = new Set([".html", ".htm"]);
const DOCUMENT_EXT = new Set([
  ".md", ".markdown", ".txt", ".pdf", ".doc", ".docx", ".odt", ".rtf"
]);
const CHART_EXT = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/**
 * Refine an artifact's kind from its directory + extension. Directory
 * wins for apps/charts (where the tools write them); a spreadsheet or
 * page inside documents/ is still a spreadsheet/page, not a document.
 */
export function artifactKind(dir: string, name: string, isDirectory: boolean): ArtifactKind {
  if (isDirectory) return dir === "apps" ? "app" : "file";
  const ext = extname(name).toLocaleLowerCase();
  if (SPREADSHEET_EXT.has(ext)) return "spreadsheet";
  if (dir === "charts" || CHART_EXT.has(ext)) return "chart";
  if (PAGE_EXT.has(ext)) return "page";
  if (DOCUMENT_EXT.has(ext) || dir === "documents") return "document";
  if (dir === "apps") return "app";
  return "file";
}

/** "quarterly-report_final.md" -> "quarterly report final". */
export function artifactLabel(name: string): string {
  const base = name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
  return base.length > 0 ? base : name;
}

const ARTIFACT_DIRS = [
  { dir: "documents", kind: "document" },
  { dir: "apps", kind: "app" },
  { dir: "charts", kind: "chart" }
] as const;

const ARTIFACT_MAX_ENTRIES = 500;
const ARTIFACT_MAX_DEPTH = 3;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist"]);

/**
 * Scan a workspace's documents/, apps/ and charts/ (where the media
 * and app tools write). App directories collapse to one entry each
 * (size/mtime aggregated); documents/charts list per file. Symlinks
 * are skipped so a planted link cannot enumerate outside the workspace.
 */
export async function scanArtifacts(workspaceDir: string): Promise<ArtifactEntry[]> {
  const entries: ArtifactEntry[] = [];
  for (const { dir } of ARTIFACT_DIRS) {
    const root = join(workspaceDir, dir);
    const top = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of top) {
      if (entries.length >= ARTIFACT_MAX_ENTRIES) return sortArtifacts(entries);
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const rel = dir + "/" + entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const aggregate = await aggregateDir(join(root, entry.name), 1);
        if (aggregate) {
          entries.push({
            path: rel,
            name: entry.name,
            kind: artifactKind(dir, entry.name, true),
            label: artifactLabel(entry.name),
            size: aggregate.size,
            updatedAt: aggregate.updatedAt
          });
        }
      } else if (entry.isFile()) {
        const info = await stat(join(root, entry.name)).catch(() => undefined);
        if (info) {
          entries.push({
            path: rel,
            name: entry.name,
            kind: artifactKind(dir, entry.name, false),
            label: artifactLabel(entry.name),
            size: info.size,
            updatedAt: info.mtime.toISOString()
          });
        }
      }
    }
  }
  return sortArtifacts(entries);
}

function sortArtifacts(entries: ArtifactEntry[]): ArtifactEntry[] {
  return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function aggregateDir(
  dir: string,
  depth: number
): Promise<{ size: number; updatedAt: string } | undefined> {
  if (depth > ARTIFACT_MAX_DEPTH) return undefined;
  const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let size = 0;
  let newest = 0;
  let seen = false;
  for (const child of children) {
    if (child.isSymbolicLink() || SKIP_DIRS.has(child.name)) continue;
    const target = join(dir, child.name);
    if (child.isDirectory()) {
      const nested = await aggregateDir(target, depth + 1);
      if (nested) {
        seen = true;
        size += nested.size;
        newest = Math.max(newest, Date.parse(nested.updatedAt) || 0);
      }
    } else if (child.isFile()) {
      const info = await stat(target).catch(() => undefined);
      if (info) {
        seen = true;
        size += info.size;
        newest = Math.max(newest, info.mtimeMs);
      }
    }
  }
  if (!seen) {
    const info = await stat(dir).catch(() => undefined);
    if (!info) return undefined;
    return { size: 0, updatedAt: info.mtime.toISOString() };
  }
  return { size, updatedAt: new Date(newest).toISOString() };
}
