'use strict';

const express = require('express');
const crypto = require('crypto');
const env = require('../config/env');
const sms = require('../smsService');
const {
  publicUser,
  sameValue,
  findUserByEmail,
  findUserByPhone,
  getUserById,
  listSchools,
  getSchoolByCode,
  createUser,
  createWallet,
  updateUser,
  updateUserPassword,
  getSupabaseState,
  verifyPassword,
  DUMMY_PASSWORD_HASH,
  hashResetCode,
  safeEqualHex,
  savePasswordReset,
  getPasswordReset,
  incrementPasswordResetAttempts,
  deletePasswordReset,
  savePhoneVerification,
  getPhoneVerification,
  incrementPhoneVerificationAttempts,
  deletePhoneVerification,
  createParentLinkRequest,
  createAdminAuditLog
} = require('../supabase');
const { signToken, requireAuth, requireRole, optionalAuth } = require('../middleware/auth');
const { getSubscriptionGateState } = require('../subscriptionService');
const { loginLimiter, otpLimiter } = require('../middleware/security');
const {
  validateLogin,
  validateForgotPassword,
  validateResetPassword,
  validatePhoneCodeRequest,
  validatePhoneVerify,
  parseAuthIdentifier,
  validateAdminPasswordReset,
  validateUserRegistration,
  normalizeUgandaPhone
} = require('../middleware/validation');

