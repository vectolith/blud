import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { analyzeCsv, parseCsv, registerDataTools } from "@blud/core/tools/data.js";
import { loadConfig } from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";

const CSV = [
  "city,sales,units,active,day",
  'Lagos,"1,200",10,true,2026-01-01',
  "Abuja,800,5,false,2026-01-02",
  'Lagos,600,,true,2026-01-03',
  '"Port, Harcourt",400,2,true,2026-01-04'
].join("\n");

test("parseCsv handles quotes, embedded commas/newlines, delimiters, BOM", () => {
  const table = parseCsv(CSV);
  assert.deepEqual(table.headers, ["city", "sales", "units", "active", "day"]);
  assert.equal(table.rows.length, 4);
  assert.equal(table.rows[0]?.[1], "1,200");
  assert.equal(table.rows[3]?.[0], "Port, Harcourt");

  const tricky = parseCsv('\uFEFFa;b\n"x""y";"line1\nline2"\n');
  assert.equal(tricky.delimiter, ";");
  assert.deepEqual(tricky.rows, [['x"y', "line1\nline2"]]);

  const noHeader = parseCsv("1,2\n3,4", { hasHeader: false });
  assert.deepEqual(noHeader.headers, ["column_1", "column_2"]);
  assert.equal(noHeader.rows.length, 2);

  assert.throws(() => parseCsv(""), /empty/);
  assert.throws(() => parseCsv('a,b\n"unterminated'), /unterminated/);
});

test("analyzeCsv: types, numeric stats, missing, top values", () => {
  const analysis = analyzeCsv(CSV);
  assert.equal(analysis.rows, 4);
  const byName = Object.fromEntries(analysis.columns.map((c) => [c.name, c]));
  assert.equal(byName.city?.type, "string");
  assert.equal(byName.city?.distinct, 3);
  assert.deepEqual(byName.city?.topValues?.[0], { value: "Lagos", count: 2 });
  assert.equal(byName.sales?.type, "number");
  assert.equal(byName.sales?.numeric?.sum, 3000);
  assert.equal(byName.sales?.numeric?.mean, 750);
  assert.equal(byName.sales?.numeric?.median, 700);
  assert.equal(byName.sales?.numeric?.min, 400);
  assert.equal(byName.sales?.numeric?.max, 1200);
  assert.ok((byName.sales?.numeric?.stdev ?? 0) > 0);
  assert.equal(byName.units?.missing, 1);
  assert.equal(byName.units?.count, 3);
  assert.equal(byName.active?.type, "boolean");
  assert.equal(byName.day?.type, "date");
  assert.deepEqual(byName.day?.range, { min: "2026-01-01", max: "2026-01-04" });
});

test("analyzeCsv: group-by aggregation + chart spec for chart_create", () => {
  const analysis = analyzeCsv(CSV, {
    groupBy: "city",
    valueColumn: "sales",
    aggregation: "sum",
    chart: true
  });
  assert.equal(analysis.groupBy?.aggregation, "sum");
  assert.deepEqual(analysis.groupBy?.groups[0], { key: "Lagos", count: 2, value: 1800 });
  assert.deepEqual(analysis.chart?.labels, ["Lagos", "Abuja", "Port, Harcourt"]);
  assert.deepEqual(analysis.chart?.values, [1800, 800, 400]);
  assert.equal(analysis.chart?.type, "bar");
  assert.match(analysis.chart?.title ?? "", /sum of sales by city/);

  const counted = analyzeCsv(CSV, { groupBy: "active", chart: true, chartType: "line" });
  assert.equal(counted.groupBy?.aggregation, "count");
  assert.equal(counted.chart?.type, "line");

  assert.throws(() => analyzeCsv(CSV, { groupBy: "nope" }), /not found; columns:/);
  assert.throws(() => analyzeCsv(CSV, { groupBy: "city", aggregation: "mean" }), /value_column/);
});

test("data_analyze tool: csv text, workspace path confinement, arg validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-data-"));
  try {
    const workspaceDir = join(dir, "ws");
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(join(workspaceDir, "sales.csv"), CSV);
    await writeFile(join(dir, "secret.csv"), "a,b\n1,2");
    const store = new FileStore(join(dir, "store"));
    await store.init();
    const ctx: ToolContext = {
      workspaceDir,
      store,
      config: loadConfig({ BLUD_DATA_DIR: dir, BLUD_WORKSPACE_DIR: workspaceDir })
    };
    const registry = new ToolRegistry();
    registerDataTools(registry);
    assert.equal(registry.get("data_analyze")?.group, "data");

    const fromText = (await registry.call("data_analyze", { csv: CSV }, ctx)) as {
      rows: number;
    };
    assert.equal(fromText.rows, 4);
    const fromPath = (await registry.call(
      "data_analyze",
      { path: "sales.csv", group_by: "city", chart: true },
      ctx
    )) as { chart?: { labels: string[] } };
    assert.equal(fromPath.chart?.labels[0], "Lagos");

    await assert.rejects(
      () => registry.call("data_analyze", { path: "../secret.csv" }, ctx),
      /escapes the workspace|absolute/
    );
    await assert.rejects(() => registry.call("data_analyze", {}, ctx), /exactly one of/);
    await assert.rejects(
      () => registry.call("data_analyze", { csv: CSV, path: "sales.csv" }, ctx),
      /exactly one of/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
