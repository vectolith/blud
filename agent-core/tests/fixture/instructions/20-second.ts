import { defineDynamic, defineInstructions } from "../../../define";

export default defineDynamic((context: { mode: string }) =>
  context.mode === "interactive"
    ? defineInstructions({ content: "Second instruction." })
    : null
);
