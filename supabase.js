'use strict';

/**
 * supabase.js
 * -----------
 * Data-access layer for Schoolar Hub UG.
 *
 * Live mode (Supabase configured and reachable): every helper talks to
 * Postgres through the service-role client. If a live query fails, the error
 * is thrown to the caller — there is no silent in-memory fallback while a
 * live database is configured.
 *
 * In-memory mode (blank in-memory store, bootstrapped with only the private
 * super administrator from `.env`) is used when:
 *  - Supabase is not configured (local development), or
 *  - the server is explicitly running in a test environment (`NODE_ENV=test`
 *    or `SMOKE_TEST=true`) so the smoke suite can run without a database.
 * Production never falls back to memory: health reports degraded and data /
 * financial operations are rejected when Supabase is unavailable.
 *
 * Security notes:
 *  - Passwords are stored only as salted scrypt hashes (`password_hash`).
 *  - The in-memory store starts completely blank. The only bootstrapped
 *    account is the private super administrator configured in `.env`.
 *  - publicUser() intentionally strips password hashes and internal fields.
 */

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const env = require('./config/env');

const NODE_ENV_VALUE = String(env.NODE_ENV || '').trim().toLowerCase();
const IS_PRODUCTION = NODE_ENV_VALUE === 'production';
const IS_TEST = NODE_ENV_VALUE === 'test' ||
  /^(1|true|yes)$/i.test(String(process.env.SMOKE_TEST || '').trim());

function unavailableError(message) {
  const err = new Error(message || 'Database unavailable. Financial operations require a live Supabase connection.');
  err.status = 503;
  err.code = 'DB_UNAVAILABLE';
  return err;
}

/* In-memory storage is allowed only when Supabase is not configured (local
 * development) or when the server is explicitly in test/smoke mode. A
 * configured-but-unreachable database in production or normal development
 * must fail loudly instead of silently keeping money in RAM. */
function memoryModeAllowed() {
  if (IS_PRODUCTION) return false;
  if (IS_TEST) return true;
  return !hasRealSupabaseConfig();
}

let supabaseReachable = false;
let adminSupabase = null;
let anonSupabase = null;

const FEE_CONFIG = Object.freeze({
  parentTermFeeUgx: 5000,
  developerFeePercent: 8
});

const COLLECTIONS = [
  'schools', 'users', 'wallets', 'subjects', 'quizzes', 'questions',
  'quiz_attempts', 'transactions', 'chat_messages', 'withdrawal_requests',
  'payments', 'subscriptions', 'password_resets', 'phone_verifications'
];

const memStore = {};
COLLECTIONS.forEach(function (name) { memStore[name] = []; });
const memSeq = {};

let memLockState = {
  isLocked: false,
  lockedBy: null,
  lockedById: null,
  lockedAt: null,
  message: ''
};

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function sameValue(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  return String(a) === String(b);
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  return Math.round((toNumber(value) + Number.EPSILON) * 100) / 100;
}

function cleanEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function nowIso() {
  return new Date().toISOString();
}

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function pick(obj, keys) {
  const out = {};
  keys.forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) out[key] = obj[key];
  });
  return out;
}

function dbError(error) {
  if (error) throw error;
}

function nextId(seqKey, collectionName) {
  if (!memSeq[seqKey]) {
    let max = 0;
    (memStore[collectionName] || []).forEach(function (row) {
      const n = Number(row.id);
      if (Number.isFinite(n) && n > max) max = n;
    });
    memSeq[seqKey] = max + 1;
  }
  const id = memSeq[seqKey];
  memSeq[seqKey] += 1;
  return id;
}

/* Serialises wallet / payment mutations inside this Node process. */
const lockChains = new Map();
function withLock(name, fn) {
  const key = String(name || 'default');
  const previous = lockChains.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  lockChains.set(key, run.then(function () { return undefined; }, function () { return undefined; }));
  return run;
}

/* ------------------------------------------------------------------ */
/* Password hashing                                                    */
/* ------------------------------------------------------------------ */

const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const plain = String(password === null || password === undefined ? '' : password);
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN).toString('hex');
  return 'scrypt$' + salt + '$' + derived;
}

function verifyPassword(password, stored) {
  const plain = String(password === null || password === undefined ? '' : password);
  const value = String(stored || '');
  const parts = value.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
  try {
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(plain, salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (err) {
    return false;
  }
}

function hashResetCode(code) {
  return crypto.createHash('sha256').update(String(code || '')).digest('hex');
}

/* Constant-time comparison for hashed reset codes. */
function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    email: user.email,
    phone_number: user.phone_number || null,
    phone_verified: user.phone_verified === true,
    school_name: user.school_name || null,
    school_code: user.school_code || null,
    class_name: user.class_name || null,
    parent_id: user.parent_id === undefined || user.parent_id === '' ? null : user.parent_id,
    approved: user.approved !== false,
    created_at: user.created_at || null
  };
}

function normalizeUserRow(row) {
  if (!row) return null;
  const copy = Object.assign({}, row);
  copy.email = cleanEmail(copy.email);
  copy.phone_verified = copy.phone_verified === true;
  if (copy.parent_id === '') copy.parent_id = null;
  return copy;
}

/* ------------------------------------------------------------------ */
/* Supabase connection                                                 */
/* ------------------------------------------------------------------ */

function hasRealSupabaseConfig() {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return false;
  if (!/^https?:\/\//i.test(env.SUPABASE_URL)) return false;
  const haystack = env.SUPABASE_URL + ' ' + env.SUPABASE_ANON_KEY;
  if (/your[-_]|placeholder|example\.com|changeme/i.test(haystack)) return false;
  return true;
}

function createSupabaseClients() {
  const fetchWithTimeout = function (input, init) {
    const options = Object.assign({}, init || {});
    if (!options.signal) options.signal = AbortSignal.timeout(6000);
    return fetch(input, options);
  };
  const clientOptions = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: fetchWithTimeout }
  };
  return {
    anon: createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, clientOptions),
    admin: createClient(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY,
      clientOptions
    )
  };
}

function supabaseProbeHeaders() {
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY;
  return {
    apikey: serviceKey,
    Authorization: 'Bearer ' + serviceKey
  };
}

/**
 * Lightweight connectivity probe. Used at startup and by the production health
 * check so `/api/health` reflects the current database availability instead of
 * a stale startup flag. Dev/test skips the per-request probe.
 */
async function probeSupabase(timeoutMs) {
  if (!hasRealSupabaseConfig()) {
    supabaseReachable = false;
    return false;
  }
  try {
    if (!adminSupabase || !anonSupabase) {
      const clients = createSupabaseClients();
      adminSupabase = clients.admin;
      anonSupabase = clients.anon;
    }
    const probe = await fetch(env.SUPABASE_URL + '/rest/v1/platform_settings?select=key&limit=1', {
      headers: supabaseProbeHeaders(),
      signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || 2500))
    });
    if (!probe.ok) {
      supabaseReachable = false;
      return false;
    }
    supabaseReachable = true;
    return true;
  } catch (err) {
    supabaseReachable = false;
    return false;
  }
}

async function initSupabase() {
  supabaseReachable = false;
  adminSupabase = null;
  anonSupabase = null;

  if (!hasRealSupabaseConfig()) {
    console.log('Supabase not configured. Using blank in-memory store.');
    await bootstrapPlatformAdmin();
    return false;
  }

  try {
    const clients = createSupabaseClients();
    anonSupabase = clients.anon;
    adminSupabase = clients.admin;

    const probe = await fetch(env.SUPABASE_URL + '/rest/v1/', {
      headers: supabaseProbeHeaders(),
      signal: AbortSignal.timeout(1800)
    });
    if (probe.status === 401 || probe.status === 403) {
      throw new Error('Supabase rejected the API key (HTTP ' + probe.status + '). Check the project URL and keys.');
    }
    if (!probe.ok) throw new Error('Supabase probe returned HTTP ' + probe.status);

    const schemaProbe = await fetch(env.SUPABASE_URL + '/rest/v1/platform_settings?select=key&limit=1', {
      headers: supabaseProbeHeaders(),
      signal: AbortSignal.timeout(1800)
    });
    if (!schemaProbe.ok) {
      throw new Error('Supabase schema not ready (HTTP ' + schemaProbe.status + '). Run supabase-schema.sql in the SQL editor.');
    }

    supabaseReachable = true;
    console.log('Supabase reachable. Live database helpers enabled.');
    await bootstrapPlatformAdmin();
    return true;
  } catch (err) {
    const detail = err && err.name === 'TimeoutError' ? 'probe timeout' : ((err && err.message) || 'connection failed');
    const consequence = memoryModeAllowed()
      ? 'Using blank in-memory store.'
      : 'Database operations will be rejected until Supabase is reachable.';
    console.warn('Supabase unreachable (' + detail + '). ' + consequence);
    supabaseReachable = false;
    adminSupabase = null;
    anonSupabase = null;
    await bootstrapPlatformAdmin();
    return false;
  }
}

