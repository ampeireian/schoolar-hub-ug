'use strict';

const express = require('express');
const {
  sameValue,
  round2,
  toNumber,
  getSchoolByCode,
  listUsers,
  listSubjects,
  listQuizzes,
  getQuizById,
  listAllAttempts,
  getWalletByUserId
} = require('../supabase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function canViewSchoolReport(caller, schoolCode) {
  if (!caller) return false;
  const role = String(caller.role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (role === 'SCHOOL_ADMIN' || role === 'TEACHER' || role === 'FINANCE_ADMIN') {
    return Boolean(caller.school_code && schoolCode && sameValue(caller.school_code, schoolCode));
  }
  return false;
}

function deny(res) {
  return res.status(403).json({ message: 'You do not have permission to view school reports.' });
}

async function buildRankings(schoolCode) {
  const school = await getSchoolByCode(schoolCode);
  if (!school) return null;
  const users = await listUsers({ schoolCode: school.code });
  const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
  const attempts = await listAllAttempts();
  const studentIds = students.map(function (s) { return String(s.id); });
  const schoolAttempts = attempts.filter(function (a) { return studentIds.indexOf(String(a.student_id)) !== -1; });

  const rankings = [];
  for (let i = 0; i < students.length; i += 1) {
    const student = students[i];
    const own = schoolAttempts.filter(function (a) { return sameValue(a.student_id, student.id); });
    const graded = own.filter(function (a) { return String(a.status || '').toUpperCase() === 'GRADED'; });
    const avg = graded.length
      ? round2(graded.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / graded.length)
      : 0;
    const wallet = await getWalletByUserId(student.id);
    rankings.push({
      student_id: student.id,
      id: student.id,
      name: student.username,
      username: student.username,
      class_name: student.class_name || null,
      school_code: school.code,
      school_name: school.name,
      attempts: own.length,
      gradedAttempts: graded.length,
      avgScore: avg,
      avg_score: avg,
      bestScore: graded.length ? Math.max.apply(null, graded.map(function (a) { return toNumber(a.score_percentage); })) : 0,
      totalStaked: round2(own.reduce(function (sum, a) { return sum + toNumber(a.stake_amount); }, 0)),
      totalPayout: round2(graded.reduce(function (sum, a) { return sum + toNumber(a.payout); }, 0)),
      play_balance: round2(wallet && wallet.play_balance),
      savings_balance: round2(wallet && wallet.savings_balance),
      rank: 0
    });
  }

  rankings.sort(function (a, b) {
    if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
    if (b.totalPayout !== a.totalPayout) return b.totalPayout - a.totalPayout;
    if (b.attempts !== a.attempts) return b.attempts - a.attempts;
    return String(a.name).localeCompare(String(b.name));
  });
  rankings.forEach(function (r, index) { r.rank = index + 1; });
  return { school: school, rankings: rankings, attempts: schoolAttempts };
}

/* ------------------------------------------------------------------ */
/* GET /api/reports/student/rankings/:schoolCode (ADMIN / school staff)*/
/* ------------------------------------------------------------------ */
router.get('/student/rankings/:schoolCode', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    if (!canViewSchoolReport(req.user, code)) return deny(res);
    const report = await buildRankings(code);
    if (!report) return res.status(404).json({ message: 'School not found.' });
    return res.json(report.rankings);
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* GET /api/reports/:schoolCode (ADMIN / school staff)                 */
/* ------------------------------------------------------------------ */
router.get('/:schoolCode', requireAuth, async function (req, res, next) {
  try {
    const code = String(req.params.schoolCode || '').trim().toUpperCase();
    if (!canViewSchoolReport(req.user, code)) return deny(res);
    const report = await buildRankings(code);
    if (!report) return res.status(404).json({ message: 'School not found.' });
    const school = report.school;
    const users = await listUsers({ schoolCode: school.code });
    const subjects = await listSubjects(school.code);
    const quizzes = await listQuizzes(school.code);
    const students = users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });

    const graded = report.attempts.filter(function (a) { return String(a.status || '').toUpperCase() === 'GRADED'; });
    const totalStaked = round2(report.attempts.reduce(function (sum, a) { return sum + toNumber(a.stake_amount); }, 0));
    const totalPayouts = round2(graded.reduce(function (sum, a) { return sum + toNumber(a.payout); }, 0));
    const totalDevFees = round2(graded.reduce(function (sum, a) { return sum + toNumber(a.dev_fee); }, 0));
    const avgScore = graded.length
      ? round2(graded.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / graded.length)
      : 0;

    let totalSavings = 0;
    for (let i = 0; i < users.length; i += 1) {
      const w = await getWalletByUserId(users[i].id);
      if (w) totalSavings = round2(totalSavings + toNumber(w.savings_balance));
    }

    const subjectPerformance = [];
    for (let i = 0; i < subjects.length; i += 1) {
      const subject = subjects[i];
      const subjectQuizIds = quizzes
        .filter(function (q) { return sameValue(q.subject_id, subject.id); })
        .map(function (q) { return String(q.id); });
      const subjectAttempts = graded.filter(function (a) { return subjectQuizIds.indexOf(String(a.quiz_id)) !== -1; });
      subjectPerformance.push({
        subject_id: subject.id,
        subject_name: subject.name,
        quizzes: subjectQuizIds.length,
        attempts: subjectAttempts.length,
        avgScore: subjectAttempts.length
          ? round2(subjectAttempts.reduce(function (sum, a) { return sum + toNumber(a.score_percentage); }, 0) / subjectAttempts.length)
          : 0
      });
    }

    const recentAttempts = [];
    for (let i = 0; i < Math.min(10, report.attempts.length); i += 1) {
      const a = report.attempts[i];
      const quiz = await getQuizById(a.quiz_id);
      const student = users.find(function (u) { return sameValue(u.id, a.student_id); });
      recentAttempts.push(Object.assign({}, a, {
        quiz_title: (quiz && quiz.title) || ('Quiz #' + a.quiz_id),
        student_name: (student && student.username) || ('Student #' + a.student_id)
      }));
    }

    const countRole = function (role) {
      return users.filter(function (u) { return String(u.role || '').toUpperCase() === role; }).length;
    };

    return res.json({
      school: {
        id: school.id, name: school.name, code: school.code,
        approved: school.approved === true, owner_user_id: school.owner_user_id
      },
      totals: {
        students: students.length,
        teachers: countRole('TEACHER'),
        parents: countRole('PARENT'),
        schoolAdmins: countRole('SCHOOL_ADMIN'),
        financeAdmins: countRole('FINANCE_ADMIN'),
        quizzes: quizzes.length,
        subjects: subjects.length,
        attempts: report.attempts.length,
        gradedAttempts: graded.length,
        totalStaked: totalStaked,
        totalPayouts: totalPayouts,
        totalDevFees: totalDevFees,
        totalSavings: totalSavings,
        avgScore: avgScore
      },
      topStudents: report.rankings.slice(0, 5),
      rankings: report.rankings,
      subjectPerformance: subjectPerformance,
      recentAttempts: recentAttempts
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
