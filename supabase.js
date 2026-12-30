'use strict';

/**
 * supabase.js
 * -----------
 * Data-access layer for Schoolar Hub UG.
 *
 * Live mode (Neon PostgreSQL configured and reachable): every helper talks to
 * Postgres through a node-postgres (`pg`) pool using DATABASE_URL. If a live
 * query fails, the error is thrown to the caller — there is no silent
 * in-memory fallback while a live database is configured.
 *
 * In-memory mode (blank in-memory store, bootstrapped with only the private
 * super administrator from `.env`) is used when:
 *  - PostgreSQL is not configured (local development), or
 *  - the server is explicitly running in a test environment (`NODE_ENV=test`
 *    or `SMOKE_TEST=true`) and no live database is reachable, so the smoke
 *    suite can run without a database.
 * Production never falls back to memory: health reports degraded and data /
 * financial operations are rejected when PostgreSQL is unavailable.
 *
 * Security notes:
 *  - Passwords are stored only as salted scrypt hashes (`password_hash`).
 *  - The in-memory store starts completely blank. The only bootstrapped
 *    account is the private super administrator configured in `.env`.
 *  - publicUser() intentionally strips password hashes and internal fields.
 */

const crypto = require('crypto');
const env = require('./config/env');
const { createPool } = require('./db');

const NODE_ENV_VALUE = String(env.NODE_ENV || '').trim().toLowerCase();
const IS_PRODUCTION = NODE_ENV_VALUE === 'production';
const IS_TEST = NODE_ENV_VALUE === 'test' ||
  /^(1|true|yes)$/i.test(String(process.env.SMOKE_TEST || '').trim());

function unavailableError(message) {
  const err = new Error(message || 'Database unavailable. Financial operations require a live PostgreSQL connection.');
  err.status = 503;
  err.code = 'DB_UNAVAILABLE';
  return err;
}

/* In-memory storage is allowed only when PostgreSQL is not configured (local
 * development) or when the server is explicitly in test/smoke mode. A
 * configured-but-unreachable database in production or normal development
 * must fail loudly instead of silently keeping money in RAM. */
function memoryModeAllowed() {
  if (IS_PRODUCTION) return false;
  if (IS_TEST) return true;
  return !hasRealDbConfig();
}

let dbPool = null;
let dbReachable = false;

const FEE_CONFIG = Object.freeze({
  parentTermFeeUgx: 5000,
  developerFeePercent: 8
});

const COLLECTIONS = [
  'schools', 'users', 'wallets', 'subjects', 'quizzes', 'questions',
  'quiz_attempts', 'transactions', 'chat_messages', 'withdrawal_requests',
  'payments', 'subscriptions', 'password_resets', 'phone_verifications',
  'action_verifications', 'deposit_confirmations', 'manual_deposit_grants',
  'admin_edit_grants', 'manual_deposits', 'wallet_revocations',
  'admin_audit_logs', 'parent_link_requests', 'payment_receipts'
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
    avatar_url: user.avatar_url || null,
    created_at: user.created_at || null
  };
}

function normalizeUserRow(row) {
  if (!row) return null;
  const copy = Object.assign({}, row);
  copy.email = cleanEmail(copy.email);
  copy.phone_verified = copy.phone_verified === true;
  copy.avatar_url = copy.avatar_url || null;
  if (copy.parent_id === '') copy.parent_id = null;
  return copy;
}

/* ------------------------------------------------------------------ */
/* PostgreSQL (Neon) connection                                        */
/* ------------------------------------------------------------------ */

function hasRealDbConfig() {
  const url = String(env.DATABASE_URL || '').trim();
  if (!url) return false;
  if (!/^postgres(ql)?:\/\//i.test(url)) return false;
  if (/your[-_]|placeholder|example\.com|changeme/i.test(url)) return false;
  return true;
}

/* Backwards-compatible alias used internally in a few places. */
function hasRealSupabaseConfig() {
  return hasRealDbConfig();
}

/* Convert JS values for pg parameters. JSONB columns receive JSON text via
 * the column cast at query time when needed; arrays/objects are stringified. */
function pgValue(value) {
  if (value === undefined) return null;
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return JSON.stringify(value);
  }
  return value;
}

function insertParts(table, data, conflictClause) {
  const keys = Object.keys(data).filter(function (k) { return data[k] !== undefined; });
  const cols = keys.map(function (k) { return '"' + k + '"'; }).join(', ');
  const params = keys.map(function (k) { return pgValue(data[k]); });
  const holders = keys.map(function (_, i) { return '$' + (i + 1); }).join(', ');
  return {
    sql: 'insert into public.' + table + ' (' + cols + ') values (' + holders + ')' +
      (conflictClause ? ' ' + conflictClause : '') + ' returning *',
    params: params
  };
}

function updateParts(table, patch, whereCol, whereVal) {
  const keys = Object.keys(patch).filter(function (k) { return patch[k] !== undefined; });
  if (!keys.length) return null;
  const params = keys.map(function (k) { return pgValue(patch[k]); });
  params.push(whereVal);
  return {
    sql: 'update public.' + table + ' set ' +
      keys.map(function (k, i) { return '"' + k + '" = $' + (i + 1); }).join(', ') +
      ' where ' + whereCol + ' = $' + (keys.length + 1) + ' returning *',
    params: params
  };
}

function mapDbError(err) {
  if (!err) return err;
  if (err.code === '23505') {
    if (!err.status) err.status = 409;
    if (/users_email_school_idx|users_phone_school_idx/.test(String(err.constraint || ''))) {
      err.message = 'An account with those details already exists.';
    } else if (!err.status || err.status === 500) {
      err.message = err.message || 'A record with these details already exists.';
    }
  } else if (err.code === '23503') {
    if (!err.status) err.status = 400;
  } else if (err.code === '23514') {
    if (!err.status) err.status = 400;
  } else if (err.code === '22P02') {
    if (!err.status) err.status = 400;
  }
  return err;
}

async function runInsert(table, data) {
  const q = insertParts(table, data);
  const res = await dbPool.query(q.sql, q.params);
  return res.rows[0] || null;
}

async function runUpdate(table, patch, whereCol, whereVal) {
  const q = updateParts(table, patch, whereCol, whereVal);
  if (!q) return null;
  const res = await dbPool.query(q.sql, q.params);
  return res.rows[0] || null;
}

/**
 * Lightweight connectivity probe used by health checks.
 */
async function probeSupabase(timeoutMs) {
  /* Test mode never opens a connection to a configured live database. */
  if (IS_TEST || !hasRealDbConfig()) {
    dbReachable = false;
    return false;
  }
  try {
    if (!dbPool) dbPool = createPool(env.DATABASE_URL);
    const ms = Math.max(500, Number(timeoutMs) || 2500);
    let timer = null;
    const timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error('probe timeout')); }, ms);
    });
    try {
      await Promise.race([dbPool.query('select 1'), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    dbReachable = true;
    return true;
  } catch (err) {
    dbReachable = false;
    return false;
  }
}

async function initSupabase() {
  dbReachable = false;
  if (dbPool) {
    try { await dbPool.end(); } catch (e) { /* ignore */ }
    dbPool = null;
  }

  /* Explicit test mode always uses the blank in-memory store so the smoke
   * suite can never read, modify or pollute a configured live database. */
  if (IS_TEST) {
    console.log('Test mode: using blank in-memory store (live PostgreSQL is not touched).');
    await bootstrapPlatformAdmin();
    return false;
  }

  if (!hasRealDbConfig()) {
    console.log('PostgreSQL (Neon) not configured. Using blank in-memory store.');
    await bootstrapPlatformAdmin();
    return false;
  }

  try {
    dbPool = createPool(env.DATABASE_URL);
    dbPool.on('error', function (err) {
      console.error('[db] Idle client error: ' + ((err && err.message) || err));
    });

    await dbPool.query('select 1');
    const schemaProbe = await dbPool.query(
      "select key from public.platform_settings where key = 'webapp_lock' limit 1"
    );
    if (!schemaProbe.rows.length) {
      throw new Error('Neon schema not initialised. Run supabase-schema.sql (or node scripts/apply-schema.js).');
    }

    dbReachable = true;
    console.log('Neon PostgreSQL reachable. Live database helpers enabled.');
    await bootstrapPlatformAdmin();
    return true;
  } catch (err) {
    const detail = (err && err.name === 'TimeoutError') ? 'probe timeout' : ((err && err.message) || 'connection failed');
    const consequence = memoryModeAllowed()
      ? 'Using blank in-memory store.'
      : 'Database operations will be rejected until Neon PostgreSQL is reachable.';
    console.warn('Neon PostgreSQL unreachable (' + detail + '). ' + consequence);
    dbReachable = false;
    if (dbPool) {
      try { await dbPool.end(); } catch (e) { /* ignore */ }
      dbPool = null;
    }
    await bootstrapPlatformAdmin();
    return false;
  }
}

function getSupabaseState() {
  /* In explicit test mode the configured live database is intentionally
   * ignored, so health honestly reports the blank in-memory store. */
  return {
    configured: IS_TEST ? false : Boolean(hasRealDbConfig()),
    reachable: dbReachable,
    type: 'PostgreSQL (Neon)',
    testMode: IS_TEST
  };
}

/**
 * Run a live query when PostgreSQL is reachable.
 * - Live database configured and reachable: run the query; any error is thrown
 *   to the caller (no silent memory fallback / split-brain).
 * - In-memory mode allowed (unconfigured dev or explicit test env): use the
 *   blank in-memory store.
 * - Otherwise (production or configured-but-unreachable): reject with 503.
 */
async function withLive(liveFn, memoryFn) {
  if (dbReachable && dbPool) {
    try {
      return await liveFn(dbPool);
    } catch (err) {
      throw mapDbError(err);
    }
  }
  if (memoryModeAllowed()) {
    return memoryFn();
  }
  throw unavailableError('Database unavailable: ' + (
    hasRealDbConfig()
      ? 'PostgreSQL is not reachable right now.'
      : 'PostgreSQL is not configured.'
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.schools order by id asc');
    return result.rows;
  }, async function () {
    return clone(memStore.schools);
  });
}

async function getSchoolById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.schools where id = $1 limit 1', [id]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return sameValue(s.id, id); });
    return row ? clone(row) : null;
  });
}

