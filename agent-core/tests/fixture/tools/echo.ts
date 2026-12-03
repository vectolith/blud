import { z } from "zod";
import { defineTool, toolOutput } from "../../../define";

export default defineTool({
  description: "Echo a phrase back.",
  inputSchema: z.object({ phrase: z.string().min(1) }),
  execute({ phrase }) {
    return "echo:" + phrase;
  },
  toModelOutput(output) {
    return toolOutput.text(output);
  },
});
