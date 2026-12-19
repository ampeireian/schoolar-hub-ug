'use strict';

const express = require('express');
const { FEE_CONFIG, getLockState, setLockState } = require('../supabase');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

/* ------------------------------------------------------------------ */
/* PUBLIC: GET /api/admin/lock/status                                  */
/* ------------------------------------------------------------------ */
router.get('/status', async function (req, res, next) {
  try {
    const state = await getLockState();
    return res.json({
      isLocked: state.isLocked === true,
      lockedBy: state.lockedBy || null,
      lockedAt: state.lockedAt || null,
      message: state.message || '',
      feeConfig: FEE_CONFIG
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* PUBLIC: GET /api/admin/lock/fee-info                                */
/* ------------------------------------------------------------------ */
router.get('/fee-info', async function (req, res, next) {
  try {
    const lockStatus = await getLockState();
    return res.json({
      feeConfig: FEE_CONFIG,
      lockStatus: {
        isLocked: lockStatus.isLocked === true,
        lockedBy: lockStatus.lockedBy || null,
        lockedAt: lockStatus.lockedAt || null,
        message: lockStatus.message || ''
      }
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * Strict super-admin guard. It resolves the caller and returns 403 for any
 * non-ADMIN caller (including anonymous requests) - especially important in
 * demo mode where Supabase is offline.
 */
async function requireSuperAdminStrict(req, res, next) {
  if (!req.user) {
    return res.status(403).json({ message: 'Only a super administrator can lock or unlock the platform.' });
  }
  if (String(req.user.role || '').toUpperCase() !== 'ADMIN') {
    return res.status(403).json({ message: 'Only a super administrator can lock or unlock the platform.' });
  }
  return next();
}

/* ------------------------------------------------------------------ */
/* POST /api/admin/lock/lock (super admin only)                        */
/* ------------------------------------------------------------------ */
router.post('/lock', optionalAuth, requireSuperAdminStrict, async function (req, res, next) {
  try {
    const body = req.body || {};
    const custom = typeof body.message === 'string' ? body.message.trim().slice(0, 600) : '';
    const message = custom || 'Schoolar Hub UG is temporarily unavailable while a super administrator completes essential maintenance. Please check back shortly.';
    const state = await setLockState({
      isLocked: true,
      lockedBy: req.user.username || ('Admin #' + req.user.id),
      lockedById: req.user.id,
      lockedAt: new Date().toISOString(),
      message: message
    });
    return res.json({
      message: 'Platform locked. All portals will now show the maintenance notice.',
      lockStatus: state
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/admin/lock/unlock (super admin only)                      */
/* ------------------------------------------------------------------ */
router.post('/unlock', optionalAuth, requireSuperAdminStrict, async function (req, res, next) {
  try {
    const state = await setLockState({
      isLocked: false,
      lockedBy: null,
      lockedById: null,
      lockedAt: null,
      message: ''
    });
    return res.json({ message: 'Platform unlocked. Portals are available again.', lockStatus: state });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