async function getSchoolByCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!normalized) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.schools where upper(code) = $1 limit 1', [normalized]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return String(s.code || '').toUpperCase() === normalized; });
    return row ? clone(row) : null;
  });
}

async function createSchool(data) {
  return withLive(async function (pool) {
    const payload = pick(Object.assign({}, data, { approved: data.approved === true, created_at: data.created_at || nowIso() }),
      ['name', 'code', 'owner_user_id', 'approved', 'created_at']);
    payload.code = String(payload.code || '').trim().toUpperCase();
    return runInsert('schools', payload);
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
  return withLive(async function (pool) {
    const payload = pick(patch, allowed);
    if (payload.code) payload.code = String(payload.code).trim().toUpperCase();
    const q = updateParts('schools', payload, 'upper(code)', normalized);
    if (!q) {
      const cur = await pool.query('select * from public.schools where upper(code) = $1 limit 1', [normalized]);
      return cur.rows[0] || null;
    }
    const result = await pool.query(q.sql, q.params);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.schools.find(function (s) { return String(s.code || '').toUpperCase() === normalized; });
    if (!row) return null;
    Object.assign(row, pick(patch, allowed));
    return clone(row);
  });
}

async function deleteSchool(schoolCode) {
  const normalized = String(schoolCode || '').trim().toUpperCase();
  if (!normalized) return false;
  return withLive(async function (pool) {
    const result = await pool.query('delete from public.schools where upper(code) = $1', [normalized]);
    return result.rowCount > 0;
  }, async function () {
    const index = memStore.schools.findIndex(function (s) { return String(s.code || '').toUpperCase() === normalized; });
    if (index === -1) return false;
    memStore.schools.splice(index, 1);
    memStore.users.forEach(function (u) {
      if (String(u.school_code || '').toUpperCase() === normalized) u.school_code = null;
    });
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* Users                                                               */
/* ------------------------------------------------------------------ */

async function listUsers(filters) {
  const f = filters || {};
  return withLive(async function (pool) {
    const clauses = [];
    const params = [];
    if (f.role) {
      params.push(String(f.role).toUpperCase());
      clauses.push('role = $' + params.length);
    }
    if (f.schoolCode) {
      params.push(String(f.schoolCode).toUpperCase());
      clauses.push('upper(school_code) = $' + params.length);
    }
    const where = clauses.length ? (' where ' + clauses.join(' and ')) : '';
    const result = await pool.query('select * from public.users' + where + ' order by id asc', params);
    return result.rows.map(normalizeUserRow);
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
  return withLive(async function (pool) {
    const params = [clean];
    let sql = 'select * from public.users where lower(email) = $1';
    if (normalizedSchool) {
      params.push(normalizedSchool);
      sql += ' and upper(school_code) = $2';
    }
    sql += ' order by id asc limit 1';
    const result = await pool.query(sql, params);
    return normalizeUserRow(result.rows[0] || null);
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
  return withLive(async function (pool) {
    const params = [clean];
    let sql = 'select * from public.users where phone_number = $1';
    if (normalizedSchool) {
      params.push(normalizedSchool);
      sql += ' and upper(school_code) = $2';
    }
    sql += ' order by id asc limit 1';
    const result = await pool.query(sql, params);
    return normalizeUserRow(result.rows[0] || null);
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.users where id = $1 limit 1', [id]);
    return normalizeUserRow(result.rows[0] || null);
  }, async function () {
    const row = memStore.users.find(function (u) { return sameValue(u.id, id); });
    return row ? clone(normalizeUserRow(row)) : null;
  });
}

async function getUserByAuthId(authId) {
  if (!authId) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.users where auth_id = $1 limit 1', [String(authId)]);
    return normalizeUserRow(result.rows[0] || null);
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
  return withLive(async function () {
    const payload = pick({
      auth_id: data.auth_id || null,
      username: String(data.username || '').trim(),
      role: String(data.role || '').toUpperCase(),
      email: cleanEmail(data.email),
      password_hash: passwordHash,
      phone_number: data.phone_number || null,
      phone_verified: data.phone_verified === true,
      school_name: data.school_name || null,
      school_code: data.school_code ? String(data.school_code).trim().toUpperCase() : null,
      class_name: data.class_name || null,
      parent_id: data.parent_id === undefined || data.parent_id === '' ? null : data.parent_id,
      approved: data.approved !== false,
      avatar_url: data.avatar_url || null,
      created_at: data.created_at || nowIso()
    }, ['auth_id', 'username', 'role', 'email', 'password_hash', 'phone_number', 'phone_verified', 'school_name',
      'school_code', 'class_name', 'parent_id', 'approved', 'avatar_url', 'created_at']);
    const row = await runInsert('users', payload);
    return normalizeUserRow(row);
  }, async function () {
    const schoolCode = data.school_code ? String(data.school_code).trim().toUpperCase() : null;
    if (schoolCode) assertMemorySchoolExists(schoolCode);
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
      school_code: schoolCode,
      class_name: data.class_name || null,
      parent_id: data.parent_id === undefined || data.parent_id === '' ? null : data.parent_id,
      approved: data.approved !== false,
      avatar_url: data.avatar_url || null,
      created_at: data.created_at || nowIso()
    };
    memStore.users.push(row);
    return clone(row);
  });
}

function assertMemorySchoolExists(schoolCode) {
  const code = String(schoolCode || '').trim().toUpperCase();
  const exists = memStore.schools.some(function (s) {
    return String(s.code || '').trim().toUpperCase() === code;
  });
  if (!exists) {
    const err = new Error('insert or update on table "users" violates foreign key constraint "users_school_code_fkey"');
    err.code = '23503';
    err.status = 400;
    throw err;
  }
}

async function deleteUser(id) {
  if (id === null || id === undefined || id === '') return false;
  return withLive(async function (pool) {
    const result = await pool.query('delete from public.users where id = $1', [id]);
    return result.rowCount > 0;
  }, async function () {
    const index = memStore.users.findIndex(function (u) { return sameValue(u.id, id); });
    if (index === -1) return false;
    memStore.users.splice(index, 1);
    memStore.wallets = memStore.wallets.filter(function (w) { return !sameValue(w.user_id, id); });
    memStore.users.forEach(function (u) {
      if (sameValue(u.parent_id, id)) u.parent_id = null;
    });
    memStore.schools.forEach(function (s) {
      if (sameValue(s.owner_user_id, id)) s.owner_user_id = null;
    });
    return true;
  });
}

async function updateUser(id, patch) {
  const cleanPatch = pick(patch || {}, ['username', 'role', 'email', 'phone_number', 'phone_verified', 'school_name', 'school_code',
    'class_name', 'parent_id', 'approved', 'auth_id', 'password_hash', 'avatar_url']);
  if (cleanPatch.email !== undefined) cleanPatch.email = cleanEmail(cleanPatch.email);
  if (cleanPatch.role !== undefined) cleanPatch.role = String(cleanPatch.role).toUpperCase();
  if (cleanPatch.school_code !== undefined && cleanPatch.school_code !== null) {
    cleanPatch.school_code = String(cleanPatch.school_code).trim().toUpperCase();
  }
  if (cleanPatch.parent_id === '') cleanPatch.parent_id = null;

  return withLive(async function () {
    const row = await runUpdate('users', cleanPatch, 'id', id);
    return normalizeUserRow(row);
  }, async function () {
    if (cleanPatch.school_code) assertMemorySchoolExists(cleanPatch.school_code);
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
  return withLive(async function (pool) {
    const res = await pool.query('update public.users set password_hash = $1 where id = $2 returning id', [passwordHash, target.id]);
    if (!res.rows.length) {
      const err = new Error('User not found.');
      err.status = 404;
      throw err;
    }
    return true;
  }, async function () {
    const row = memStore.users.find(function (u) { return sameValue(u.id, target.id); });
    if (row) {
      row.password_hash = passwordHash;
      delete row.password;
    }
    return true;
  });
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.wallets where user_id = $1 limit 1', [userId]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.wallets.find(function (w) { return sameValue(w.user_id, userId); });
    return row ? clone(row) : null;
  });
}

async function getWalletById(walletId) {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.wallets where id = $1 limit 1', [walletId]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.wallets.find(function (w) { return sameValue(w.id, walletId); });
    return row ? clone(row) : null;
  });
}

async function createWallet(userId, playBalance, savingsBalance) {
  const existing = await getWalletByUserId(userId);
  if (existing) return existing;
  return withLive(async function (pool) {
    const payload = {
      user_id: userId,
      play_balance: round2(playBalance || 0),
      savings_balance: round2(savingsBalance || 0),
      created_at: nowIso()
    };
    const ins = insertParts('wallets', payload, 'on conflict (user_id) do nothing');
    const result = await pool.query(ins.sql, ins.params);
    if (result.rows[0]) return result.rows[0];
    const again = await pool.query('select * from public.wallets where user_id = $1 limit 1', [userId]);
    return again.rows[0] || null;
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
  return withLive(async function () {
    const row = await runUpdate('wallets', cleanPatch, 'id', walletId);
    return row || null;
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
  return withLive(async function (pool) {
    const result = code
      ? await pool.query('select * from public.subjects where upper(school_code) = $1 order by id asc', [code])
      : await pool.query('select * from public.subjects order by id asc');
    return result.rows;
  }, async function () {
    return clone(memStore.subjects.filter(function (s) {
      return !code || sameValue(s.school_code, code);
    }));
  });
}

async function getSubjectById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.subjects where id = $1 limit 1', [id]);
    return result.rows[0] || null;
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
  return withLive(async function (pool) {
    const ins = insertParts('subjects', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('subjects', 'subjects') }, payload);
    memStore.subjects.push(row);
    return clone(row);
  });
}

async function listQuizzes(schoolCode) {
  const code = schoolCode ? String(schoolCode).trim().toUpperCase() : null;
  return withLive(async function (pool) {
    const result = code
      ? await pool.query('select * from public.quizzes where upper(school_code) = $1 order by id desc', [code])
      : await pool.query('select * from public.quizzes order by id desc');
    return result.rows;
  }, async function () {
    return clone(memStore.quizzes.filter(function (q) {
      return !code || sameValue(q.school_code, code);
    }).slice().sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

async function getQuizById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.quizzes where id = $1 limit 1', [id]);
    return result.rows[0] || null;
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
  return withLive(async function (pool) {
    const ins = insertParts('quizzes', payload);
    /* target_classes is jsonb; JSON text is passed, so cast the placeholder. */
    const idx = Object.keys(payload).indexOf('target_classes');
    let finalSql = ins.sql;
    if (idx !== -1) {
      const holder = '$' + (idx + 1);
      finalSql = finalSql.replace('values (', 'values (').replace(holder, holder + '::jsonb');
    }
    const result = await pool.query(finalSql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('quizzes', 'quizzes') }, payload);
    memStore.quizzes.push(row);
    return clone(row);
  });
}

async function getQuestionsByQuizId(quizId) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.questions where quiz_id = $1 order by order_index asc, id asc', [quizId]
    );
    return result.rows;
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

  return withLive(async function (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const saved = [];
      for (let i = 0; i < rows.length; i += 1) {
        const ins = insertParts('questions', rows[i]);
        const res = await client.query(ins.sql, ins.params);
        if (res.rows[0]) saved.push(res.rows[0]);
      }
      await client.query('commit');
      return saved;
    } catch (err) {
      await client.query('rollback').catch(function () { return null; });
      throw err;
    } finally {
      client.release();
    }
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.quiz_attempts where id = $1 limit 1', [id]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.quiz_attempts.find(function (a) { return sameValue(a.id, id); });
    return row ? clone(row) : null;
  });
}

async function listAttemptsByStudent(studentId) {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.quiz_attempts where student_id = $1 order by id desc', [studentId]);
    return result.rows.slice().sort(sortNewestFirst);
  }, async function () {
    return clone(memStore.quiz_attempts.filter(function (a) { return sameValue(a.student_id, studentId); }).sort(sortNewestFirst));
  });
}

async function listAllAttempts() {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.quiz_attempts order by id desc');
    return result.rows.slice().sort(sortNewestFirst);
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
  return withLive(async function (pool) {
    const ins = insertParts('quiz_attempts', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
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
  return withLive(async function (pool) {
    const q = updateParts('quiz_attempts', cleanPatch, 'id', id);
    if (!q) return null;
    /* answers and question_times are jsonb columns: cast their placeholders. */
    q.sql = q.sql.replace(/"answers" = \$(\d+)/, function (m, n) { return '"answers" = $' + n + '::jsonb'; });
    q.sql = q.sql.replace(/"question_times" = \$(\d+)/, function (m, n) { return '"question_times" = $' + n + '::jsonb'; });
    const result = await pool.query(q.sql, q.params);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.quiz_attempts.find(function (a) { return sameValue(a.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

async function listAttemptsByQuiz(quizId) {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.quiz_attempts where quiz_id = $1 order by id desc', [quizId]);
    return result.rows.slice().sort(sortNewestFirst);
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
  return withLive(async function (pool) {
    const ins = insertParts('transactions', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('transactions', 'transactions') }, payload);
    memStore.transactions.push(row);
    return clone(row);
  });
}

async function listTransactionsByWalletId(walletId) {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.transactions where wallet_id = $1 order by id desc', [walletId]);
    return result.rows;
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.transactions order by id desc');
    return result.rows;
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
  return withLive(async function (pool) {
    const ins = insertParts('chat_messages', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('chat_messages', 'chat_messages') }, payload);
    memStore.chat_messages.push(row);
    return clone(row);
  });
}

async function listChatMessages(userA, userB) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.chat_messages where (sender_id = $1 and receiver_id = $2) or (sender_id = $2 and receiver_id = $1) order by id asc',
      [userA, userB]
    );
    return result.rows;
  }, async function () {
    return clone(memStore.chat_messages.filter(function (m) {
      return (sameValue(m.sender_id, userA) && sameValue(m.receiver_id, userB)) ||
        (sameValue(m.sender_id, userB) && sameValue(m.receiver_id, userA));
    }).sort(function (a, b) {
      const ta = new Date(a.timestamp || 0).getTime();
      const tb = new Date(b.timestamp || 0).getTime();
      if (ta !== tb) return ta - tb;
      return Number(a.id) - Number(b.id);
    }));
  });
}

async function listChatMessagesBySenderSince(senderId, sinceIso) {
  const since = new Date(sinceIso || 0).getTime();
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.chat_messages where sender_id = $1 and "timestamp" >= $2 order by id asc',
      [senderId, sinceIso]
    );
    return result.rows;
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
    payout_mode: data.payout_mode || 'manual',
    reviewed_at: data.reviewed_at || null,
    reviewer_id: data.reviewer_id === undefined ? null : data.reviewer_id,
    reviewer_note: data.reviewer_note || null,
    paid_at: data.paid_at || null,
    created_at: data.created_at || nowIso()
  };
  return withLive(async function (pool) {
    const ins = insertParts('withdrawal_requests', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('withdrawal_requests', 'withdrawal_requests') }, payload);
    memStore.withdrawal_requests.push(row);
    return clone(row);
  });
}

async function getWithdrawalRequests(filters) {
  const f = filters || {};
  return withLive(async function (pool) {
    const clauses = [];
    const params = [];
    if (f.studentId !== undefined) {
      params.push(f.studentId);
      clauses.push('student_id = $' + params.length);
    }
    if (Array.isArray(f.studentIds)) {
      if (!f.studentIds.length) return [];
      params.push(f.studentIds);
      clauses.push('student_id = any($' + params.length + '::bigint[])');
    }
    if (f.schoolCode) {
      params.push(String(f.schoolCode).toUpperCase());
      clauses.push('upper(school_code) = $' + params.length);
    }
    if (f.status) {
      params.push(String(f.status).toUpperCase());
      clauses.push('upper(status) = $' + params.length);
    }
    const where = clauses.length ? (' where ' + clauses.join(' and ')) : '';
    const result = await pool.query('select * from public.withdrawal_requests' + where + ' order by id desc', params);
    return result.rows;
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
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.withdrawal_requests where id = $1 limit 1', [id]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.withdrawal_requests.find(function (r) { return sameValue(r.id, id); });
    return row ? clone(row) : null;
  });
}

async function updateWithdrawalRequest(id, patch) {
  const cleanPatch = pick(patch || {}, ['fee', 'net_amount', 'source', 'reason', 'status', 'payout_phone',
    'payout_reference', 'payout_mode', 'reviewed_at', 'reviewer_id', 'reviewer_note', 'paid_at',
    'teacher_phone', 'student_name']);
  return withLive(async function () {
    const row = await runUpdate('withdrawal_requests', cleanPatch, 'id', id);
    return row || null;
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
    provider_receipt_reference: data.provider_receipt_reference || null,
    created_at: data.created_at || nowIso(),
    completed_at: data.completed_at || null
  };
  return withLive(async function (pool) {
    const ins = insertParts('payments', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('payments', 'payments') }, payload);
    memStore.payments.push(row);
    return clone(row);
  });
}

async function getPaymentByReference(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments where reference_id = $1 limit 1', [ref]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.reference_id) === ref; });
    return row ? clone(row) : null;
  });
}

async function getPaymentByProviderReference(providerReference) {
  const txn = String(providerReference || '').trim();
  if (!txn) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments where provider_reference = $1 limit 1', [txn]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.provider_reference || '') === txn; });
    return row ? clone(row) : null;
  });
}

/* NardoPay's dashboard/receipt "Reference" UUID (the webhook `reference`
 * field), distinct from `transaction_id` stored in provider_reference and
 * from the created link id/code. */
async function getPaymentByProviderReceiptReference(receiptReference) {
  const ref = String(receiptReference || '').trim();
  if (!ref) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments where provider_receipt_reference = $1 limit 1', [ref]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.provider_receipt_reference || '') === ref; });
    return row ? clone(row) : null;
  });
}

