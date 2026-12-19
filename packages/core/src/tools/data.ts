import { readTextFile } from "@blud/computer/fs.js";
import { stringArg, ToolError, type ToolRegistry } from "../tools.js";

/**
 * data_analyze: descriptive statistics over CSV the user pasted or a
 * CSV file in the workspace. Pure computation, no third-party deps:
 * a quote-aware CSV parser, per-column type inference + numeric
 * stats, missing/distinct counts, top values, optional group-by
 * aggregation, and an optional chart spec shaped exactly like
 * chart_create's arguments ({title, labels, values, type}) so the
 * model can hand it straight over.
 */

export const MAX_CSV_CHARS = 8_000_000;
export const MAX_CSV_ROWS = 200_000;
export const MAX_CSV_COLUMNS = 200;

export interface CsvTable {
  headers: string[];
  rows: string[][];
  delimiter: string;
  /** Rows dropped because the input exceeded MAX_CSV_ROWS. */
  truncatedRows: number;
  /** Columns dropped because the input exceeded MAX_CSV_COLUMNS. */
  truncatedColumns?: number;
}

/** Count delimiter candidates outside quotes on the first line. */
function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r\n|\r|\n/, 1)[0] ?? "";
  let best = ",";
  let bestCount = 0;
  for (const candidate of [",", ";", "\t", "|"]) {
    let count = 0;
    let inQuotes = false;
    for (const char of firstLine) {
      if (char === '"') inQuotes = !inQuotes;
      else if (!inQuotes && char === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parse CSV text (RFC 4180-ish): quoted fields may contain the
 * delimiter, escaped quotes ("") and newlines; CRLF/LF/CR endings;
 * a leading BOM is stripped. Ragged rows are padded/truncated to the
 * header width rather than rejected — real-world CSV is messy.
 * Throws ToolError on empty input or an unterminated quote.
 */
export function parseCsv(
  text: string,
  options: { delimiter?: string; hasHeader?: boolean } = {}
): CsvTable {
  const source = text.replace(/^\uFEFF/, "");
  if (!source.trim()) throw new ToolError("csv input is empty");
  if (source.length > MAX_CSV_CHARS) {
    throw new ToolError(
      "csv input too large (" + source.length + " chars, max " + MAX_CSV_CHARS + ")"
    );
  }
  const delimiter = options.delimiter ?? detectDelimiter(source);
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\n" || delimiter === "\r") {
    throw new ToolError("delimiter must be a single character other than quote/newline");
  }

  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let fieldQuoted = false;
  const endField = () => {
    record.push(fieldQuoted ? field : field.trim());
    field = "";
    fieldQuoted = false;
  };
  const endRecord = () => {
    endField();
    // Skip fully-empty lines (trailing newline, blank separators).
    if (record.length > 1 || (record[0] ?? "") !== "") records.push(record);
    record = [];
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.trim() === "") {
      inQuotes = true;
      fieldQuoted = true;
      field = "";
    } else if (char === delimiter) {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      endRecord();
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new ToolError("csv input has an unterminated quoted field");
  if (field.length > 0 || record.length > 0) endRecord();
  if (records.length === 0) throw new ToolError("csv input has no rows");

  const hasHeader = options.hasHeader ?? true;
  const widest = records.reduce((max, row) => Math.max(max, row.length), 0);
  const width = Math.min(widest, MAX_CSV_COLUMNS);
  let headers: string[];
  let dataRows: string[][];
  if (hasHeader) {
    const raw = records[0] as string[];
    const seen = new Map<string, number>();
    headers = Array.from({ length: width }, (_, i) => {
      const base = (raw[i] ?? "").trim() || "column_" + (i + 1);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return count > 1 ? base + "_" + count : base;
    });
    dataRows = records.slice(1);
  } else {
    headers = Array.from({ length: width }, (_, i) => "column_" + (i + 1));
    dataRows = records;
  }
  const truncatedRows = Math.max(0, dataRows.length - MAX_CSV_ROWS);
  const rows = dataRows
    .slice(0, MAX_CSV_ROWS)
    .map((row) => Array.from({ length: width }, (_, i) => row[i] ?? ""));
  return {
    headers, rows, delimiter, truncatedRows,
    ...(widest > MAX_CSV_COLUMNS ? { truncatedColumns: widest - MAX_CSV_COLUMNS } : {})
  };
}

export type ColumnType = "number" | "boolean" | "date" | "string" | "empty";

export interface NumericStats {
  count: number;
  sum: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  /** Population standard deviation. */
  stdev: number;
}

export interface ColumnSummary {
  name: string;
  type: ColumnType;
  /** Non-missing values. */
  count: number;
  missing: number;
  distinct: number;
  numeric?: NumericStats;
  /** Most frequent values (categorical/low-cardinality columns). */
  topValues?: { value: string; count: number }[];
  /** Earliest/latest for date columns (ISO strings as written). */
  range?: { min: string; max: string };
}

export interface GroupSummary {
  column: string;
  valueColumn?: string;
  aggregation: "count" | "sum" | "mean";
  groups: { key: string; count: number; value: number }[];
  /** Distinct keys beyond the returned top groups. */
  omittedGroups: number;
}

/** Shaped exactly like chart_create's arguments. */
export interface ChartSpec {
  title: string;
  labels: string[];
  values: number[];
  type: "bar" | "line";
}

export interface DataAnalysis {
  rows: number;
  columns: ColumnSummary[];
  delimiter: string;
  truncatedRows?: number;
  truncatedColumns?: number;
  groupBy?: GroupSummary;
  chart?: ChartSpec;
}

const MISSING = new Set(["", "null", "na", "n/a", "nan", "none", "-"]);
const DATE_LIKE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/;

/** Parse a cell as a number, tolerating $, %, thousands separators, (negatives). */
export function parseNumber(raw: string): number | undefined {
  let value = raw.trim();
  if (!value) return undefined;
  let sign = 1;
  if (/^\(.*\)$/.test(value)) {
    sign = -1;
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/^([+-]?)[$€£¥]/, "$1").replace(/%$/, "").replace(/,/g, "").trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? sign * parsed : undefined;
}

function round(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? Number.MAX_VALUE : -Number.MAX_VALUE;
  return Math.round(value * 1e6) / 1e6;
}

function numericStats(values: number[]): NumericStats {
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((total, value) => total + value, 0);
  const mean = sum / count;
  const mid = Math.floor(count / 2);
  const median =
    count % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  const variance = sorted.reduce((total, value) => total + (value - mean) ** 2, 0) / count;
  return {
    count,
    sum: round(sum),
    mean: round(mean),
    median: round(median),
    min: sorted[0] as number,
    max: sorted[count - 1] as number,
    stdev: round(Math.sqrt(variance))
  };
}

function summarizeColumn(name: string, cells: string[]): ColumnSummary {
  const present = cells.filter((cell) => !MISSING.has(cell.trim().toLocaleLowerCase()));
  const missing = cells.length - present.length;
  const distinct = new Set(present).size;
  const summary: ColumnSummary = {
    name,
    type: "empty",
    count: present.length,
    missing,
    distinct
  };
  if (present.length === 0) return summary;

  const numbers = present.map(parseNumber);
  const numericCount = numbers.filter((value) => value !== undefined).length;
  const booleanCount = present.filter((cell) =>
    /^(true|false|yes|no)$/i.test(cell.trim())
  ).length;
  const dateCount = present.filter((cell) => {
    const value = cell.trim();
    if (!DATE_LIKE.test(value)) return false;
    const [y, mo, d] = value.slice(0, 10).split("-").map(Number);
    const check = new Date(Date.UTC(y as number, (mo as number) - 1, d as number));
    return check.getUTCFullYear() === y && check.getUTCMonth() === (mo as number) - 1 && check.getUTCDate() === d;
  }).length;

  // A column is typed by its dominant parseable kind (>=90% of present
  // values); a few dirty cells do not demote an otherwise numeric column,
  // and their exclusion from stats is visible via numeric.count < count.
  if (numericCount >= present.length * 0.9) {
    summary.type = "number";
    summary.numeric = numericStats(numbers.filter((v): v is number => v !== undefined));
  } else if (booleanCount >= present.length * 0.9) {
    summary.type = "boolean";
  } else if (dateCount >= present.length * 0.9) {
    summary.type = "date";
    const sorted = [...present].sort();
    summary.range = { min: sorted[0] as string, max: sorted[sorted.length - 1] as string };
  } else {
    summary.type = "string";
  }

  if (summary.type !== "number" || distinct <= 10) {
    const counts = new Map<string, number>();
    for (const cell of present) counts.set(cell, (counts.get(cell) ?? 0) + 1);
    summary.topValues = [...counts.entries()]
      .map(([value, count]) => ({ value: value.slice(0, 120), count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
      .slice(0, 5);
  }
  return summary;
}

export interface AnalyzeOptions {
  delimiter?: string;
  hasHeader?: boolean;
  groupBy?: string;
  valueColumn?: string;
  aggregation?: "count" | "sum" | "mean";
  chart?: boolean;
  chartType?: "bar" | "line";
  chartTitle?: string;
}

/** Analyze CSV text. Pure; throws ToolError on unusable input/options. */
export function analyzeCsv(text: string, options: AnalyzeOptions = {}): DataAnalysis {
  const table = parseCsv(text, options);
  const columns = table.headers.map((header, index) =>
    summarizeColumn(header, table.rows.map((row) => row[index] ?? ""))
  );
  const analysis: DataAnalysis = {
    rows: table.rows.length,
    columns,
    delimiter: table.delimiter === "\t" ? "tab" : table.delimiter,
    ...(table.truncatedRows > 0 ? { truncatedRows: table.truncatedRows } : {}),
    ...(table.truncatedColumns ? { truncatedColumns: table.truncatedColumns } : {})
  };

  const columnIndex = (name: string, role: string): number => {
    const index = table.headers.findIndex(
      (header) => header.toLocaleLowerCase() === name.trim().toLocaleLowerCase()
    );
    if (index === -1) {
      throw new ToolError(
        role + " column " + JSON.stringify(name) + " not found; columns: " + table.headers.join(", ")
      );
    }
    return index;
  };

  let chartSource: { labels: string[]; values: number[]; title: string } | undefined;
  if (options.groupBy) {
    const groupIndex = columnIndex(options.groupBy, "group_by");
    const aggregation = options.aggregation ?? (options.valueColumn ? "sum" : "count");
    let valueIndex = -1;
    if (aggregation !== "count") {
      if (!options.valueColumn) {
        throw new ToolError("value_column is required for " + aggregation + " aggregation");
      }
      valueIndex = columnIndex(options.valueColumn, "value");
    }
    const buckets = new Map<string, { count: number; sum: number; numericCount: number }>();
    for (const row of table.rows) {
      const key = (row[groupIndex] ?? "").trim() || "(missing)";
      const bucket = buckets.get(key) ?? { count: 0, sum: 0, numericCount: 0 };
      bucket.count += 1;
      if (valueIndex >= 0) {
        const value = parseNumber(row[valueIndex] ?? "");
        if (value !== undefined) {
          bucket.sum += value;
          bucket.numericCount += 1;
        }
      }
      buckets.set(key, bucket);
    }
    const all = [...buckets.entries()]
      .map(([key, bucket]) => ({
        key: key.slice(0, 120),
        count: bucket.count,
        value: round(
          aggregation === "count"
            ? bucket.count
            : aggregation === "sum"
              ? bucket.sum
              : bucket.numericCount > 0
                ? bucket.sum / bucket.numericCount
                : 0
        )
      }))
      .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
    const groups = all.slice(0, 20);
    analysis.groupBy = {
      column: table.headers[groupIndex] as string,
      ...(valueIndex >= 0 ? { valueColumn: table.headers[valueIndex] as string } : {}),
      aggregation,
      groups,
      omittedGroups: Math.max(0, all.length - groups.length)
    };
    chartSource = {
      labels: groups.slice(0, 20).map((group) => group.key),
      values: groups.slice(0, 20).map((group) => group.value),
      title:
        options.chartTitle ??
        (aggregation === "count"
          ? "Rows by " + (table.headers[groupIndex] as string)
          : aggregation + " of " + (table.headers[valueIndex] as string) +
            " by " + (table.headers[groupIndex] as string))
    };
  } else if (options.chart) {
    // No group-by: chart the first categorical column's top values, or
    // fall back to per-column means so chart:true always yields a spec.
    const categorical = columns.find(
      (column) => column.type !== "number" && column.topValues && column.topValues.length > 1
    );
    if (categorical?.topValues) {
      chartSource = {
        labels: categorical.topValues.map((entry) => entry.value),
        values: categorical.topValues.map((entry) => entry.count),
        title: options.chartTitle ?? "Top values of " + categorical.name
      };
    } else {
      const numeric = columns.filter((column) => column.numeric);
      if (numeric.length > 0) {
        chartSource = {
          labels: numeric.map((column) => column.name),
          values: numeric.map((column) => column.numeric?.mean ?? 0),
          title: options.chartTitle ?? "Mean by column"
        };
      }
    }
  }
  if (options.chart && chartSource && chartSource.labels.length > 0) {
    analysis.chart = {
      title: chartSource.title,
      labels: chartSource.labels,
      values: chartSource.values,
      type: options.chartType ?? "bar"
    };
  }
  return analysis;
}

const DATA_KEYWORDS = [
  "csv",
  "spreadsheet",
  "data analysis",
  "analyze data",
  "analyse data",
  "statistics",
  "stats",
  "dataset",
  "group by",
  "average of",
  "median",
  "chart this data",
  "table data"
];

/** Register data_analyze (lazy "data" group). Read-only. */
export function registerDataTools(registry: ToolRegistry): void {
  registry.register({
    name: "data_analyze",
    description:
      "Analyze CSV data: rows/columns, per-column types, numeric stats (count/mean/median/min/max/stdev), missing and distinct counts, top values, optional group-by aggregation (count/sum/mean) and an optional chart spec you can pass to chart_create. Provide csv text or a workspace path (one of them).",
    group: "data",
    keywords: DATA_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        csv: { type: "string", description: "CSV text to analyze." },
        path: {
          type: "string",
          description: "Workspace-relative path to a CSV file (instead of csv text)."
        },
        group_by: { type: "string", description: "Column to group rows by." },
        value_column: {
          type: "string",
          description: "Numeric column to aggregate per group (for sum/mean)."
        },
        aggregation: {
          type: "string",
          enum: ["count", "sum", "mean"],
          description: "Group aggregation; default count, or sum when value_column is given."
        },
        chart: {
          type: "boolean",
          description: "Also return a chart spec ({title,labels,values,type}) for chart_create."
        },
        chart_type: { type: "string", enum: ["bar", "line"] },
        delimiter: {
          type: "string",
          description: "Single-character delimiter; auto-detected (comma/semicolon/tab/pipe) when omitted."
        },
        has_header: { type: "boolean", description: "First row is a header (default true)." }
      },
      required: []
    },
    async run(args, ctx) {
      const hasCsv = typeof args.csv === "string" && args.csv.trim().length > 0;
      const hasPath = typeof args.path === "string" && args.path.trim().length > 0;
      if (hasCsv === hasPath) {
        throw new ToolError("provide exactly one of csv (text) or path (workspace file)");
      }
      let text: string;
      if (hasPath) {
        // Confined to the account workspace (symlink-aware), size-capped.
        const file = await readTextFile(ctx.workspaceDir, stringArg(args, "path"), MAX_CSV_CHARS, {
          maskAccounts: !ctx.accountId
        });
        if (file.truncated) {
          throw new ToolError(
            "csv file too large (" + file.bytes + " bytes, max " + MAX_CSV_CHARS + ")"
          );
        }
        text = file.content;
      } else {
        text = stringArg(args, "csv");
      }
      const aggregation = args.aggregation;
      if (
        aggregation !== undefined &&
        aggregation !== "count" &&
        aggregation !== "sum" &&
        aggregation !== "mean"
      ) {
        throw new ToolError("argument aggregation must be count, sum or mean");
      }
      const chartType = args.chart_type;
      if (chartType !== undefined && chartType !== "bar" && chartType !== "line") {
        throw new ToolError("argument chart_type must be bar or line");
      }
      for (const key of ["delimiter", "group_by", "value_column"] as const) {
        if (args[key] !== undefined && typeof args[key] !== "string") {
          throw new ToolError("argument " + key + " must be a string");
        }
      }
      if (args.has_header !== undefined && typeof args.has_header !== "boolean") {
        throw new ToolError("argument has_header must be a boolean");
      }
      if (args.chart !== undefined && typeof args.chart !== "boolean") {
        throw new ToolError("argument chart must be a boolean");
      }
      return analyzeCsv(text, {
        ...(typeof args.delimiter === "string" && args.delimiter
          ? { delimiter: args.delimiter === "\\t" ? "\t" : args.delimiter }
          : {}),
        ...(typeof args.has_header === "boolean" ? { hasHeader: args.has_header } : {}),
        ...(typeof args.group_by === "string" && args.group_by ? { groupBy: args.group_by } : {}),
        ...(typeof args.value_column === "string" && args.value_column
          ? { valueColumn: args.value_column }
          : {}),
        ...(aggregation ? { aggregation } : {}),
        chart: args.chart === true,
        ...(chartType ? { chartType } : {})
      });
    }
  });
}
