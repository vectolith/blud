import { pgTable, text } from "drizzle-orm/pg-core";

export const profileMemoryDocuments = pgTable("profile_memory_documents", {
  key: text("key").primaryKey(),
  content: text("content").notNull(),
  version: text("version").notNull(),
});
