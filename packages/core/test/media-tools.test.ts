import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { loadConfig } from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerMediaTools } from "@blud/core/tools/media.js";

interface Fixture {
  registry: ToolRegistry;
  ctx: ToolContext;
  workspaceDir: string;
  cleanup: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-media-"));
  const workspaceDir = join(dir, "workspace");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const registry = new ToolRegistry();
  registerMediaTools(registry);
  return {
    registry,
    workspaceDir,
    ctx: { config: loadConfig({}), store, workspaceDir, sessionId: "session-a" },
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

interface Created {
  path: string;
  bytes: number;
  downloadPath: string;
}

describe("media tools", () => {
  it("registers grouped tools with keywords", async () => {
    const fx = await fixture();
    try {
      assert.deepEqual(fx.registry.names(), [
        "chart_create",
        "document_create",
        "image_generate",
        "qr_code",
        "spreadsheet_create"
      ]);
      assert.equal(fx.registry.get("document_create")?.group, "documents");
      assert.equal(fx.registry.get("spreadsheet_create")?.group, "documents");
      assert.equal(fx.registry.get("chart_create")?.group, "documents");
      assert.equal(fx.registry.get("image_generate")?.group, "images");
      assert.equal(fx.registry.get("qr_code")?.group, "images");
      assert.ok(fx.registry.get("image_generate")?.keywords?.includes("generate image"));
    } finally {
      await fx.cleanup();
    }
  });

  it("creates a markdown document with a download path", async () => {
    const fx = await fixture();
    try {
      const created = (await fx.registry.call(
        "document_create",
        { title: "Weekly Report!", content: "# Hi\n\nBody" },
        fx.ctx
      )) as Created;
      assert.equal(created.path, "documents/weekly-report.md");
      assert.equal(
        created.downloadPath,
        "/v1/files/download?path=" + encodeURIComponent("documents/weekly-report.md")
      );
      const onDisk = await readFile(join(fx.workspaceDir, created.path), "utf8");
      assert.equal(onDisk, "# Hi\n\nBody\n");
      assert.equal(created.bytes, Buffer.byteLength(onDisk));
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a hostile title inside documents/", async () => {
    const fx = await fixture();
    try {
      const created = (await fx.registry.call(
        "document_create",
        { title: "../../etc/passwd", content: "x", format: "txt" },
        fx.ctx
      )) as Created;
      assert.equal(created.path, "documents/etc-passwd.txt");
    } finally {
      await fx.cleanup();
    }
  });

  it("renders standalone HTML with escaping and safe links only", async () => {
    const fx = await fixture();
    try {
      const created = (await fx.registry.call(
        "document_create",
        {
          title: "Page <script>",
          format: "html",
          content:
            "# Title\n\nHello **bold** and `code **not bold**`.\n\n" +
            "- one\n- <script>alert(1)</script>\n\n" +
            "[ok](https://example.com) [bad](javascript:alert(1))\n\n" +
            "```\n<b>raw</b>\n```"
        },
        fx.ctx
      )) as Created;
      const html = await readFile(join(fx.workspaceDir, created.path), "utf8");
      assert.ok(html.startsWith("<!DOCTYPE html>"));
      assert.ok(html.includes("<title>Page &lt;script&gt;</title>"));
      assert.ok(html.includes("<h1>Title</h1>"));
      assert.ok(html.includes("<strong>bold</strong>"));
      assert.ok(html.includes("<code>code **not bold**</code>"));
      assert.ok(html.includes("<li>one</li>"));
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
      assert.ok(!html.includes("<script>alert"));
      assert.ok(html.includes('<a href="https://example.com">ok</a>'));
      assert.ok(!html.includes("javascript:"));
      assert.ok(html.includes("&lt;b&gt;raw&lt;/b&gt;"));
    } finally {
      await fx.cleanup();
    }
  });

  it("validates JSON documents and rejects unknown formats", async () => {
    const fx = await fixture();
    try {
      const created = (await fx.registry.call(
        "document_create",
        { title: "Data", content: '{"a":1}', format: "json" },
        fx.ctx
      )) as Created;
      assert.equal(await readFile(join(fx.workspaceDir, created.path), "utf8"), '{\n  "a": 1\n}\n');
      await assert.rejects(
        fx.registry.call("document_create", { title: "Data", content: "{nope", format: "json" }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        fx.registry.call("document_create", { title: "Data", content: "x", format: "pdf" }, fx.ctx),
        ToolError
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("creates a properly quoted CSV spreadsheet", async () => {
    const fx = await fixture();
    try {
      const created = (await fx.registry.call(
        "spreadsheet_create",
        {
          title: "Sales",
          rows: [
            ["name", "note", "amount"],
            ["Ada, A.", 'said "hi"', 12.5],
            ["multi\nline", " padded ", 3]
          ]
        },
        fx.ctx
      )) as Created;
      assert.equal(created.path, "documents/sales.csv");
      assert.equal(
        await readFile(join(fx.workspaceDir, created.path), "utf8"),
        'name,note,amount\r\n"Ada, A.","said ""hi""",12.5\r\n"multi\nline"," padded ",3\r\n'
      );
      await assert.rejects(
        fx.registry.call("spreadsheet_create", { title: "X", rows: [[{ nested: true }]] }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        fx.registry.call("spreadsheet_create", { title: "X", rows: [] }, fx.ctx),
        ToolError
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("builds a Pollinations image URL without fetching, validating dimensions", async () => {
    const fx = await fixture();
    try {
      const result = (await fx.registry.call(
        "image_generate",
        { prompt: "a red panda & friends", width: 800, height: 600, seed: 42 },
        fx.ctx
      )) as { url: string; markdown: string; note: string };
      assert.equal(
        result.url,
        "https://image.pollinations.ai/prompt/" +
          encodeURIComponent("a red panda & friends") +
          "?width=800&height=600&seed=42&nologo=true"
      );
      assert.equal(result.markdown, "![a red panda & friends](" + result.url + ")");
      assert.match(result.note, /Pollinations/);
      await assert.rejects(
        fx.registry.call("image_generate", { prompt: "x", width: 100 }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        fx.registry.call("image_generate", { prompt: "x", height: 4096 }, fx.ctx),
        ToolError
      );
      await assert.rejects(fx.registry.call("image_generate", { prompt: "  " }, fx.ctx), ToolError);
    } finally {
      await fx.cleanup();
    }
  });

  it("builds a QR code URL with encoded data", async () => {
    const fx = await fixture();
    try {
      const result = (await fx.registry.call(
        "qr_code",
        { text: "https://example.com/?a=1&b=2" },
        fx.ctx
      )) as { url: string; markdown: string };
      assert.equal(
        result.url,
        "https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=" +
          encodeURIComponent("https://example.com/?a=1&b=2")
      );
      assert.equal(result.markdown, "![QR code](" + result.url + ")");
      await assert.rejects(fx.registry.call("qr_code", { text: "x", size: 32 }, fx.ctx), ToolError);
    } finally {
      await fx.cleanup();
    }
  });

  it("creates bar and line SVG charts with escaped labels", async () => {
    const fx = await fixture();
    try {
      const bar = (await fx.registry.call(
        "chart_create",
        { title: "Revenue <2026>", labels: ["Q1", "Q2 & Q3"], values: [10, -4] },
        fx.ctx
      )) as Created;
      assert.equal(bar.path, "documents/revenue-2026.svg");
      const svg = await readFile(join(fx.workspaceDir, bar.path), "utf8");
      assert.ok(svg.startsWith("<svg "));
      assert.ok(svg.includes("Revenue &lt;2026&gt;"));
      assert.ok(svg.includes("Q2 &amp; Q3"));
      assert.ok(svg.includes("<rect "));
      assert.ok(!svg.includes("<2026>"));

      const line = (await fx.registry.call(
        "chart_create",
        { title: "Trend", labels: ["a", "b", "c"], values: [1, 3, 2], type: "line" },
        fx.ctx
      )) as Created;
      const lineSvg = await readFile(join(fx.workspaceDir, line.path), "utf8");
      assert.ok(lineSvg.includes("<polyline "));

      await assert.rejects(
        fx.registry.call("chart_create", { title: "X", labels: ["a"], values: [1, 2] }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        fx.registry.call("chart_create", { title: "X", labels: ["a"], values: ["1"] }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        fx.registry.call(
          "chart_create",
          { title: "X", labels: ["a"], values: [1], type: "pie" },
          fx.ctx
        ),
        ToolError
      );
    } finally {
      await fx.cleanup();
    }
  });
});
