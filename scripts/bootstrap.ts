// One-shot bootstrap, run by the `bootstrap` container before any service
// starts. It is idempotent, so it is safe to run on every `docker compose up`.
//
// 1. Postgres: one role + one schema per service. The role owns only its own
//    schema and has no USAGE on any other, so "no service reads another's
//    database" is enforced by Postgres grants, not just by convention.
// 2. Object storage: create the buckets (sheet images, admit-card PDFs).
import pg from 'pg';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

export const SERVICES = ['hello', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'scoring', 'results', 'notifications', 'gateway'];
const BUCKETS = ['sheets', 'admit-cards', 'photos'];

/** Per-service DB password: DB_PW_<SERVICE> if set, else a local-only default. */
export function servicePassword(service: string): string {
  return process.env[`DB_PW_${service.toUpperCase()}`] ?? `${service}_local_pw`;
}

async function bootstrapPostgres() {
  const url = process.env.PG_ADMIN_URL;
  if (!url) throw new Error('missing env PG_ADMIN_URL');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ db: string }>('select current_database() as db');
    const database = rows[0]!.db;
    // CREATE on the database is needed by the drizzle migrator (it runs
    // CREATE SCHEMA IF NOT EXISTS). It does not grant reads on other schemas.
    // Nobody but the owner may create objects in public.
    await client.query('revoke create on schema public from public');
    for (const svc of SERVICES) {
      const role = `svc_${svc}`;
      const pw = servicePassword(svc).replace(/'/g, "''");
      await client.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} login password '${pw}';
          else
            alter role ${role} login password '${pw}';
          end if;
        end $$;`);
      await client.query(`grant connect, create on database "${database}" to ${role}`);
      await client.query(`create schema if not exists ${svc} authorization ${role}`);
      await client.query(`alter role ${role} set search_path = ${svc}`);
    }
    console.log(`postgres: ${SERVICES.length} service roles/schemas ready`);
  } finally {
    await client.end();
  }
}

async function bootstrapStorage() {
  const endpoint = process.env.S3_ENDPOINT;
  if (!endpoint) throw new Error('missing env S3_ENDPOINT');
  const s3 = new S3Client({
    endpoint,
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? 'local',
      secretAccessKey: process.env.S3_SECRET_KEY ?? 'local',
    },
  });
  for (const Bucket of BUCKETS) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket }));
    } catch {
      await s3.send(new CreateBucketCommand({ Bucket }));
    }
  }
  console.log(`storage: buckets ${BUCKETS.join(', ')} ready`);
}

async function withRetry(name: string, fn: () => Promise<void>, attempts = 30) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      console.log(`${name} not ready (${(err as Error).message}); retry ${i}/${attempts}`);
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

await withRetry('postgres', bootstrapPostgres);
await withRetry('storage', bootstrapStorage);