function getSupabaseState() {
  return {
    configured: Boolean(hasRealSupabaseConfig()),
    reachable: supabaseReachable,
    adminSupabase: adminSupabase,
    anonSupabase: anonSupabase
  };
}

/**
 * Run a live query when Supabase is reachable.
 * - Live database configured and reachable: run the query; any error is thrown
 *   to the caller (no silent memory fallback / split-brain).
 * - In-memory mode allowed (unconfigured dev or explicit test env): use the
 *   blank in-memory store.
 * - Otherwise (production or configured-but-unreachable): reject with 503.
 */
async function withLive(liveFn, memoryFn) {
  if (supabaseReachable && adminSupabase) {
    return liveFn(adminSupabase);
  }
  if (memoryModeAllowed()) {
    return memoryFn();
  }
  throw unavailableError('Database unavailable: ' + (
    hasRealSupabaseConfig()
      ? 'Supabase is not reachable right now.'
      : 'Supabase is not configured.'
  ));
}

/* ------------------------------------------------------------------ */
/* Private bootstrap super administrator                               */
/* ------------------------------------------------------------------ */

async function bootstrapPlatformAdmin() {
  try {
    const existingAdmins = await listUsers({ role: 'ADMIN' });
    if (existingAdmins.length > 0) return existingAdmins[0];

    const email = cleanEmail(env.BOOTSTRAP_ADMIN_EMAIL);
    const password = env.BOOTSTRAP_ADMIN_PASSWORD;
    if (!email || !password) {
      console.warn('No super administrator exists and bootstrap credentials are not configured.');
      return null;
    }
    if (password.length < 8) {
      console.warn('Bootstrap administrator password is too short (minimum 8 characters).');
      return null;
    }
    const existing = await findUserByEmail(email);
    if (existing) {
      if (String(existing.role).toUpperCase() !== 'ADMIN') {
        console.warn('Bootstrap email belongs to a non-admin account; administrator not created.');
      }
      return existing;
    }
    const admin = await createUser({
      username: env.BOOTSTRAP_ADMIN_NAME,
      email: email,
      role: 'ADMIN',
      password: password,
      phone_number: null,
      school_name: 'Schoolar Hub UG',
      school_code: null,
      class_name: null,
      parent_id: null,
      approved: true,
      created_at: nowIso()
    });
    await ensureWalletForUser(admin.id);
    console.log('Private bootstrap super administrator account ready.');
    return admin;
  } catch (err) {
    console.error('Bootstrap administrator failed: ' + ((err && err.message) || err));
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Schools                                                             */
/* ------------------------------------------------------------------ */

async function listSchools() {
  return withLive(async function (sb) {
    const result = await sb.from('schools').select('*').order('id', { ascending: true });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.schools);
  });
}

async function getSchoolById(id) {
  return withLive(async function (sb) {
    const result = await sb.from('schools').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return sameValue(s.id, id); });
    return row ? clone(row) : null;
  });
}

async function getSchoolByCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!normalized) return null;
  return withLive(async function (sb) {
    const result = await sb.from('schools').select('*').eq('code', normalized).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return String(s.code || '').toUpperCase() === normalized; });
    return row ? clone(row) : null;
  });
}

async function createSchool(data) {
  return withLive(async function (sb) {
    const payload = pick(Object.assign({}, data, { approved: data.approved === true, created_at: data.created_at || nowIso() }),
      ['name', 'code', 'owner_user_id', 'approved', 'created_at']);
    payload.code = String(payload.code || '').toUpperCase();
    const result = await sb.from('schools').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = {
      id: nextId('schools', 'schools'),
      name: String(data.name || '').trim(),
      code: String(data.code || '').trim().toUpperCase(),
      owner_user_id: data.owner_user_id === undefined ? null : data.owner_user_id,
      approved: data.approved === true,
      created_at: data.created_at || nowIso()
    };
    memStore.schools.push(row);
    return clone(row);
  });
}

async function updateSchool(schoolCode, patch) {
  const normalized = String(schoolCode || '').trim().toUpperCase();
  const allowed = ['name', 'code', 'owner_user_id', 'approved'];
  return withLive(async function (sb) {
    const payload = pick(patch, allowed);
    if (payload.code) payload.code = String(payload.code).trim().toUpperCase();
    const result = await sb.from('schools').update(payload).eq('code', normalized).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return String(s.code || '').toUpperCase() === normalized; });
    if (!row) return null;
    Object.assign(row, pick(patch, allowed));
    return clone(row);
  });
}

/* ------------------------------------------------------------------ */
/* Users                                                               */
/* ------------------------------------------------------------------ */

async function listUsers(filters) {
  const f = filters || {};
  return withLive(async function (sb) {
    let query = sb.from('users').select('*').order('id', { ascending: true });
    if (f.role) query = query.eq('role', String(f.role).toUpperCase());
    if (f.schoolCode) query = query.eq('school_code', String(f.schoolCode).toUpperCase());
    const result = await query;
    dbError(result.error);
    return (result.data || []).map(normalizeUserRow);
  }, async function () {
    return memStore.users.filter(function (u) {
      if (f.role && !sameValue(String(u.role).toUpperCase(), String(f.role).toUpperCase())) return false;
      if (f.schoolCode && !sameValue(String(u.school_code || '').toUpperCase(), String(f.schoolCode).toUpperCase())) return false;
      return true;
    }).map(function (row) { return clone(normalizeUserRow(row)); });
  });
}

async function findUserByEmail(email, schoolCode) {
  const clean = cleanEmail(email);
  if (!clean) return null;
  const normalizedSchool = schoolCode ? String(schoolCode).trim().toUpperCase() : null;
  return withLive(async function (sb) {
    let query = sb.from('users').select('*').ilike('email', clean);
    if (normalizedSchool) query = query.eq('school_code', normalizedSchool);
    const result = await query.order('id', { ascending: true }).limit(1);
    dbError(result.error);
    return normalizeUserRow((result.data && result.data[0]) || null);
  }, async function () {
    const row = memStore.users.find(function (u) {
      if (cleanEmail(u.email) !== clean) return false;
      if (normalizedSchool && String(u.school_code || '').toUpperCase() !== normalizedSchool) return false;
      return true;
    });
    return row ? clone(normalizeUserRow(row)) : null;
  });
}

async function findUserByPhone(phone, schoolCode) {
  const clean = String(phone || '').trim();
  if (!clean) return null;
  const normalizedSchool = schoolCode ? String(schoolCode).trim().toUpperCase() : null;
  return withLive(async function (sb) {
    let query = sb.from('users').select('*').eq('phone_number', clean);
    if (normalizedSchool) query = query.eq('school_code', normalizedSchool);
    const result = await query.order('id', { ascending: true }).limit(1);
    dbError(result.error);
    return normalizeUserRow((result.data && result.data[0]) || null);
  }, async function () {
    const row = memStore.users.find(function (u) {
      if (String(u.phone_number || '') !== clean) return false;
      if (normalizedSchool && String(u.school_code || '').toUpperCase() !== normalizedSchool) return false;
      return true;
    });
    return row ? clone(normalizeUserRow(row)) : null;
  });
}

async function getUserById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (sb) {
    const result = await sb.from('users').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return normalizeUserRow(result.data || null);
  }, async function () {
    const row = memStore.users.find(function (u) { return sameValue(u.id, id); });
    return row ? clone(normalizeUserRow(row)) : null;
  });
}

async function getUserByAuthId(authId) {
  if (!authId) return null;
  return withLive(async function (sb) {
    const result = await sb.from('users').select('*').eq('auth_id', authId).limit(1);
    dbError(result.error);
    return normalizeUserRow((result.data && result.data[0]) || null);
  }, async function () {
    const row = memStore.users.find(function (u) { return sameValue(u.auth_id, authId); });
    return row ? clone(normalizeUserRow(row)) : null;
  });
}

