import { defineDynamic, defineInstructions } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import workerCoordination from "./content/worker-coordination.md?raw";

export default defineDynamic((context) => {
  const content = resolveModeInstructions(context, {
    interactive: workerCoordination,
    "scheduled-worker": workerCoordination,
  });
  return content === null ? null : defineInstructions({ content });
});
