import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { and, eq } from "drizzle-orm";
import { entries, conceptKey, type Entry, type EntryRow, type InsertEntry, type PhotoMeta } from "../shared/schema.js";
import type { PhotoWrite } from "./photos.js";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type Database from "better-sqlite3";

export interface IStorage {
  list(): Promise<Entry[]>;
  create(data: InsertEntry, photos?: PhotoWrite[]): Promise<Entry | undefined>;
  update(id: string, data: InsertEntry, version: number, photos?: PhotoWrite[]): Promise<Entry | undefined>;
  photo(id: string): Promise<{ type: string; data: Buffer } | undefined>;
  remove(id: string): Promise<boolean>;
  import(data: InsertEntry[]): Promise<{ imported: number; skipped: number }>;
}
const tableSQL = `CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, concept TEXT NOT NULL,
  definition TEXT NOT NULL, example TEXT NOT NULL, categories TEXT NOT NULL,
  aliases TEXT NOT NULL, source TEXT NOT NULL, author TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
)`;
// Separate table: the glossary list is polled every 20 seconds and must never load image bytes.
const photoTableSQL = (binary: "BYTEA" | "BLOB") => `CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, caption TEXT NOT NULL, type TEXT NOT NULL,
  data ${binary} NOT NULL, created_at TEXT NOT NULL
)`;
const photoIndexSQL = "CREATE INDEX IF NOT EXISTS photos_entry_id ON photos (entry_id)";
const listSQL = `SELECT e.*, (SELECT json_agg(json_build_object('id', p.id, 'caption', p.caption) ORDER BY p.position)
  FROM photos p WHERE p.entry_id = e.id) AS photos FROM entries e ORDER BY e.concept`;
function makeEntry(data: InsertEntry): EntryRow {
  const now = new Date().toISOString();
  return { ...data, author: data.author || "Lerngruppe", id: randomUUID(), key: conceptKey(data.concept), createdAt: now, updatedAt: now, version: 1 };
}
const columns = "id,key,concept,definition,example,categories,aliases,source,author,created_at,updated_at,version";
const insertSQL = `INSERT INTO entries (${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (key) DO NOTHING RETURNING *`;
function values(e: EntryRow) { return [e.id,e.key,e.concept,e.definition,e.example,JSON.stringify(e.categories),JSON.stringify(e.aliases),e.source,e.author,e.createdAt,e.updatedAt,e.version]; }
function fromPG(r: any): Entry {
  return { id:r.id,key:r.key,concept:r.concept,definition:r.definition,example:r.example,categories:JSON.parse(r.categories),aliases:JSON.parse(r.aliases),source:r.source,author:r.author,createdAt:r.created_at,updatedAt:r.updated_at,version:r.version,photos:r.photos ?? [] };
}

