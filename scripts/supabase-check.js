'use strict';

/**
 * Safe Supabase connection and schema check.
 *
 * Loads `.env` through config/env.js and never prints secret values.
 * Exit code 0 = connection + schema ready; 1 = not ready.
 */

const env = require('../config/env');

function describeKey(name, value) {
  if (!value) return name + ': missing';
  let format = 'unknown';
  if (value.split('.').length === 3) format = 'legacy JWT';
  else if (value.indexOf('sb_publishable_') === 0) format = 'publishable key';
  else if (value.indexOf('sb_secret_') === 0) format = 'secret key';
  return name + ': present (' + format + ', ' + value.length + ' chars)';
}

function hostOf(value) {
  try {
    return new URL(value).host;
  } catch (e) {
    return '(invalid URL)';
  }
}

async function probe(url, headers, label) {
  try {
    const res = await fetch(url, { headers: headers, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    let code = '';
    try {
      const parsed = text ? JSON.parse(text) : null;
      if (parsed && (parsed.code || parsed.message)) code = ' - ' + [parsed.code, parsed.message].filter(Boolean).join(': ');
    } catch (e) { /* non-JSON body */ }
    console.log(label + ': HTTP ' + res.status + code);
    return res.ok;
  } catch (err) {
    console.log(label + ': FAILED - ' + ((err && err.name === 'TimeoutError') ? 'timeout' : ((err && err.message) || 'connection failed')));
    return false;
  }
}

async function main() {
  console.log('Schoolar Hub UG - Supabase readiness check');
  if (!env.SUPABASE_URL) {
    console.log('SUPABASE_URL: missing');
  } else {
    console.log('SUPABASE_URL host: ' + hostOf(env.SUPABASE_URL));
  }
  console.log(describeKey('SUPABASE_ANON_KEY', env.SUPABASE_ANON_KEY));
  console.log(describeKey('SUPABASE_SERVICE_ROLE_KEY', env.SUPABASE_SERVICE_ROLE_KEY));

  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.log('\nNOT READY: set SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in .env.');
    process.exitCode = 1;
    return;
  }

  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey: key, Authorization: 'Bearer ' + key };

  const apiOk = await probe(env.SUPABASE_URL + '/rest/v1/', headers, 'Supabase REST API');
  if (!apiOk) {
    console.log('\nNOT READY: check that the Supabase project exists, is not paused, and the URL/keys match.');
    process.exitCode = 1;
    return;
  }

  const lockOk = await probe(env.SUPABASE_URL + '/rest/v1/platform_settings?select=key&limit=1', headers, 'platform_settings table');
  const schoolsOk = await probe(env.SUPABASE_URL + '/rest/v1/schools?select=id&limit=1', headers, 'schools table');
  const usersOk = await probe(env.SUPABASE_URL + '/rest/v1/users?select=id&limit=1', headers, 'users table');

  if (!lockOk || !schoolsOk || !usersOk) {
    console.log('\nNOT READY: run supabase-schema.sql in the Supabase SQL editor (or psql -f supabase-schema.sql).');
    process.exitCode = 1;
    return;
  }

  console.log('\nREADY: Supabase REST API, keys and core schema tables are reachable.');
  console.log('Restart the server so live database helpers and the bootstrap admin can initialize.');
}

main().catch(function (err) {
  console.error('Check failed: ' + ((err && err.message) || err));
  process.exitCode = 1;
});
