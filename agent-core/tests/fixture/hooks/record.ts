import { defineHook } from "../../../define";

export const seen: string[] = [];

export default defineHook({
  events: {
    "turn.settled"(event) {
      seen.push(event.kind);
    },
  },
});
