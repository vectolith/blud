import { nativeTurnExecutor } from "./shared/runtime/native-turn";

const prompt = process.argv[2] ?? "/models";
const started = Date.now();
const result = await nativeTurnExecutor()({
  prompt,
  channel: "smoke",
  threadTs: "0",
  userId: "U0CMP25L285",
});
console.log(JSON.stringify({ prompt, text: result.text, ms: Date.now() - started }, null, 2));
