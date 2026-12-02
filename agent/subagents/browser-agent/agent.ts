import { defineAgent, defineDynamic } from "eve";
import { env } from "@shared/environment";
import { selectLanguageModel } from "@shared/models/provider";

export default defineAgent({
  tool: false,
  description:
    "Execute one bounded browser assignment for the root coordinator, including secure vault autofill, transaction preparation, optional durable browser images, human-takeover handoff, cleanup, and a concise verified result.",
  model: defineDynamic(() =>
    selectLanguageModel(env.BLUD_BROWSER_MODEL ?? "meta/muse-spark-1.3")
  ),
  reasoning: "low",
  compaction: {
    threshold: 0.7,
  },
});
