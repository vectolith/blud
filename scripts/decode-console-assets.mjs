#!/usr/bin/env node
// Decode console/*.png.b64 into console/*.png.
//
// Why base64 text in the repo: blud is pushed to GitHub as UTF-8
// snapshot commits (no binary contents), so new PNG assets that must
// ship in the same commit as the manifest referencing them travel as
// base64 text and are materialized here — in the Docker build before
// the console is frozen read-only, and locally via this script.
// Existing tracked PNGs (icons, mascot) stay binary as before.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const consoleDir = join(dirname(fileURLToPath(import.meta.url)), "..", "console");
let decoded = 0;
for (const name of readdirSync(consoleDir)) {
  if (!name.endsWith(".png.b64")) continue;
  const png = Buffer.from(readFileSync(join(consoleDir, name), "utf8").replace(/\s+/g, ""), "base64");
  if (png.length < 1024 || png.subarray(1, 4).toString() !== "PNG") {
    console.error(`${name} does not decode to a PNG`);
    process.exit(1);
  }
  writeFileSync(join(consoleDir, name.slice(0, -".b64".length)), png);
  decoded += 1;
}
console.log(`decoded ${decoded} console PNG asset(s)`);