const router = express.Router();
const ROLES = ['STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'FINANCE_ADMIN', 'ADMIN'];
const RESET_MAX_ATTEMPTS = 5;

function otpExpiryIso() {
  return new Date(Date.now() + env.OTP_TTL_MINUTES * 60 * 1000).toISOString();
}

function otpDeliveryMode() {
  if (sms.isSmsConfigured()) return 'sms';
  return env.EXPOSE_RESET_CODE ? 'dev' : 'unavailable';
}

function genericOtpMessage() {
  return 'If an account exists for that email or phone number, a 6-digit verification code has been sent by SMS. It expires in ' +
    env.OTP_TTL_MINUTES + ' minutes.';
}

function cooldownRemainingMs(entry) {
  if (!entry || !env.OTP_RESEND_COOLDOWN_SECONDS) return 0;
  const created = new Date(entry.created_at || 0).getTime();
  if (!Number.isFinite(created) || created <= 0) return 0;
  return Math.max(0, env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - (Date.now() - created));
}

async function findUserByIdentifier(identifier, schoolCode) {
  if (identifier.email) return findUserByEmail(identifier.email, schoolCode || null);
  if (identifier.phone) return findUserByPhone(identifier.phone, schoolCode || null);
  return null;
}

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/* ------------------------------------------------------------------ */
/* POST /api/auth/login                                                */
/* ------------------------------------------------------------------ */
router.post('/login', loginLimiter, validateLogin, async function (req, res, next) {
  try {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const schoolCode = String(body.schoolCode || '').trim().toUpperCase();
    const role = body.role ? String(body.role).toUpperCase() : null;

    if (role && ROLES.indexOf(role) === -1) {
      return res.status(400).json({ message: 'Invalid role selected.' });
    }

    const user = await findUserByEmail(email, schoolCode || null);
    const validPassword = verifyPassword(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);

    if (!user || !validPassword) {
      return res.status(401).json({ message: 'Invalid email, password, school code or role.' });
    }
    if (role && String(user.role).toUpperCase() !== role) {
      return res.status(401).json({ message: 'Invalid email, password, school code or role.' });
    }
    if (user.approved === false) {
      return res.status(403).json({ message: 'Your account is pending approval by a school administrator.' });
    }

    const token = signToken(user);
    const subscription = await getSubscriptionGateState(user);
    return res.json({
      message: 'Welcome back, ' + String(user.username || '').split(' ')[0] + '.',
      mode: getSupabaseState().reachable ? 'live' : 'in-memory',
      token: token,
      expiresInSeconds: env.TOKEN_TTL_SECONDS,
      user: publicUser(user),
      subscription: subscription
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/auth/me                                                    */
/* ------------------------------------------------------------------ */
router.get('/me', requireAuth, async function (req, res, next) {
  try {
    const subscription = await getSubscriptionGateState(req.user);
    return res.json({ user: publicUser(req.user), subscription: subscription });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/auth/logout (stateless signed tokens)                     */
/* ------------------------------------------------------------------ */
router.post('/logout', optionalAuth, function (req, res) {
  return res.json({ message: 'Logged out successfully.' });
});

/* ------------------------------------------------------------------ */
/* POST /api/auth/forgot-password (email or phone -> SMS OTP)          */
/* ------------------------------------------------------------------ */
router.post('/forgot-password', otpLimiter, validateForgotPassword, async function (req, res, next) {
  try {
    const body = req.body || {};
    const identifier = parseAuthIdentifier(body);
    const requestedSchool = String(body.schoolCode || '').trim().toUpperCase();
    const generic = genericOtpMessage();
    const delivery = otpDeliveryMode();

    if (identifier.error) return res.status(400).json({ message: identifier.error });

    const user = await findUserByIdentifier(identifier, requestedSchool || null);
    if (!user) {
      return res.json({ message: generic, delivery: delivery });
    }

    const existing = await getPasswordReset(user.email, user.school_code || null);
    const waitMs = env.EXPOSE_RESET_CODE ? 0 : cooldownRemainingMs(existing);
    if (waitMs > 0) {
      return res.json({
        message: 'A reset code was sent recently. Please wait a moment before requesting another.',
        delivery: delivery,
        retryAfterSeconds: Math.ceil(waitMs / 1000)
      });
    }

    const code = generateOtp();
    const expiresAt = otpExpiryIso();
    await savePasswordReset(user.email, user.school_code || null, hashResetCode(code), expiresAt);

    if (user.phone_number && sms.isSmsConfigured()) {
      await sms.sendOtp(user.phone_number, 'password_reset', code);
    }

    const payload = { message: generic, delivery: delivery, expiresAt: expiresAt };
    if (env.EXPOSE_RESET_CODE) {
      payload.resetCode = code;
      payload.message = 'Development mode: use the reset code below within ' + env.OTP_TTL_MINUTES + ' minutes.';
    }
    return res.json(payload);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/auth/reset-password (email or phone + SMS code)           */
/* ------------------------------------------------------------------ */
router.post('/reset-password', otpLimiter, validateResetPassword, async function (req, res, next) {
  try {
    const body = req.body || {};
    const identifier = parseAuthIdentifier(body);
    const requestedSchool = String(body.schoolCode || '').trim().toUpperCase();
    const code = String(body.code || '').trim();
    const newPassword = String(body.newPassword || '');
    if (identifier.error) return res.status(400).json({ message: identifier.error });

    const user = await findUserByIdentifier(identifier, requestedSchool || null);
    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired reset code. Request a new code and try again.' });
    }

    const entry = await getPasswordReset(user.email, user.school_code || null);
    if (!entry || new Date(entry.expires_at).getTime() <= Date.now()) {
      if (entry) await deletePasswordReset(user.email, user.school_code || null);
      return res.status(400).json({ message: 'Invalid or expired reset code. Request a new code and try again.' });
    }

    const matches = safeEqualHex(hashResetCode(code), entry.code_hash);
    if (!matches) {
      const updated = await incrementPasswordResetAttempts(user.email, user.school_code || null);
      if (updated && Number(updated.attempts || 0) >= RESET_MAX_ATTEMPTS) {
        await deletePasswordReset(user.email, user.school_code || null);
      }
      return res.status(400).json({ message: 'Invalid or expired reset code. Request a new code and try again.' });
    }

    await updateUserPassword(user.id, newPassword);
    await deletePasswordReset(user.email, user.school_code || null);

    return res.json({ message: 'Password reset successfully. You can now sign in with your new password.' });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Phone verification (any signed-in portal user)                      */
/* ------------------------------------------------------------------ */

/* POST /api/auth/phone/send-code */
router.post('/phone/send-code', requireAuth, otpLimiter, validatePhoneCodeRequest, async function (req, res, next) {
  try {
    const phone = normalizeUgandaPhone(req.body.phoneNumber);
    const configured = sms.isSmsConfigured();
    if (!configured && !env.EXPOSE_RESET_CODE) {
      return res.status(503).json({ message: 'SMS verification is not configured on this platform yet.' });
    }

    const existing = await getPhoneVerification(req.user.id);
    const waitMs = env.EXPOSE_RESET_CODE ? 0 : cooldownRemainingMs(existing);
    if (waitMs > 0) {
      return res.json({
        message: 'A verification code was sent recently. Please wait a moment before requesting another.',
        delivery: otpDeliveryMode(),
        phone: sms.maskPhone(phone),
        retryAfterSeconds: Math.ceil(waitMs / 1000),
        expiresAt: existing.expires_at
      });
    }

    const code = generateOtp();
    const expiresAt = otpExpiryIso();
    await savePhoneVerification(req.user.id, phone, hashResetCode(code), expiresAt);

    const payload = {
      message: 'Verification code sent by SMS to ' + sms.maskPhone(phone) + '.',
      delivery: env.EXPOSE_RESET_CODE ? 'dev' : 'sms',
      phone: sms.maskPhone(phone),
      expiresAt: expiresAt
    };

    if (configured) {
      const sent = await sms.sendOtp(phone, 'phone_verification', code);
      if (!sent.ok) {
        await deletePhoneVerification(req.user.id);
        return res.status(502).json({ message: sent.error || 'Could not send the SMS right now. Please try again shortly.' });
      }
      if (sent.status === 'sandbox') payload.delivery = 'sandbox';
    }
    if (env.EXPOSE_RESET_CODE) payload.code = code;

    return res.json(payload);
  } catch (err) {
    return next(err);
  }
});

/* POST /api/auth/phone/verify */
router.post('/phone/verify', requireAuth, otpLimiter, validatePhoneVerify, async function (req, res, next) {
  try {
    const code = String((req.body && req.body.code) || '').trim();
    const entry = await getPhoneVerification(req.user.id);
    if (!entry || new Date(entry.expires_at).getTime() <= Date.now()) {
      if (entry) await deletePhoneVerification(req.user.id);
      return res.status(400).json({ message: 'Invalid or expired verification code. Request a new code and try again.' });
    }

    const matches = safeEqualHex(hashResetCode(code), entry.code_hash);
    if (!matches) {
      const updated = await incrementPhoneVerificationAttempts(req.user.id);
      if (updated && Number(updated.attempts || 0) >= RESET_MAX_ATTEMPTS) {
        await deletePhoneVerification(req.user.id);
      }
      return res.status(400).json({ message: 'Invalid or expired verification code. Request a new code and try again.' });
    }

    const updated = await updateUser(req.user.id, { phone_number: entry.phone_number, phone_verified: true });
    await deletePhoneVerification(req.user.id);
    return res.json({
      message: 'Phone number verified successfully.',
      user: publicUser(updated || Object.assign({}, req.user, { phone_number: entry.phone_number, phone_verified: true }))
    });
  } catch (err) {
    return next(err);
  }
});

/* GET /api/auth/phone/status */
router.get('/phone/status', requireAuth, function (req, res) {
  return res.json({
    phone_number: req.user.phone_number || null,
    phone_verified: req.user.phone_verified === true
  });
});

/* ------------------------------------------------------------------ */
/* SMS provider status + test send (super admin only)                  */
/* ------------------------------------------------------------------ */

/* GET /api/auth/sms/status */
router.get('/sms/status', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const payload = {
      configured: sms.isSmsConfigured(),
      mode: sms.getMode(),
      senderId: env.YOOLA_SENDER_ID,
      baseUrl: env.YOOLA_BASE_URL
    };
    if (sms.isSmsConfigured()) {
      const balance = await sms.getBalance();
      payload.balance = balance.ok
        ? { credits: balance.credits, balanceUgx: balance.balanceUgx, ratePerSms: balance.ratePerSms, account: balance.account }
        : { error: balance.error || 'Balance check failed.' };
    }
    return res.json(payload);
  } catch (err) {
    return next(err);
  }
});

/* POST /api/auth/sms/test */
router.post('/sms/test', requireAuth, requireRole('ADMIN'), otpLimiter, async function (req, res, next) {
  try {
    if (!sms.isSmsConfigured()) {
      return res.status(503).json({ message: 'SMS provider is not configured. Add YOOLA_API_KEY to .env.' });
    }
    const phone = normalizeUgandaPhone((req.body || {}).phoneNumber);
    if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number, e.g. 0700123456.' });
    const result = await sms.sendSms(phone, env.APP_NAME + ': This is a test message confirming your SMS integration works.');
    if (!result.ok) return res.status(502).json({ message: result.error || 'Test SMS failed.' });
    return res.json({
      message: 'Test SMS sent to ' + sms.maskPhone(phone) + '.',
      messageId: result.messageId || null,
      status: result.status,
      balance: result.balance
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/auth/users/:id/reset-password (ADMIN / SCHOOL_ADMIN)      */
/* ------------------------------------------------------------------ */
router.post('/users/:id/reset-password', requireAuth, requireRole('ADMIN', 'SCHOOL_ADMIN'),
  validateAdminPasswordReset, async function (req, res, next) {
    try {
      const target = await getUserById(req.params.id);
      if (!target) return res.status(404).json({ message: 'User not found.' });

      const caller = req.user;
      const callerRole = String(caller.role || '').toUpperCase();
      const targetRole = String(target.role || '').toUpperCase();

      if (callerRole === 'SCHOOL_ADMIN') {
        if (!caller.school_code || !target.school_code || String(caller.school_code) !== String(target.school_code)) {
          return res.status(403).json({ message: 'You can only reset passwords for users in your school.' });
        }
        if (targetRole === 'ADMIN' || targetRole === 'SCHOOL_ADMIN') {
          return res.status(403).json({ message: 'School administrators cannot reset super admin or school admin passwords.' });
        }
      } else if (callerRole !== 'ADMIN') {
        return res.status(403).json({ message: 'Only administrators can reset passwords.' });
      }

      await updateUserPassword(target.id, String(req.body.newPassword));
      return res.json({ message: 'Password reset successfully for ' + target.username + '.', userId: target.id });
    } catch (err) {
      return next(err);
    }
  });

/* ------------------------------------------------------------------ */
/* GET /api/auth/schools (public, approved schools only)               */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* PUT /api/auth/profile (any signed-in user: own profile only)        */
/* Users can update profile picture, phone number, email and name.     */
/* Role, approval status, school and passwords cannot be changed here. */
/* ------------------------------------------------------------------ */
function validateAvatarValue(value) {
  if (value === null || value === undefined || String(value).trim() === '') return { value: null, error: null };
  const raw = String(value);
  if (raw.length > 400000) return { value: null, error: 'Profile picture is too large. Choose an image under 300 KB.' };
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(raw)) {
    return { value: raw.replace(/\s+/g, ''), error: null };
  }
  if (/^https:\/\/[^\s"'<>]+$/i.test(raw) && raw.length <= 1000) {
    return { value: raw, error: null };
  }
  return { value: null, error: 'Profile picture must be a PNG, JPG, WEBP or GIF image or a secure https image link.' };
}

function samePhoneNumber(a, b) {
  const left = String(a || '').replace(/\D/g, '');
  const right = String(b || '').replace(/\D/g, '');
  return left === right;
}

router.put('/profile', requireAuth, async function (req, res, next) {
  try {
    const body = req.body || {};
    const protectedFields = ['role', 'approved', 'password', 'newPassword', 'password_hash', 'passwordHash',
      'school_code', 'school_name', 'id', 'parent_id', 'created_at'];
    for (let i = 0; i < protectedFields.length; i += 1) {
      if (Object.prototype.hasOwnProperty.call(body, protectedFields[i])) {
        return res.status(403).json({ message: 'You cannot change ' + protectedFields[i] + ' from profile settings.' });
      }
    }

    const patch = {};
    if (body.username !== undefined) {
      const username = String(body.username || '').trim();
      if (username.length < 2 || username.length > 100) {
        return res.status(400).json({ message: 'Full name must be between 2 and 100 characters.' });
      }
      patch.username = username;
    }
    if (body.email !== undefined) {
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return res.status(400).json({ message: 'Enter a valid email address.' });
      }
      const duplicate = await findUserByEmail(email);
      if (duplicate && String(duplicate.id) !== String(req.user.id)) {
        return res.status(400).json({ message: 'An account with that email already exists.' });
      }
      if (email !== String(req.user.email || '').toLowerCase()) patch.email = email;
    }
    const rawPhone = body.phone_number !== undefined ? body.phone_number : body.phoneNumber;
    if (rawPhone !== undefined) {
      let phone = null;
      if (rawPhone !== null && String(rawPhone).trim() !== '') {
        phone = normalizeUgandaPhone(rawPhone);
        if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number, e.g. 0700123456.' });
      }
      if (!samePhoneNumber(phone, req.user.phone_number)) {
        patch.phone_number = phone;
        patch.phone_verified = false;
      }
    }
    if (body.avatar_url !== undefined) {
      const avatar = validateAvatarValue(body.avatar_url);
      if (avatar.error) return res.status(400).json({ message: avatar.error });
      patch.avatar_url = avatar.value;
    }

    const updated = Object.keys(patch).length ? await updateUser(req.user.id, patch) : req.user;
    return res.json({
      message: Object.keys(patch).length ? 'Profile updated successfully.' : 'No profile changes were submitted.',
      user: publicUser(updated || Object.assign({}, req.user, patch))
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/schools', async function (req, res, next) {
  try {
    const schools = await listSchools();
    return res.json(schools.filter(function (s) { return s.approved === true; }).map(function (s) {
      return { name: s.name, code: s.code };
    }));
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/auth/register (public self-registration, needs approval)  */
/* ------------------------------------------------------------------ */
router.post('/register', validateUserRegistration, async function (req, res, next) {
  try {
    const body = req.body || {};
    const schoolCode = String(body.schoolCode || '').trim().toUpperCase();
    const role = String(body.role || '').toUpperCase();
    if (['STUDENT', 'PARENT', 'TEACHER'].indexOf(role) === -1) {
      return res.status(403).json({ message: 'Only student, parent and teacher self-registration is allowed here.' });
    }
    if (typeof body.password !== 'string' || body.password.length < 8) {
      return res.status(400).json({ message: 'Choose a password of at least 8 characters.' });
    }
    const school = await getSchoolByCode(schoolCode);
    if (!school) return res.status(400).json({ message: 'Unknown school code.' });
    if (school.approved !== true) return res.status(403).json({ message: 'This school is pending approval.' });

    const email = String(body.email || '').trim().toLowerCase();
    const existing = await findUserByEmail(email);
    if (existing) return res.status(400).json({ message: 'An account with that email already exists.' });

    let phone = null;
    if (body.phoneNumber !== undefined && body.phoneNumber !== null && String(body.phoneNumber).trim() !== '') {
      phone = normalizeUgandaPhone(body.phoneNumber);
      if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number.' });
    }

    /* Parents register together with the student they want to link. The
     * student must already be registered at the same school with the same
     * phone number and email. The link is created only after the school
     * administrator approves the registration. */
    let linkedStudent = null;
    if (role === 'PARENT') {
      if (!phone) {
        return res.status(400).json({ message: 'Enter your own phone number so the school can send your approval status by SMS.' });
      }
      const rawStudentPhone = body.studentPhone !== undefined ? body.studentPhone
        : (body.studentPhoneNumber !== undefined ? body.studentPhoneNumber : body.student_phone);
      const rawStudentEmail = body.studentEmail !== undefined ? body.studentEmail : body.student_email;
      const studentPhone = normalizeUgandaPhone(rawStudentPhone);
      const studentEmail = String(rawStudentEmail || '').trim().toLowerCase();
      if (!studentPhone) {
        return res.status(400).json({ message: 'Enter the student\'s registered phone number, e.g. 0700123456.' });
      }
      if (!studentEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(studentEmail)) {
        return res.status(400).json({ message: 'Enter the student\'s registered email address.' });
      }
      const byPhone = await findUserByPhone(studentPhone, school.code);
      const byEmail = await findUserByEmail(studentEmail, school.code);
      if (!byPhone || !byEmail || !sameValue(byPhone.id, byEmail.id)) {
        return res.status(400).json({
          message: 'No student at this school matches both that phone number and email address. Ask the school administrator to confirm the student\'s registration details first.'
        });
      }
      if (String(byPhone.role || '').toUpperCase() !== 'STUDENT') {
        return res.status(400).json({ message: 'The phone number and email you entered do not belong to a student account.' });
      }
      linkedStudent = byPhone;
    }

    const user = await createUser({
      username: String(body.username || '').trim(),
      email: email,
      role: role,
      password: String(body.password),
      phone_number: phone,
      school_name: school.name,
      school_code: school.code,
      class_name: role === 'STUDENT' && body.className ? String(body.className).trim() : null,
      parent_id: null,
      approved: false
    });
    await createWallet(user.id, 0, 0);

    let linkRequest = null;
    if (role === 'PARENT' && linkedStudent) {
      linkRequest = await createParentLinkRequest({
        parentId: user.id,
        studentId: linkedStudent.id,
        schoolCode: school.code
      });
      try {
        await createAdminAuditLog({
          actorId: null,
          action: 'PARENT_REGISTRATION_REQUEST',
          targetUserId: user.id,
          details: { linkRequestId: linkRequest.id, studentId: linkedStudent.id, schoolCode: school.code }
        });
      } catch (auditErr) { /* audit is best-effort; registration still succeeds */ }
    }

    return res.status(201).json({
      message: role === 'PARENT'
        ? 'Account created. Your registration and student link are waiting for school administrator approval, normally within 24 hours. Check your SMS for the approval status.'
        : 'Account created. A school administrator must approve it before you can sign in, normally within 24 hours. Check your SMS for the approval status.',
      requiresApproval: true,
      approvalWindowHours: 24,
      smsStatusCheck: true,
      linkRequest: linkRequest ? {
        id: linkRequest.id,
        status: linkRequest.status,
        student_id: linkedStudent.id,
        student_name: linkedStudent.username
      } : null,
      user: publicUser(user)
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
