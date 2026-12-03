import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { listInstructionFiles, loadManifest } from "../manifest";

const fixture = fileURLToPath(new URL("./fixture", import.meta.url));
const realAgent = fileURLToPath(new URL("../../agent", import.meta.url));

describe("loadManifest", () => {
  it("loads the agent definition, tools and hooks from a tree", async () => {
    const manifest = await loadManifest(fixture);

    expect(manifest.agent.kind).toBe("agent");
    expect(manifest.agent.definition.defaultTools).toBe(false);
    expect([...manifest.tools.keys()]).toEqual(["echo"]);
    expect(manifest.hooks).toHaveLength(1);
  });

  it("orders instructions by file name", async () => {
    const manifest = await loadManifest(fixture);
    expect(manifest.instructions.map((entry) => entry.source)).toEqual([
      "10-first.ts",
      "20-second.ts",
    ]);
  });

  it("reads the real agent instruction order without importing them", async () => {
    const files = await listInstructionFiles(realAgent);
    const sorted = files.toSorted((left, right) =>
      left.localeCompare(right, "en")
    );
    expect(files).toEqual(sorted);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => /^\d/u.test(file))).toBe(true);
  });
});
