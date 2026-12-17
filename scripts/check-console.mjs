#!/usr/bin/env node
// Syntax-check the web console's inline scripts and service worker.
// The console ships as one HTML file with no build step, so a typo in
// its inline JS would otherwise reach users uncaught. Compilation
// only (vm.Script) — nothing is executed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "console", "index.html"), "utf8");

let checked = 0;
for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
  checked += 1;
  try {
    new Script(match[1], { filename: `console/index.html#script-${checked}` });
  } catch (error) {
    console.error(`console inline script ${checked} does not parse: ${error.message}`);
    process.exit(1);
  }
}
if (checked === 0) {
  console.error("no inline scripts found in console/index.html — extraction is broken");
  process.exit(1);
}

try {
  new Script(readFileSync(join(root, "console", "sw.js"), "utf8"), { filename: "console/sw.js" });
} catch (error) {
  console.error(`console/sw.js does not parse: ${error.message}`);
  process.exit(1);
}

console.log(`console scripts parse (${checked} inline + sw.js)`);
