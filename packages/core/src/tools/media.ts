import { writeTextFile } from "@blud/computer/fs.js";
import { numberArg, stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Media/document tools: create downloadable documents, spreadsheets and
 * charts in the caller's workspace, plus image/QR URLs from free no-key
 * services. Files land in documents/ under ctx.workspaceDir, which is
 * already scoped per account, and are fetched back through the runtime's
 * authenticated GET /v1/files/download endpoint.
 */

const MAX_CONTENT_CHARS = 1_000_000;
const DOCUMENT_KEYWORDS = [
  "document", "write", "file", "download", "report", "markdown", "html",
  "spreadsheet", "csv", "chart", "graph", "export"
];
const IMAGE_KEYWORDS = ["image", "picture", "draw", "generate image", "photo", "illustration", "qr", "qr code"];

function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || "document";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Inline markdown on already-escaped text: code, bold, italic, safe links. */
function inlineHtml(escaped: string): string {
  escaped = escaped.replace(/\u0000/g, "");
  const codeSpans: string[] = [];
  let out = escaped.replace(/`([^`]+)`/g, (_match, code: string) => {
    codeSpans.push("<code>" + code + "</code>");
    return "\u0000" + (codeSpans.length - 1) + "\u0000";
  });
  // Only http(s)/mailto links become anchors; anything else (javascript:,
  // data:, ...) renders as its plain link text.
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, text: string, href: string) =>
    /^(https?:\/\/|mailto:)/i.test(href) ? '<a href="' + href + '">' + text + "</a>" : text
  );
  out = out
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return out.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? "");
}

/** Minimal, escape-first markdown -> HTML. Unknown constructs stay text. */
function markdownToHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const html: string[] = [];
  let list: "ul" | "ol" | undefined;
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      html.push("<p>" + paragraph.map((line) => inlineHtml(escapeHtml(line))).join("<br>\n") + "</p>");
      paragraph = [];
    }
  };
  const closeList = (): void => {
    if (list) html.push("</" + list + ">");
    list = undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) {
      flushParagraph();
      closeList();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      html.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      closeList();
      const level = (heading[1] ?? "#").length;
      html.push("<h" + level + ">" + inlineHtml(escapeHtml(heading[2] ?? "")) + "</h" + level + ">");
    } else if (bullet || numbered) {
      flushParagraph();
      const kind = bullet ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        html.push("<" + kind + ">");
        list = kind;
      }
      html.push("<li>" + inlineHtml(escapeHtml((bullet ?? numbered)?.[1] ?? "")) + "</li>");
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph();
      closeList();
      html.push("<hr>");
    } else if (/^\s*>\s?(.*)$/.test(line)) {
      flushParagraph();
      closeList();
      html.push("<blockquote>" + inlineHtml(escapeHtml(/^\s*>\s?(.*)$/.exec(line)?.[1] ?? "")) + "</blockquote>");
    } else if (line.trim() === "") {
      flushParagraph();
      closeList();
    } else {
      closeList();
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  closeList();
  return html.join("\n");
}

function htmlDocument(title: string, markdown: string): string {
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + escapeHtml(title) + "</title>",
    "<style>",
    "body{font-family:system-ui,-apple-system,sans-serif;line-height:1.6;max-width:44rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}",
    "pre{background:#f4f4f4;padding:1rem;overflow-x:auto;border-radius:.5rem}",
    "code{background:#f4f4f4;padding:.1em .3em;border-radius:.25rem}",
    "pre code{background:none;padding:0}",
    "blockquote{border-left:3px solid #ccc;margin-left:0;padding-left:1rem;color:#555}",
    "@media(prefers-color-scheme:dark){body{background:#111;color:#eee}pre,code{background:#222}}",
    "</style>",
    "</head>",
    "<body>",
    markdownToHtml(markdown),
    "</body>",
    "</html>",
    ""
  ].join("\n");
}

function csvCell(value: string | number): string {
  let text = String(value);
  // Spreadsheet formula injection: a string cell starting with =, +,
  // -, @ (or tab/CR before them) executes as a formula on open.
  if (typeof value === "string" && /^[\t\r ]*[=+\-@]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) || text !== text.trim()
    ? '"' + text.replace(/"/g, '""') + '"'
    : text;
}

async function writeDocument(
  ctx: ToolContext,
  title: string,
  extension: string,
  content: string
): Promise<{ path: string; bytes: number; downloadPath: string }> {
  const path = "documents/" + slugify(title) + "." + extension;
  const written = await writeTextFile(ctx.workspaceDir, path, content);
  return {
    path,
    bytes: written.bytes,
    downloadPath: "/v1/files/download?path=" + encodeURIComponent(path)
  };
}

function titleArg(args: Record<string, unknown>): string {
  const title = stringArg(args, "title").trim();
  if (title.length === 0) throw new ToolError("argument title must not be empty");
  if (title.length > 200) throw new ToolError("argument title must be 200 characters or fewer");
  return title;
}

function dimensionArg(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = numberArg(args, key, fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolError("argument " + key + " must be an integer between " + min + " and " + max);
  }
  return value;
}

function chartSvg(title: string, labels: string[], values: number[], type: "bar" | "line"): string {
  const width = 800;
  const height = 480;
  const margin = { top: 56, right: 24, bottom: 56, left: 72 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  let min = Math.min(0, ...values);
  let max = Math.max(0, ...values);
  if (min === max) max = min + 1;
  const y = (value: number): number => margin.top + plotH - ((value - min) / (max - min)) * plotH;
  const step = plotW / values.length;
  const center = (index: number): number => margin.left + step * (index + 0.5);
  const num = (value: number): string => String(Math.round(value * 100) / 100);
  const tickLabel = (value: number): string =>
    Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);

  const parts: string[] = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" viewBox="0 0 ' + width + " " + height + '" role="img">',
    "<title>" + escapeHtml(title) + "</title>",
    '<rect width="' + width + '" height="' + height + '" fill="#ffffff"/>',
    '<text x="' + width / 2 + '" y="34" text-anchor="middle" font-family="system-ui,sans-serif" font-size="20" font-weight="600" fill="#1a1a1a">' +
      escapeHtml(title) + "</text>"
  ];
  for (let tick = 0; tick <= 4; tick += 1) {
    const value = min + ((max - min) * tick) / 4;
    const ty = y(value);
    parts.push(
      '<line x1="' + margin.left + '" y1="' + num(ty) + '" x2="' + (width - margin.right) +
        '" y2="' + num(ty) + '" stroke="#e5e5e5"/>',
      '<text x="' + (margin.left - 8) + '" y="' + num(ty + 4) +
        '" text-anchor="end" font-family="system-ui,sans-serif" font-size="12" fill="#555">' +
        escapeHtml(tickLabel(value)) + "</text>"
    );
  }
  // Zero axis, emphasised when negative values push it off the bottom.
  parts.push(
    '<line x1="' + margin.left + '" y1="' + num(y(0)) + '" x2="' + (width - margin.right) +
      '" y2="' + num(y(0)) + '" stroke="#999"/>'
  );
  if (type === "bar") {
    const barW = Math.min(64, step * 0.6);
    values.forEach((value, index) => {
      const top = Math.min(y(value), y(0));
      parts.push(
        '<rect x="' + num(center(index) - barW / 2) + '" y="' + num(top) + '" width="' + num(barW) +
          '" height="' + num(Math.max(1, Math.abs(y(value) - y(0)))) + '" fill="#2563eb"/>'
      );
    });
  } else {
    const points = values.map((value, index) => num(center(index)) + "," + num(y(value))).join(" ");
    parts.push('<polyline points="' + points + '" fill="none" stroke="#2563eb" stroke-width="2.5"/>');
    values.forEach((value, index) => {
      parts.push('<circle cx="' + num(center(index)) + '" cy="' + num(y(value)) + '" r="4" fill="#2563eb"/>');
    });
  }
  values.forEach((value, index) => {
    parts.push(
      '<text x="' + num(center(index)) + '" y="' + num(y(value) + (value >= 0 ? -8 : 16)) +
        '" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" fill="#1a1a1a">' +
        escapeHtml(tickLabel(value)) + "</text>",
      '<text x="' + num(center(index)) + '" y="' + (height - margin.bottom + 22) +
        '" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" fill="#555">' +
        escapeHtml(labels[index] ?? "") + "</text>"
    );
  });
  parts.push("</svg>", "");
  return parts.join("\n");
}

export function registerMediaTools(registry: ToolRegistry): void {
  registry.register({
    name: "document_create",
    description:
      "Create a downloadable document (Markdown, HTML, plain text, CSV or JSON) in the workspace documents folder. Returns its path and an authenticated downloadPath to share with the user.",
    group: "documents",
    keywords: DOCUMENT_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Document title; also becomes the file name." },
        content: { type: "string", description: "Document content. Markdown for md/html formats." },
        format: { type: "string", enum: ["md", "html", "txt", "csv", "json"], description: "Output format (default md)." }
      },
      required: ["title", "content"]
    },
    async run(args, ctx) {
      const title = titleArg(args);
      const content = stringArg(args, "content");
      if (content.length > MAX_CONTENT_CHARS) {
        throw new ToolError("argument content must be " + MAX_CONTENT_CHARS + " characters or fewer");
      }
      const format = stringArg(args, "format", "md");
      let body: string;
      if (format === "html") {
        body = htmlDocument(title, content);
      } else if (format === "json") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          throw new ToolError("argument content must be valid JSON for format json");
        }
        body = JSON.stringify(parsed, null, 2) + "\n";
      } else if (format === "md" || format === "txt" || format === "csv") {
        body = content.endsWith("\n") ? content : content + "\n";
      } else {
        throw new ToolError("argument format must be one of md, html, txt, csv, json");
      }
      return { title, format, ...(await writeDocument(ctx, title, format, body)) };
    }
  });

  registry.register({
    name: "spreadsheet_create",
    description:
      "Create a downloadable CSV spreadsheet in the workspace documents folder from rows of strings/numbers (first row is usually the header). Returns its path and an authenticated downloadPath.",
    group: "documents",
    keywords: DOCUMENT_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Spreadsheet title; also becomes the file name." },
        rows: {
          type: "array",
          description: "Array of rows; each row is an array of strings or numbers.",
          items: { type: "array", items: { type: ["string", "number"] } }
        }
      },
      required: ["title", "rows"]
    },
    async run(args, ctx) {
      const title = titleArg(args);
      const rows = args.rows;
      if (!Array.isArray(rows) || rows.length === 0 || rows.length > 10_000) {
        throw new ToolError("argument rows must be a non-empty array of at most 10000 rows");
      }
      let totalChars = 0;
      const lines = rows.map((row, index) => {
        if (!Array.isArray(row) || row.length > 100) {
          throw new ToolError("argument rows[" + index + "] must be an array of at most 100 cells");
        }
        return row
          .map((cell, cellIndex) => {
            if (typeof cell !== "string" && !(typeof cell === "number" && Number.isFinite(cell))) {
              throw new ToolError(
                "argument rows[" + index + "][" + cellIndex + "] must be a string or a finite number"
              );
            }
            totalChars += String(cell).length;
            if (totalChars > MAX_CONTENT_CHARS) {
              throw new ToolError("argument rows too large in total (max " + MAX_CONTENT_CHARS + " chars)");
            }
            return csvCell(cell);
          })
          .join(",");
      });
      return { title, rows: rows.length, ...(await writeDocument(ctx, title, "csv", lines.join("\r\n") + "\r\n")) };
    }
  });

  registry.register({
    name: "image_generate",
    description:
      "Generate an image from a text prompt via the free, no-key Pollinations service. Returns a URL and ready-to-send markdown; the image is generated by that service when the URL is opened, not stored here.",
    group: "images",
    keywords: IMAGE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to draw, in detail." },
        width: { type: "number", description: "Image width in pixels, 256-2048 (default 1024)." },
        height: { type: "number", description: "Image height in pixels, 256-2048 (default 1024)." },
        seed: { type: "number", description: "Optional seed for reproducible results." }
      },
      required: ["prompt"]
    },
    async run(args) {
      const prompt = stringArg(args, "prompt").trim();
      if (prompt.length === 0) throw new ToolError("argument prompt must not be empty");
      if (prompt.length > 1000) throw new ToolError("argument prompt must be 1000 characters or fewer");
      const width = dimensionArg(args, "width", 1024, 256, 2048);
      const height = dimensionArg(args, "height", 1024, 256, 2048);
      const seed =
        args.seed === undefined
          ? Math.floor(Math.random() * 1_000_000_000)
          : dimensionArg(args, "seed", 0, 0, Number.MAX_SAFE_INTEGER);
      const url =
        "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) +
        "?width=" + width + "&height=" + height + "&seed=" + seed + "&nologo=true";
      const alt = prompt.replace(/[\[\]]/g, "").slice(0, 120);
      return {
        url,
        markdown: "![" + alt + "](" + url + ")",
        width,
        height,
        seed,
        note:
          "Free no-key Pollinations service: the image is generated when the URL is opened and can be slow or occasionally unavailable; retrying (or a new seed) usually works. Nothing was fetched or stored server-side."
      };
    }
  });

  registry.register({
    name: "qr_code",
    description:
      "Create a QR code image URL for text or a link via the free, no-key api.qrserver.com service. Returns the URL and ready-to-send markdown.",
    group: "images",
    keywords: IMAGE_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text or URL to encode in the QR code." },
        size: { type: "number", description: "Image size in pixels, 64-1024 (default 512)." }
      },
      required: ["text"]
    },
    async run(args) {
      const text = stringArg(args, "text");
      if (text.trim().length === 0) throw new ToolError("argument text must not be empty");
      if (text.length > 2000) throw new ToolError("argument text must be 2000 characters or fewer");
      const size = dimensionArg(args, "size", 512, 64, 1024);
      const url =
        "https://api.qrserver.com/v1/create-qr-code/?size=" + size + "x" + size +
        "&data=" + encodeURIComponent(text);
      return {
        url,
        markdown: "![QR code](" + url + ")",
        size,
        note: "Free no-key api.qrserver.com service; the QR image is served by that service when the URL is opened."
      };
    }
  });

  registry.register({
    name: "chart_create",
    description:
      "Create a downloadable bar or line chart as a standalone SVG in the workspace documents folder. Returns its path and an authenticated downloadPath.",
    group: "documents",
    keywords: DOCUMENT_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Chart title; also becomes the file name." },
        labels: { type: "array", items: { type: "string" }, description: "Category labels, one per value." },
        values: { type: "array", items: { type: "number" }, description: "Numeric values, one per label." },
        type: { type: "string", enum: ["bar", "line"], description: "Chart type (default bar)." }
      },
      required: ["title", "labels", "values"]
    },
    async run(args, ctx) {
      const title = titleArg(args);
      const labels = args.labels;
      const values = args.values;
      if (
        !Array.isArray(labels) || !Array.isArray(values) ||
        labels.length === 0 || labels.length !== values.length || labels.length > 100
      ) {
        throw new ToolError("arguments labels and values must be arrays of equal length between 1 and 100");
      }
      if (labels.some((label) => typeof label !== "string" || (label as string).length > 100)) {
        throw new ToolError("argument labels must contain only strings of 100 chars or fewer");
      }
      if (values.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
        throw new ToolError("argument values must contain only finite numbers");
      }
      const type = stringArg(args, "type", "bar");
      if (type !== "bar" && type !== "line") throw new ToolError("argument type must be bar or line");
      const svg = chartSvg(title, labels as string[], values as number[], type);
      return { title, type, ...(await writeDocument(ctx, title, "svg", svg)) };
    }
  });
}