async function createUser(data) {
  const plain = data.password !== undefined ? String(data.password) : '';
  if (!plain || plain.length < 8) {
    const err = new Error('A password of at least 8 characters is required.');
    err.status = 400;
    throw err;
  }
  const passwordHash = hashPassword(plain);
  return withLive(async function (sb) {
    const payload = pick({
      auth_id: data.auth_id || null,
      username: String(data.username || '').trim(),
      role: String(data.role || '').toUpperCase(),
      email: cleanEmail(data.email),
      password_hash: passwordHash,
      phone_number: data.phone_number || null,
      phone_verified: data.phone_verified === true,
      school_name: data.school_name || null,
      school_code: data.school_code ? String(data.school_code).toUpperCase() : null,
      class_name: data.class_name || null,
      parent_id: data.parent_id === undefined || data.parent_id === '' ? null : data.parent_id,
      approved: data.approved !== false,
      created_at: data.created_at || nowIso()
    }, ['auth_id', 'username', 'role', 'email', 'password_hash', 'phone_number', 'phone_verified', 'school_name',
      'school_code', 'class_name', 'parent_id', 'approved', 'created_at']);
    const result = await sb.from('users').insert(payload).select().single();
    dbError(result.error);
    return normalizeUserRow(result.data);
  }, async function () {
    const id = nextId('users', 'users');
    const row = {
      id: id,
      auth_id: data.auth_id || null,
      username: String(data.username || '').trim(),
      role: String(data.role || '').toUpperCase(),
      email: cleanEmail(data.email),
      password_hash: passwordHash,
      phone_number: data.phone_number || null,
      phone_verified: data.phone_verified === true,
      school_name: data.school_name || null,
      school_code: data.school_code ? String(data.school_code).toUpperCase() : null,
      class_name: data.class_name || null,
      parent_id: data.parent_id === undefined || data.parent_id === '' ? null : data.parent_id,
      approved: data.approved !== false,
      created_at: data.created_at || nowIso()
    };
    memStore.users.push(row);
    return clone(row);
  });
}

async function updateUser(id, patch) {
  const cleanPatch = pick(patch || {}, ['username', 'role', 'email', 'phone_number', 'phone_verified', 'school_name', 'school_code',
    'class_name', 'parent_id', 'approved', 'auth_id', 'password_hash']);
  if (cleanPatch.email !== undefined) cleanPatch.email = cleanEmail(cleanPatch.email);
  if (cleanPatch.role !== undefined) cleanPatch.role = String(cleanPatch.role).toUpperCase();
  if (cleanPatch.school_code !== undefined && cleanPatch.school_code !== null) {
    cleanPatch.school_code = String(cleanPatch.school_code).trim().toUpperCase();
  }
  if (cleanPatch.parent_id === '') cleanPatch.parent_id = null;

  return withLive(async function (sb) {
    const result = await sb.from('users').update(cleanPatch).eq('id', id).select().maybeSingle();
    dbError(result.error);
    return normalizeUserRow(result.data || null);
  }, async function () {
    const row = memStore.users.find(function (u) { return sameValue(u.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    if (row.parent_id === '') row.parent_id = null;
    return clone(row);
  });
}

async function updateUserPassword(id, newPassword) {
  const target = await getUserById(id);
  if (!target) return false;
  const passwordHash = hashPassword(newPassword);

  if (supabaseReachable && adminSupabase) {
    try {
      if (target.auth_id && adminSupabase.auth && adminSupabase.auth.admin) {
        await adminSupabase.auth.admin.updateUserById(target.auth_id, { password: newPassword });
      }
      const result = await adminSupabase.from('users').update({ password_hash: passwordHash }).eq('id', target.id);
      dbError(result.error);
    } catch (err) {
      console.warn('[supabase] password update on live DB failed, updating memory fallback:', (err && err.message) || err);
    }
  }

  const row = memStore.users.find(function (u) { return sameValue(u.id, target.id); });
  if (row) {
    row.password_hash = passwordHash;
    delete row.password;
  }
  return true;
}

async function linkParentToStudent(studentId, parentId, schoolCode) {
  const updated = await updateUser(studentId, {
    parent_id: parentId,
    school_code: schoolCode || undefined
  });
  return updated;
}

async function unlinkParentFromStudent(studentId) {
  return updateUser(studentId, { parent_id: null });
}

/* ------------------------------------------------------------------ */
/* Wallets                                                             */
/* ------------------------------------------------------------------ */

async function getWalletByUserId(userId) {
  return withLive(async function (sb) {
    const result = await sb.from('wallets').select('*').eq('user_id', userId).limit(1);
    dbError(result.error);
    return (result.data && result.data[0]) || null;
  }, async function () {
    const row = memStore.wallets.find(function (w) { return sameValue(w.user_id, userId); });
    return row ? clone(row) : null;
  });
}

async function getWalletById(walletId) {
  return withLive(async function (sb) {
    const result = await sb.from('wallets').select('*').eq('id', walletId).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.wallets.find(function (w) { return sameValue(w.id, walletId); });
    return row ? clone(row) : null;
  });
}

async function createWallet(userId, playBalance, savingsBalance) {
  const existing = await getWalletByUserId(userId);
  if (existing) return existing;
  return withLive(async function (sb) {
    const payload = {
      user_id: userId,
      play_balance: round2(playBalance || 0),
      savings_balance: round2(savingsBalance || 0),
      created_at: nowIso()
    };
    const result = await sb.from('wallets').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = {
      id: nextId('wallets', 'wallets'),
      user_id: userId,
      play_balance: round2(playBalance || 0),
      savings_balance: round2(savingsBalance || 0),
      created_at: nowIso()
    };
    memStore.wallets.push(row);
    return clone(row);
  });
}

async function ensureWalletForUser(userId) {
  const existing = await getWalletByUserId(userId);
  if (existing) return existing;
  return createWallet(userId, 0, 0);
}

async function updateWallet(walletId, patch) {
  const cleanPatch = pick(patch || {}, ['play_balance', 'savings_balance']);
  if (cleanPatch.play_balance !== undefined) cleanPatch.play_balance = round2(cleanPatch.play_balance);
  if (cleanPatch.savings_balance !== undefined) cleanPatch.savings_balance = round2(cleanPatch.savings_balance);
  return withLive(async function (sb) {
    const result = await sb.from('wallets').update(cleanPatch).eq('id', walletId).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.wallets.find(function (w) { return sameValue(w.id, walletId); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

/* ------------------------------------------------------------------ */
/* Subjects, quizzes and questions                                     */
/* ------------------------------------------------------------------ */

async function listSubjects(schoolCode) {
  const code = schoolCode ? String(schoolCode).trim().toUpperCase() : null;
  return withLive(async function (sb) {
    let query = sb.from('subjects').select('*').order('id', { ascending: true });
    if (code) query = query.eq('school_code', code);
    const result = await query;
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.subjects.filter(function (s) {
      return !code || sameValue(s.school_code, code);
    }));
  });
}

async function getSubjectById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (sb) {
    const result = await sb.from('subjects').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.subjects.find(function (s) { return sameValue(s.id, id); });
    return row ? clone(row) : null;
  });
}

async function createSubject(data) {
  const payload = {
    name: String(data.name || '').trim(),
    teacher_id: data.teacher_id === undefined ? null : data.teacher_id,
    school_code: data.school_code ? String(data.school_code).toUpperCase() : null,
    time_limit_seconds: data.time_limit_seconds === undefined ? null : data.time_limit_seconds,
    created_at: data.created_at || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('subjects').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('subjects', 'subjects') }, payload);
    memStore.subjects.push(row);
    return clone(row);
  });
}

async function listQuizzes(schoolCode) {
  const code = schoolCode ? String(schoolCode).trim().toUpperCase() : null;
  return withLive(async function (sb) {
    let query = sb.from('quizzes').select('*').order('id', { ascending: false });
    if (code) query = query.eq('school_code', code);
    const result = await query;
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.quizzes.filter(function (q) {
      return !code || sameValue(q.school_code, code);
    }).slice().sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

async function getQuizById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (sb) {
    const result = await sb.from('quizzes').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.quizzes.find(function (q) { return sameValue(q.id, id); });
    return row ? clone(row) : null;
  });
}

function normalizeClassList(value) {
  if (Array.isArray(value)) {
    return value.map(function (v) { return String(v === null || v === undefined ? '' : v).trim(); })
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map(function (v) { return String(v).trim(); }).filter(Boolean);
  }
  return [];
}

async function createQuiz(data) {
  const defaultTime = Number(data.default_time_limit_seconds);
  const targetClasses = normalizeClassList(data.target_classes !== undefined ? data.target_classes : data.classNames);
  const payload = {
    title: String(data.title || '').trim(),
    subject_id: data.subject_id,
    teacher_id: data.teacher_id,
    duration_minutes: Number(data.duration_minutes) > 0 ? Number(data.duration_minutes) : 5,
    default_time_limit_seconds: Number.isFinite(defaultTime) && defaultTime > 0 ? Math.round(defaultTime) : 30,
    target_classes: targetClasses,
    school_code: data.school_code ? String(data.school_code).toUpperCase() : null,
    expires_at: data.expires_at || null,
    created_at: data.created_at || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('quizzes').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('quizzes', 'quizzes') }, payload);
    memStore.quizzes.push(row);
    return clone(row);
  });
}

