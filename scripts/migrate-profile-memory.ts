import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

const { env } = await import("@shared/environment");
const storeId = env.PROFILE_MEMORY_MIGRATION_BLOB_STORE_ID;
const token = env.PROFILE_MEMORY_MIGRATION_BLOB_TOKEN;
if (!storeId || !token) {
  throw new Error(
    "Set PROFILE_MEMORY_MIGRATION_BLOB_STORE_ID and PROFILE_MEMORY_MIGRATION_BLOB_TOKEN to the source store credentials."
  );
}

const { migrateProfileMemory } = await import("./profile-memory/migrate");
const count = await migrateProfileMemory(
  { storeId, token },
  new AbortController().signal
);
console.log(`Copied and verified ${String(count)} profile memory documents.`);
