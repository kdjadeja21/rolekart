// In-process Postgres 17 (PGlite) with stand-ins for the Supabase pieces it lacks: auth.uid(),
// API roles, Vault, pg_net (records calls) and pg_cron (records schedules).
import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db, Queryable, Row } from "../../src/server/db.ts";

const ROOT = join(import.meta.dirname, "..", "..");

const SUPABASE_STUBS = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant usage on schema public to anon, authenticated;
create schema extensions;
create schema vault;
create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
create schema net;
create table net.calls (id bigserial primary key, url text, body jsonb, headers jsonb, timeout_milliseconds int);
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
                              headers jsonb default '{}', timeout_milliseconds int default 5000)
returns bigint language sql as
  $$ insert into net.calls (url, body, headers, timeout_milliseconds)
     values (url, body, headers, timeout_milliseconds) returning id $$;
create schema cron;
create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
  $$ insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
     on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
     returning jobid $$;
`;

export interface TestDb extends Db {
  pg: PGlite;
  one<T extends Row = Row>(text: string, params?: unknown[]): Promise<T>;
}

export async function makeDb(): Promise<TestDb> {
  const pg = await PGlite.create();
  await pg.exec(SUPABASE_STUBS);
  const dir = join(ROOT, "supabase", "migrations");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, f), "utf8").replace(/^create extension.*$/gim, "");
    await pg.exec(sql);
  }
  // Production uses postgres.js, which JSON.stringify()s every parameter whose server-inferred type
  // is json/jsonb, strings included. PGlite passes strings through untouched, which hid the
  // "$n::jsonb with a JSON-text param becomes a jsonb string" bug from every test. Match postgres.js.
  const postgresJsSerializers = { 114: JSON.stringify, 3802: JSON.stringify };
  const wrap = (q: { query: PGlite["query"] }): Queryable => ({
    query: async <T extends Row>(text: string, params: unknown[] = []) =>
      (await q.query<T>(text, params, { serializers: postgresJsSerializers })).rows,
  });
  const base = wrap(pg);
  return {
    pg,
    ...base,
    one: async <T extends Row>(text: string, params: unknown[] = []) => (await base.query<T>(text, params))[0]!,
    tx: <T>(fn: (q: Queryable) => Promise<T>) => pg.transaction((t) => fn(wrap(t))),
  };
}

export async function seedPhase0(db: TestDb, email = "owner@rolekart.test"): Promise<string> {
  const u = await db.one<{ id: string }>("insert into auth.users (email) values ($1) returning id", [email]);
  await db.query("select set_config('rolekart.seed_email', $1, false)", [email]);
  await db.pg.exec(readFileSync(join(ROOT, "supabase", "seed", "phase0_test_profiles.sql"), "utf8"));
  return u.id;
}

export async function setVault(db: TestDb) {
  await db.query(
    `insert into vault.decrypted_secrets (name, decrypted_secret) values
       ('rolekart_dispatch_fn_url', 'https://ref.supabase.co/functions/v1/dispatch-runs'),
       ('rolekart_dispatch_fn_auth', 'test-fn-bearer')
     on conflict (name) do update set decrypted_secret = excluded.decrypted_secret`,
  );
}

/** Local IST wall-clock time on a given date -> Date (IST is UTC+05:30, no DST). */
export function ist(date: string, hhmm: string): Date {
  return new Date(`${date}T${hhmm}:00+05:30`);
}
export const plusMin = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