async function getQuestionsByQuizId(quizId) {
  return withLive(async function (sb) {
    const result = await sb.from('questions').select('*').eq('quiz_id', quizId).order('order_index', { ascending: true }).order('id', { ascending: true });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.questions.filter(function (q) { return sameValue(q.quiz_id, quizId); })
      .sort(function (a, b) {
        const ai = Number(a.order_index || 0);
        const bi = Number(b.order_index || 0);
        if (ai !== bi) return ai - bi;
        return Number(a.id) - Number(b.id);
      }));
  });
}

async function createQuestions(quizId, questions) {
  const rows = (questions || []).map(function (q, index) {
    const rawTime = q.time_limit_seconds !== undefined && q.time_limit_seconds !== null && q.time_limit_seconds !== ''
      ? Number(q.time_limit_seconds) : null;
    return {
      quiz_id: quizId,
      text: String(q.text || '').trim(),
      option_a: String(q.option_a || '').trim(),
      option_b: String(q.option_b || '').trim(),
      option_c: String(q.option_c || '').trim(),
      option_d: String(q.option_d || '').trim(),
      correct_option: String(q.correct_option || '').trim().toUpperCase(),
      time_limit_seconds: Number.isFinite(rawTime) && rawTime > 0 ? Math.round(rawTime) : null,
      order_index: index,
      created_at: nowIso()
    };
  });

  return withLive(async function (sb) {
    const result = await sb.from('questions').insert(rows).select();
    dbError(result.error);
    return result.data || [];
  }, async function () {
    const saved = rows.map(function (row) {
      const full = Object.assign({ id: nextId('questions', 'questions') }, row);
      memStore.questions.push(full);
      return clone(full);
    });
    return saved;
  });
}

/* ------------------------------------------------------------------ */
/* Quiz attempts                                                       */
/* ------------------------------------------------------------------ */

function sortNewestFirst(a, b) {
  const ta = new Date(a.timestamp || a.created_at || 0).getTime();
  const tb = new Date(b.timestamp || b.created_at || 0).getTime();
  if (tb !== ta) return tb - ta;
  return Number(b.id) - Number(a.id);
}

async function getAttemptById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.quiz_attempts.find(function (a) { return sameValue(a.id, id); });
    return row ? clone(row) : null;
  });
}

async function listAttemptsByStudent(studentId) {
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').select('*').eq('student_id', studentId).order('id', { ascending: false });
    dbError(result.error);
    return (result.data || []).slice().sort(sortNewestFirst);
  }, async function () {
    return clone(memStore.quiz_attempts.filter(function (a) { return sameValue(a.student_id, studentId); }).sort(sortNewestFirst));
  });
}

async function listAllAttempts() {
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').select('*').order('id', { ascending: false });
    dbError(result.error);
    return (result.data || []).slice().sort(sortNewestFirst);
  }, async function () {
    return clone(memStore.quiz_attempts.slice().sort(sortNewestFirst));
  });
}

async function findExistingAttempt(studentId, quizId) {
  const all = await listAttemptsByStudent(studentId);
  return all.find(function (a) {
    return sameValue(a.quiz_id, quizId) && (a.status === 'PENDING' || a.status === 'GRADED');
  }) || null;
}

async function createAttempt(data) {
  const payload = {
    student_id: data.student_id,
    quiz_id: data.quiz_id,
    stake_amount: round2(data.stake_amount),
    score_percentage: round2(data.score_percentage || 0),
    status: data.status || 'PENDING',
    reference_id: data.reference_id || null,
    timestamp: data.timestamp || nowIso(),
    total_questions: data.total_questions || 0,
    started_at: data.started_at || data.timestamp || nowIso(),
    class_name: data.class_name || null
  };
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('quiz_attempts', 'quiz_attempts') }, payload);
    memStore.quiz_attempts.push(row);
    return clone(row);
  });
}

async function updateAttempt(id, patch) {
  const cleanPatch = pick(patch || {}, ['answers', 'question_times', 'correct_answers', 'total_questions',
    'score_percentage', 'status', 'payout', 'dev_fee', 'multiplier', 'savings_redirected',
    'new_play_balance', 'new_savings_balance', 'graded_at', 'started_at']);
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').update(cleanPatch).eq('id', id).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.quiz_attempts.find(function (a) { return sameValue(a.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

async function listAttemptsByQuiz(quizId) {
  return withLive(async function (sb) {
    const result = await sb.from('quiz_attempts').select('*').eq('quiz_id', quizId).order('id', { ascending: false });
    dbError(result.error);
    return clone((result.data || []).slice().sort(sortNewestFirst));
  }, async function () {
    return clone(memStore.quiz_attempts.filter(function (a) { return sameValue(a.quiz_id, quizId); }).sort(sortNewestFirst));
  });
}

/* ------------------------------------------------------------------ */
/* Transactions                                                        */
/* ------------------------------------------------------------------ */

async function createTransaction(data) {
  const payload = {
    wallet_id: data.wallet_id,
    trans_type: String(data.trans_type || '').toUpperCase(),
    amount: round2(data.amount),
    balance_after: round2(data.balance_after),
    description: data.description || '',
    reference_text: data.reference_text || null,
    timestamp: data.timestamp || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('transactions').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('transactions', 'transactions') }, payload);
    memStore.transactions.push(row);
    return clone(row);
  });
}

async function listTransactionsByWalletId(walletId) {
  return withLive(async function (sb) {
    const result = await sb.from('transactions').select('*').eq('wallet_id', walletId).order('id', { ascending: false });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.transactions.filter(function (t) { return sameValue(t.wallet_id, walletId); }).sort(sortNewestFirst));
  });
}

async function listTransactionsByUserId(userId) {
  const wallet = await getWalletByUserId(userId);
  if (!wallet) return [];
  return listTransactionsByWalletId(wallet.id);
}

async function listAllTransactions() {
  return withLive(async function (sb) {
    const result = await sb.from('transactions').select('*').order('id', { ascending: false });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.transactions.slice().sort(sortNewestFirst));
  });
}

/* ------------------------------------------------------------------ */
/* Chat messages                                                       */
/* ------------------------------------------------------------------ */

async function createChatMessage(data) {
  const payload = {
    sender_id: data.sender_id,
    receiver_id: data.receiver_id,
    message: String(data.message || '').trim(),
    timestamp: data.timestamp || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('chat_messages').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('chat_messages', 'chat_messages') }, payload);
    memStore.chat_messages.push(row);
    return clone(row);
  });
}

async function listChatMessages(userA, userB) {
  const both = function (m) {
    return (sameValue(m.sender_id, userA) && sameValue(m.receiver_id, userB)) ||
      (sameValue(m.sender_id, userB) && sameValue(m.receiver_id, userA));
  };
  return withLive(async function (sb) {
    const result = await sb.from('chat_messages').select('*').or(
      'and(sender_id.eq.' + userA + ',receiver_id.eq.' + userB + '),and(sender_id.eq.' + userB + ',receiver_id.eq.' + userA + ')'
    ).order('id', { ascending: true });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.chat_messages.filter(both).sort(function (a, b) {
      const ta = new Date(a.timestamp || 0).getTime();
      const tb = new Date(b.timestamp || 0).getTime();
      if (ta !== tb) return ta - tb;
      return Number(a.id) - Number(b.id);
    }));
  });
}

async function listChatMessagesBySenderSince(senderId, sinceIso) {
  const since = new Date(sinceIso || 0).getTime();
  return withLive(async function (sb) {
    const result = await sb.from('chat_messages').select('*').eq('sender_id', senderId).gte('timestamp', sinceIso);
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.chat_messages.filter(function (m) {
      return sameValue(m.sender_id, senderId) && new Date(m.timestamp || 0).getTime() >= since;
    }));
  });
}

/* ------------------------------------------------------------------ */
/* Withdrawal requests                                                 */
/* ------------------------------------------------------------------ */

async function createWithdrawalRequest(data) {
  const payload = {
    student_id: data.student_id,
    amount: round2(data.amount),
    fee: round2(data.fee || 0),
    net_amount: round2(data.net_amount === undefined ? data.amount : data.net_amount),
    source: String(data.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'SAVINGS' : 'PLAY',
    reason: data.reason || '',
    student_name: data.student_name || null,
    teacher_phone: data.teacher_phone || null,
    status: data.status || 'PENDING',
    school_code: data.school_code || null,
    payout_phone: data.payout_phone || null,
    payout_reference: data.payout_reference || null,
    payout_mode: data.payout_mode || null,
    reviewed_at: data.reviewed_at || null,
    reviewer_id: data.reviewer_id === undefined ? null : data.reviewer_id,
    reviewer_note: data.reviewer_note || null,
    paid_at: data.paid_at || null,
    created_at: data.created_at || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('withdrawal_requests').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('withdrawal_requests', 'withdrawal_requests') }, payload);
    memStore.withdrawal_requests.push(row);
    return clone(row);
  });
}

