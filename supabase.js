'use strict';

/**
 * supabase.js
 * -----------
 * Data-access layer for Schoolar Hub UG.
 *
 * In production (Supabase configured and reachable) every helper talks to
 * Postgres through the service-role client. When Supabase is not configured
 * or unreachable, the same helpers operate on a blank in-memory store.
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

let supabaseReachable = false;
let adminSupabase = null;
let anonSupabase = null;

const FEE_CONFIG = Object.freeze({
  parentTermFeeUgx: 5000,
  developerFeePercent: 10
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
    const fetchWithTimeout = function (input, init) {
      const options = Object.assign({}, init || {});
      if (!options.signal) options.signal = AbortSignal.timeout(5000);
      return fetch(input, options);
    };
    const clientOptions = {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: fetchWithTimeout }
    };
    anonSupabase = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, clientOptions);
    adminSupabase = createClient(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY,
      clientOptions
    );

    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY;
    const probeHeaders = {
      apikey: serviceKey,
      Authorization: 'Bearer ' + serviceKey
    };
    const probe = await fetch(env.SUPABASE_URL + '/rest/v1/', {
      headers: probeHeaders,
      signal: AbortSignal.timeout(1800)
    });
    if (probe.status === 401 || probe.status === 403) {
      throw new Error('Supabase rejected the API key (HTTP ' + probe.status + '). Check the project URL and keys.');
    }
    if (!probe.ok) throw new Error('Supabase probe returned HTTP ' + probe.status);

    const schemaProbe = await fetch(env.SUPABASE_URL + '/rest/v1/platform_settings?select=key&limit=1', {
      headers: probeHeaders,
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
    console.warn('Supabase unreachable (' + (err && err.name === 'TimeoutError' ? 'probe timeout' : (err && err.message) || 'connection failed') + '). Using blank in-memory store.');
    supabaseReachable = false;
    adminSupabase = null;
    anonSupabase = null;
    await bootstrapPlatformAdmin();
    return false;
  }
}

function getSupabaseState() {
  return {
    configured: Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY),
    reachable: supabaseReachable,
    adminSupabase: adminSupabase,
    anonSupabase: anonSupabase
  };
}

async function withLive(liveFn, memoryFn) {
  if (supabaseReachable && adminSupabase) {
    try {
      return await liveFn(adminSupabase);
    } catch (err) {
      console.warn('[supabase] live query failed, using memory fallback:', (err && err.message) || err);
    }
  }
  return memoryFn();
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
    try {
      const result = await adminSupabase.from('platform_settings').upsert({
        key: 'webapp_lock', value: next, updated_at: nowIso()
      });
      dbError(result.error);
    } catch (err) {
      console.warn('[supabase] lock state update failed, updating memory fallback:', (err && err.message) || err);
    }
  }
  memLockState = next;
  return clone(memLockState);
}

module.exports = {
  FEE_CONFIG,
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
