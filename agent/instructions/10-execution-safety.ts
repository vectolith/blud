import { defineDynamic, defineInstructions } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import executionSafety from "./content/execution-safety.md?raw";

export default defineDynamic((context) => {
  const content = resolveModeInstructions(context, {
    interactive: executionSafety,
    "scheduled-worker": executionSafety,
  });
  return content === null ? null : defineInstructions({ content });
});
