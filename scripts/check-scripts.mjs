#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function collectExt(dir, ext) {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(ext))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

const shFiles = [
  ...collectExt(join(root, "scripts"), ".sh"),
  join(root, "deploy", "modal", "smoke.sh"),
  ...collectExt(join(root, "tools", "native"), ".sh")
].map((f) => relative(root, f).replace(/\\/g, "/"));

const bashCheck = spawnSync("bash", ["--version"], { stdio: "ignore" });
if (bashCheck.status === 0) {
  run("bash", ["-n", ...shFiles]);
  const scCheck = spawnSync("shellcheck", ["--version"], { stdio: "ignore" });
  if (scCheck.status === 0) {
    run("shellcheck", ["-S", "error", ...shFiles]);
  } else {
    console.log("shellcheck not installed; bash -n only");
  }
} else {
  console.log("bash not installed; skipping shell syntax checks");
}

const jsFiles = [
  ...collectExt(join(root, "scripts"), ".mjs"),
  join(root, "packages", "computer", "src", "runner.mjs"),
  join(root, "console", "sw.js")
];

for (const file of jsFiles) {
  run(process.execPath, ["--check", file]);
}

run(process.execPath, [join(root, "scripts", "check-console.mjs")]);
