import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export const entries = sqliteTable("entries", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  concept: text("concept").notNull(),
  definition: text("definition").notNull(),
  example: text("example").notNull().default(""),
  categories: text("categories", { mode: "json" }).$type<string[]>().notNull(),
  aliases: text("aliases", { mode: "json" }).$type<string[]>().notNull(),
  source: text("source").notNull().default(""),
  author: text("author").notNull().default("Lerngruppe"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  version: integer("version").notNull().default(1),
});
export const insertEntrySchema = createInsertSchema(entries).omit({
  id: true, key: true, createdAt: true, updatedAt: true, version: true,
}).extend({
  concept: z.string().trim().min(1, "Bitte einen Begriff eingeben.").max(150),
  definition: z.string().trim().min(3, "Die Erklärung ist noch etwas kurz.").max(20000),
  example: z.string().trim().max(5000).default(""),
  categories: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
  aliases: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
  source: z.string().trim().max(500).default(""),
  author: z.string().trim().max(60).default("Lerngruppe"),
});
export type InsertEntry = z.infer<typeof insertEntrySchema>;
// The browser scales photos down first. All photos of one entry travel in one request,
// which has to stay below the 4 MB JSON limit here and Vercel's 4.5 MB body limit.
export const MAX_PHOTOS = 4;
export const MAX_PHOTO_BYTES = 700_000;
const caption = z.string().trim().max(200, "Die Bildbeschreibung ist zu lang.").default("");
export const photosSchema = z.array(z.union([
  z.object({ id: z.string().min(1).max(60), caption }),
  z.object({ data: z.base64().min(1).max(Math.ceil(MAX_PHOTO_BYTES / 3) * 4, "Ein Foto ist zu groß."), caption }),
])).max(MAX_PHOTOS, `Pro Eintrag sind höchstens ${MAX_PHOTOS} Fotos möglich.`);
export type PhotoInput = z.infer<typeof photosSchema>[number];
export type PhotoMeta = { id: string; caption: string };
export type EntryRow = typeof entries.$inferSelect;
export type Entry = EntryRow & { photos: PhotoMeta[] };
export const conceptKey = (value: string) => value.normalize("NFC").trim().toLocaleLowerCase("de-DE");