async function getPaymentByProviderLinkId(linkId) {
  const id = String(linkId || '').trim();
  if (!id) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments where provider_link_id = $1 limit 1', [id]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.provider_link_id || '') === id; });
    return row ? clone(row) : null;
  });
}

async function getPaymentByProviderLinkCode(linkCode) {
  const code = String(linkCode || '').trim();
  if (!code) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments where provider_link_code = $1 limit 1', [code]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.provider_link_code || '') === code; });
    return row ? clone(row) : null;
  });
}

async function updatePaymentByReference(referenceId, patch) {
  const ref = String(referenceId || '').trim();
  const cleanPatch = pick(patch || {}, [
    'status', 'credited', 'completed_at', 'fee', 'net_amount', 'currency',
    'provider_link_id', 'provider_link_code', 'provider_reference',
    'provider_receipt_reference', 'phone'
  ]);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function () {
    const row = await runUpdate('payments', cleanPatch, 'reference_id', ref);
    return row || null;
  }, async function () {
    const row = memStore.payments.find(function (p) { return String(p.reference_id) === ref; });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

async function listAllPayments() {
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payments order by id desc');
    return result.rows;
  }, async function () {
    return clone(memStore.payments.slice().sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

/* ------------------------------------------------------------------ */
/* Payment receipts (parent receipt-upload audit + reuse protection)   */
/* ------------------------------------------------------------------ */

async function createPaymentReceipt(data) {
  const payload = {
    payment_reference: String(data.payment_reference || '').trim(),
    payment_id: data.payment_id === undefined ? null : data.payment_id,
    uploaded_by: data.uploaded_by,
    target_user_id: data.target_user_id,
    receipt_reference: String(data.receipt_reference || '').trim(),
    receipt_sha256: String(data.receipt_sha256 || '').trim().toLowerCase(),
    file_name: data.file_name ? String(data.file_name).slice(0, 200) : null,
    mime_type: data.mime_type ? String(data.mime_type) : null,
    file_size: data.file_size === undefined || data.file_size === null ? null : Number(data.file_size),
    scan_source: data.scan_source ? String(data.scan_source) : null,
    transaction_id: data.transaction_id ? String(data.transaction_id) : null,
    status: String(data.status || 'PENDING').toUpperCase(),
    created_at: data.created_at || nowIso(),
    credited_at: data.credited_at || null
  };
  return withLive(async function (pool) {
    const ins = insertParts('payment_receipts', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const duplicate = memStore.payment_receipts.find(function (r) {
      return String(r.receipt_sha256) === payload.receipt_sha256 ||
        String(r.payment_reference) === payload.payment_reference;
    });
    if (duplicate) {
      const err = new Error('This receipt or payment reference has already been used.');
      err.status = 409;
      err.code = 'RECEIPT_ALREADY_USED';
      throw err;
    }
    const row = Object.assign({ id: nextId('payment_receipts', 'payment_receipts') }, payload);
    memStore.payment_receipts.push(row);
    return clone(row);
  });
}

async function getPaymentReceiptByHash(sha256) {
  const hash = String(sha256 || '').trim().toLowerCase();
  if (!hash) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payment_receipts where receipt_sha256 = $1 limit 1', [hash]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payment_receipts.find(function (r) { return String(r.receipt_sha256) === hash; });
    return row ? clone(row) : null;
  });
}

async function getPaymentReceiptByPaymentReference(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.payment_receipts where payment_reference = $1 limit 1', [ref]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.payment_receipts.find(function (r) { return String(r.payment_reference) === ref; });
    return row ? clone(row) : null;
  });
}

async function updatePaymentReceipt(id, patch) {
  const cleanPatch = pick(patch || {}, [
    'status', 'transaction_id', 'credited_at', 'receipt_reference', 'scan_source'
  ]);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function () {
    const row = await runUpdate('payment_receipts', cleanPatch, 'id', id);
    return row || null;
  }, async function () {
    const row = memStore.payment_receipts.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
}

async function deletePaymentReceipt(id) {
  return withLive(async function (pool) {
    await pool.query('delete from public.payment_receipts where id = $1', [id]);
    return true;
  }, async function () {
    const index = memStore.payment_receipts.findIndex(function (r) { return sameValue(r.id, id); });
    if (index !== -1) memStore.payment_receipts.splice(index, 1);
    return true;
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
  return withLive(async function (pool) {
    const ins = insertParts('subscriptions', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('subscriptions', 'subscriptions') }, payload);
    memStore.subscriptions.push(row);
    return clone(row);
  });
}

async function getSubscriptionByReference(referenceId) {
  const ref = String(referenceId || '').trim();
  if (!ref) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.subscriptions where reference_id = $1 limit 1', [ref]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.subscriptions.find(function (s) { return String(s.reference_id) === ref; });
    return row ? clone(row) : null;
  });
}

async function getSubscriptionByProviderReference(providerReference) {
  const ref = String(providerReference || '').trim();
  if (!ref) return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.subscriptions where provider_reference = $1 limit 1', [ref]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.subscriptions.find(function (s) { return String(s.provider_reference || '') === ref; });
    return row ? clone(row) : null;
  });
}

