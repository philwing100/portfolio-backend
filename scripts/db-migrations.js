#!/usr/bin/env node
// Check and apply supabase/migrations/*.sql against the database in DATABASE_URL (.env).
// See CONNECTORS.md → Supabase Postgres. Prints names and counts only, never connection values.
//
//   node scripts/db-migrations.js status                 which migrations are live (read-only)
//   node scripts/db-migrations.js apply --dry-run <f…>   run the files, then roll back
//   node scripts/db-migrations.js apply <f…>             run each file in its own transaction
//
// The database has no migration history table (migrations were applied via the SQL editor), so
// `status` infers it: a file counts as applied when every table, added column and function it
// creates exists. It doesn't notice a function whose body a later file changed.
// ENV_FILE=<path> reads another .env (e.g. the main checkout's, from a worktree).
require('dotenv').config({ path: process.env.ENV_FILE || require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DIR = path.join(__dirname, '..', 'supabase', 'migrations');

function objectsIn(sql) {
  const code = sql.replace(/--.*$/gm, '');
  return {
    tables: [...code.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)/gi)].map((m) => m[1].toLowerCase()),
    columns: [...code.matchAll(/ALTER TABLE\s+(\w+)\s+ADD COLUMN(?: IF NOT EXISTS)?\s+(\w+)/gi)]
      .map((m) => [m[1].toLowerCase(), m[2].toLowerCase()]),
    functions: [...new Set([...code.matchAll(/CREATE(?: OR REPLACE)? FUNCTION\s+(\w+)/gi)].map((m) => m[1].toLowerCase()))],
  };
}

async function missingObjects(client, sql) {
  const { tables, columns, functions } = objectsIn(sql);
  const missing = [];
  for (const t of tables) {
    const { rows } = await client.query('SELECT to_regclass($1) AS t', [`public.${t}`]);
    if (!rows[0].t) missing.push(`table ${t}`);
  }
  for (const [t, c] of columns) {
    const { rowCount } = await client.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [t, c]);
    if (!rowCount) missing.push(`column ${t}.${c}`);
  }
  for (const f of functions) {
    const { rowCount } = await client.query(
      "SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = $1", [f]);
    if (!rowCount) missing.push(`function ${f}`);
  }
  return { missing, total: tables.length + columns.length + functions.length };
}

function resolveFile(arg) {
  const p = fs.existsSync(arg) ? arg : path.join(DIR, arg);
  if (!fs.existsSync(p)) throw new Error(`No such migration: ${arg}`);
  return p;
}

async function status(client) {
  await client.query('BEGIN READ ONLY');
  try {
    for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.sql')).sort()) {
      const { missing, total } = await missingObjects(client, fs.readFileSync(path.join(DIR, f), 'utf8'));
      const state = missing.length === 0 ? 'applied' : missing.length === total ? 'MISSING' : 'PARTIAL';
      console.log(`${state.padEnd(8)} ${f}${state === 'PARTIAL' ? `  (missing: ${missing.join(', ')})` : ''}`);
    }
  } finally {
    await client.query('ROLLBACK');
  }
}

async function apply(client, files, dryRun) {
  if (!files.length) throw new Error('Name the migration file(s) to apply');
  const paths = files.map(resolveFile);
  if (dryRun) await client.query('BEGIN');
  try {
    for (const p of paths) {
      const sql = fs.readFileSync(p, 'utf8');
      if (!dryRun) await client.query('BEGIN');
      try {
        await client.query(sql);
        const { missing } = await missingObjects(client, sql);
        if (missing.length) throw new Error(`after running it, still missing: ${missing.join(', ')}`);
        if (!dryRun) await client.query('COMMIT');
        console.log(`${dryRun ? 'ok (dry run)' : 'applied'}  ${path.basename(p)}`);
      } catch (err) {
        if (!dryRun) await client.query('ROLLBACK');
        throw new Error(`${path.basename(p)}: ${err.message}`);
      }
    }
  } finally {
    if (dryRun) { await client.query('ROLLBACK'); console.log('dry run: rolled back, nothing changed'); }
  }
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!['status', 'apply'].includes(cmd)) {
    console.log('usage: node scripts/db-migrations.js status | apply [--dry-run] <file…>');
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (.env)');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  const client = await pool.connect();
  try {
    if (cmd === 'status') await status(client);
    else await apply(client, rest.filter((a) => a !== '--dry-run'), rest.includes('--dry-run'));
  } finally {
    client.release();
    await pool.end();
  }
})().catch((err) => { console.error('error:', err.message); process.exit(1); });
