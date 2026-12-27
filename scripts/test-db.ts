import postgres from "postgres";
import { readdir } from "node:fs/promises";

/**
 * Builds a fresh LOCAL test database from the production migrations, for the
 * database tests in tests-db/. It refuses any database that is not on this
 * computer, so it can never touch the live data.
 *
 * Run every database test (builds the database first, then runs tests-db/):
 *   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54339/innseva_test bun run test:db
 * It needs a local Postgres 16 (Homebrew postgresql@16) listening on that port.
 * The database named in the URL is dropped and rebuilt each time.
 *
 * Supabase has pieces a plain Postgres lacks: the anon/authenticated/
 * service_role roles, auth.uid()/auth.jwt(), and the pg_cron and pg_net
 * extensions the night-audit scheduler (0018) uses. Small stand-ins are made
 * for them here; the migration files themselves run unchanged.
 */
export function localTestDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("Set TEST_DATABASE_URL to a local Postgres database (for example postgres://postgres@127.0.0.1:54339/innseva_test).");
  const host = new URL(url.replace(/^postgres(ql)?:/, "http:")).hostname;
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) throw new Error(`TEST_DATABASE_URL must be a database on this computer, not ${host}.`);
  return url;
}

const statements = (text: string) => text.split("--> statement-breakpoint").map((part) => part.trim()).filter((part) => part.replace(/--[^\n]*/g, "").trim());

async function main() {
  const url = localTestDatabaseUrl();
  const name = new URL(url.replace(/^postgres(ql)?:/, "http:")).pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unexpected database name: ${name}`);
  // Start from an empty database every time.
  const admin = postgres(url.replace(/\/[^/?]+(\?|$)/, "/postgres$1"), { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${name} with (force)`);
  await admin.unsafe(`create database ${name}`);
  await admin.end();

  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    for (const role of ["anon", "authenticated", "service_role"])
      await sql.unsafe(`do $$ begin if not exists (select 1 from pg_roles where rolname='${role}') then create role ${role} nologin; end if; end $$`);
    await sql.unsafe(`
      create schema auth;
      create function auth.uid() returns uuid language sql as $$select null::uuid$$;
      create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;
      create schema cron;
      create table cron.job (jobid bigserial primary key, jobname text, schedule text, command text);
      create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
        $$insert into cron.job (jobname, schedule, command) values (job_name, schedule, command) returning jobid$$;
      create function cron.unschedule(job_name text) returns boolean language sql as
        $$with gone as (delete from cron.job where jobname = job_name returning 1) select exists (select 1 from gone)$$;
      create schema net;
      create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000)
        returns bigint language sql as $$select 0::bigint$$;
      create table public.schema_migrations (name text primary key, applied_at timestamptz not null default now());
    `);
    const runFile = async (path: string) => {
      // The stand-ins above replace these two Supabase extensions.
      const parts = statements(await Bun.file(path).text()).filter((part) => !/^CREATE EXTENSION IF NOT EXISTS (pg_cron|pg_net);?$/i.test(part.replace(/^--[^\n]*\n/gm, "").trim()));
      await sql.begin(async (tx) => { for (const part of parts) await tx.unsafe(part); });
    };
    const files = (await readdir("drizzle-production")).filter((file) => /^\d{4}_.*\.sql$/.test(file)).sort();
    let rls = false;
    for (const file of files) {
      if (!rls && file >= "0013") { await runFile("supabase/rls.sql"); rls = true; }
      await runFile(`drizzle-production/${file}`);
      await sql`insert into public.schema_migrations (name) values (${file})`;
    }
    await runFile("supabase/rls.sql");
    // Never let a test copy call the live night-audit job.
    await sql`delete from cron.job`;
    // The base property the tests copy to make their own (Test B, Stale Test).
    await sql`insert into properties (id, name, address_line_1, city, region, postal_code, country_code, phone, timezone, currency_code, status)
      values ('11111111-1111-4111-8111-111111111111', 'Test A', '1 St', 'X', 'TX', '1', 'US', '1', 'America/Chicago', 'USD', 'active')`;
    console.log(`Test database ${name} is ready: ${files.length} migrations applied.`);
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await main();
