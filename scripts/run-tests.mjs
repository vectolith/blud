#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packagesDir = join(root, "packages");

const testFiles = [];
for (const pkg of readdirSync(packagesDir)) {
  const testDir = join(packagesDir, pkg, "dist", "test");
  try {
    for (const file of readdirSync(testDir)) {
      if (file.endsWith(".test.js")) {
        testFiles.push(join(testDir, file));
      }
    }
  } catch {
    // Package has no compiled test directory.
  }
}

testFiles.sort();
if (testFiles.length === 0) {
  console.error("no compiled test files found under packages/*/dist/test/*.test.js");
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const result = spawnSync(
  process.execPath,
  [...extraArgs, "--test", "--test-timeout=180000", "--test-concurrency=4", ...testFiles],
  { cwd: root, stdio: "inherit" }
);

process.exit(result.status ?? 1);
