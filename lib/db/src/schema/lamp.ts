import { pgTable, text, timestamp, jsonb, boolean } from "drizzle-orm/pg-core";

export const lampSettingsTable = pgTable("lamp_settings", {
  id: text("id").primaryKey().default("lamp_01"),
  settings: jsonb("settings").notNull().$type<Record<string, unknown>>(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const lampHistoryTable = pgTable("lamp_history", {
  id: text("id").primaryKey(),
  lampId: text("lamp_id").notNull().default("lamp_01"),
  item: text("item").notNull(),
  category: text("category").notNull(),
  source: text("source").notNull(),
  earlyCompletion: boolean("early_completion").notNull().default(false),
  completedAt: timestamp("completed_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
