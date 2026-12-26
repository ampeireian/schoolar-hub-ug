'use strict';

const express = require('express');
const {
  publicUser,
  sameValue,
  listSchools,
  getSchoolByCode,
  createSchool,
  updateSchool,
  deleteSchool,
  listUsers,
  findUserByEmail,
  getUserById,
  createUser,
  deleteUser,
  createWallet,
  updateUser
} = require('../supabase');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validateSchoolRegistration, normalizeUgandaPhone } = require('../middleware/validation');

const router = express.Router();

async function nextSchoolCode() {
  const schools = await listSchools();
  let max = 0;
  const taken = {};
  schools.forEach(function (s) {
    const code = String(s.code || '').toUpperCase();
    taken[code] = true;
    const m = code.match(/^SCH-(\d+)$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  let next = max + 1;
  let candidate = 'SCH-' + String(next).padStart(3, '0');
  while (taken[candidate]) {
    next += 1;
    candidate = 'SCH-' + String(next).padStart(3, '0');
  }
  return candidate;
}

/* ------------------------------------------------------------------ */
/* GET /api/schools (ADMIN only)                                       */
/* ------------------------------------------------------------------ */
router.get('/', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const schools = await listSchools();
    const users = await listUsers();
    const enriched = [];
    for (let i = 0; i < schools.length; i += 1) {
      const s = schools[i];
      const owner = await getUserById(s.owner_user_id);
      const members = users.filter(function (u) { return String(u.school_code) === String(s.code); });
      enriched.push(Object.assign({}, s, {
        owner_name: (owner && owner.username) || null,
        owner_email: (owner && owner.email) || null,
        member_count: members.length,
        student_count: members.filter(function (u) { return u.role === 'STUDENT'; }).length
      }));
    }
    return res.json(enriched);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/schools/register (public; owner chooses own password)     */
/* ------------------------------------------------------------------ */
router.post('/register', validateSchoolRegistration, async function (req, res, next) {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const ownerName = String(body.ownerName || '').trim();
    const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();

    const schools = await listSchools();
    const duplicateName = schools.some(function (s) {
      return String(s.name || '').trim().toLowerCase() === name.toLowerCase();
    });
    if (duplicateName) {
      return res.status(400).json({ message: 'A school with that name is already registered.' });
    }

    const existingOwner = await findUserByEmail(ownerEmail);
    if (existingOwner) {
      return res.status(400).json({ message: 'An account with that owner email already exists.' });
    }

    let phone = null;
    if (body.phoneNumber !== undefined && body.phoneNumber !== null && String(body.phoneNumber).trim() !== '') {
      phone = normalizeUgandaPhone(body.phoneNumber);
      if (!phone) return res.status(400).json({ message: 'Enter a valid Ugandan phone number.' });
    }

    const code = await nextSchoolCode();
    const createdAt = new Date().toISOString();
    /* users.school_code is a foreign key to schools.code, so the school row
     * must exist before the owner account is inserted. Create the school
     * first, attach the owner afterwards, and roll back this school's rows
     * if any later step fails. */
    const school = await createSchool({
      name: name,
      code: code,
      owner_user_id: null,
      approved: false,
      created_at: createdAt
    });
    const schoolCode = school && school.code;
    if (!schoolCode) {
      const err = new Error('School could not be created.');
      err.status = 500;
      throw err;
    }

    let owner = null;
    try {
      owner = await createUser({
        username: ownerName,
        email: ownerEmail,
        role: 'SCHOOL_ADMIN',
        password: String(body.ownerPassword),
        phone_number: phone,
        school_name: name,
        school_code: schoolCode,
        class_name: null,
        parent_id: null,
        approved: false,
        created_at: createdAt
      });
      await createWallet(owner.id, 0, 0);
      const updatedSchool = await updateSchool(schoolCode, { owner_user_id: owner.id });
      if (!updatedSchool) {
        const err = new Error('School owner could not be attached.');
        err.status = 500;
        throw err;
      }

      return res.status(201).json({
        message: 'School registered. A super administrator must approve it before the owner can sign in.',
        name: name,
        code: schoolCode,
        ownerEmail: ownerEmail,
        school: updatedSchool,
        owner: publicUser(owner)
      });
    } catch (err) {
      if (owner) {
        try {
          await deleteUser(owner.id);
        } catch (cleanupErr) {
          console.error('[schools/register] Failed to remove owner after registration error:', (cleanupErr && cleanupErr.message) || cleanupErr);
        }
      }
      try {
        await deleteSchool(schoolCode);
      } catch (cleanupErr) {
        console.error('[schools/register] Failed to remove school after registration error:', (cleanupErr && cleanupErr.message) || cleanupErr);
      }
      return next(err);
    }
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* POST /api/schools/:schoolCode/approve (ADMIN only)                  */
/* ------------------------------------------------------------------ */
router.post('/:schoolCode/approve', requireAuth, requireRole('ADMIN'), async function (req, res, next) {
  try {
    const body = req.body || {};
    const approved = body.approved === undefined ? true : Boolean(body.approved);
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    const school = await getSchoolByCode(code);
    if (!school) return res.status(404).json({ message: 'School not found.' });

    const updated = await updateSchool(code, { approved: approved });
    if (school.owner_user_id !== null && school.owner_user_id !== undefined) {
      const owner = await getUserById(school.owner_user_id);
      if (owner) await updateUser(owner.id, { approved: approved });
    }

    return res.json({
      message: approved ? 'School approved. The owner can now sign in.' : 'School approval revoked.',
      school: updated || Object.assign({}, school, { approved: approved })
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/schools/:schoolCode (authenticated members / ADMIN)        */
/* ------------------------------------------------------------------ */
router.get('/:schoolCode', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    const role = String(req.user.role || '').toUpperCase();
    if (role !== 'ADMIN' && !sameValue(req.user.school_code, code)) {
      return res.status(403).json({ message: 'You can only view your own school.' });
    }
    const school = await getSchoolByCode(code);
    if (!school) return res.status(404).json({ message: 'School not found.' });
    const owner = await getUserById(school.owner_user_id);
    return res.json(Object.assign({}, school, {
      owner_name: (owner && owner.username) || null,
      owner_email: (owner && owner.email) || null,
      owner: owner ? publicUser(owner) : null
    }));
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
