'use strict';

/**
 * Safe Neon PostgreSQL connection and schema readiness check.
 *
 * Loads `.env` through config/env.js and never prints secret values.
 * Exit code 0 = connection + schema ready; 1 = not ready.
 */

const env = require('../config/env');
const { createPool } = require('../db');

const CORE_TABLES = ['users', 'schools', 'wallets', 'transactions', 'payments', 'platform_settings'];
const FEATURE_TABLES = [
  'action_verifications', 'manual_deposit_grants', 'admin_edit_grants',
  'manual_deposits', 'wallet_revocations', 'admin_audit_logs', 'parent_link_requests'
];

function hostOf(value) {
  try {
    const parsed = new URL(value);
    return parsed.host + parsed.pathname;
  } catch (e) {
    return '(invalid URL)';
  }
}

async function main() {
  console.log('Schoolar Hub UG - Neon PostgreSQL readiness check');

  const isPlaceholder = /your[-_]|placeholder|example\.com|changeme/i.test(String(env.DATABASE_URL || ''));
  if (!env.DATABASE_URL || isPlaceholder) {
    console.log('DATABASE_URL: missing or placeholder');
    console.log('\nNOT READY: set DATABASE_URL to your Neon pooled connection string in .env.');
    process.exitCode = 1;
    return;
  }

  console.log('DATABASE_URL host: ' + hostOf(env.DATABASE_URL));
  console.log('DATABASE_URL_UNPOOLED: ' + (env.DATABASE_URL_UNPOOLED ? 'present' : 'not set (optional; used by schema tooling)'));

  const pool = createPool(env.DATABASE_URL);
  try {
    const ping = await pool.query('select current_database() as db, current_user as usr, version() as version');
    const row = ping.rows[0] || {};
    const versionLabel = String(row.version || '').split(' ').slice(0, 2).join(' ');
    console.log('Connection: OK (' + versionLabel + ')');
    console.log('Database: ' + (row.db || 'unknown'));

    const tableCheck = await pool.query(
      "select table_name from information_schema.tables where table_schema = 'public'"
    );
    const present = {};
    tableCheck.rows.forEach(function (r) { present[r.table_name] = true; });

    const missingCore = CORE_TABLES.filter(function (t) { return !present[t]; });
    console.log('Core tables: ' + (missingCore.length ? ('MISSING ' + missingCore.join(', ')) : 'all present'));
    const missingFeature = FEATURE_TABLES.filter(function (t) { return !present[t]; });
    console.log('Feature tables: ' + (missingFeature.length ? ('MISSING ' + missingFeature.join(', ')) : 'all present'));

    const fn = await pool.query(
      "select exists(select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
      "where n.nspname = 'public' and p.proname = 'credit_nardopay_deposit') as present"
    );
    const fnPresent = Boolean(fn.rows[0] && fn.rows[0].present);
    console.log('credit_nardopay_deposit function: ' + (fnPresent ? 'installed' : 'MISSING'));

    const lockRow = await pool.query("select key from public.platform_settings where key = 'webapp_lock' limit 1");
    console.log('platform_settings webapp_lock row: ' + (lockRow.rows.length ? 'present' : 'missing'));

    if (missingCore.length || missingFeature.length || !fnPresent || !lockRow.rows.length) {
      console.log('\nNOT READY: run `node scripts/apply-schema.js` (or psql -f supabase-schema.sql) against DATABASE_URL_UNPOOLED.');
      process.exitCode = 1;
      return;
    }

    console.log('\nREADY: Neon PostgreSQL is reachable and the Schoolar Hub UG schema is installed.');
    console.log('Restart the server so live database helpers and the bootstrap admin can initialize.');
  } finally {
    try { await pool.end(); } catch (e) { /* ignore */ }
  }
}

main().catch(function (err) {
  console.error('Check failed: ' + ((err && err.message) || err));
  process.exitCode = 1;
});
