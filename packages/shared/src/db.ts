import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

export type Db = NodePgDatabase<Record<string, unknown>>;
/** Anything that can run drizzle queries: the db itself or a transaction. */
export type Tx = Pick<Db, 'insert' | 'select' | 'update' | 'delete' | 'execute'>;

export function createDb(url: string, opts: { max?: number } = {}) {
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10 });
  const db: Db = drizzle(pool);
  return { pool, db };
}

/**
 * Apply this service's migrations. An advisory lock keyed on the schema name
 * makes it safe when several replicas start at once.
 */
export async function runMigrations(pool: pg.Pool, schemaName: string, migrationsFolder: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [schemaName]);
    await migrate(drizzle(client), { migrationsFolder, migrationsSchema: schemaName });
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', [schemaName]).catch(() => {});
    client.release();
  }
}
