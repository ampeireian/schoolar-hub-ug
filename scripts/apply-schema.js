'use strict';

/**
 * Apply supabase-schema.sql to the configured Neon PostgreSQL database.
 *
 *   node scripts/apply-schema.js
 *
 * Uses DATABASE_URL (or DATABASE_URL_UNPOOLED when set) from the environment
 * or `.env`. Safe to re-run: the schema is idempotent.
 */

const fs = require('fs');
const path = require('path');
const env = require('../config/env');
const { createPool } = require('../db');

async function main() {
  const url = env.DATABASE_URL_UNPOOLED || env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not configured. Set it in .env or the environment.');
    process.exit(1);
  }
  const schemaPath = path.join(__dirname, '..', 'supabase-schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const pool = createPool(url);
  try {
    await pool.query('select 1');
    await pool.query(sql);
    const tables = await pool.query(
      "select tablename from pg_tables where schemaname = 'public' order by tablename"
    );
    console.log('Schema applied successfully. Tables (' + tables.rows.length + '):');
    console.log(tables.rows.map(function (r) { return r.tablename; }).join(', '));
    const fn = await pool.query(
      "select proname from pg_proc where proname = 'credit_nardopay_deposit'"
    );
    console.log('credit_nardopay_deposit installed: ' + (fn.rows.length > 0 ? 'yes' : 'NO'));
  } finally {
    await pool.end();
  }
}

main().catch(function (err) {
  console.error('Failed to apply schema:', err.message);
  if (err.position) console.error('SQL position:', err.position);
  if (err.detail) console.error('Detail:', err.detail);
  process.exit(1);
});
