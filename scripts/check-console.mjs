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

// Layout invariants for the app shell (regression guard for the iOS
// composer floating/overlapping starter cards): the scroll region must
// be shrinkable, the composer in-flow at the bottom, and the shell
// height synced to the visual viewport for keyboard/toolbar changes.
const layoutChecks = [
  [/--app-height:100dvh/, "app-height dvh fallback"],
  [/height:var\(--app-height\)/, "body uses --app-height"],
  [/visualViewport/, "visualViewport height sync"],
  [/#log,#empty\{flex:1 1 auto;min-height:0;overflow-y:auto/, "scroll region shrinkable (min-height:0)"],
  [/#composerWrap\{flex:none/, "composer in-flow flex:none"],
  [/#composerWrap\{[^}]*env\(safe-area-inset-bottom\)/, "composer safe-area padding"],
  [/#topbar\{flex:none\}/, "header fixed-height flex:none"],
  [/interactive-widget=resizes-content/, "viewport resizes-content"],
];
for (const [pattern, label] of layoutChecks) {
  if (!pattern.test(html)) {
    console.error(`console layout invariant missing: ${label}`);
    process.exit(1);
  }
}
if (/#composerWrap\{[^}]*position:(fixed|absolute)/.test(html)) {
  console.error("console layout invariant broken: composer must not be fixed/absolute");
  process.exit(1);
}

console.log(`console scripts parse (${checked} inline + sw.js), layout invariants ok`);
