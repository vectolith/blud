import { pgTable, text } from "drizzle-orm/pg-core";

export const slackEventReceipts = pgTable("slack_event_receipts", {
  legacyKey: text("legacy_key").primaryKey(),
});
