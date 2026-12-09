import path from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS_FOLDER = path.resolve(process.cwd(), "drizzle");

/**
 * Opens the database and applies migrations.
 *
 * With `DATABASE_URL` set (staging, production) this talks to a real
 * Postgres server. Without it, it runs PGlite, a real Postgres engine inside
 * the process, so a fresh clone needs no Docker. `PGLITE_DIR` keeps the data
 * on disk between restarts; leaving it unset keeps everything in memory.
 */
export async function createDb(): Promise<Db> {
  const url = process.env["DATABASE_URL"];
  if (url) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const db = drizzle(new Pool({ connectionString: url }), { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    return db;
  }

  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const db = drizzle(new PGlite(process.env["PGLITE_DIR"]), { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return db;
}

export { schema };
