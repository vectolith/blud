import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

const ROOTS = [
  "agent",
  "agent-core",
  "app",
  "db",
  "evals",
  "tests",
  "web",
  "next.config.ts",
  "vitest.config.ts",
  "instrumentation.ts",
];

const files: string[] = [];

function walk(path: string): void {
  let info;
  try {
    info = statSync(path);
  } catch {
    return;
  }
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) walk(join(path, entry));
    return;
  }
  if ([".ts", ".tsx"].includes(extname(path))) files.push(path);
}

for (const root of ROOTS) walk(root);

const IMPORT = /import\s+((?:type\s+)?[^;]*?)\s*from\s*["'](eve[^"']*)["']/gu;

interface ModuleUsage {
  readonly names: Set<string>;
  readonly files: Set<string>;
  imports: number;
}

const usage = new Map<string, ModuleUsage>();
const touchedFiles = new Set<string>();

for (const file of files) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(IMPORT)) {
    const clause = match[1];
    const specifier = match[2];
    if (!clause || !specifier) continue;
    touchedFiles.add(file);
    if (!usage.has(specifier)) {
      usage.set(specifier, { names: new Set(), files: new Set(), imports: 0 });
    }
    const entry = usage.get(specifier);
    if (!entry) continue;
    entry.imports += 1;
    entry.files.add(file);

    const braces = /\{([\s\S]*)\}/u.exec(clause);
    const braced = braces?.[1];
    if (braced) {
      for (const raw of braced.split(",")) {
        const name = raw
          .trim()
          .replace(/^type\s+/u, "")
          .split(/\s+as\s+/u)[0];
        if (name) entry.names.add(name.trim());
      }
    }
    if (/\*\s+as\s+\w+/u.test(clause)) entry.names.add("*");
    const defaultName = clause
      .replace(/\{[^}]*\}/u, "")
      .replace(/,/gu, " ")
      .trim()
      .split(/\s+/u)[0];
    if (defaultName && defaultName !== "type" && !defaultName.startsWith("*")) {
      entry.names.add("default");
    }
  }
}

const rows = [...usage.entries()]
  .map(([specifier, entry]) => ({
    specifier,
    imports: entry.imports,
    files: entry.files.size,
    symbols: [...entry.names].toSorted((left, right) =>
      left.localeCompare(right, "en")
    ),
  }))
  .toSorted((left, right) => right.imports - left.imports);

// SAFETY: eve's own package.json always carries a string version.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY note above.
const evePackage = JSON.parse(
  readFileSync("node_modules/eve/package.json", "utf8")
) as {
  version: string;
};

const report = {
  eveVersion: evePackage.version,
  importStatements: rows.reduce((total, row) => total + row.imports, 0),
  files: touchedFiles.size,
  modules: rows,
};

writeFileSync(
  "docs/architecture/eve-usage.json",
  JSON.stringify(report, null, 2) + "\n"
);

const table = [
  "| module | imports | files | distinct symbols |",
  "| --- | --- | --- | --- |",
  ...rows.map(
    (row) =>
      "| " +
      row.specifier +
      " | " +
      String(row.imports) +
      " | " +
      String(row.files) +
      " | " +
      String(row.symbols.length) +
      " |"
  ),
];

console.log(table.join("\n"));
console.log(
  "TOTAL imports=" +
    String(report.importStatements) +
    " files=" +
    String(report.files) +
    " modules=" +
    String(rows.length)
);
