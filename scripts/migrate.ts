// Applies migrations/*.sql in name order, once each, each in a transaction.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import 'dotenv/config';
import { getPool, closePool } from '../src/db.js';

const dir = join(import.meta.dirname, '..', 'migrations');
const pool = getPool();

await pool.query(`create table if not exists schema_migrations (
  name text primary key, applied_at timestamptz not null default now())`);
const done = new Set((await pool.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));

for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
  if (done.has(file)) continue;
  const sql = await readFile(join(dir, file), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(sql);
    await client.query('insert into schema_migrations (name) values ($1)', [file]);
    await client.query('commit');
    console.log(`applied ${file}`);
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
await closePool();