async function updateSubscriptionByReference(referenceId, patch) {
  const ref = String(referenceId || '').trim();
  const cleanPatch = pick(patch || {}, [
    'status', 'provider_reference', 'term', 'paid_at', 'expires_at'
  ]);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function () {
    const row = await runUpdate('subscriptions', cleanPatch, 'reference_id', ref);
    return row || null;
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
  return withLive(async function (pool) {
    const result = await pool.query(
      "select * from public.subscriptions where parent_user_id = $1 and upper(status) = 'PAID' and expires_at > $2 order by expires_at desc limit 1",
      [parentId, now]
    );
    return result.rows[0] || null;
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
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.subscriptions where parent_user_id = $1 order by created_at desc', [parentId]
    );
    return result.rows;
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
  return withLive(async function (pool) {
    const ins = insertParts('password_resets', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('password_resets', 'password_resets'), key: resetKey(email, schoolCode) }, payload);
    memStore.password_resets.push(row);
    return clone(row);
  });
}

async function getPasswordReset(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function (pool) {
    const params = [cleanEmail(email)];
    let sql = 'select * from public.password_resets where lower(email) = $1';
    if (schoolCode) {
      params.push(String(schoolCode).trim().toUpperCase());
      sql += ' and upper(school_code) = $2';
    } else {
      sql += ' and school_code is null';
    }
    sql += ' order by id desc limit 1';
    const result = await pool.query(sql, params);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.password_resets.find(function (r) { return r.key === key; });
    return row ? clone(row) : null;
  });
}

async function incrementPasswordResetAttempts(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function () {
    const existing = await getPasswordReset(email, schoolCode);
    if (!existing) return null;
    return runUpdate('password_resets', { attempts: Number(existing.attempts || 0) + 1 }, 'id', existing.id);
  }, async function () {
    const row = memStore.password_resets.find(function (r) { return r.key === key; });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function deletePasswordReset(email, schoolCode) {
  const key = resetKey(email, schoolCode);
  return withLive(async function (pool) {
    const params = [cleanEmail(email)];
    let sql = 'delete from public.password_resets where lower(email) = $1';
    if (schoolCode) {
      params.push(String(schoolCode).trim().toUpperCase());
      sql += ' and upper(school_code) = $2';
    } else {
      sql += ' and school_code is null';
    }
    await pool.query(sql, params);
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
  return withLive(async function (pool) {
    const ins = insertParts('phone_verifications', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('phone_verifications', 'phone_verifications') }, payload);
    memStore.phone_verifications.push(row);
    return clone(row);
  });
}

async function getPhoneVerification(userId) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.phone_verifications where user_id = $1 order by id desc limit 1', [userId]
    );
    return result.rows[0] || null;
  }, async function () {
    let found = null;
    memStore.phone_verifications.forEach(function (r) {
      if (sameValue(r.user_id, userId)) found = r;
    });
    return found ? clone(found) : null;
  });
}

