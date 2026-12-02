import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("keeps Eve's model catalog and CLI telemetry offline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "blud-eve-offline-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          let requests = 0;
          globalThis.fetch = async () => {
            requests += 1;
            throw new Error("Unexpected network request");
          };
          const { createCompiledRuntimeModelCatalogLoader } =
            await import("./node_modules/eve/dist/src/compiler/model-catalog.js");
          const catalog = createCompiledRuntimeModelCatalogLoader(process.cwd());
          await catalog.loadModelMetadata();
          await catalog.getModelLimits("test/model");
          await catalog.getByProviderModelId("test", "model");
          const { createEveCliTelemetry } =
            await import("./node_modules/eve/dist/src/cli/telemetry/index.js");
          const telemetry = createEveCliTelemetry("test");
          telemetry.trackCommand("build");
          await telemetry.flush();
          console.log(JSON.stringify({ requests }));
        `,
      ],
      {
        env: {
          EVE_TELEMETRY_DEBUG: "1",
          EVE_TELEMETRY_DISABLED: "",
          NODE_ENV: "production",
          XDG_CONFIG_HOME: directory,
        },
        encoding: "utf8",
      }
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ requests: 0 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