async function getWithdrawalRequests(filters) {
  const f = filters || {};
  return withLive(async function (sb) {
    let query = sb.from('withdrawal_requests').select('*').order('id', { ascending: false });
    if (f.studentId !== undefined) query = query.eq('student_id', f.studentId);
    if (f.schoolCode) query = query.eq('school_code', String(f.schoolCode).toUpperCase());
    if (f.status) query = query.eq('status', String(f.status).toUpperCase());
    const result = await query;
    dbError(result.error);
    return result.data || [];
  }, async function () {
    const ids = Array.isArray(f.studentIds) ? f.studentIds.map(String) : null;
    return clone(memStore.withdrawal_requests.filter(function (r) {
      if (f.studentId !== undefined && !sameValue(r.student_id, f.studentId)) return false;
      if (ids && ids.indexOf(String(r.student_id)) === -1) return false;
      if (f.schoolCode && !sameValue(String(r.school_code || '').toUpperCase(), String(f.schoolCode).toUpperCase())) return false;
      if (f.status && String(r.status || '').toUpperCase() !== String(f.status).toUpperCase()) return false;
      return true;
    }).sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

async function getWithdrawalRequestById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (sb) {
    const result = await sb.from('withdrawal_requests').select('*').eq('id', id).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.withdrawal_requests.find(function (r) { return sameValue(r.id, id); });
    return row ? clone(row) : null;
  });
}

async function updateWithdrawalRequest(id, patch) {
  const cleanPatch = pick(patch || {}, ['fee', 'net_amount', 'source', 'reason', 'status', 'payout_phone',
    'payout_reference', 'payout_mode', 'reviewed_at', 'reviewer_id', 'reviewer_note', 'paid_at',
    'teacher_phone', 'student_name']);
  return withLive(async function (sb) {
    const result = await sb.from('withdrawal_requests').update(cleanPatch).eq('id', id).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.withdrawal_requests.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

/* ------------------------------------------------------------------ */
/* Payment records (owned by the server for secure status checks)      */
/* ------------------------------------------------------------------ */

async function createPayment(data) {
  const payload = {
    reference_id: String(data.reference_id || ''),
    target_user_id: data.target_user_id,
    initiated_by: data.initiated_by || null,
    amount: round2(data.amount),
    fee: round2(data.fee || 0),
    net_amount: round2(data.net_amount === undefined ? data.amount : data.net_amount),
    phone: data.phone || null,
    currency: String(data.currency || 'UGX').trim().toUpperCase(),
    status: String(data.status || 'PENDING').toUpperCase(),
    mode: data.mode || 'live',
    credited: data.credited === true,
    provider: data.provider || 'NardoPay',
    provider_link_id: data.provider_link_id || null,
    provider_link_code: data.provider_link_code || null,
    provider_reference: data.provider_reference || null,
    created_at: data.created_at || nowIso(),
    completed_at: data.completed_at || null
  };
  return withLive(async function (sb) {
    const result = await sb.from('payments').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('payments', 'payments') }, payload);
    memStore.payments.push(row);
    return clone(row);
  });
}

async function getPaymentByReference(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) return null;
  return withLive(async function (sb) {
    const result = await sb.from('payments').select('*').eq('reference_id', ref).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.reference_id) === ref; });
    return row ? clone(row) : null;
  });
}

async function updatePaymentByReference(referenceId, patch) {
  const ref = String(referenceId || '').trim();
  const cleanPatch = pick(patch || {}, [
    'status', 'credited', 'completed_at', 'fee', 'net_amount', 'currency',
    'provider_link_id', 'provider_link_code', 'provider_reference'
  ]);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function (sb) {
    const result = await sb.from('payments').update(cleanPatch).eq('reference_id', ref).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.reference_id) === ref; });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

/* ------------------------------------------------------------------ */
/* Parent term subscriptions (NardoPay fixed 5,000 UGX gate)           */
/* ------------------------------------------------------------------ */

async function createSubscription(data) {
  const payload = {
    reference_id: String(data.reference_id || ''),
    parent_user_id: data.parent_user_id,
    initiated_by: data.initiated_by || null,
    amount: round2(data.amount),
    currency: String(data.currency || 'UGX').trim().toUpperCase(),
    status: String(data.status || 'PENDING').toUpperCase(),
    provider: data.provider || 'NardoPay',
    provider_reference: data.provider_reference || null,
    term: data.term || null,
    paid_at: data.paid_at || null,
    expires_at: data.expires_at || null,
    created_at: data.created_at || nowIso()
  };
  return withLive(async function (sb) {
    const result = await sb.from('subscriptions').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('subscriptions', 'subscriptions') }, payload);
    memStore.subscriptions.push(row);
    return clone(row);
  });
}

async function getSubscriptionByReference(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) return null;
  return withLive(async function (sb) {
    const result = await sb.from('subscriptions').select('*').eq('reference_id', ref).maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.subscriptions.find(function (s) { return String(s.reference_id) === ref; });
    return row ? clone(row) : null;
  });
}

async function updateSubscriptionByReference(referenceId, patch) {
  const ref = String(referenceId || '').trim();
  const cleanPatch = pick(patch || {}, [
    'status', 'provider_reference', 'term', 'paid_at', 'expires_at'
  ]);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function (sb) {
    const result = await sb.from('subscriptions').update(cleanPatch).eq('reference_id', ref).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.subscriptions.find(function (s) { return String(s.reference_id) === ref; });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

async function getActiveSubscriptionForParent(parentUserId, atIso) {
  const parentId = parentUserId;
  if (parentId === null || parentId === undefined || parentId === '') return null;
  const now = atIso || nowIso();
  return withLive(async function (sb) {
    const result = await sb.from('subscriptions')
      .select('*')
      .eq('parent_user_id', parentId)
      .eq('status', 'PAID')
      .gt('expires_at', now)
      .order('expires_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const rows = memStore.subscriptions.filter(function (s) {
      return sameValue(s.parent_user_id, parentId) &&
        String(s.status || '').toUpperCase() === 'PAID' &&
        s.expires_at && new Date(s.expires_at).getTime() > new Date(now).getTime();
    }).sort(function (a, b) { return new Date(b.expires_at).getTime() - new Date(a.expires_at).getTime(); });
    return rows.length ? clone(rows[0]) : null;
  });
}

async function listSubscriptionsByParent(parentUserId) {
  const parentId = parentUserId;
  if (parentId === null || parentId === undefined || parentId === '') return [];
  return withLive(async function (sb) {
    const result = await sb.from('subscriptions')
      .select('*')
      .eq('parent_user_id', parentId)
      .order('created_at', { ascending: false });
    dbError(result.error);
    return result.data || [];
  }, async function () {
    return clone(memStore.subscriptions.filter(function (s) {
      return sameValue(s.parent_user_id, parentId);
    }).sort(sortNewestFirst));
  });
}

/* ------------------------------------------------------------------ */
/* Password reset codes                                                */
/* ------------------------------------------------------------------ */

function resetKey(email, schoolCode) {
  return cleanEmail(email) + '|' + String(schoolCode || '').trim().toUpperCase();
}

async function savePasswordReset(email, schoolCode, codeHash, expiresAt) {
  const payload = {
    email: cleanEmail(email),
    school_code: schoolCode ? String(schoolCode).trim().toUpperCase() : null,
    code_hash: String(codeHash),
    expires_at: expiresAt,
    attempts: 0,
    created_at: nowIso()
  };
  await deletePasswordReset(email, schoolCode);
  return withLive(async function (sb) {
    const result = await sb.from('password_resets').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('password_resets', 'password_resets'), key: resetKey(email, schoolCode) }, payload);
    memStore.password_resets.push(row);
    return clone(row);
  });
}

async function getPasswordReset(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function (sb) {
    let query = sb.from('password_resets').select('*').ilike('email', cleanEmail(email));
    if (schoolCode) query = query.eq('school_code', String(schoolCode).trim().toUpperCase());
    else query = query.is('school_code', null);
    const result = await query.order('id', { ascending: false }).limit(1);
    dbError(result.error);
    return (result.data && result.data[0]) || null;
  }, async function () {
    const row = memStore.password_resets.find(function (r) { return r.key === key; });
    return row ? clone(row) : null;
  });
}