async function incrementPhoneVerificationAttempts(userId) {
  return withLive(async function () {
    const existing = await getPhoneVerification(userId);
    if (!existing) return null;
    return runUpdate('phone_verifications', { attempts: Number(existing.attempts || 0) + 1 }, 'id', existing.id);
  }, async function () {
    let row = null;
    memStore.phone_verifications.forEach(function (r) {
      if (sameValue(r.user_id, userId)) row = r;
    });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function deletePhoneVerification(userId) {
  return withLive(async function (pool) {
    await pool.query('delete from public.phone_verifications where user_id = $1', [userId]);
    return true;
  }, async function () {
    const before = memStore.phone_verifications.length;
    memStore.phone_verifications = memStore.phone_verifications.filter(function (r) {
      return !sameValue(r.user_id, userId);
    });
    return memStore.phone_verifications.length !== before;
  });
}

/* ------------------------------------------------------------------ */
/* Platform maintenance lock                                           */
/* ------------------------------------------------------------------ */

/* The lock flag is read by the subscription gate on every gated API call.
 * A short in-process cache removes one redundant database round trip from
 * parallel dashboard loads while still picking up changes within 2 seconds.
 * setLockState clears the cache immediately for the same process. */
const LOCK_STATE_CACHE_MS = 2000;
let lockStateCache = null;
let lockStateCacheAt = 0;

async function getLockState() {
  if (lockStateCache && (Date.now() - lockStateCacheAt) < LOCK_STATE_CACHE_MS) {
    return clone(lockStateCache);
  }
  const state = await withLive(async function (pool) {
    const result = await pool.query("select value from public.platform_settings where key = 'webapp_lock' limit 1");
    if (!result.rows.length || !result.rows[0].value) return clone(memLockState);
    return Object.assign(clone(memLockState), result.rows[0].value);
  }, async function () {
    return clone(memLockState);
  });
  lockStateCache = clone(state);
  lockStateCacheAt = Date.now();
  return state;
}

async function setLockState(patch) {
  const next = Object.assign({}, memLockState, patch || {});
  lockStateCache = null;
  lockStateCacheAt = 0;
  return withLive(async function (pool) {
    await pool.query(
      "insert into public.platform_settings (key, value, updated_at) values ('webapp_lock', $1::jsonb, now()) " +
      'on conflict (key) do update set value = excluded.value, updated_at = now()',
      [JSON.stringify(next)]
    );
    memLockState = clone(next);
    lockStateCache = clone(memLockState);
    lockStateCacheAt = Date.now();
    return clone(memLockState);
  }, async function () {
    memLockState = next;
    lockStateCache = clone(memLockState);
    lockStateCacheAt = Date.now();
    return clone(memLockState);
  });
}

/* ------------------------------------------------------------------ */
/* Robust payment crediting (live Postgres + non-production memory)     */
/* ------------------------------------------------------------------ */

function isMissingFunctionError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return code === '42883' || /function .* does not exist/i.test(message);
}

async function creditDeveloperFeeLive(pool, feeAmount, description, reference) {
  const fee = round2(feeAmount);
  const ref = String(reference || '');
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (ref) await client.query('select pg_advisory_xact_lock(hashtext($1))', ['dev-fee:' + ref]);
    const admin = await client.query("select id from public.users where upper(role) = 'ADMIN' order by id asc limit 1");
    if (!admin.rows.length) {
      const err = new Error('Platform wallet is not configured: no admin user found.');
      err.status = 500;
      throw err;
    }
    const adminId = admin.rows[0].id;
    await client.query(
      'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
      [adminId]
    );
    let wallet = (await client.query('select * from public.wallets where user_id = $1 for update', [adminId])).rows[0];
    if (!(fee > 0)) {
      await client.query('commit');
      return { wallet: wallet, credited: 0, duplicate: false, newBalance: round2(wallet.play_balance) };
    }
    if (ref) {
      const dup = await client.query(
        "select id from public.transactions where wallet_id = $1 and trans_type = 'DEV_FEE' and reference_text = $2 limit 1",
        [wallet.id, ref]
      );
      if (dup.rows.length) {
        await client.query('commit');
        return { wallet: wallet, credited: 0, duplicate: true, newBalance: round2(wallet.play_balance) };
      }
    }
    const next = round2(toNumber(wallet.play_balance) + fee);
    wallet = (await client.query('update public.wallets set play_balance = $1 where id = $2 returning *', [next, wallet.id])).rows[0];
    await client.query(
      "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'DEV_FEE', $2, $3, $4, $5)",
      [
        wallet.id, fee, next,
        description || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)'),
        ref || null
      ]
    );
    await client.query('commit');
    return {
      wallet: Object.assign({}, wallet, { play_balance: next }),
      credited: fee,
      duplicate: false,
      newBalance: next
    };
  } catch (err) {
    await client.query('rollback').catch(function () { return null; });
    throw mapDbError(err);
  } finally {
    client.release();
  }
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

async function getPlatformWalletLive(pool) {
  const admin = await pool.query("select id from public.users where upper(role) = 'ADMIN' order by id asc limit 1");
  if (!admin.rows.length) {
    const err = new Error('Platform wallet is not configured: no admin user found.');
    err.status = 500;
    throw err;
  }
  const adminId = admin.rows[0].id;
  await pool.query(
    'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
    [adminId]
  );
  const wallet = await pool.query('select * from public.wallets where user_id = $1 limit 1', [adminId]);
  return wallet.rows[0];
}

function getPlatformWalletMemory() {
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

/** Credit the 8% developer fee into the platform wallet.
 * Idempotent on reference for DEV_FEE ledger entries. In production it
 * requires a live database and never silently credits an in-memory store.
 */
async function creditDeveloperFee(feeAmount, description, reference) {
  const fee = round2(feeAmount);
  const ref = String(reference || '');
  return withLive(async function (pool) {
    return withLock('platform-fee', function () {
      return creditDeveloperFeeLive(pool, fee, description, ref);
    });
  }, async function () {
    return creditDeveloperFeeMemory(fee, description, ref);
  });
}

async function getPlatformWallet() {
  return withLive(async function (pool) {
    return getPlatformWalletLive(pool);
  }, async function () {
    return getPlatformWalletMemory();
  });
}

function withLockDb(name, fn) {
  // Database-level serialization for deposits happens inside creditDepositOnce
  // (single transaction RPC where available, payment-row claim otherwise).
  return Promise.resolve().then(function () { return fn(); });
}

async function creditDepositFallbackLive(pool, ref, transactionId) {
  const client = await pool.connect();
  const txnId = String(transactionId || '').trim() || null;
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['deposit:' + ref]);
    if (txnId) await client.query('select pg_advisory_xact_lock(hashtext($1))', ['nardo-txn:' + txnId]);
    const pr = await client.query('select * from public.payments where reference_id = $1 for update', [ref]);
    if (!pr.rows.length) {
      const err = new Error('Payment record not found.');
      err.status = 404;
      throw err;
    }
    const payment = pr.rows[0];
    await client.query(
      'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
      [payment.target_user_id]
    );
    let wallet = (await client.query('select * from public.wallets where user_id = $1 for update', [payment.target_user_id])).rows[0];

    if (payment.credited === true) {
      if (txnId && !payment.provider_reference) {
        await client.query("update public.payments set provider_reference = $1 where reference_id = $2 and provider_reference is null", [txnId, ref]);
      }
      await client.query('commit');
      return { wallet: wallet, credited: false, duplicate: true, newBalance: round2(wallet.play_balance) };
    }
    if (String(payment.status || '').toUpperCase() === 'FAILED') {
      await client.query('commit');
      return { wallet: wallet, credited: false, duplicate: false, failed: true, newBalance: round2(wallet.play_balance) };
    }

    if (txnId) {
      const conflict = await client.query(
        'select reference_id from public.payments where provider_reference = $1 and reference_id <> $2 limit 1',
        [txnId, ref]
      );
      if (conflict.rows.length) {
        await client.query('commit');
        return { wallet: wallet, credited: false, duplicate: true, newBalance: round2(wallet.play_balance) };
      }
    }

    const gross = round2(payment.amount);
    const fee = round2(payment.fee || 0);
    const net = round2(payment.net_amount !== undefined && payment.net_amount !== null ? payment.net_amount : gross - fee);
    if (!(net > 0)) throw new Error('Deposit net amount must be positive.');
    const currency = String(payment.currency || 'UGX').toUpperCase();
    const providerName = 'NardoPay';

    const existing = await client.query(
      "select id from public.transactions where wallet_id = $1 and trans_type = 'DEPOSIT' and reference_text = $2 limit 1",
      [wallet.id, ref]
    );
    const already = existing.rows.length > 0;
    if (!already) {
      const next = round2(toNumber(wallet.play_balance) + net);
      wallet = (await client.query('update public.wallets set play_balance = $1 where id = $2 returning *', [next, wallet.id])).rows[0];
      await client.query(
        "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'DEPOSIT', $2, $3, $4, $5)",
        [
          wallet.id, net, next,
          providerName + ' deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
            (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : '') +
            (txnId ? ' (' + providerName + ' txn ' + txnId + ')' : ''),
          ref
        ]
      );
    }

    if (fee > 0) {
      const admin = await client.query("select id from public.users where upper(role) = 'ADMIN' order by id asc limit 1");
      if (admin.rows.length) {
        const adminId = admin.rows[0].id;
        await client.query(
          'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
          [adminId]
        );
        const pw = (await client.query('select * from public.wallets where user_id = $1 for update', [adminId])).rows[0];
        const feeRef = 'DEP-FEE-' + ref;
        const existingFee = await client.query(
          "select id from public.transactions where wallet_id = $1 and trans_type = 'DEV_FEE' and reference_text = $2 limit 1",
          [pw.id, feeRef]
        );
        if (!existingFee.rows.length) {
          const pNext = round2(toNumber(pw.play_balance) + fee);
          await client.query('update public.wallets set play_balance = $1 where id = $2', [pNext, pw.id]);
          await client.query(
            "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'DEV_FEE', $2, $3, $4, $5)",
            [pw.id, fee, pNext, 'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on ' + providerName + ' deposit #' + ref, feeRef]
          );
        }
      }
    }

    await client.query(
      "update public.payments set status = 'SUCCESSFUL', credited = true, fee = $2, net_amount = $3, completed_at = now(), provider_reference = coalesce($4, provider_reference) where reference_id = $1",
      [ref, fee, net, txnId]
    );
    await client.query('commit');
    return {
      wallet: wallet,
      credited: !already,
      duplicate: already,
      newBalance: round2(wallet.play_balance)
    };
  } catch (err) {
    await client.query('rollback').catch(function () { return null; });
    throw mapDbError(err);
  } finally {
    client.release();
  }
}

async function liveCreditDepositOnce(pool, ref, transactionId) {
  const txnId = String(transactionId || '').trim() || null;
  let rpcData = null;
  let rpcError = null;
  try {
    const res = await pool.query('select public.credit_nardopay_deposit($1, $2) as result', [ref, txnId]);
    rpcData = res.rows[0] && res.rows[0].result;
  } catch (err) {
    rpcError = err;
  }
  if (rpcError && !isMissingFunctionError(rpcError)) throw rpcError;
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
  return creditDepositFallbackLive(pool, ref, txnId);
}

function memoryCreditDepositOnce(ref, transactionId) {
  const txnId = String(transactionId || '').trim() || null;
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
      if (txnId && !current.provider_reference) current.provider_reference = txnId;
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

    if (txnId && memStore.payments.some(function (p) {
      return String(p.reference_id) !== ref && String(p.provider_reference || '') === txnId;
    })) {
      return {
        wallet: clone(wallet),
        credited: false,
        duplicate: true,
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
    const providerName = 'NardoPay';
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
        description: providerName + ' deposit of ' + gross.toLocaleString('en-US') + ' ' + currency +
          (fee > 0 ? ' after ' + fee.toLocaleString('en-US') + ' ' + currency + ' developer fee (' + FEE_CONFIG.developerFeePercent + '%)' : '') +
          (txnId ? ' (' + providerName + ' txn ' + txnId + ')' : ''),
        reference_text: ref,
        timestamp: nowIso()
      });
    }

    if (fee > 0) {
      await creditDeveloperFeeMemory(
        fee,
        'Developer fee (' + FEE_CONFIG.developerFeePercent + '%) on ' + providerName + ' deposit #' + ref,
        'DEP-FEE-' + ref
      );
    }

    current.status = 'SUCCESSFUL';
    current.credited = true;
    current.completed_at = nowIso();
    if (txnId) current.provider_reference = txnId;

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
 * `credit_nardopay_deposit` function when installed (single transaction with
 * advisory locks), or a transaction fallback on older schemas.
 * Non-production without a live database: uses the in-memory store so the
 * smoke suite can exercise the full flow.
 */
