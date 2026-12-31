import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { browserManager, type BrowserManager } from "../browser.js";
import { stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Browser tools: drive a real headless browser (remote CDP provider
 * chain, or local Chromium) — open pages, snapshot interactive
 * elements as refs, click/type by ref, screenshot to artifacts/.
 *
 * One session per account scope (accountId, else "operator"), so
 * accounts never share a page or its cookies; delegate/cron
 * sessions get their own scope so parallel children browse
 * independently. Operations on one session are serialized FIFO by
 * the manager. Password and card fields are refused by the
 * manager; see skills/browser.md for the
 * workflow and the credential-pause rule.
 */

const BROWSER_KEYWORDS = [
  "browser", "website", "web site", "open page", "open the page", "click",
  "screenshot", "login site", "sign in to", "log in to", "navigate",
  "webpage", "web page", "browse", "fill in the form", "submit the form"
];

function scopeOf(ctx: ToolContext): string {
  const account = ctx.accountId ?? "operator";
  // Delegate/cron/background sessions get their OWN browser session
  // so parallel children browse independently instead of serializing
  // on (and hijacking) the parent chat's page. Ordinary chats share
  // the account session, so "open X" then "click Y" across chats
  // keeps working. Idle timeout reaps child sessions.
  if ((ctx.channel === "delegate" || ctx.channel === "cron") && ctx.sessionId) {
    return account + ":" + ctx.channel + ":" + ctx.sessionId;
  }
  return account;
}

function refArg(args: Record<string, unknown>): string {
  const raw = args.ref;
  const ref = typeof raw === "number" ? String(raw) : stringArg(args, "ref").trim();
  if (ref === "" || ref.length > 32) {
    throw new ToolError("argument ref must be an element ref from browser_snapshot (like e3)");
  }
  return ref;
}

/** Store table holding captured preview frames per chat session, so
 * the in-chat Browser card survives reload with its picture+title.
 * Kept out of message history: base64 in tool results would bloat
 * model context and break JSON parsing when capped. */
export const BROWSER_FRAMES_TABLE = "browser_frames";
const FRAME_MAX_CHARS = 450_000;
const FRAMES_PER_SESSION = 20;

export interface BrowserFrameRecord {
  id: string;
  sessionId: string;
  accountId?: string;
  url: string;
  title: string;
  image: string;
  createdAt: string;
}

/** Best-effort: capture the current frame and persist it for history.
 * Never fails the tool call that triggered it. */
async function persistFrame(
  manager: BrowserManager,
  ctx: ToolContext
): Promise<void> {
  if (!ctx.sessionId) return;
  try {
    const preview = await manager.preview(scopeOf(ctx));
    if (!preview || !preview.image || preview.image.length > FRAME_MAX_CHARS) return;
    const record: BrowserFrameRecord = {
      id: "frame-" + randomUUID(),
      sessionId: ctx.sessionId,
      ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
      url: preview.url,
      title: preview.title,
      image: preview.image,
      createdAt: new Date().toISOString()
    };
    await ctx.store.put(BROWSER_FRAMES_TABLE, record);
    const mine = (await ctx.store.list<BrowserFrameRecord>(BROWSER_FRAMES_TABLE))
      .filter((row) => row.sessionId === ctx.sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const old of mine.slice(0, Math.max(0, mine.length - FRAMES_PER_SESSION))) {
      await ctx.store.remove(BROWSER_FRAMES_TABLE, old.id).catch(() => undefined);
    }
  } catch {
    // Frame persistence is presentation only; the tool result stands.
  }
}

export function registerBrowserTools(
  registry: ToolRegistry,
  manager: BrowserManager = browserManager
): void {
  // Config is re-read per call (passed into the manager, which
  // applies it inside the per-account lock) so env/config changes
  // take effect without losing live sessions or provider cooldowns,
  // and a queued delegate turn never runs under another turn's config.

  registry.register({
    name: "browser_open",
    description:
      "Open a URL in a real headless browser (reusing this account's session) and return a snapshot: page text plus interactive elements with refs (e1, e2, ...) for browser_click/browser_type. Public http(s) URLs only. Use for sites that need JavaScript, clicking, or forms; use web_read for plain reading.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) URL to open (bare domains get https://)." }
      },
      required: ["url"]
    },
    async run(args, ctx) {
      let url = stringArg(args, "url").trim();
      if (url === "") throw new ToolError("argument url must not be empty");
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = "https://" + url;
      const result = await manager.open(scopeOf(ctx), url, ctx.config);
      await persistFrame(manager, ctx);
      return result;
    }
  });

  registry.register({
    name: "browser_snapshot",
    description:
      "Snapshot the current browser page: URL, title, visible text (capped), and interactive elements with refs for browser_click/browser_type. Refs go stale after navigation — snapshot again before acting. Password fields are marked password:true and must never be typed into.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      return manager.snapshot(scopeOf(ctx), ctx.config);
    }
  });

  registry.register({
    name: "browser_click",
    description:
      "Click an element by its ref from the latest browser_snapshot, then return the resulting snapshot. If the click leads to a sign-in or payment step, stop and ask the user to complete it themselves.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element ref from browser_snapshot, e.g. e3." }
      },
      required: ["ref"]
    },
    async run(args, ctx) {
      const result = await manager.click(scopeOf(ctx), refArg(args), ctx.config);
      await persistFrame(manager, ctx);
      return result;
    }
  });

  registry.register({
    name: "browser_type",
    description:
      "Type text into a field by ref from the latest browser_snapshot; submit=true presses Enter after. Refuses password and payment-card fields — never ask the user for passwords, one-time codes, or card numbers; ask them to sign in or pay themselves.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Field ref from browser_snapshot, e.g. e2." },
        text: { type: "string", description: "Text to enter (replaces the field's current value)." },
        submit: { type: "boolean", description: "Press Enter after typing (default false)." }
      },
      required: ["ref", "text"]
    },
    async run(args, ctx) {
      const text = stringArg(args, "text");
      if (text.length > 20000) throw new ToolError("argument text must be 20000 characters or fewer");
      const result = await manager.type(scopeOf(ctx), refArg(args), text, args.submit === true, ctx.config);
      await persistFrame(manager, ctx);
      return result;
    }
  });

  registry.register({
    name: "browser_screenshot",
    description:
      "Screenshot the current browser page (PNG, capped at 5MB) into artifacts/ in the workspace. Returns its path and an authenticated downloadPath to share with the user.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      const shot = await manager.screenshot(scopeOf(ctx), ctx.config);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const path = "artifacts/browser-" + stamp + "-" + randomUUID().slice(0, 8) + ".png";
      await mkdir(join(ctx.workspaceDir, "artifacts"), { recursive: true });
      await writeFile(join(ctx.workspaceDir, path), shot.data);
      return {
        path,
        bytes: shot.bytes,
        provider: shot.provider,
        downloadPath: "/v1/files/download?path=" + encodeURIComponent(path),
        note: "Screenshot saved in the workspace; share downloadPath with the user to view it."
      };
    }
  });

  registry.register({
    name: "browser_eval",
    description:
      "Evaluate a short JavaScript expression in the current page and return its JSON-safe result (truncated). Guarded: no cookies, web storage, fetch/XHR/WebSocket, eval, or dynamic import. Prefer browser_snapshot/click/type; use eval only to read page state snapshots miss.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        expression: {
          type: "string",
          description: "JavaScript expression, 8000 characters or fewer, e.g. document.title."
        }
      },
      required: ["expression"]
    },
    async run(args, ctx) {
      const result = await manager.evaluate(scopeOf(ctx), stringArg(args, "expression"), ctx.config);
      return { result };
    }
  });

  registry.register({
    name: "browser_close",
    description:
      "Close this account's browser session (page, cookies, provider slot). Sessions also close automatically after idle timeout.",
    group: "browser",
    keywords: BROWSER_KEYWORDS,
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      const closed = await manager.closeSession(scopeOf(ctx), undefined, ctx.config);
      return { closed, note: closed ? "Browser session closed." : "No browser session was open." };
    }
  });
}
