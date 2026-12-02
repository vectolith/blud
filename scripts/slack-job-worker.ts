import { drainJobs } from "./slack/worker";

let stopping = false;
function stop() {
  stopping = true;
  console.log("[jobs] stopping after the current job");
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

function shouldStop() {
  return stopping;
}

/* oxlint-disable eslint/no-await-in-loop -- Poll and drain serially until shutdown. */
while (!shouldStop()) {
  try {
    await drainJobs({ shouldStop });
  } catch (error) {
    console.error(
      "[jobs] worker failed:",
      error instanceof Error ? error.message : "unknown error"
    );
  }
  if (!shouldStop()) await new Promise((resolve) => setTimeout(resolve, 5_000));
}
/* oxlint-enable eslint/no-await-in-loop */