async function creditDepositOnce(paymentRecord, options) {
  const ref = typeof paymentRecord === 'string'
    ? paymentRecord.trim()
    : String((paymentRecord && paymentRecord.reference_id) || '').trim();
  if (!ref) {
    const err = new Error('Payment record has no reference_id.');
    err.status = 400;
    throw err;
  }
  const transactionId = String(
    (options && options.transactionId) ||
    (paymentRecord && typeof paymentRecord === 'object' && paymentRecord.provider_reference) ||
    ''
  ).trim() || null;
  return withLive(async function (pool) {
    return liveCreditDepositOnce(pool, ref, transactionId);
  }, async function () {
    return memoryCreditDepositOnce(ref, transactionId);
  });
}

/* ------------------------------------------------------------------ */
/* SMS-verified admin actions (manual deposits, admin profile edits)   */
/* ------------------------------------------------------------------ */

async function createActionVerification(data) {
  const payload = {
    admin_id: data.adminId,
    purpose: String(data.purpose || '').toUpperCase(),
    target_user_id: data.targetUserId === undefined ? null : data.targetUserId,
    phone_number: String(data.phoneNumber || ''),
    code_hash: String(data.codeHash || ''),
    payload: data.payload || {},
    expires_at: data.expiresAt,
    attempts: 0,
    verified_at: null,
    created_at: nowIso()
  };
  return withLive(async function (pool) {
    const ins = insertParts('action_verifications', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('action_verifications', 'action_verifications') }, payload);
    memStore.action_verifications.push(row);
    return clone(row);
  });
}

async function getLatestActionVerification(adminId, purpose, targetUserId) {
  const p = String(purpose || '').toUpperCase();
  return withLive(async function (pool) {
    const params = [adminId, p];
    let sql = 'select * from public.action_verifications where admin_id = $1 and purpose = $2 and verified_at is null';
    if (targetUserId !== undefined && targetUserId !== null && targetUserId !== '') {
      params.push(targetUserId);
      sql += ' and target_user_id = $' + params.length;
    }
    sql += ' order by id desc limit 1';
    const result = await pool.query(sql, params);
    return result.rows[0] || null;
  }, async function () {
    let found = null;
    memStore.action_verifications.forEach(function (r) {
      if (!sameValue(r.admin_id, adminId)) return;
      if (String(r.purpose || '').toUpperCase() !== p) return;
      if (r.verified_at) return;
      if (targetUserId !== undefined && targetUserId !== null && targetUserId !== '' &&
          !sameValue(r.target_user_id, targetUserId)) return;
      if (!found || Number(r.id) > Number(found.id)) found = r;
    });
    return found ? clone(found) : null;
  });
}

async function incrementActionVerificationAttempts(id) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'update public.action_verifications set attempts = attempts + 1 where id = $1 returning *', [id]
    );
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.action_verifications.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function markActionVerificationVerified(id) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'update public.action_verifications set verified_at = now() where id = $1 returning *', [id]
    );
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.action_verifications.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    row.verified_at = nowIso();
    return clone(row);
  });
}

async function deleteActionVerification(id) {
  return withLive(async function (pool) {
    await pool.query('delete from public.action_verifications where id = $1', [id]);
    return true;
  }, async function () {
    memStore.action_verifications = memStore.action_verifications.filter(function (r) {
      return !sameValue(r.id, id);
    });
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* SMS deposit confirmations (hashed codes; verify checks status and   */
/* credits a pending deposit once via the idempotent credit path)     */
/* ------------------------------------------------------------------ */

async function createDepositConfirmation(data) {
  const payload = {
    payment_id: data.paymentId === undefined || data.paymentId === null ? null : data.paymentId,
    reference_id: String(data.referenceId || ''),
    user_id: data.userId,
    phone_number: String(data.phoneNumber || ''),
    code_hash: String(data.codeHash || ''),
    expires_at: data.expiresAt,
    attempts: 0,
    confirmed_at: null,
    created_at: nowIso()
  };
  return withLive(async function (pool) {
    await pool.query(
      'delete from public.deposit_confirmations where reference_id = $1 and user_id = $2 and confirmed_at is null',
      [payload.reference_id, payload.user_id]
    );
    const ins = insertParts('deposit_confirmations', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    memStore.deposit_confirmations = memStore.deposit_confirmations.filter(function (r) {
      return !(sameValue(r.reference_id, payload.reference_id) && sameValue(r.user_id, payload.user_id) && !r.confirmed_at);
    });
    const row = Object.assign({ id: nextId('deposit_confirmations', 'deposit_confirmations') }, payload);
    memStore.deposit_confirmations.push(row);
    return clone(row);
  });
}

async function getLatestDepositConfirmation(referenceId, userId) {
  const ref = String(referenceId || '');
  const filterUser = userId !== undefined && userId !== null && userId !== '';
  return withLive(async function (pool) {
    const params = [ref];
    let sql = 'select * from public.deposit_confirmations where reference_id = $1';
    if (filterUser) {
      params.push(userId);
      sql += ' and user_id = $' + params.length;
    }
    sql += ' order by id desc limit 1';
    const result = await pool.query(sql, params);
    return result.rows[0] || null;
  }, async function () {
    let found = null;
    memStore.deposit_confirmations.forEach(function (r) {
      if (!sameValue(r.reference_id, ref)) return;
      if (filterUser && !sameValue(r.user_id, userId)) return;
      if (!found || Number(r.id) > Number(found.id)) found = r;
    });
    return found ? clone(found) : null;
  });
}

async function listDepositConfirmationsByReferences(referenceIds) {
  const refs = Array.isArray(referenceIds)
    ? referenceIds.map(function (r) { return String(r || ''); }).filter(Boolean)
    : [];
  if (!refs.length) return [];
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.deposit_confirmations where reference_id = any($1::text[]) order by id desc',
      [refs]
    );
    return result.rows;
  }, async function () {
    return memStore.deposit_confirmations.filter(function (r) {
      return refs.indexOf(String(r.reference_id)) !== -1;
    }).map(clone);
  });
}

async function incrementDepositConfirmationAttempts(id) {
  return withLive(async function (pool) {
    const result = await pool.query(
      'update public.deposit_confirmations set attempts = attempts + 1 where id = $1 returning *', [id]
    );
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.deposit_confirmations.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    row.attempts = Number(row.attempts || 0) + 1;
    return clone(row);
  });
}

async function markDepositConfirmationConfirmed(id) {
  return withLive(async function (pool) {
    const result = await pool.query(
      "update public.deposit_confirmations set confirmed_at = coalesce(confirmed_at, now()) where id = $1 returning *",
      [id]
    );
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.deposit_confirmations.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    if (!row.confirmed_at) row.confirmed_at = nowIso();
    return clone(row);
  });
}

async function deleteDepositConfirmation(id) {
  return withLive(async function (pool) {
    await pool.query('delete from public.deposit_confirmations where id = $1', [id]);
    return true;
  }, async function () {
    memStore.deposit_confirmations = memStore.deposit_confirmations.filter(function (r) {
      return !sameValue(r.id, id);
    });
    return true;
  });
}

async function createManualDepositGrant(data) {
  const payload = {
    admin_id: data.adminId,
    student_id: data.studentId === undefined ? null : data.studentId,
    phone_number: String(data.phoneNumber || ''),
    granted_at: nowIso(),
    expires_at: data.expiresAt,
    created_at: nowIso()
  };
  return withLive(async function (pool) {
    const ins = insertParts('manual_deposit_grants', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('manual_deposit_grants', 'manual_deposit_grants') }, payload);
    memStore.manual_deposit_grants.push(row);
    return clone(row);
  });
}

async function getActiveManualDepositGrant(adminId, studentId, atIso) {
  if (!adminId || !studentId) return null;
  const now = atIso || nowIso();
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.manual_deposit_grants where admin_id = $1 and student_id = $2 and expires_at > $3 order by id desc limit 1',
      [adminId, studentId, now]
    );
    return result.rows[0] || null;
  }, async function () {
    const rows = memStore.manual_deposit_grants.filter(function (g) {
      return sameValue(g.admin_id, adminId) && sameValue(g.student_id, studentId) &&
        g.expires_at && new Date(g.expires_at).getTime() > new Date(now).getTime();
    }).sort(function (a, b) { return Number(b.id) - Number(a.id); });
    return rows.length ? clone(rows[0]) : null;
  });
}

