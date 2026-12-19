'use strict';

/**
 * Authentication middleware.
 *
 * Session tokens are HMAC-SHA256 signed, expiring tokens:
 *   base64url(JSON payload) + "." + base64url(signature)
 * The payload is never trusted without verifying the signature and reloading
 * the current user from the store (which also enforces approved status and
 * current role).
 */

const crypto = require('crypto');
const env = require('../config/env');
const {
  getUserById,
  getUserByAuthId,
  findUserByEmail,
  getSupabaseState,
  publicUser
} = require('../supabase');

function extractBearerToken(req) {
  const header = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function signToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.id,
    role: String(user.role || '').toUpperCase(),
    iat: now,
    exp: now + env.TOKEN_TTL_SECONDS,
    jti: crypto.randomBytes(8).toString('hex')
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', env.TOKEN_SECRET).update(body).digest('base64url');
  return body + '.' + signature;
}

function verifySessionToken(token) {
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const body = parts[0];
  const signature = parts[1];
  const expected = crypto.createHmac('sha256', env.TOKEN_SECRET).update(body).digest('base64url');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || !Number.isFinite(Number(payload.sub)) || !payload.exp) return null;
    if (Math.floor(Date.now() / 1000) >= Number(payload.exp)) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

async function resolveSignedToken(token) {
  const payload = verifySessionToken(token);
  if (!payload) return null;
  const user = await getUserById(payload.sub);
  if (!user) return null;
  if (user.approved === false) return null;
  if (payload.role && String(user.role || '').toUpperCase() !== String(payload.role).toUpperCase()) return null;
  return user;
}

/**
 * Resolve the caller for a supported token type. Returns null when there is
 * no valid session; never throws.
 */
async function resolveUserFromToken(token) {
  if (!token) return null;

  const signed = await resolveSignedToken(token);
  if (signed) return signed;

  /* Optional live Supabase Auth JWT path. */
  const state = getSupabaseState();
  if (state.reachable && state.anonSupabase) {
    try {
      const result = await state.anonSupabase.auth.getUser(token);
      const authUser = result && result.data && result.data.user;
      if (!authUser) return null;
      let user = await getUserByAuthId(authUser.id);
      if (!user && authUser.email) user = await findUserByEmail(authUser.email);
      if (!user || user.approved === false) return null;
      return user;
    } catch (err) {
      return null;
    }
  }
  return null;
}

/**
 * Populates req.user when a valid token is supplied; always continues.
 */
async function optionalAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);
    req.authToken = token || null;
    if (token) req.user = await resolveUserFromToken(token);
  } catch (err) {
    req.user = null;
  }
  return next();
}

/**
 * Requires a valid session. Returns 401 otherwise.
 */
async function requireAuth(req, res, next) {
  try {
    if (!req.user) {
      const token = extractBearerToken(req);
      req.authToken = token || null;
      if (token) req.user = await resolveUserFromToken(token);
    }
  } catch (err) {
    req.user = null;
  }
  if (!req.user) {
    return res.status(401).json({ message: 'Authentication required. Please sign in again.' });
  }
  return next();
}

/**
 * Requires a valid session with one of the given roles.
 */
function requireRole() {
  const roles = Array.prototype.slice.call(arguments).map(function (r) { return String(r).toUpperCase(); });
  return async function (req, res, next) {
    try {
      if (!req.user) {
        const token = extractBearerToken(req);
        req.authToken = token || null;
        if (token) req.user = await resolveUserFromToken(token);
      }
    } catch (err) {
      req.user = null;
    }
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required. Please sign in again.' });
    }
    if (roles.length && roles.indexOf(String(req.user.role || '').toUpperCase()) === -1) {
      return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    return next();
  };
}

function attachPublicUser(req, res, next) {
  if (req.user) req.userPublic = publicUser(req.user);
  return next();
}

module.exports = {
  extractBearerToken,
  signToken,
  verifySessionToken,
  resolveSignedToken,
  resolveUserFromToken,
  optionalAuth,
  requireAuth,
  requireRole,
  attachPublicUser
};
