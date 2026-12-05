import postgres from "postgres";

export type Row = Record<string, unknown>;
export interface Queryable {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
}

/**
 * Server-side Postgres access for the Vercel route handlers (service connection; never sent to a
 * browser). Params are always plain strings / numbers / null: arrays and objects are passed as
 * JSON text and cast in SQL, so the same queries run on postgres.js and PGlite (tests).
 */
export function postgresDb(url: string): Db {
  // Transaction-mode pooler (Vercel): max 1, no prepared statements, SSL required.
  // https://supabase.com/docs/guides/database/connecting-to-postgres
  const sql = postgres(url, { prepare: false, max: 1, idle_timeout: 20, ssl: "require" });
  const wrap = (s: postgres.Sql | postgres.TransactionSql): Queryable => ({
    query: async <T extends Row>(text: string, params: unknown[] = []) =>
      (await s.unsafe(text, params as never[])) as unknown as T[],
  });
  return {
    ...wrap(sql),
    tx: async <T>(fn: (q: Queryable) => Promise<T>) => (await sql.begin((t) => fn(wrap(t)))) as T,
  };
}

let shared: Db | undefined;
export function getDb(): Db {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  shared ??= postgresDb(url);
  return shared;
}

export const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
export const json = (v: unknown): string => JSON.stringify(v ?? null);