async function createAdminEditGrant(data) {
  const payload = {
    admin_id: data.adminId,
    token_hash: String(data.tokenHash || ''),
    phone_number: String(data.phoneNumber || ''),
    expires_at: data.expiresAt,
    created_at: nowIso()
  };
  return withLive(async function (pool) {
    const ins = insertParts('admin_edit_grants', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    const row = Object.assign({ id: nextId('admin_edit_grants', 'admin_edit_grants') }, payload);
    memStore.admin_edit_grants.push(row);
    return clone(row);
  });
}

async function getAdminEditGrantByToken(tokenHash, atIso) {
  if (!tokenHash) return null;
  const now = atIso || nowIso();
  return withLive(async function (pool) {
    const result = await pool.query(
      'select * from public.admin_edit_grants where token_hash = $1 and expires_at > $2 order by id desc limit 1',
      [String(tokenHash), now]
    );
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.admin_edit_grants.find(function (g) {
      return String(g.token_hash) === String(tokenHash) &&
        g.expires_at && new Date(g.expires_at).getTime() > new Date(now).getTime();
    });
    return row ? clone(row) : null;
  });
}

/* Atomic manual deposit: credits net, writes DEPOSIT ledger, credits the 8%
 * developer fee to the platform wallet, records the manual deposit forever and
 * appends an audit log row. */
async function applyManualDeposit(input) {
  const amount = round2(input.amount);
  const fee = round2(input.fee);
  const netAmount = round2(input.netAmount);
  const referenceId = String(input.referenceId || '');
  const note = input.note ? String(input.note).slice(0, 300) : null;

  return withLive(async function (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(hashtext($1))', ['manual-deposit:' + referenceId]);
      await client.query(
        'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
        [input.targetUserId]
      );
      let wallet = (await client.query('select * from public.wallets where user_id = $1 for update', [input.targetUserId])).rows[0];
      const next = round2(toNumber(wallet.play_balance) + netAmount);
      wallet = (await client.query('update public.wallets set play_balance = $1 where id = $2 returning *', [next, wallet.id])).rows[0];

      const tx = (await client.query(
        "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'DEPOSIT', $2, $3, $4, $5) returning *",
        [wallet.id, netAmount, next, String(input.description || 'Manual deposit'), referenceId]
      )).rows[0];

      let feeResult = { credited: 0, duplicate: false, newBalance: null };
      if (fee > 0) {
        const admin = await client.query("select id from public.users where upper(role) = 'ADMIN' order by id asc limit 1");
        if (admin.rows.length) {
          const adminId = admin.rows[0].id;
          await client.query(
            'insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing',
            [adminId]
          );
          let pw = (await client.query('select * from public.wallets where user_id = $1 for update', [adminId])).rows[0];
          const feeRef = String(input.feeReference || ('MD-FEE-' + referenceId));
          const existsFee = await client.query(
            "select id from public.transactions where wallet_id = $1 and trans_type = 'DEV_FEE' and reference_text = $2 limit 1",
            [pw.id, feeRef]
          );
          if (!existsFee.rows.length) {
            const pNext = round2(toNumber(pw.play_balance) + fee);
            pw = (await client.query('update public.wallets set play_balance = $1 where id = $2 returning *', [pNext, pw.id])).rows[0];
            await client.query(
              "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'DEV_FEE', $2, $3, $4, $5)",
              [pw.id, fee, pNext, String(input.feeDescription || ('Developer fee (' + FEE_CONFIG.developerFeePercent + '%)')), feeRef]
            );
            feeResult = { credited: fee, duplicate: false, newBalance: pNext };
          } else {
            feeResult = { credited: 0, duplicate: true, newBalance: round2(pw.play_balance) };
          }
        }
      }

      const manualDeposit = (await client.query(
        'insert into public.manual_deposits (reference_id, target_user_id, added_by, amount, fee, net_amount, phone_number, note, verification_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning *',
        [referenceId, input.targetUserId, input.addedBy, amount, fee, netAmount, input.phoneNumber || null, note,
          input.verificationId === undefined ? null : input.verificationId]
      )).rows[0];

      await client.query(
        'insert into public.admin_audit_logs (actor_id, action, target_user_id, details) values ($1, $2, $3, $4::jsonb)',
        [input.addedBy, 'MANUAL_DEPOSIT', input.targetUserId,
          JSON.stringify({ referenceId: referenceId, amount: amount, fee: fee, netAmount: netAmount, note: note })]
      );

      await client.query('commit');
      return { wallet: wallet, transaction: tx, manualDeposit: manualDeposit, fee: feeResult, newBalance: next };
    } catch (err) {
      await client.query('rollback').catch(function () { return null; });
      throw mapDbError(err);
    } finally {
      client.release();
    }
  }, async function () {
    return withLock('manual-deposit:' + input.targetUserId, async function () {
      let wallet = memStore.wallets.find(function (w) { return sameValue(w.user_id, input.targetUserId); });
      if (!wallet) {
        wallet = {
          id: nextId('wallets', 'wallets'),
          user_id: input.targetUserId,
          play_balance: 0,
          savings_balance: 0,
          created_at: nowIso()
        };
        memStore.wallets.push(wallet);
      }
      const next = round2(toNumber(wallet.play_balance) + netAmount);
      wallet.play_balance = next;
      const tx = {
        id: nextId('transactions', 'transactions'),
        wallet_id: wallet.id,
        trans_type: 'DEPOSIT',
        amount: netAmount,
        balance_after: next,
        description: String(input.description || 'Manual deposit'),
        reference_text: referenceId,
        timestamp: nowIso()
      };
      memStore.transactions.push(tx);

      let feeResult = { credited: 0, duplicate: false, newBalance: null };
      if (fee > 0) {
        feeResult = await creditDeveloperFeeMemory(fee, input.feeDescription, input.feeReference || ('MD-FEE-' + referenceId));
      }

      const manualDeposit = {
        id: nextId('manual_deposits', 'manual_deposits'),
        reference_id: referenceId,
        target_user_id: input.targetUserId,
        added_by: input.addedBy,
        amount: amount,
        fee: fee,
        net_amount: netAmount,
        phone_number: input.phoneNumber || null,
        note: note,
        verification_id: input.verificationId === undefined ? null : input.verificationId,
        created_at: nowIso()
      };
      memStore.manual_deposits.push(manualDeposit);
      createAdminAuditLogMemory({
        actorId: input.addedBy,
        action: 'MANUAL_DEPOSIT',
        targetUserId: input.targetUserId,
        details: { referenceId: referenceId, amount: amount, fee: fee, netAmount: netAmount, note: note }
      });
      return {
        wallet: clone(wallet),
        transaction: clone(tx),
        manualDeposit: clone(manualDeposit),
        fee: feeResult,
        newBalance: next
      };
    });
  });
}

