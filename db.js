'use strict';

/**
 * db.js
 * -----
 * Tiny helper that builds a node-postgres Pool from a Neon connection string.
 * Shared by supabase.js and scripts/apply-schema.js.
 *
 * Neon requires TLS. `sslmode=require` in the URL is normalised to an explicit
 * non-verifying TLS config so node-postgres works with Neon's pooler on all
 * supported pg versions.
 */

const { Pool, types } = require('pg');

let parsersInstalled = false;

function installTypeParsers() {
  if (parsersInstalled) return;
  parsersInstalled = true;
  /* numeric -> JS number (money columns are numeric(14,2)). */
  types.setTypeParser(1700, function (value) {
    if (value === null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  });
  /* int8 (bigint ids and count(*)) -> JS number. */
  types.setTypeParser(20, function (value) {
    if (value === null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  });
  /* Keep timestamps as ISO strings to match the in-memory store shape. */
  const toIso = function (value) {
    if (value === null || value === undefined) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  };
  types.setTypeParser(1184, toIso); /* timestamptz */
  types.setTypeParser(1114, function (value) {
    /* timestamp without time zone: treat as UTC */
    if (value === null || value === undefined) return null;
    const d = new Date(String(value).replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  });
  types.setTypeParser(1082, function (value) { return value; }); /* date */
}

function normaliseConnectionString(raw) {
  const value = String(raw || '').trim();
  if (!value) return value;
  try {
    const parsed = new URL(value);
    /* Prevent pg-connection-string from applying strict sslmode handling;
     * TLS is configured explicitly below. */
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('channel_binding');
    return parsed.toString();
  } catch (err) {
    return value;
  }
}

function createPool(connectionString, options) {
  installTypeParsers();
  const opts = options || {};
  return new Pool(Object.assign({
    connectionString: normaliseConnectionString(connectionString),
    ssl: { rejectUnauthorized: false },
    max: 8,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    allowExitOnIdle: true
  }, opts));
}

module.exports = { createPool, installTypeParsers };
