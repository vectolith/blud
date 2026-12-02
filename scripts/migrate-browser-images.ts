import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

const { env } = await import("@shared/environment");
const storeId = env.BROWSER_IMAGE_MIGRATION_BLOB_STORE_ID;
const token = env.BROWSER_IMAGE_MIGRATION_BLOB_TOKEN;
if (!storeId || !token) {
  throw new Error(
    "Set BROWSER_IMAGE_MIGRATION_BLOB_STORE_ID and BROWSER_IMAGE_MIGRATION_BLOB_TOKEN to the source store credentials."
  );
}

const { migrateBrowserImages } = await import("./browser-images/migrate");
const count = await migrateBrowserImages(
  { storeId, token },
  new AbortController().signal
);
console.log(`Copied and verified ${String(count)} browser images.`);