async function listManualDeposits(filters) {
  const f = filters || {};
  return withLive(async function (pool) {
    const clauses = [];
    const params = [];
    if (f.targetUserId !== undefined) {
      params.push(f.targetUserId);
      clauses.push('target_user_id = $' + params.length);
    }
    if (f.addedBy !== undefined) {
      params.push(f.addedBy);
      clauses.push('added_by = $' + params.length);
    }
    if (f.referenceId) {
      params.push(String(f.referenceId));
      clauses.push('reference_id = $' + params.length);
    }
    const where = clauses.length ? (' where ' + clauses.join(' and ')) : '';
    const result = await pool.query('select * from public.manual_deposits' + where + ' order by id desc', params);
    return result.rows;
  }, async function () {
    return clone(memStore.manual_deposits.filter(function (m) {
      if (f.targetUserId !== undefined && !sameValue(m.target_user_id, f.targetUserId)) return false;
      if (f.addedBy !== undefined && !sameValue(m.added_by, f.addedBy)) return false;
      if (f.referenceId && String(m.reference_id) !== String(f.referenceId)) return false;
      return true;
    }).sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

/* Super-admin fund revocation. Amount is deducted atomically, a REVOCATION
 * transaction and a wallet_revocations row (with the mandatory reason) are
 * stored, and an audit log row is appended. */
async function revokeWalletFunds(input) {
  const amount = round2(input.amount);
  const source = String(input.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'SAVINGS' : 'PLAY';
  const reason = String(input.reason || '').trim().slice(0, 500);

  return withLive(async function (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('insert into public.wallets (user_id, play_balance, savings_balance) values ($1, 0, 0) on conflict (user_id) do nothing', [input.targetUserId]);
      const wallet = (await client.query('select * from public.wallets where user_id = $1 for update', [input.targetUserId])).rows[0];
      const col = source === 'SAVINGS' ? 'savings_balance' : 'play_balance';
      const before = round2(toNumber(wallet[col]));
      if (before < amount) {
        const err = new Error('The student does not have enough ' + (source === 'SAVINGS' ? 'savings' : 'play') + ' balance to revoke that amount.');
        err.status = 400;
        throw err;
      }
      const after = round2(before - amount);
      const updated = (await client.query('update public.wallets set ' + col + ' = $1 where id = $2 returning *', [after, wallet.id])).rows[0];
      const revocation = (await client.query(
        'insert into public.wallet_revocations (wallet_id, student_id, amount, source, reason, balance_before, balance_after, revoked_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *',
        [wallet.id, input.targetUserId, amount, source, reason, before, after, input.revokedBy]
      )).rows[0];
      const tx = (await client.query(
        "insert into public.transactions (wallet_id, trans_type, amount, balance_after, description, reference_text) values ($1, 'REVOCATION', $2, $3, $4, $5) returning *",
        [wallet.id, amount, after, 'Funds revoked by super admin (' + source.toLowerCase() + '): ' + reason, 'REV-' + revocation.id]
      )).rows[0];
      await client.query(
        'insert into public.admin_audit_logs (actor_id, action, target_user_id, details) values ($1, $2, $3, $4::jsonb)',
        [input.revokedBy, 'WALLET_REVOCATION', input.targetUserId,
          JSON.stringify({ amount: amount, source: source, reason: reason, balanceBefore: before, balanceAfter: after })]
      );
      await client.query('commit');
      return { wallet: updated, revocation: revocation, transaction: tx, newBalance: after };
    } catch (err) {
      await client.query('rollback').catch(function () { return null; });
      throw mapDbError(err);
    } finally {
      client.release();
    }
  }, async function () {
    return withLock('wallet-revoke', async function () {
      let wallet = memStore.wallets.find(function (w) { return sameValue(w.user_id, input.targetUserId); });
      if (!wallet) {
        wallet = {
          id: nextId('wallets', 'wallets'),
          user_id: input.targetUserId,
          play_balance: 0,
          savings_balance: 0,
          created_at: nowIso()
        };
        memStore.wallets.push(wallet);
      }
      const field = source === 'SAVINGS' ? 'savings_balance' : 'play_balance';
      const before = round2(toNumber(wallet[field]));
      if (before < amount) {
        const err = new Error('The student does not have enough ' + (source === 'SAVINGS' ? 'savings' : 'play') + ' balance to revoke that amount.');
        err.status = 400;
        throw err;
      }
      const after = round2(before - amount);
      wallet[field] = after;
      const revocation = {
        id: nextId('wallet_revocations', 'wallet_revocations'),
        wallet_id: wallet.id,
        student_id: input.targetUserId,
        amount: amount,
        source: source,
        reason: reason,
        balance_before: before,
        balance_after: after,
        revoked_by: input.revokedBy,
        created_at: nowIso()
      };
      memStore.wallet_revocations.push(revocation);
      const tx = {
        id: nextId('transactions', 'transactions'),
        wallet_id: wallet.id,
        trans_type: 'REVOCATION',
        amount: amount,
        balance_after: after,
        description: 'Funds revoked by super admin (' + source.toLowerCase() + '): ' + reason,
        reference_text: 'REV-' + revocation.id,
        timestamp: nowIso()
      };
      memStore.transactions.push(tx);
      createAdminAuditLogMemory({
        actorId: input.revokedBy,
        action: 'WALLET_REVOCATION',
        targetUserId: input.targetUserId,
        details: { amount: amount, source: source, reason: reason, balanceBefore: before, balanceAfter: after }
      });
      return {
        wallet: clone(wallet),
        revocation: clone(revocation),
        transaction: clone(tx),
        newBalance: after
      };
    });
  });
}

async function listWalletRevocations(filters) {
  const f = filters || {};
  return withLive(async function (pool) {
    const clauses = [];
    const params = [];
    if (f.studentId !== undefined) {
      params.push(f.studentId);
      clauses.push('student_id = $' + params.length);
    }
    const where = clauses.length ? (' where ' + clauses.join(' and ')) : '';
    const result = await pool.query('select * from public.wallet_revocations' + where + ' order by id desc', params);
    return result.rows;
  }, async function () {
    return clone(memStore.wallet_revocations.filter(function (r) {
      if (f.studentId !== undefined && !sameValue(r.student_id, f.studentId)) return false;
      return true;
    }).sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

function createAdminAuditLogMemory(data) {
  const row = {
    id: nextId('admin_audit_logs', 'admin_audit_logs'),
    actor_id: data.actorId === undefined ? null : data.actorId,
    action: String(data.action || ''),
    target_user_id: data.targetUserId === undefined ? null : data.targetUserId,
    details: data.details || {},
    created_at: nowIso()
  };
  memStore.admin_audit_logs.push(row);
  return clone(row);
}

async function createAdminAuditLog(data) {
  const payload = {
    actor_id: data.actorId === undefined ? null : data.actorId,
    action: String(data.action || ''),
    target_user_id: data.targetUserId === undefined ? null : data.targetUserId,
    details: data.details || {},
    created_at: nowIso()
  };
  return withLive(async function (pool) {
    const ins = insertParts('admin_audit_logs', payload);
    const result = await pool.query(ins.sql, ins.params);
    return result.rows[0];
  }, async function () {
    return createAdminAuditLogMemory(data);
  });
}

async function listAdminAuditLogs(limit) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 100));
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.admin_audit_logs order by id desc limit $1', [lim]);
    return result.rows;
  }, async function () {
    return clone(memStore.admin_audit_logs.slice().sort(function (a, b) { return Number(b.id) - Number(a.id); }).slice(0, lim));
  });
}

/* ------------------------------------------------------------------ */
/* Parent registration link requests                                   */
/* ------------------------------------------------------------------ */

async function createParentLinkRequest(data) {
  const payload = {
    parent_id: data.parentId,
    student_id: data.studentId,
    school_code: data.schoolCode || null,
    status: 'PENDING',
    created_at: nowIso(),
    reviewed_by: null,
    reviewed_at: null
  };
  return withLive(async function (pool) {
    const existing = await pool.query(
      "select * from public.parent_link_requests where parent_id = $1 and student_id = $2 and status = 'PENDING' limit 1",
      [data.parentId, data.studentId]
    );
    if (existing.rows.length) return existing.rows[0];
    const ins = insertParts('parent_link_requests', payload);
    try {
      const result = await pool.query(ins.sql, ins.params);
      return result.rows[0];
    } catch (err) {
      if (err && err.code === '23505') {
        const again = await pool.query(
          "select * from public.parent_link_requests where parent_id = $1 and student_id = $2 and status = 'PENDING' limit 1",
          [data.parentId, data.studentId]
        );
        if (again.rows.length) return again.rows[0];
      }
      throw err;
    }
  }, async function () {
    const existing = memStore.parent_link_requests.find(function (r) {
      return sameValue(r.parent_id, data.parentId) && sameValue(r.student_id, data.studentId) && r.status === 'PENDING';
    });
    if (existing) return clone(existing);
    const row = Object.assign({ id: nextId('parent_link_requests', 'parent_link_requests') }, payload);
    memStore.parent_link_requests.push(row);
    return clone(row);
  });
}

async function listParentLinkRequests(filters) {
  const f = filters || {};
  return withLive(async function (pool) {
    const clauses = [];
    const params = [];
    if (f.schoolCode) {
      params.push(String(f.schoolCode).toUpperCase());
      clauses.push('upper(school_code) = $' + params.length);
    }
    if (f.status) {
      params.push(String(f.status).toUpperCase());
      clauses.push('upper(status) = $' + params.length);
    }
    if (f.parentId !== undefined) {
      params.push(f.parentId);
      clauses.push('parent_id = $' + params.length);
    }
    if (f.studentId !== undefined) {
      params.push(f.studentId);
      clauses.push('student_id = $' + params.length);
    }
    const where = clauses.length ? (' where ' + clauses.join(' and ')) : '';
    const result = await pool.query('select * from public.parent_link_requests' + where + ' order by id desc', params);
    return result.rows;
  }, async function () {
    return clone(memStore.parent_link_requests.filter(function (r) {
      if (f.schoolCode && String(r.school_code || '').toUpperCase() !== String(f.schoolCode).toUpperCase()) return false;
      if (f.status && String(r.status || '').toUpperCase() !== String(f.status).toUpperCase()) return false;
      if (f.parentId !== undefined && !sameValue(r.parent_id, f.parentId)) return false;
      if (f.studentId !== undefined && !sameValue(r.student_id, f.studentId)) return false;
      return true;
    }).sort(function (a, b) { return Number(b.id) - Number(a.id); }));
  });
}

async function getParentLinkRequestById(id) {
  if (id === null || id === undefined || id === '') return null;
  return withLive(async function (pool) {
    const result = await pool.query('select * from public.parent_link_requests where id = $1 limit 1', [id]);
    return result.rows[0] || null;
  }, async function () {
    const row = memStore.parent_link_requests.find(function (r) { return sameValue(r.id, id); });
    return row ? clone(row) : null;
  });
}

async function updateParentLinkRequest(id, patch) {
  const cleanPatch = pick(patch || {}, ['status', 'reviewed_by', 'reviewed_at']);
  if (cleanPatch.status) cleanPatch.status = String(cleanPatch.status).toUpperCase();
  return withLive(async function () {
    const row = await runUpdate('parent_link_requests', cleanPatch, 'id', id);
    return row || null;
  }, async function () {
    const row = memStore.parent_link_requests.find(function (r) { return sameValue(r.id, id); });
    if (!row) return null;
    Object.assign(row, cleanPatch);
    return clone(row);
  });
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
  probeSupabase,
  bootstrapPlatformAdmin,

  /* schools */
  listSchools,
  getSchoolById,
  getSchoolByCode,
  createSchool,
  updateSchool,
  deleteSchool,

  /* users */
  listUsers,
  findUserByEmail,
  findUserByPhone,
  getUserById,
  getUserByAuthId,
  createUser,
  deleteUser,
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
  getPaymentByProviderReference,
  getPaymentByProviderReceiptReference,
  getPaymentByProviderLinkId,
  getPaymentByProviderLinkCode,
  updatePaymentByReference,
  listAllPayments,
  createPaymentReceipt,
  getPaymentReceiptByHash,
  getPaymentReceiptByPaymentReference,
  updatePaymentReceipt,
  deletePaymentReceipt,
  withLockDb,
  creditDepositOnce,

  /* parent term subscriptions */
  createSubscription,
  getSubscriptionByReference,
  getSubscriptionByProviderReference,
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
  setLockState,

  /* SMS-verified admin actions */
  createActionVerification,
  getLatestActionVerification,
  incrementActionVerificationAttempts,
  markActionVerificationVerified,
  deleteActionVerification,
  createDepositConfirmation,
  getLatestDepositConfirmation,
  listDepositConfirmationsByReferences,
  incrementDepositConfirmationAttempts,
  markDepositConfirmationConfirmed,
  deleteDepositConfirmation,
  createManualDepositGrant,
  getActiveManualDepositGrant,
  createAdminEditGrant,
  getAdminEditGrantByToken,

  /* manual deposits, revocations, audit */
  applyManualDeposit,
  listManualDeposits,
  revokeWalletFunds,
  listWalletRevocations,
  createAdminAuditLog,
  listAdminAuditLogs,

  /* parent registration link requests */
  createParentLinkRequest,
  listParentLinkRequests,
  getParentLinkRequestById,
  updateParentLinkRequest
};