class DatabaseStorage implements IStorage {
  private ready?: Promise<void>;
  private pool?: Pool;
  private sqlite?: Database.Database;
  private db?: BetterSQLite3Database;
  private async init() {
    if (!this.ready) this.ready = this.initialize().catch(e => { this.ready = undefined; throw e; });
    return this.ready;
  }
  private async initialize() {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (url) {
      this.pool ??= new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        // Serialize the first-run schema creation across concurrent serverless instances.
        await client.query("SELECT pg_advisory_xact_lock(918273645)");
        await client.query(tableSQL);
        await client.query(photoTableSQL("BYTEA"));
        await client.query(photoIndexSQL);
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    } else {
      if (process.env.VERCEL) throw Object.assign(new Error("Die Datenbank fehlt. Bitte DATABASE_URL in Vercel hinterlegen und neu deployen."), { status: 503 });
      const [{ default: SQLite }, { drizzle }] = await Promise.all([import("better-sqlite3"), import("drizzle-orm/better-sqlite3")]);
      this.sqlite = new SQLite(process.env.SQLITE_PATH || "data.db");
      this.sqlite.pragma("journal_mode = WAL");
      this.sqlite.pragma("busy_timeout = 5000");
      this.sqlite.pragma("foreign_keys = ON");
      this.sqlite.exec([tableSQL, photoTableSQL("BLOB"), photoIndexSQL].join(";"));
      this.db = drizzle(this.sqlite);
    }
  }
  async list() {
    await this.init();
    if (this.pool) return (await this.pool.query(listSQL)).rows.map(fromPG);
    const photos = new Map<string, PhotoMeta[]>();
    for (const { entryId, ...meta } of this.sqlite!.prepare("SELECT id, caption, entry_id AS entryId FROM photos ORDER BY position").all() as (PhotoMeta & { entryId: string })[])
      photos.set(entryId, [...(photos.get(entryId) || []), meta]);
    return this.db!.select().from(entries).all().map(e => ({ ...e, photos: photos.get(e.id) || [] }));
  }
  async photo(id: string) {
    await this.init();
    if (this.pool) return (await this.pool.query("SELECT type, data FROM photos WHERE id=$1", [id])).rows[0] as { type: string; data: Buffer } | undefined;
    return this.sqlite!.prepare("SELECT type, data FROM photos WHERE id=?").get(id) as { type: string; data: Buffer } | undefined;
  }
  private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
    const client = await this.pool!.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }
  /** Makes the stored photos of one entry match the given list. IDs of other entries are ignored. */
  private async writePhotosPG(client: PoolClient, entryId: string, photos: PhotoWrite[]) {
    await client.query("DELETE FROM photos WHERE entry_id=$1 AND NOT (id = ANY($2::text[]))", [entryId, photos.flatMap(p => "id" in p ? [p.id] : [])]);
    for (const [position, p] of photos.entries()) {
      if ("id" in p) await client.query("UPDATE photos SET position=$1,caption=$2 WHERE id=$3 AND entry_id=$4", [position, p.caption, p.id, entryId]);
      else await client.query("INSERT INTO photos (id,entry_id,position,caption,type,data,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [randomUUID(), entryId, position, p.caption, p.type, p.data, new Date().toISOString()]);
    }
  }
  private async photosPG(client: PoolClient, entryId: string): Promise<PhotoMeta[]> {
    return (await client.query("SELECT id, caption FROM photos WHERE entry_id=$1 ORDER BY position", [entryId])).rows;
  }
  private writePhotosSQLite(entryId: string, photos: PhotoWrite[]) {
    const db = this.sqlite!;
    const kept = new Set(photos.flatMap(p => "id" in p ? [p.id] : []));
    for (const { id } of this.photosSQLite(entryId)) if (!kept.has(id)) db.prepare("DELETE FROM photos WHERE id=?").run(id);
    photos.forEach((p, position) => {
      if ("id" in p) db.prepare("UPDATE photos SET position=?,caption=? WHERE id=? AND entry_id=?").run(position, p.caption, p.id, entryId);
      else db.prepare("INSERT INTO photos (id,entry_id,position,caption,type,data,created_at) VALUES (?,?,?,?,?,?,?)").run(randomUUID(), entryId, position, p.caption, p.type, p.data, new Date().toISOString());
    });
  }
  private photosSQLite(entryId: string) {
    return this.sqlite!.prepare("SELECT id, caption FROM photos WHERE entry_id=? ORDER BY position").all(entryId) as PhotoMeta[];
  }
  async create(data: InsertEntry, photos: PhotoWrite[] = []) {
    await this.init();
    const entry = makeEntry(data);
    if (this.pool) return this.transaction(async client => {
      const row = (await client.query(insertSQL, values(entry))).rows[0];
      if (!row) return undefined;
      await this.writePhotosPG(client, entry.id, photos);
      return { ...fromPG(row), photos: await this.photosPG(client, entry.id) };
    });
    return this.sqlite!.transaction(() => {
      const row = this.db!.insert(entries).values(entry).onConflictDoNothing({ target: entries.key }).returning().get();
      if (!row) return undefined;
      this.writePhotosSQLite(entry.id, photos);
      return { ...row, photos: this.photosSQLite(entry.id) };
    })();
  }
  async update(id: string, data: InsertEntry, version: number, photos?: PhotoWrite[]) {
    await this.init();
    const patch = { ...data, key: conceptKey(data.concept), author: data.author || "Lerngruppe", updatedAt: new Date().toISOString(), version: version + 1 };
    if (this.pool) return this.transaction(async client => {
      const r = await client.query(`UPDATE entries SET key=$1,concept=$2,definition=$3,example=$4,categories=$5,aliases=$6,source=$7,author=$8,updated_at=$9,version=$10 WHERE id=$11 AND version=$12 RETURNING *`,
        [patch.key,patch.concept,patch.definition,patch.example,JSON.stringify(patch.categories),JSON.stringify(patch.aliases),patch.source,patch.author,patch.updatedAt,patch.version,id,version]);
      if (!r.rows[0]) return undefined;
      if (photos) await this.writePhotosPG(client, id, photos);
      return { ...fromPG(r.rows[0]), photos: await this.photosPG(client, id) };
    });
    return this.sqlite!.transaction(() => {
      const row = this.db!.update(entries).set(patch).where(and(eq(entries.id,id),eq(entries.version,version))).returning().get();
      if (!row) return undefined;
      if (photos) this.writePhotosSQLite(id, photos);
      return { ...row, photos: this.photosSQLite(id) };
    })();
  }
  async remove(id: string) {
    await this.init();
    return this.pool ? !!(await this.pool.query("DELETE FROM entries WHERE id=$1", [id])).rowCount : this.db!.delete(entries).where(eq(entries.id,id)).run().changes > 0;
  }
  async import(data: InsertEntry[]) {
    await this.init();
    let imported = 0;
    if (this.pool) {
      const client: PoolClient = await this.pool.connect();
      try {
        await client.query("BEGIN");
        // Batches keep large imports within serverless time limits. One transaction for all batches.
        for (let i = 0; i < data.length; i += 100) {
          const batch = data.slice(i, i + 100).map(makeEntry);
          const placeholders = batch.map((_, n) => `(${Array.from({length:12}, (_, j) => `$${n * 12 + j + 1}`).join(",")})`).join(",");
          const r = await client.query(`INSERT INTO entries (${columns}) VALUES ${placeholders} ON CONFLICT (key) DO NOTHING`, batch.flatMap(values));
          imported += r.rowCount || 0;
        }
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    } else {
      this.db!.transaction(tx => {
        for (const item of data) imported += tx.insert(entries).values(makeEntry(item)).onConflictDoNothing({target:entries.key}).run().changes;
      });
    }
    return { imported, skipped: data.length - imported };
  }
  /** For tests: Windows cannot delete a database file that is still open. */
  async close() {
    await this.pool?.end();
    this.sqlite?.close();
    this.pool = this.sqlite = this.db = this.ready = undefined;
  }
}
export const storage = new DatabaseStorage();