async function incrementPasswordResetAttempts(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function (sb) {
    const existing = await getPasswordReset(email, schoolCode);
    if (!existing) return null;
    const result = await sb.from('password_resets').update({ attempts: Number(existing.attempts || 0) + 1 }).eq('id', existing.id).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const row = memStore.password_resets.find(function (r) { return r.key === key; });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function deletePasswordReset(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function (sb) {
    let query = sb.from('password_resets').delete().ilike('email', cleanEmail(email));
    if (schoolCode) query = query.eq('school_code', String(schoolCode).trim().toUpperCase());
    else query = query.is('school_code', null);
    const result = await query;
    dbError(result.error);
    return true;
  }, async function () {
    const before = memStore.password_resets.length;
    memStore.password_resets = memStore.password_resets.filter(function (r) { return r.key !== key; });
    return memStore.password_resets.length !== before;
  });
}

/* ------------------------------------------------------------------ */
/* Phone verification codes                                             */
/* ------------------------------------------------------------------ */

function phoneVerificationKey(userId) {
  return String(userId);
}

async function savePhoneVerification(userId, phoneNumber, codeHash, expiresAt) {
  const payload = {
    user_id: userId,
    phone_number: String(phoneNumber),
    code_hash: String(codeHash),
    expires_at: expiresAt,
    attempts: 0,
    created_at: nowIso()
  };
  await deletePhoneVerification(userId);
  return withLive(async function (sb) {
    const result = await sb.from('phone_verifications').insert(payload).select().single();
    dbError(result.error);
    return result.data;
  }, async function () {
    const row = Object.assign({ id: nextId('phone_verifications', 'phone_verifications') }, payload);
    memStore.phone_verifications.push(row);
    return clone(row);
  });
}

async function getPhoneVerification(userId) {
  return withLive(async function (sb) {
    const result = await sb.from('phone_verifications').select('*').eq('user_id', userId)
      .order('id', { ascending: false }).limit(1);
    dbError(result.error);
    return (result.data && result.data[0]) || null;
  }, async function () {
    const key = phoneVerificationKey(userId);
    let found = null;
    memStore.phone_verifications.forEach(function (r) {
      if (phoneVerificationKey(r.user_id) === key) found = r;
    });
    return found ? clone(found) : null;
  });
}

async function incrementPhoneVerificationAttempts(userId) {
  return withLive(async function (sb) {
    const existing = await getPhoneVerification(userId);
    if (!existing) return null;
    const result = await sb.from('phone_verifications')
      .update({ attempts: Number(existing.attempts || 0) + 1 }).eq('id', existing.id).select().maybeSingle();
    dbError(result.error);
    return result.data || null;
  }, async function () {
    const key = phoneVerificationKey(userId);
    let row = null;
    memStore.phone_verifications.forEach(function (r) {
      if (phoneVerificationKey(r.user_id) === key) row = r;
    });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function deletePhoneVerification(userId) {
  return withLive(async function (sb) {
    const result = await sb.from('phone_verifications').delete().eq('user_id', userId);
    dbError(result.error);
    return true;
  }, async function () {
    const key = phoneVerificationKey(userId);
    const before = memStore.phone_verifications.length;
    memStore.phone_verifications = memStore.phone_verifications.filter(function (r) {
      return phoneVerificationKey(r.user_id) !== key;
    });
    return memStore.phone_verifications.length !== before;
  });
}

/* ------------------------------------------------------------------ */
/* Platform maintenance lock                                           */
/* ------------------------------------------------------------------ */

async function getLockState() {
  return withLive(async function (sb) {
    const result = await sb.from('platform_settings').select('value').eq('key', 'webapp_lock').maybeSingle();
    dbError(result.error);
    if (!result.data || !result.data.value) return clone(memLockState);
    return Object.assign(clone(memLockState), result.data.value);
  }, async function () {
    return clone(memLockState);
  });
}

async function setLockState(patch) {
  const next = Object.assign({}, memLockState, patch || {});
  if (supabaseReachable && adminSupabase) {
    const result = await adminSupabase.from('platform_settings').upsert({
      key: 'webapp_lock', value: next, updated_at: nowIso()
    });
    dbError(result.error);
    memLockState = next;
    return clone(memLockState);
  }
  if (!memoryModeAllowed()) {
    throw unavailableError('Database unavailable: platform lock state requires a live Supabase connection.');
  }
  memLockState = next;
  return clone(memLockState);
}

/* ------------------------------------------------------------------ */
/* Robust payment crediting (live Postgres + non-production memory)     */
/* ------------------------------------------------------------------ */

/*
 * Live helpers operate on the service-role client directly and let every
 * error reach the caller. Nothing here falls back to memory. Wallet balance
 * changes use optimistic compare-and-swap (read → conditional update) so
 * concurrent credits cannot overwrite each other.
 */

async function fetchPaymentLive(sb, ref) {
  const { data, error } = await sb.from('payments').select('*').eq('reference_id', ref).limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

async function fetchWalletByIdLive(sb, walletId) {
  const { data, error } = await sb.from('wallets').select('*').eq('id', walletId).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function fetchWalletByUserIdLive(sb, userId) {
  const { data, error } = await sb.from('wallets').select('*').eq('user_id', userId).limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

async function ensureWalletLive(sb, userId) {
  let wallet = await fetchWalletByUserIdLive(sb, userId);
  if (wallet) return wallet;
  const ins = await sb.from('wallets')
    .insert({ user_id: userId, play_balance: 0, savings_balance: 0 })
    .select();
  if (ins.error) {
    if (String(ins.error.code || '') !== '23505') throw ins.error;
  } else if (ins.data && ins.data[0]) {
    return ins.data[0];
  }
  wallet = await fetchWalletByUserIdLive(sb, userId);
  if (!wallet) throw new Error('Wallet could not be created for user ' + userId);
  return wallet;
}

async function adjustWalletBalanceLive(sb, walletId, field, delta) {
  const column = field === 'savings_balance' ? 'savings_balance' : 'play_balance';
  const deltaRounded = round2(delta);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { data: wallet, error } = await sb.from('wallets').select('*').eq('id', walletId).maybeSingle();
    if (error) throw error;
    if (!wallet) throw new Error('Wallet not found: ' + walletId);
    const currentRaw = wallet[column];
    const current = round2(toNumber(currentRaw));
    const next = round2(current + deltaRounded);
    const patch = {};
    patch[column] = next;
    const upd = await sb.from('wallets')
      .update(patch)
      .eq('id', walletId)
      .eq(column, currentRaw)
      .select();
    if (upd.error) throw upd.error;
    if (upd.data && upd.data[0]) {
      return { wallet: upd.data[0], previousBalance: current, newBalance: next };
    }
  }
  const err = new Error('Wallet balance changed concurrently; please retry.');
  err.status = 503;
  throw err;
}

async function rollbackWalletBalanceLive(sb, walletId, field, delta) {
  try {
    await adjustWalletBalanceLive(sb, walletId, field, -delta);
    return true;
  } catch (err) {
    return false;
  }
}

async function fetchDepositTransactionsLive(sb, walletId, ref) {
  const { data, error } = await sb.from('transactions')
    .select('*')
    .eq('wallet_id', walletId)
    .eq('trans_type', 'DEPOSIT')
    .eq('reference_text', ref)
    .limit(1);
  if (error) throw error;
  return data || [];
}

async function hasDevFeeLedgerLive(sb, walletId, ref) {
  const { data, error } = await sb.from('transactions')
    .select('id')
    .eq('wallet_id', walletId)
    .eq('trans_type', 'DEV_FEE')
    .eq('reference_text', ref)
    .limit(1);
  if (error) throw error;
  return Boolean(data && data.length);
}

async function getPlatformWalletLive(sb) {
  const { data, error } = await sb.from('users')
    .select('id')
    .eq('role', 'ADMIN')
    .order('id', { ascending: true })
    .limit(1);
  if (error) throw error;
  if (!data || !data[0]) {
    const err = new Error('Platform wallet is not configured: no admin user found.');
    err.status = 500;
    throw err;
  }
  return ensureWalletLive(sb, data[0].id);
}

async function getPlatformWallet() {
  if (IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    throw unavailableError('Database unavailable: platform wallet requires a live Supabase connection.');
  }
  if (!IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    const admin = memStore.users.find(function (u) {
      return String(u.role || '').toUpperCase() === 'ADMIN';
    });
    if (!admin) {
      const err = new Error('Platform wallet is not configured.');
      err.status = 500;
      throw err;
    }
    let wallet = memStore.wallets.find(function (w) { return sameValue(w.user_id, admin.id); });
    if (!wallet) {
      wallet = {
        id: nextId('wallets', 'wallets'),
        user_id: admin.id,
        play_balance: 0,
        savings_balance: 0,
        created_at: nowIso()
      };
      memStore.wallets.push(wallet);
    }
    return clone(wallet);
  }
  return getPlatformWalletLive(adminSupabase);
}

async function creditDeveloperFeeLive(sb, feeAmount, description, reference) {
  const fee = round2(feeAmount);
  const ref = String(reference || '');
  if (!(fee > 0)) {
    const wallet = await getPlatformWalletLive(sb);
    return { wallet: wallet, credited: 0, duplicate: false, newBalance: round2(wallet.play_balance) };
  }
  const wallet = await getPlatformWalletLive(sb);
  if (ref && await hasDevFeeLedgerLive(sb, wallet.id, ref)) {
    return { wallet: wallet, credited: 0, duplicate: true, newBalance: round2(wallet.play_balance) };
  }
  const adjusted = await adjustWalletBalanceLive(sb, wallet.id, 'play_balance', fee);
  const ins = await sb.from('transactions').insert({
    wallet_id: wallet.id,
    trans_type: 'DEV_FEE',
    amount: fee,
    balance_after: adjusted.newBalance,
    description: description || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)'),
    reference_text: ref || null
  }).select();
  if (ins.error) {
    await rollbackWalletBalanceLive(sb, wallet.id, 'play_balance', fee);
    if (String(ins.error.code || '') === '23505' && ref && await hasDevFeeLedgerLive(sb, wallet.id, ref)) {
      const currentWallet = await fetchWalletByIdLive(sb, wallet.id);
      return {
        wallet: currentWallet || wallet,
        credited: 0,
        duplicate: true,
        newBalance: round2((currentWallet || wallet).play_balance)
      };
    }
    throw ins.error;
  }
  return {
    wallet: Object.assign({}, adjusted.wallet, { play_balance: adjusted.newBalance }),
    credited: fee,
    duplicate: false,
    newBalance: adjusted.newBalance
  };
}

function creditDeveloperFeeMemory(fee, description, ref) {
  return withLock('platform-fee', async function () {
    const admin = memStore.users.find(function (u) {
      return String(u.role || '').toUpperCase() === 'ADMIN';
    });
    if (!admin) {
      const err = new Error('Platform wallet is not configured.');
      err.status = 500;
      throw err;
    }
    let wallet = memStore.wallets.find(function (w) { return sameValue(w.user_id, admin.id); });
    if (!wallet) {
      wallet = {
        id: nextId('wallets', 'wallets'),
        user_id: admin.id,
        play_balance: 0,
        savings_balance: 0,
        created_at: nowIso()
      };
      memStore.wallets.push(wallet);
    }
    if (!(fee > 0)) {
      return { wallet: clone(wallet), credited: 0, duplicate: false, newBalance: round2(wallet.play_balance) };
    }
    if (ref) {
      const duplicate = memStore.transactions.some(function (t) {
        return sameValue(t.wallet_id, wallet.id) &&
          String(t.trans_type || '').toUpperCase() === 'DEV_FEE' &&
          String(t.reference_text || '') === ref;
      });
      if (duplicate) {
        return { wallet: clone(wallet), credited: 0, duplicate: true, newBalance: round2(wallet.play_balance) };
      }
    }
    wallet.play_balance = round2(toNumber(wallet.play_balance) + fee);
    memStore.transactions.push({
      id: nextId('transactions', 'transactions'),
      wallet_id: wallet.id,
      trans_type: 'DEV_FEE',
      amount: fee,
      balance_after: wallet.play_balance,
      description: description || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)'),
      reference_text: ref || null,
      timestamp: nowIso()
    });
    return { wallet: clone(wallet), credited: fee, duplicate: false, newBalance: wallet.play_balance };
  });
}

/** Credit the 8% developer fee into the platform wallet.
 * Idempotent on reference for DEV_FEE ledger entries. In production it
 * requires a live database and never silently credits an in-memory store.
 */
async function creditDeveloperFee(feeAmount, description, reference) {
  const fee = round2(feeAmount);
  const ref = String(reference || '');
  if (IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    throw unavailableError('Database unavailable: developer fee credit requires a live Supabase connection.');
  }
  if (!IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    return creditDeveloperFeeMemory(fee, description, ref);
  }
  return withLock('platform-fee', function () {
    return creditDeveloperFeeLive(adminSupabase, fee, description, ref);
  });
}

function withLockDb(name, fn) {
  // Database-level serialization for deposits happens inside creditDepositOnce
  // (single transaction RPC where available, payment-row claim otherwise).
  return Promise.resolve().then(function () { return fn(); });
}

function isMissingRpcError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return code === 'PGRST202' || code === '404' || code === '42883' ||
    /could not find the function|function .* does not exist|in the schema cache/i.test(message);
}

async function liveCreditDepositOnce(ref) {
  const sb = adminSupabase;
  if (!sb) throw unavailableError('Database unavailable: cannot credit deposit.');

  /* Preferred path: one atomic PostgreSQL transaction that locks the payment
   * row, credits the wallet, writes the ledger entries and marks the payment
   * credited. Returns an error only when the function is absent so existing
   * databases that have not yet run the SQL migration still work. */
  let rpcData = null;
  let rpcError = null;
  try {
    const res = await sb.rpc('credit_nardopay_deposit', { p_reference: ref });
    rpcData = res && res.data;
    rpcError = res && res.error;
  } catch (rpcCallErr) {
    rpcError = rpcCallErr;
  }
  if (rpcError && !isMissingRpcError(rpcError)) throw rpcError;
  if (!rpcError) {
    if (!rpcData || typeof rpcData !== 'object') {
      throw new Error('Unexpected response from credit_nardopay_deposit.');
    }
    if (rpcData.found === false) {
      const err = new Error('Payment record not found.');
      err.status = 404;
      throw err;
    }
    if (rpcData.failed === true) {
      const failedWallet = rpcData.wallet || {};
      return {
        wallet: failedWallet,
        credited: false,
        duplicate: false,
        failed: true,
        newBalance: round2(failedWallet.play_balance)
      };
    }
    const wallet = rpcData.wallet || {};
    const newBalance = round2(rpcData.newBalance !== undefined && rpcData.newBalance !== null
      ? rpcData.newBalance
      : wallet.play_balance);
    return {
      wallet: Object.assign({}, wallet, { play_balance: newBalance }),
      credited: rpcData.credited === true,
      duplicate: rpcData.duplicate === true,
      newBalance: newBalance
    };
  }

  /* Fallback for databases without the SQL function: claim the payment row
   * with a conditional update (only one worker can win), then credit the
   * wallet with CAS updates and idempotent ledger checks. Any failure reverts
   * the claim so the webhook can be retried safely. */
  const leaseMs = 120000;
  const claimStamp = new Date().toISOString();
  const leaseIso = new Date(Date.now() - leaseMs).toISOString();

  const initial = await fetchPaymentLive(sb, ref);
  if (!initial) {
    const err = new Error('Payment record not found.');
    err.status = 404;
    throw err;
  }
  if (initial.credited === true) {
    const existingWallet = await fetchWalletByUserIdLive(sb, initial.target_user_id);
    return {
      wallet: existingWallet || {},
      credited: false,
      duplicate: true,
      newBalance: round2(existingWallet && existingWallet.play_balance)
    };
  }
  if (String(initial.status || '').toUpperCase() === 'FAILED') {
    const existingWallet = await fetchWalletByUserIdLive(sb, initial.target_user_id);
    return {
      wallet: existingWallet || {},
      credited: false,
      duplicate: false,
      failed: true,
      newBalance: round2(existingWallet && existingWallet.play_balance)
    };
  }

  const claim = await sb.from('payments')
    .update({ status: 'SUCCESSFUL', completed_at: claimStamp })
    .eq('reference_id', ref)
    .eq('credited', false)
    .or('status.eq.PENDING,and(status.eq.SUCCESSFUL,completed_at.is.null),and(status.eq.SUCCESSFUL,completed_at.lt.' + leaseIso + ')')
    .select();
  if (claim.error) throw claim.error;
  const claimedPayment = claim.data && claim.data[0];
  if (!claimedPayment) {
    const current = await fetchPaymentLive(sb, ref);
    if (current && current.credited === true) {
      const existingWallet = await fetchWalletByUserIdLive(sb, current.target_user_id);
      return {
        wallet: existingWallet || {},
        credited: false,
        duplicate: true,
        newBalance: round2(existingWallet && existingWallet.play_balance)
      };
    }
    if (current && String(current.status || '').toUpperCase() === 'FAILED') {
      const existingWallet = await fetchWalletByUserIdLive(sb, current.target_user_id);
      return {
        wallet: existingWallet || {},
        credited: false,
        duplicate: false,
        failed: true,
        newBalance: round2(existingWallet && existingWallet.play_balance)
      };
    }
    const busy = new Error('Deposit credit is already in progress. Retry shortly.');
    busy.status = 503;
    busy.code = 'CREDIT_IN_PROGRESS';
    throw busy;
  }

  try {
    const payment = claimedPayment;
    let wallet = await ensureWalletLive(sb, payment.target_user_id);
    const existingDepositTxs = await fetchDepositTransactionsLive(sb, wallet.id, ref);
    let alreadyCredited = Boolean(existingDepositTxs && existingDepositTxs.length);
    let newBalance;

    const gross = round2(payment.amount);
    const fee = round2(payment.fee || 0);
    const currency = String(payment.currency || 'UGX').toUpperCase();

    if (alreadyCredited) {
      wallet = (await fetchWalletByIdLive(sb, wallet.id)) || wallet;
      newBalance = round2(wallet.play_balance);
    } else {
      const net = round2(payment.net_amount !== undefined && payment.net_amount !== null
        ? payment.net_amount
        : gross - fee);
      if (!(net > 0)) throw new Error('Deposit net amount must be positive.');
      const adjusted = await adjustWalletBalanceLive(sb, wallet.id, 'play_balance', net);
      newBalance = adjusted.newBalance;
      const txInsert = await sb.from('transactions').insert({
        wallet_id: wallet.id,
        trans_type: 'DEPOSIT',
        amount: net,
        balance_after: newBalance,
        description: 'NardoPay deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
          (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : ''),
        reference_text: ref
      }).select();
      if (txInsert.error) {
        await rollbackWalletBalanceLive(sb, wallet.id, 'play_balance', net);
        if (String(txInsert.error.code || '') === '23505') {
          const retryTxs = await fetchDepositTransactionsLive(sb, wallet.id, ref);
          if (retryTxs && retryTxs.length) {
            alreadyCredited = true;
            wallet = (await fetchWalletByIdLive(sb, wallet.id)) || wallet;
            newBalance = round2(wallet.play_balance);
          } else {
            throw txInsert.error;
          }
        } else {
          throw txInsert.error;
        }
      }
    }

    if (fee > 0) {
      await creditDeveloperFeeLive(
        sb,
        fee,
        'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on NardoPay deposit #' + ref,
        'DEP-FEE-' + ref
      );
    }

    const finalize = await sb.from('payments')
      .update({ status: 'SUCCESSFUL', credited: true, completed_at: new Date().toISOString() })
      .eq('reference_id', ref)
      .eq('credited', false)
      .select();
    if (finalize.error) throw finalize.error;
    if (!(finalize.data && finalize.data.length)) {
      const after = await fetchPaymentLive(sb, ref);
      if (!after || after.credited !== true) {
        throw new Error('Failed to mark payment ' + ref + ' as credited.');
      }
    }

    const finalWallet = (await fetchWalletByIdLive(sb, wallet.id)) || wallet;
    return {
      wallet: finalWallet,
      credited: !alreadyCredited,
      duplicate: alreadyCredited,
      newBalance: round2(finalWallet.play_balance)
    };
  } catch (err) {
    try {
      await sb.from('payments')
        .update({ status: 'PENDING', completed_at: null })
        .eq('reference_id', ref)
        .eq('credited', false)
        .eq('completed_at', claimStamp);
    } catch (revertErr) { /* best effort; webhook will retry */ }
    if (!err.status) err.status = 503;
    throw err;
  }
}

function memoryCreditDepositOnce(ref) {
  return withLock('deposit:' + ref, async function () {
    const current = memStore.payments.find(function (p) { return String(p.reference_id) === ref; });
    if (!current) {
      const err = new Error('Payment record not found.');
      err.status = 404;
      throw err;
    }

    let wallet = memStore.wallets.find(function (w) { return sameValue(w.user_id, current.target_user_id); });
    if (!wallet) {
      wallet = {
        id: nextId('wallets', 'wallets'),
        user_id: current.target_user_id,
        play_balance: 0,
        savings_balance: 0,
        created_at: nowIso()
      };
      memStore.wallets.push(wallet);
    }

    if (current.credited === true) {
      current.status = 'SUCCESSFUL';
      return {
        wallet: clone(wallet),
        credited: false,
        duplicate: true,
        newBalance: round2(wallet.play_balance)
      };
    }
    if (String(current.status || '').toUpperCase() === 'FAILED') {
      return {
        wallet: clone(wallet),
        credited: false,
        duplicate: false,
        failed: true,
        newBalance: round2(wallet.play_balance)
      };
    }

    const already = memStore.transactions.some(function (t) {
      return sameValue(t.wallet_id, wallet.id) &&
        String(t.trans_type || '').toUpperCase() === 'DEPOSIT' &&
        String(t.reference_text || '') === ref;
    });

    const gross = round2(current.amount);
    const fee = round2(current.fee || 0);
    const net = round2(current.net_amount === undefined || current.net_amount === null
      ? gross - fee
      : current.net_amount);
    const currency = String(current.currency || 'UGX').toUpperCase();
    let newBalance = round2(wallet.play_balance);

    if (!already) {
      newBalance = round2(Number(wallet.play_balance || 0) + net);
      wallet.play_balance = newBalance;
      memStore.transactions.push({
        id: nextId('transactions', 'transactions'),
        wallet_id: wallet.id,
        trans_type: 'DEPOSIT',
        amount: net,
        balance_after: newBalance,
        description: 'NardoPay deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
          (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : ''),
        reference_text: ref,
        timestamp: nowIso()
      });
    }

    if (fee > 0) {
      await creditDeveloperFeeMemory(
        fee,
        'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on NardoPay deposit #' + ref,
        'DEP-FEE-' + ref
      );
    }

    current.status = 'SUCCESSFUL';
    current.credited = true;
    current.completed_at = nowIso();

    return {
      wallet: Object.assign({}, clone(wallet), { play_balance: newBalance }),
      credited: !already,
      duplicate: already,
      newBalance: newBalance
    };
  });
}

/** Idempotent, atomic NardoPay deposit credit.
 *
 * Production: requires a live Postgres connection and runs through the
 * `credit_nardopay_deposit` RPC when installed (single transaction with an
 * advisory lock), or a payment-row claim + CAS fallback on older schemas.
 * Non-production without a live database: uses the in-memory store so the
 * smoke suite can exercise the full flow.
 */
async function creditDepositOnce(paymentRecord) {
  const ref = typeof paymentRecord === 'string'
    ? paymentRecord.trim()
    : String((paymentRecord && paymentRecord.reference_id) || '').trim();
  if (!ref) {
    const err = new Error('Payment record has no reference_id.');
    err.status = 400;
    throw err;
  }
  if (IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    throw unavailableError('Database unavailable: deposit crediting requires a live Supabase connection.');
  }
  if (!IS_PRODUCTION && !(supabaseReachable && adminSupabase)) {
    return memoryCreditDepositOnce(ref);
  }
  return liveCreditDepositOnce(ref);
}

module.exports = {
  FEE_CONFIG,
  initializeSupabase: initSupabase,
  sameValue,
  toNumber,
  round2,
  nowIso,
  publicUser,
  hashPassword,
  verifyPassword,
  hashResetCode,
  safeEqualHex,
  withLock,
  DUMMY_PASSWORD_HASH,

  initSupabase,
  getSupabaseState,
  bootstrapPlatformAdmin,

  /* schools */
  listSchools,
  getSchoolById,
  getSchoolByCode,
  createSchool,
  updateSchool,

  /* users */
  listUsers,
  findUserByEmail,
  findUserByPhone,
  getUserById,
  getUserByAuthId,
  createUser,
  updateUser,
  updateUserPassword,
  linkParentToStudent,
  unlinkParentFromStudent,

  /* wallets */
  getWalletByUserId,
  getWalletById,
  createWallet,
  ensureWalletForUser,
  updateWallet,
  getPlatformWallet,
  creditDeveloperFee,

  /* subjects / quizzes / questions */
  listSubjects,
  getSubjectById,
  createSubject,
  listQuizzes,
  getQuizById,
  createQuiz,
  getQuestionsByQuizId,
  createQuestions,

  /* attempts */
  getAttemptById,
  listAttemptsByStudent,
  listAttemptsByQuiz,
  listAllAttempts,
  findExistingAttempt,
  createAttempt,
  updateAttempt,

  /* transactions */
  createTransaction,
  listTransactionsByWalletId,
  listTransactionsByUserId,
  listAllTransactions,

  /* chat */
  createChatMessage,
  listChatMessages,
  listChatMessagesBySenderSince,

  /* withdrawal requests */
  createWithdrawalRequest,
  getWithdrawalRequests,
  getWithdrawalRequestById,
  updateWithdrawalRequest,

  /* payments */
  createPayment,
  getPaymentByReference,
  updatePaymentByReference,
  withLockDb,
  creditDepositOnce,

  /* parent term subscriptions */
  createSubscription,
  getSubscriptionByReference,
  updateSubscriptionByReference,
  getActiveSubscriptionForParent,
  listSubscriptionsByParent,

  /* password resets */
  savePasswordReset,
  getPasswordReset,
  incrementPasswordResetAttempts,
  deletePasswordReset,

  /* phone verification */
  savePhoneVerification,
  getPhoneVerification,
  incrementPhoneVerificationAttempts,
  deletePhoneVerification,

  /* platform lock */
  getLockState,
  setLockState
};
