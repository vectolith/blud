import { defineDynamic, defineInstructions } from "eve/instructions";
import { resolveModeInstructions } from "@agent/lib/mode";
import messageStyle from "./content/message-style.md?raw";

export default defineDynamic((context) => {
  const content = resolveModeInstructions(context, {
    interactive: messageStyle,
    "scheduled-report": messageStyle,
  });
  return content === null ? null : defineInstructions({ content });
});
