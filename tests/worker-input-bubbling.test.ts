import type * as Eve from "eve";
import type * as RuntimeModel from "../node_modules/eve/dist/src/runtime/agent/resolve-model.js";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import browserAgent from "@agent/subagents/browser-agent/agent";
import { dynamicContextFor, evaluateDynamic } from "@tests/helpers/dynamic";

vi.mock("eve", async (importOriginal) => ({
  ...(await importOriginal<typeof Eve>()),
  defineDynamic: <T>(fn: T) => fn,
}));

// Use the same normalization boundary as real delegation; calling the authored
// resolver alone does not validate which fields Eve accepts at runtime.
const { resolveRuntimeModelSelection } = await vi.importActual<
  typeof RuntimeModel
>(
  new URL("./runtime/agent/resolve-model.js", import.meta.resolve("eve"))
    .pathname
);

describe("worker input bubbling", () => {
  it("keeps native questions disabled inside browser workers", () => {
    expect(
      existsSync("agent/subagents/browser-agent/tools/ask_question.ts")
    ).toBe(false);
  });

  it("accepts the selected browser worker through Eve's runtime normalization", async () => {
    expect(browserAgent.tool).toBe(false);
    const selection = await evaluateDynamic(
      browserAgent.model,
      dynamicContextFor({
        channel: { kind: "channel:sendblue", metadata: {} },
        sessionId: "worker-test",
      })
    );
    await expect(
      resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata: () => {
          throw new Error("The configured context window must be used.");
        },
        selection,
      })
    ).resolves.toMatchObject({
      model: { modelId: "meta/muse-spark-1.3" },
      reference: { contextWindowTokens: 64_000 },
    });
  });

  it("ends the worker turn and routes the answer through its task id", () => {
    const instructions = readFileSync(
      "agent/instructions/content/role/interactive.md",
      "utf8"
    );
    const workerInstructions = readFileSync(
      "agent/subagents/browser-agent/instructions.md",
      "utf8"
    );

    expect(instructions).toContain(
      "continue that worker with its `run_browser` `taskId`"
    );
    expect(instructions).toContain(
      "Before surfacing a `Needs user input:` blocker"
    );
    expect(instructions).toContain(
      "confirm the worker explicitly reported checking compatible vault items"
    );
    expect(workerInstructions).toContain(
      "Before returning `Needs user input:` or `Needs vault setup:`"
    );
    expect(workerInstructions).toContain("select the relevant compatible item");
    expect(workerInstructions).toContain(
      "structured completion tool Eve supplies"
    );
    expect(workerInstructions).toContain(
      "Follow the structured completion tool's instructions"
    );
  });
});
