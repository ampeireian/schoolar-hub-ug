'use strict';

/**
 * Schoolar Hub UG — end-to-end smoke test.
 *
 * Requires a freshly started server (blank in-memory store plus the private
 * bootstrap super administrator from `.env`). The test reads that bootstrap
 * login from the environment and never prints credentials. Start the server,
 * then run:
 *
 *   npm run smoke
 *   SMOKE_BASE=http://127.0.0.1:3000 npm run smoke
 *
 * Set EXPOSE_RESET_CODE=true in `.env` for the local forgot-password reset
 * check, and YOOLA_SIMULATE=true on both the server and this test so no real
 * SMS is sent or charged. When it is false, the test verifies reset codes are
 * not returned.
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { determinePayoutTier } = require('./quizEngine');

const BASE = String(process.env.SMOKE_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const NARDO_MOCK_PORT = parseInt(process.env.SMOKE_NARDO_MOCK_PORT || '43111', 10);
const NARDO_MOCK_ORIGIN = 'http://127.0.0.1:' + NARDO_MOCK_PORT;
const NARDO_WEBHOOK_SECRET = String(process.env.NARDOPAY_WEBHOOK_SECRET || '').trim();
const NARDO_SUB_WEBHOOK_SECRET = String(
  process.env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET || process.env.NARDOPAY_WEBHOOK_SECRET || ''
).trim();
let nardoMockServer = null;
const nardoMockRequests = [];

function startNardoMock() {
  return new Promise(function (resolve) {
    nardoMockServer = http.createServer(function (httpReq, httpRes) {
      let raw = '';
      httpReq.on('data', function (chunk) { raw += chunk; });
      httpReq.on('end', function () {
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = null; }
        nardoMockRequests.push({ method: httpReq.method, url: httpReq.url, headers: httpReq.headers, body: parsed });
        if (httpReq.method === 'POST' && httpReq.url === '/create') {
          const meta = (parsed && parsed.metadata) || {};
          const ref = String(meta.deposit_reference || meta.subscription_reference || 'MOCK-REF');
          httpRes.writeHead(200, { 'Content-Type': 'application/json' });
          httpRes.end(JSON.stringify({
            success: true,
            data: {
              id: 'lnk_' + ref,
              link_id: 'lnk_' + ref,
              link_code: 'code_' + ref,
              reference: 'nardo_' + ref,
              url: NARDO_MOCK_ORIGIN + '/checkout/' + encodeURIComponent(ref)
            }
          }));
          return;
        }
        httpRes.writeHead(404, { 'Content-Type': 'application/json' });
        httpRes.end(JSON.stringify({ success: false, message: 'Not found' }));
      });
    });
    nardoMockServer.on('error', function (err) {
      console.log('Nardo mock server error: ' + err.message);
      resolve(false);
    });
    nardoMockServer.listen(NARDO_MOCK_PORT, '127.0.0.1', function () { resolve(true); });
  });
}

function stopNardoMock() {
  return new Promise(function (resolve) {
    if (!nardoMockServer) return resolve();
    nardoMockServer.close(function () { resolve(); });
  });
}

function nardoSign(raw, secret) {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

async function sendNardoWebhook(webhookPath, payload, secret, signatureOverride) {
  const raw = JSON.stringify(payload);
  const signature = signatureOverride || nardoSign(raw, secret);
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-NardoPay-Signature': signature,
    'X-NardoPay-Event': String(payload && payload.event || '')
  };
  try {
    const res = await fetch(BASE + webhookPath, { method: 'POST', headers: headers, body: raw });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    return { status: res.status, data: data, text: text };
  } catch (err) {
    return { status: 0, data: null, text: '', error: err.message };
  }
}
const BOOTSTRAP_EMAIL = String(process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
const BOOTSTRAP_PASSWORD = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');
const EXPOSE_RESET_CODE = /^(1|true|yes|on)$/i.test(String(process.env.EXPOSE_RESET_CODE || '').trim());
const SMS_KEY = String(process.env.YOOLA_API_KEY || '').trim();
const SMS_SANDBOX = /^(1|true|yes|on)$/i.test(String(process.env.YOOLA_SANDBOX || '').trim());
const SMS_SIMULATE = /^(1|true|yes|on)$/i.test(String(process.env.YOOLA_SIMULATE || '').trim());
const SMS_LIVE = Boolean(SMS_KEY) && !SMS_SANDBOX && !SMS_SIMULATE;

let passed = 0;
let failed = 0;

function group(title) {
  console.log('\n' + title);
  console.log('-'.repeat(title.length));
}

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log('  PASS  ' + name + (detail ? '  [' + detail + ']' : ''));
  } else {
    failed += 1;
    console.log('  FAIL  ' + name + (detail ? '  [' + detail + ']' : ''));
  }
}

async function req(method, urlPath, body, token) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const options = { method: method, headers: headers };
  if (body !== undefined && body !== null) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(BASE + urlPath, options);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    return { status: res.status, data: data, text: text, headers: res.headers };
  } catch (err) {
    return { status: 0, data: null, text: '', headers: new Headers(), error: err.message };
  }
}

function ok(res) {
  return res.status >= 200 && res.status < 300;
}

function arr(value) {
  return Array.isArray(value) ? value : [];
}

function byId(list, id) {
  return arr(list).find(function (row) { return String(row.id) === String(id); }) || null;
}

function containsSecret(value, secret) {
  if (!secret) return false;
  return JSON.stringify(value).indexOf(secret) !== -1;
}

function hasPasswordField(value) {
  return /"(?:password_hash|password)"\s*:/.test(JSON.stringify(value));
}

function randomFrom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

async function main() {
  console.log('Schoolar Hub UG smoke test');
  console.log('Base URL: ' + BASE);
  console.log('Started:  ' + new Date().toISOString());
  const mockStarted = await startNardoMock();
  console.log('NardoPay mock: ' + (mockStarted ? NARDO_MOCK_ORIGIN : 'not started'));
  if (!NARDO_WEBHOOK_SECRET) {
    console.error('\nMissing NARDOPAY_WEBHOOK_SECRET in .env (needed to sign test webhook payloads).');
    process.exitCode = 1;
    await stopNardoMock();
    return;
  }

  const tokens = {};
  const U = {};

  if (!BOOTSTRAP_EMAIL || !BOOTSTRAP_PASSWORD) {
    console.error('\nMissing BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD in .env.');
    process.exitCode = 1;
    return;
  }

  const login = function (email, password, role, schoolCode) {
    const body = { email: email, password: password, role: role };
    if (schoolCode) body.schoolCode = schoolCode;
    return req('POST', '/api/auth/login', body);
  };

  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ownerAEmail = 'owner.a.' + suffix + '@example.com';
  const ownerBEmail = 'owner.b.' + suffix + '@example.com';
  const teacherEmail = 'teacher.a.' + suffix + '@example.com';
  const parentEmail = 'parent.a.' + suffix + '@example.com';
  const parentBEmail = 'parent.b.' + suffix + '@example.com';
  const studentEmail = 'student.a.' + suffix + '@example.com';
  const student2Email = 'student.b.' + suffix + '@example.com';
  const selfStudentEmail = 'student.c.' + suffix + '@example.com';

  /* ------------------------------------------------------------------ */
  group('1. Health, static portals, security headers and blank state');
  /* ------------------------------------------------------------------ */

  const health = await req('GET', '/api/health');
  check('GET /api/health returns 200', health.status === 200, 'status ' + health.status);
  check('health.status is "healthy"', health.data && health.data.status === 'healthy');
  check('health mode is in-memory or live', health.data && ['in-memory', 'live'].indexOf(health.data.mode) !== -1, health.data && health.data.mode);
  check('health reports database status', health.data && health.data.checks && health.data.checks.database && ['up', 'fallback', 'not-configured'].indexOf(health.data.checks.database.status) !== -1, health.data && health.data.checks && health.data.checks.database.status);
  check('health reports NardoPay deposit status as configured or not-configured', health.data && health.data.checks && health.data.checks.nardoPay && ['configured', 'not-configured'].indexOf(health.data.checks.nardoPay.status) !== -1, health.data && health.data.checks && health.data.checks.nardoPay && health.data.checks.nardoPay.status);
  check('health reports parent term subscription status and 5,000 UGX amount', health.data && health.data.checks && health.data.checks.subscription && ['configured', 'not-configured'].indexOf(health.data.checks.subscription.status) !== -1 && Number(health.data.checks.subscription.amountUgx) === 5000, health.data && health.data.checks && health.data.checks.subscription && JSON.stringify(health.data.checks.subscription));
  check('health reports SMS status as configured or simulated', health.data && health.data.checks && health.data.checks.sms && ['configured', 'simulated'].indexOf(health.data.checks.sms.status) !== -1, health.data && health.data.checks && health.data.checks.sms && health.data.checks.sms.status);

  const pages = [
    { path: '/index.html', page: 'login' },
    { path: '/student.html', page: 'student' },
    { path: '/parent.html', page: 'parent' },
    { path: '/teacher.html', page: 'teacher' },
    { path: '/school-admin.html', page: 'school-admin' },
    { path: '/finance.html', page: 'finance' },
    { path: '/admin.html', page: 'admin' }
  ];
  const pageTexts = {};
  const pageResponses = {};
  for (const page of pages) {
    const res = await req('GET', page.path);
    pageResponses[page.path] = res;
    pageTexts[page.path] = String(res.text || '');
    check('GET ' + page.path + ' returns HTML', res.status === 200 && pageTexts[page.path].indexOf('<!DOCTYPE html>') !== -1, 'status ' + res.status);
    check(page.path + ' is marked data-page="' + page.page + '"', pageTexts[page.path].indexOf('data-page="' + page.page + '"') !== -1);
    check(page.path + ' has no inline event handlers', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(pageTexts[page.path]));
    check(page.path + ' has no inline script blocks', !/<script(?![^>]*\bsrc=)[^>]*>/i.test(pageTexts[page.path]));
  }

  const indexHeaders = pageResponses['/index.html'].headers;
  const csp = String(indexHeaders.get('content-security-policy') || '');
  check('CSP allows only same-origin script files', /script-src\s+'self'/.test(csp) && /script-src-attr\s+'none'/.test(csp));
  check('CSP blocks framing', /frame-ancestors\s+'none'/.test(csp));
  check('X-Content-Type-Options is nosniff', String(indexHeaders.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  check('X-Powered-By header is not exposed', !indexHeaders.get('x-powered-by'));
  check('Referrer-Policy is same-origin', String(indexHeaders.get('referrer-policy') || '').toLowerCase() === 'same-origin');

  const cssRes = await req('GET', '/style.css');
  const css = String(cssRes.text || '');
  check('GET /style.css returns the design system', cssRes.status === 200 && css.indexOf('--color-accent-primary') !== -1);
  check('CSS contains EduDash portal layout rules', css.indexOf('.portal-shell') !== -1 && css.indexOf('.portal-sidebar') !== -1 && css.indexOf('.stats-grid') !== -1 && css.indexOf('.donut-ring') !== -1);
  check('CSS supports reduced motion', css.indexOf('prefers-reduced-motion') !== -1);
  check('CSS includes mobile sidebar behaviour', css.indexOf('@media (max-width: 1024px)') !== -1 && css.indexOf('translateX(-106%)') !== -1);

  const appRes = await req('GET', '/app.js');
  const appJs = String(appRes.text || '');
  check('GET /app.js returns the SPA bundle', appRes.status === 200 && appJs.indexOf('function checkWebappLock') !== -1);
  check('app.js declares shared helpers', ['function esc', 'function money', 'function openModal', 'function closeModal', 'function setAlert', 'function toast'].every(function (name) { return appJs.indexOf(name) !== -1; }));
  check('app.js clears modalTimer in closeModal', /function closeModal\(\)\s*\{[\s\S]*?clearModalTimer\(\)/.test(appJs));
  check('app.js renders "Attempt graded"', appJs.indexOf("'Attempt graded'") !== -1);
  check('app.js renders "Webapp maintenance"', appJs.indexOf("'Webapp maintenance'") !== -1);
  check('app.js has no demo-login plumbing', appJs.indexOf('/demo-accounts') === -1 && appJs.indexOf('demoCode') === -1 && appJs.indexOf('loadDemoAccounts') === -1);
  check('app.js has no demo payment copy', appJs.indexOf('Demo payment mode') === -1);
  check('app.js wires parent payout modal and student chat', appJs.indexOf('js-payout-action') !== -1 && appJs.indexOf('studentChatThread') !== -1 && appJs.indexOf('withdrawSource') !== -1);
  check('app.js wires class targeting, teacher analytics and class leaderboards', appJs.indexOf('quizClass') !== -1 && appJs.indexOf('js-quiz-results') !== -1 && appJs.indexOf('js-quiz-leaderboard') !== -1 && appJs.indexOf('/analytics') !== -1 && appJs.indexOf('/leaderboard') !== -1 && appJs.indexOf('openQuizAnalyticsModal') !== -1 && appJs.indexOf('openQuizLeaderboard') !== -1);
  check('app.js wires SMS OTP password reset and phone verification', appJs.indexOf('/api/auth/phone/send-code') !== -1 && appJs.indexOf('/api/auth/phone/verify') !== -1 && appJs.indexOf('phoneVerifyTopBtn') !== -1 && appJs.indexOf('Email or phone number') !== -1);
  check('app.js wires finance portal and central withdrawal management', appJs.indexOf('function initFinance') !== -1 && appJs.indexOf("page === 'finance'") !== -1 && appJs.indexOf('finance.html') !== -1 && appJs.indexOf('adminWithdrawalsBody') !== -1 && appJs.indexOf('financeDepositForm') !== -1);
  check('CSS styles the phone verification control', css.indexOf('.phone-verify-top') !== -1);
  check('teacher portal exposes class-targeted publishing controls', pageTexts['/teacher.html'].indexOf('id="quizClass"') !== -1 && pageTexts['/teacher.html'].indexOf('id="quizAllClasses"') !== -1);
  check('CSS styles analytics and leaderboard views', css.indexOf('.analytics-students') !== -1 && css.indexOf('.failure-bullets') !== -1 && css.indexOf('.leader-current') !== -1);

  let staticLeak = false;
  Object.keys(pageTexts).forEach(function (k) {
    if (pageTexts[k].indexOf(BOOTSTRAP_EMAIL) !== -1) staticLeak = true;
    if (BOOTSTRAP_PASSWORD && pageTexts[k].indexOf(BOOTSTRAP_PASSWORD) !== -1) staticLeak = true;
  });
  if (appJs.indexOf(BOOTSTRAP_EMAIL) !== -1) staticLeak = true;
  if (BOOTSTRAP_PASSWORD && appJs.indexOf(BOOTSTRAP_PASSWORD) !== -1) staticLeak = true;
  check('Public HTML/JS do not expose bootstrap credentials', !staticLeak);

  const demoEndpoint = await req('GET', '/api/auth/demo-accounts/SCH-001');
  check('Legacy demo-accounts endpoint is gone (404)', demoEndpoint.status === 404, 'status ' + demoEndpoint.status);

  const publicSchools = await req('GET', '/api/auth/schools');
  check('Blank platform starts with no approved schools', ok(publicSchools) && arr(publicSchools.data).length === 0, 'count ' + arr(publicSchools.data).length);

  const anonMe = await req('GET', '/api/auth/me');
  check('Anonymous /api/auth/me is rejected (401)', anonMe.status === 401, 'status ' + anonMe.status);

  const anonLogin = await login('nobody.' + suffix + '@example.com', 'wrong-password', 'STUDENT');
  check('Unknown account login is rejected (401)', anonLogin.status === 401, 'status ' + anonLogin.status);

  const adminLogin = await login(BOOTSTRAP_EMAIL, BOOTSTRAP_PASSWORD, 'ADMIN');
  check('Bootstrap super admin can sign in without a school code', ok(adminLogin) && adminLogin.data && adminLogin.data.user, 'status ' + adminLogin.status);
  check('Bootstrap admin has ADMIN role', adminLogin.data && adminLogin.data.user && adminLogin.data.user.role === 'ADMIN');
  check('Login returns a signed two-part token', adminLogin.data && typeof adminLogin.data.token === 'string' && adminLogin.data.token.split('.').length === 2);
  check('Login response never includes a password hash', adminLogin.data && !hasPasswordField(adminLogin.data));
  tokens.ADMIN = adminLogin.data && adminLogin.data.token;
  U.admin = adminLogin.data && adminLogin.data.user;

  const adminMe = await req('GET', '/api/auth/me', null, tokens.ADMIN);
  check('Admin session resolves to the bootstrap account', ok(adminMe) && adminMe.data && adminMe.data.user && adminMe.data.user.email === BOOTSTRAP_EMAIL);

  const tamperedParts = String(tokens.ADMIN || '').split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ sub: U.admin && U.admin.id, role: 'ADMIN', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const tampered = await req('GET', '/api/auth/me', null, forgedPayload + '.' + (tamperedParts[1] || 'bad'));
  check('Unsigned/forged session token is rejected (401)', tampered.status === 401, 'status ' + tampered.status);
  const modifiedBody = Buffer.from(JSON.stringify({ sub: 999, role: 'ADMIN', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const tampered2 = await req('GET', '/api/auth/me', null, modifiedBody + '.' + (tamperedParts[1] || 'bad'));
  check('Tampered signed token payload is rejected (401)', tampered2.status === 401, 'status ' + tampered2.status);
  const garbageToken = await req('GET', '/api/auth/me', null, 'not-a-token');
  check('Garbage token is rejected (401)', garbageToken.status === 401, 'status ' + garbageToken.status);

  const blankSummary = await req('GET', '/api/dashboard/summary', null, tokens.ADMIN);
  check('Blank platform summary contains only the bootstrap admin', ok(blankSummary) && blankSummary.data && blankSummary.data.counts && blankSummary.data.counts.users === 1 && blankSummary.data.counts.schools === 0, blankSummary.data && JSON.stringify(blankSummary.data.counts));
  check('Blank totals are all zero', blankSummary.data && Number(blankSummary.data.totalStaked) === 0 && Number(blankSummary.data.totalSavings) === 0 && Number(blankSummary.data.totalDevFees) === 0 && arr(blankSummary.data.topStudents).length === 0);

  const blankUsers = await req('GET', '/api/users', null, tokens.ADMIN);
  check('GET /api/users starts with one bootstrap account', ok(blankUsers) && arr(blankUsers.data).length === 1);
  check('User list never leaks password fields', ok(blankUsers) && !hasPasswordField(blankUsers.data));
  check('User directory exposes parent_id safely as null', ok(blankUsers) && arr(blankUsers.data)[0] && arr(blankUsers.data)[0].parent_id === null);

  const blankSchools = await req('GET', '/api/schools', null, tokens.ADMIN);
  check('GET /api/schools starts empty', ok(blankSchools) && arr(blankSchools.data).length === 0);

  const feeInfo0 = await req('GET', '/api/admin/lock/fee-info');
  check('Fee config is 5,000 parent term fee and 10% developer fee', ok(feeInfo0) && feeInfo0.data && feeInfo0.data.feeConfig && Number(feeInfo0.data.feeConfig.parentTermFeeUgx) === 5000 && Number(feeInfo0.data.feeConfig.developerFeePercent) === 10);
  check('Platform starts unlocked', ok(feeInfo0) && feeInfo0.data.lockStatus && feeInfo0.data.lockStatus.isLocked === false);

  const anonSummary = await req('GET', '/api/dashboard/summary');
  check('Anonymous summary request is rejected (401)', anonSummary.status === 401, 'status ' + anonSummary.status);

  /* ------------------------------------------------------------------ */
  group('2. School registration, approval and owner sign-in');
  /* ------------------------------------------------------------------ */

  const schoolPayloadA = {
    name: 'Smoke Academy ' + suffix,
    ownerName: 'Owner Alpha',
    ownerEmail: ownerAEmail,
    phoneNumber: '0772000001',
    ownerPassword: 'OwnerA#' + suffix
  };

  const noOwnerPassword = await req('POST', '/api/schools/register', Object.assign({}, schoolPayloadA, { name: 'No Password School ' + suffix, ownerPassword: undefined }));
  check('School registration without ownerPassword is rejected (400)', noOwnerPassword.status === 400, 'status ' + noOwnerPassword.status);
  const shortOwnerPassword = await req('POST', '/api/schools/register', Object.assign({}, schoolPayloadA, { name: 'Short Password School ' + suffix, ownerPassword: 'short' }));
  check('School registration with short ownerPassword is rejected (400)', shortOwnerPassword.status === 400, 'status ' + shortOwnerPassword.status);
  const badOwnerPhone = await req('POST', '/api/schools/register', Object.assign({}, schoolPayloadA, { name: 'Bad Phone School ' + suffix, ownerEmail: 'badphone.' + suffix + '@example.com', phoneNumber: '12345' }));
  check('School registration with invalid phone is rejected (400)', badOwnerPhone.status === 400, 'status ' + badOwnerPhone.status);

  const regA = await req('POST', '/api/schools/register', schoolPayloadA);
  check('School A registers successfully (201)', regA.status === 201, 'status ' + regA.status);
  check('Registration returns a generated SCH-nnn code', regA.data && /^SCH-\d{3,}$/.test(String(regA.data.code || '')), regA.data && regA.data.code);
  check('Registration does not return a temporary school password', regA.data && regA.data.temporaryPassword === undefined);
  check('Registration echoes the owner email', regA.data && regA.data.ownerEmail === ownerAEmail);
  U.codeA = regA.data && regA.data.code;

  const pendingOwnerLogin = await login(ownerAEmail, schoolPayloadA.ownerPassword, 'SCHOOL_ADMIN', U.codeA);
  check('Pending school owner cannot sign in (403)', pendingOwnerLogin.status === 403, 'status ' + pendingOwnerLogin.status);

  const dupName = await req('POST', '/api/schools/register', Object.assign({}, schoolPayloadA, { ownerEmail: 'dupname.' + suffix + '@example.com', ownerPassword: 'AnotherOwner#' + suffix }));
  check('Duplicate school name is rejected (400)', dupName.status === 400, 'status ' + dupName.status);
  const dupOwner = await req('POST', '/api/schools/register', Object.assign({}, schoolPayloadA, { name: 'Duplicate Owner School ' + suffix, ownerPassword: 'AnotherOwner#' + suffix }));
  check('Duplicate owner email is rejected (400)', dupOwner.status === 400, 'status ' + dupOwner.status);

  const pendingSchoolsAdmin = await req('GET', '/api/schools', null, tokens.ADMIN);
  check('Admin sees the school as pending approval', ok(pendingSchoolsAdmin) && arr(pendingSchoolsAdmin.data).length === 1 && arr(pendingSchoolsAdmin.data)[0].approved === false);
  check('Pending school is hidden from the public school list', ok(await req('GET', '/api/auth/schools')) && arr((await req('GET', '/api/auth/schools')).data).length === 0);

  const studentViewSchools = await req('GET', '/api/schools', null, tokens.ADMIN);
  check('Admin school list does not leak owner password fields', ok(studentViewSchools) && !hasPasswordField(studentViewSchools.data));

  const approveA = await req('POST', '/api/schools/' + encodeURIComponent(U.codeA) + '/approve', { approved: true }, tokens.ADMIN);
  check('Super admin approves School A (200)', ok(approveA) && approveA.data && approveA.data.school && approveA.data.school.approved === true, 'status ' + approveA.status);
  check('Approval activates the owner account', approveA.data && approveA.data.school && approveA.data.school.approved === true);

  const publicSchools2 = await req('GET', '/api/auth/schools');
  check('Approved School A appears in the public school list', ok(publicSchools2) && arr(publicSchools2.data).some(function (s) { return s.code === U.codeA; }));

  const ownerALogin = await login(ownerAEmail, schoolPayloadA.ownerPassword, 'SCHOOL_ADMIN', U.codeA);
  check('Approved owner signs in with the chosen password', ok(ownerALogin) && ownerALogin.data && ownerALogin.data.user && ownerALogin.data.user.role === 'SCHOOL_ADMIN', 'status ' + ownerALogin.status);
  check('Owner login resolves to School A', ownerALogin.data && ownerALogin.data.user && ownerALogin.data.user.school_code === U.codeA);
  tokens.OWNER = ownerALogin.data && ownerALogin.data.token;
  U.owner = ownerALogin.data && ownerALogin.data.user;

  const wrongRoleOwner = await login(ownerAEmail, schoolPayloadA.ownerPassword, 'TEACHER', U.codeA);
  check('Wrong role selection is rejected (401)', wrongRoleOwner.status === 401, 'status ' + wrongRoleOwner.status);
  const badPasswordOwner = await login(ownerAEmail, 'definitely-wrong-password', 'SCHOOL_ADMIN', U.codeA);
  check('Bad password is rejected (401)', badPasswordOwner.status === 401, 'status ' + badPasswordOwner.status);
  const badCodeOwner = await login(ownerAEmail, schoolPayloadA.ownerPassword, 'SCHOOL_ADMIN', 'SCH-999');
  check('Wrong school code is rejected (401)', badCodeOwner.status === 401, 'status ' + badCodeOwner.status);

  const schoolPayloadB = {
    name: 'Smoke Secondary ' + suffix,
    ownerName: 'Owner Beta',
    ownerEmail: ownerBEmail,
    phoneNumber: '0772000002',
    ownerPassword: 'OwnerB#' + suffix
  };
  const regB = await req('POST', '/api/schools/register', schoolPayloadB);
  check('School B registers successfully (201)', regB.status === 201, 'status ' + regB.status);
  U.codeB = regB.data && regB.data.code;
  check('School B receives a different generated code', Boolean(U.codeB) && U.codeB !== U.codeA, U.codeB);
  const approveB = await req('POST', '/api/schools/' + encodeURIComponent(U.codeB) + '/approve', { approved: true }, tokens.ADMIN);
  check('Super admin approves School B (200)', ok(approveB), 'status ' + approveB.status);
  const ownerBLogin = await login(ownerBEmail, schoolPayloadB.ownerPassword, 'SCHOOL_ADMIN', U.codeB);
  check('School B owner signs in', ok(ownerBLogin) && ownerBLogin.data && ownerBLogin.data.user.school_code === U.codeB, 'status ' + ownerBLogin.status);
  tokens.OWNER_B = ownerBLogin.data && ownerBLogin.data.token;

  /* ------------------------------------------------------------------ */
  group('3. User creation, roles and approval workflow');
  /* ------------------------------------------------------------------ */

  const teacherReg = await req('POST', '/api/users/register', { username: 'Teacher Alpha', email: teacherEmail, role: 'TEACHER' }, tokens.OWNER);
  check('School admin creates a teacher account (201)', teacherReg.status === 201, 'status ' + teacherReg.status);
  check('Generated temporary teacher password is returned once', teacherReg.data && typeof teacherReg.data.temporaryPassword === 'string' && teacherReg.data.temporaryPassword.length >= 8);
  check('Teacher account is approved and scoped to School A', teacherReg.data && teacherReg.data.user && teacherReg.data.user.approved === true && teacherReg.data.user.school_code === U.codeA);
  U.teacher = teacherReg.data && teacherReg.data.user;
  U.teacherTempPassword = teacherReg.data && teacherReg.data.temporaryPassword;
  const teacherLogin = await login(teacherEmail, U.teacherTempPassword, 'TEACHER');
  check('Teacher signs in with the temporary password', ok(teacherLogin) && teacherLogin.data && teacherLogin.data.user.role === 'TEACHER', 'status ' + teacherLogin.status);
  tokens.TEACHER = teacherLogin.data && teacherLogin.data.token;

  const parentReg = await req('POST', '/api/users/register', { username: 'Parent Alpha', email: parentEmail, role: 'PARENT', phoneNumber: '0771000001' }, tokens.OWNER);
  check('School admin creates a parent account (201)', parentReg.status === 201, 'status ' + parentReg.status);
  check('Parent phone is normalised to 256XXXXXXXXX', parentReg.data && parentReg.data.user && parentReg.data.user.phone_number === '256771000001');
  U.parent = parentReg.data && parentReg.data.user;
  const parentLogin = await login(parentEmail, parentReg.data && parentReg.data.temporaryPassword, 'PARENT');
  check('Parent signs in with the temporary password', ok(parentLogin) && parentLogin.data && parentLogin.data.user.role === 'PARENT', 'status ' + parentLogin.status);
  tokens.PARENT = parentLogin.data && parentLogin.data.token;

  const studentReg = await req('POST', '/api/users/register', {
    username: 'Student Alpha', email: studentEmail, role: 'STUDENT', className: 'S.2 West', parentEmail: parentEmail
  }, tokens.OWNER);
  check('School admin creates a student with parent linked by email (201)', studentReg.status === 201, 'status ' + studentReg.status);
  check('Student is linked to the parent account', studentReg.data && studentReg.data.user && String(studentReg.data.user.parent_id) === String(U.parent.id));
  check('Student class name is stored', studentReg.data && studentReg.data.user && studentReg.data.user.class_name === 'S.2 West');
  U.student = studentReg.data && studentReg.data.user;
  U.studentTempPassword = studentReg.data && studentReg.data.temporaryPassword;
  const studentLogin = await login(studentEmail, U.studentTempPassword, 'STUDENT');
  check('Student signs in with the temporary password', ok(studentLogin) && studentLogin.data && studentLogin.data.user.role === 'STUDENT', 'status ' + studentLogin.status);
  tokens.STUDENT = studentLogin.data && studentLogin.data.token;

  const student2Reg = await req('POST', '/api/users/register', { username: 'Student Beta', email: student2Email, role: 'STUDENT', className: 'S.1 East' }, tokens.OWNER);
  check('School admin creates a second student (201)', student2Reg.status === 201, 'status ' + student2Reg.status);
  U.student2 = student2Reg.data && student2Reg.data.user;
  const student2Login = await login(student2Email, student2Reg.data && student2Reg.data.temporaryPassword, 'STUDENT');
  check('Second student signs in', ok(student2Login), 'status ' + student2Login.status);
  tokens.STUDENT2 = student2Login.data && student2Login.data.token;

  const parentBReg = await req('POST', '/api/users/register', { username: 'Parent Beta', email: parentBEmail, role: 'PARENT', schoolCode: U.codeB, phoneNumber: '0773000002' }, tokens.ADMIN);
  check('Super admin creates a parent in School B (201)', parentBReg.status === 201, 'status ' + parentBReg.status);
  U.parentB = parentBReg.data && parentBReg.data.user;
  const parentBLogin = await login(parentBEmail, parentBReg.data && parentBReg.data.temporaryPassword, 'PARENT', U.codeB);
  check('School B parent signs in', ok(parentBLogin) && parentBLogin.data && parentBLogin.data.user.school_code === U.codeB, 'status ' + parentBLogin.status);
  tokens.PARENT_B = parentBLogin.data && parentBLogin.data.token;

  const parentIdRejected = await req('POST', '/api/users/register', {
    username: 'Parent Id Student', email: 'pid.' + suffix + '@example.com', role: 'STUDENT', parentId: U.parent.id
  }, tokens.OWNER);
  check('Adding a student with parentId is rejected (400)', parentIdRejected.status === 400, 'status ' + parentIdRejected.status);

  const unknownParentEmail = await req('POST', '/api/users/register', {
    username: 'Ghost Parent Student', email: 'ghost.' + suffix + '@example.com', role: 'STUDENT', parentEmail: 'missing.parent.' + suffix + '@example.com'
  }, tokens.OWNER);
  check('Adding a student with an unregistered parent email is rejected (404)', unknownParentEmail.status === 404, 'status ' + unknownParentEmail.status);

  const teacherAsParent = await req('POST', '/api/users/register', {
    username: 'Wrong Role Link', email: 'wronglink.' + suffix + '@example.com', role: 'STUDENT', parentEmail: teacherEmail
  }, tokens.OWNER);
  check('Linking a non-parent email to a new student is rejected (400)', teacherAsParent.status === 400, 'status ' + teacherAsParent.status);

  const ownerCreatesAdmin = await req('POST', '/api/users/register', { username: 'Rogue Admin', email: 'rogue.' + suffix + '@example.com', role: 'ADMIN' }, tokens.OWNER);
  check('School admin cannot create a super admin (403)', ownerCreatesAdmin.status === 403, 'status ' + ownerCreatesAdmin.status);

  const teacherCreatesUser = await req('POST', '/api/users/register', { username: 'Teacher Made', email: 'tm.' + suffix + '@example.com', role: 'STUDENT' }, tokens.TEACHER);
  check('Teacher cannot create user accounts (403)', teacherCreatesUser.status === 403, 'status ' + teacherCreatesUser.status);

  const ownerOtherSchoolUsers = await req('GET', '/api/users', null, tokens.OWNER_B);
  check('School B admin only sees School B accounts', ok(ownerOtherSchoolUsers) && arr(ownerOtherSchoolUsers.data).every(function (u) { return u.school_code === U.codeB; }));

  const selfWeak = await req('POST', '/api/auth/register', { username: 'Self Student', email: selfStudentEmail, password: 'short', role: 'STUDENT', schoolCode: U.codeA });
  check('Self-registration with a short password is rejected (400)', selfWeak.status === 400, 'status ' + selfWeak.status);
  const selfReg = await req('POST', '/api/auth/register', { username: 'Self Student', email: selfStudentEmail, password: 'SelfPass#' + suffix, role: 'STUDENT', schoolCode: U.codeA, className: 'S.1 East' });
  check('Student self-registration succeeds as pending (201)', selfReg.status === 201 && selfReg.data && selfReg.data.user && selfReg.data.user.approved === false, 'status ' + selfReg.status);
  U.selfStudent = selfReg.data && selfReg.data.user;
  const selfLoginPending = await login(selfStudentEmail, 'SelfPass#' + suffix, 'STUDENT', U.codeA);
  check('Self-registered student cannot sign in before approval (403)', selfLoginPending.status === 403, 'status ' + selfLoginPending.status);
  const approveSelf = await req('PUT', '/api/users/' + encodeURIComponent(U.selfStudent.id), { approved: true }, tokens.OWNER);
  check('School admin approves the self-registered student (200)', ok(approveSelf) && approveSelf.data && approveSelf.data.user && approveSelf.data.user.approved === true, 'status ' + approveSelf.status);
  const selfLogin = await login(selfStudentEmail, 'SelfPass#' + suffix, 'STUDENT', U.codeA);
  check('Approved self-registered student can sign in', ok(selfLogin) && selfLogin.data && selfLogin.data.user.role === 'STUDENT', 'status ' + selfLogin.status);
  tokens.SELF_STUDENT = selfLogin.data && selfLogin.data.token;

  const studentCreatesQuiz = await req('POST', '/api/quiz/subjects', { name: 'Forbidden Subject' }, tokens.STUDENT);
  check('Student cannot create subjects (403)', studentCreatesQuiz.status === 403, 'status ' + studentCreatesQuiz.status);
  const ownerSummaryDenied = await req('GET', '/api/dashboard/summary', null, tokens.OWNER);
  check('School admin cannot read the super-admin dashboard (403)', ownerSummaryDenied.status === 403, 'status ' + ownerSummaryDenied.status);
  const teacherResetDenied = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'Hijack#2026' }, tokens.TEACHER);
  check('Teacher cannot reset passwords (403)', teacherResetDenied.status === 403, 'status ' + teacherResetDenied.status);

  /* ------------------------------------------------------------------ */
  group('4. Parent linking by registered email (portals + API)');
  /* ------------------------------------------------------------------ */

  const getStudent = function () {
    return req('GET', '/api/users/' + encodeURIComponent(U.student.id), null, tokens.OWNER);
  };

  const linkByEmail = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: parentEmail }, tokens.OWNER);
  check('School admin links parent by registered email (200)', ok(linkByEmail) && linkByEmail.data && linkByEmail.data.student && String(linkByEmail.data.student.parent_id) === String(U.parent.id), 'status ' + linkByEmail.status);
  check('Link response does not expose password hashes', ok(linkByEmail) && !hasPasswordField(linkByEmail.data));

  const unlinkByEmail = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: null }, tokens.OWNER);
  check('School admin unlinks a parent with a null email (200)', ok(unlinkByEmail) && unlinkByEmail.data && unlinkByEmail.data.student && unlinkByEmail.data.student.parent_id === null, 'status ' + unlinkByEmail.status);

  const relink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: '  ' + parentEmail.toUpperCase() + '  ' }, tokens.ADMIN);
  check('Super admin links parent by email case-insensitively (200)', ok(relink) && relink.data && relink.data.student && String(relink.data.student.parent_id) === String(U.parent.id), 'status ' + relink.status);

  const parentIdOnly = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentId: U.parent.id }, tokens.OWNER);
  check('Parent ID-only link is rejected with 400', parentIdOnly.status === 400 && /email/i.test(String(parentIdOnly.data && parentIdOnly.data.message || '')), 'status ' + parentIdOnly.status);
  const parentIdAndEmail = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentId: U.parent.id, parentEmail: parentEmail }, tokens.OWNER);
  check('Any parentId field in link-parent is rejected (400)', parentIdAndEmail.status === 400, 'status ' + parentIdAndEmail.status);
  const badEmailLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: 'not-an-email' }, tokens.OWNER);
  check('Malformed parent email is rejected (400)', badEmailLink.status === 400, 'status ' + badEmailLink.status);
  const missingEmailLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: 'missing.parent.' + suffix + '@example.com' }, tokens.OWNER);
  check('Unregistered parent email is rejected (404)', missingEmailLink.status === 404, 'status ' + missingEmailLink.status);
  const nonParentLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: teacherEmail }, tokens.OWNER);
  check('Non-parent email is rejected (400)', nonParentLink.status === 400, 'status ' + nonParentLink.status);
  const crossSchoolLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: parentBEmail }, tokens.OWNER);
  check('Parent from another school is rejected (400)', crossSchoolLink.status === 400, 'status ' + crossSchoolLink.status);
  const ownerBLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: parentEmail }, tokens.OWNER_B);
  check('School B admin cannot link a School A student (403)', ownerBLink.status === 403, 'status ' + ownerBLink.status);
  const teacherLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: parentEmail }, tokens.TEACHER);
  check('Teacher cannot link parents (403)', teacherLink.status === 403, 'status ' + teacherLink.status);
  const parentLink = await req('PUT', '/api/users/' + encodeURIComponent(U.student.id) + '/link-parent', { parentEmail: parentEmail }, tokens.PARENT);
  check('Parent cannot link parents (403)', parentLink.status === 403, 'status ' + parentLink.status);

  const linkedDetail = await getStudent();
  check('Student detail after relinking shows the parent (200)', ok(linkedDetail) && linkedDetail.data && linkedDetail.data.user && String(linkedDetail.data.user.parent_id) === String(U.parent.id), 'status ' + linkedDetail.status);
  check('Student detail never exposes password hashes', ok(linkedDetail) && !hasPasswordField(linkedDetail.data));

  const parentReadsChild = await req('GET', '/api/users/' + encodeURIComponent(U.student.id), null, tokens.PARENT);
  check('Linked parent can view their child profile (200)', ok(parentReadsChild) && parentReadsChild.data && parentReadsChild.data.user && String(parentReadsChild.data.user.id) === String(U.student.id), 'status ' + parentReadsChild.status);
  const parentReadsOtherStudent = await req('GET', '/api/users/' + encodeURIComponent(U.student2.id), null, tokens.PARENT);
  check('Parent cannot view an unrelated student profile (403)', parentReadsOtherStudent.status === 403, 'status ' + parentReadsOtherStudent.status);
  const parentBReadsStudent = await req('GET', '/api/users/' + encodeURIComponent(U.student.id), null, tokens.PARENT_B);
  check('Parent from another school cannot view the student (403)', parentBReadsStudent.status === 403, 'status ' + parentBReadsStudent.status);

  const children = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT);
  check('Parent children list contains the linked student', ok(children) && arr(children.data).some(function (c) { return String(c.id) === String(U.student.id); }));
  const childrenOtherParent = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT_B);
  check('Unrelated parent cannot list another parent children (403)', childrenOtherParent.status === 403, 'status ' + childrenOtherParent.status);
  const childrenOfTeacher = await req('GET', '/api/users/' + encodeURIComponent(U.teacher.id) + '/children', null, tokens.ADMIN);
  check('Listing children of a non-parent account fails (400)', childrenOfTeacher.status === 400, 'status ' + childrenOfTeacher.status);

  /* ------------------------------------------------------------------ */
  group('5. Teacher-set question timing and quiz publishing');
  /* ------------------------------------------------------------------ */

  const badSubject = await req('POST', '/api/quiz/subjects', { name: 'X' }, tokens.TEACHER);
  check('Subject name shorter than 2 characters is rejected (400)', badSubject.status === 400, 'status ' + badSubject.status);
  const teacherSubject = await req('POST', '/api/quiz/subjects', { name: 'Mathematics', timeLimitSeconds: 45 }, tokens.TEACHER);
  check('Teacher creates a subject (201)', teacherSubject.status === 201 && teacherSubject.data && teacherSubject.data.subject && teacherSubject.data.subject.name === 'Mathematics', 'status ' + teacherSubject.status);
  check('Subject stores its optional time limit', teacherSubject.data && teacherSubject.data.subject && Number(teacherSubject.data.subject.time_limit_seconds) === 45);
  U.subject = teacherSubject.data && teacherSubject.data.subject;

  const makeQuestions = function (answers, perTimes) {
    return answers.map(function (answer, index) {
      const q = {
        text: 'Question ' + (index + 1) + ' for smoke test',
        option_a: 'Option A', option_b: 'Option B', option_c: 'Option C', option_d: 'Option D',
        correct_option: answer
      };
      if (perTimes && perTimes[index] !== undefined) q.timeLimitSeconds = perTimes[index];
      return q;
    });
  };

  const invalidDefaultTime = await req('POST', '/api/quiz/quizzes', {
    title: 'Too Fast Quiz', subjectId: U.subject.id, defaultTimeLimitSeconds: 4,
    questions: makeQuestions(['A', 'B', 'C', 'D', 'A'])
  }, tokens.TEACHER);
  check('Default question time below 5 seconds is rejected (400)', invalidDefaultTime.status === 400, 'status ' + invalidDefaultTime.status);
  const invalidProblemTime = await req('POST', '/api/quiz/quizzes', {
    title: 'Too Long Question', subjectId: U.subject.id, defaultTimeLimitSeconds: 30,
    questions: makeQuestions(['A'], [900])
  }, tokens.TEACHER);
  check('Per-question time above 600 seconds is rejected (400)', invalidProblemTime.status === 400, 'status ' + invalidProblemTime.status);

  const answers1 = ['A', 'B', 'C', 'D', 'A'];
  const quiz1Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'Algebra Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 40, className: 'S.2 West',
    questions: makeQuestions(answers1, [90, undefined, undefined, undefined, undefined])
  }, tokens.TEACHER);
  check('Teacher publishes quiz 1 with custom timing (201)', quiz1Reg.status === 201, 'status ' + quiz1Reg.status);
  const quiz1 = quiz1Reg.data && quiz1Reg.data.quiz;
  U.quiz1 = quiz1;
  check('Quiz stores the 40s default time per question', quiz1 && Number(quiz1.default_time_limit_seconds) === 40);
  check('Quiz reports five questions and 250s total time', quiz1 && Number(quiz1.question_count) === 5 && Number(quiz1.total_time_seconds) === 250, quiz1 && JSON.stringify({ questions: quiz1.question_count, total: quiz1.total_time_seconds }));
  check('Question 1 stores a 90s override', quiz1Reg.data && arr(quiz1Reg.data.questions)[0] && Number(arr(quiz1Reg.data.questions)[0].time_limit_seconds) === 90);
  check('Other questions leave their override null', quiz1Reg.data && arr(quiz1Reg.data.questions)[1] && arr(quiz1Reg.data.questions)[1].time_limit_seconds === null);

  const quiz2Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'Weak Attempt Practice', subjectId: U.subject.id, defaultTimeLimitSeconds: 20, className: 'S.2 West',
    questions: makeQuestions(['A', 'A', 'A', 'A', 'A'])
  }, tokens.TEACHER);
  check('Teacher publishes quiz 2 (201)', quiz2Reg.status === 201, 'status ' + quiz2Reg.status);
  U.quiz2 = quiz2Reg.data && quiz2Reg.data.quiz;

  const quiz3Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'Double Payout Practice', subjectId: U.subject.id, defaultTimeLimitSeconds: 15, className: 'S.2 West',
    questions: makeQuestions(['A', 'A', 'A', 'A', 'A'])
  }, tokens.TEACHER);
  check('Teacher publishes quiz 3 (201)', quiz3Reg.status === 201, 'status ' + quiz3Reg.status);
  U.quiz3 = quiz3Reg.data && quiz3Reg.data.quiz;

  /* Class targeting: a quiz is only visible/attemptable by its target class. */
  check('Quiz stores its target class and label', quiz1Reg.data && quiz1Reg.data.quiz && Array.isArray(quiz1Reg.data.quiz.target_classes) && quiz1Reg.data.quiz.target_classes[0] === 'S.2 West' && quiz1Reg.data.quiz.class_label === 'S.2 West',
    quiz1Reg.data && quiz1Reg.data.quiz && JSON.stringify(quiz1Reg.data.quiz.target_classes));
  const missingClassQuiz = await req('POST', '/api/quiz/quizzes', {
    title: 'No Class Selected', subjectId: U.subject.id, defaultTimeLimitSeconds: 20,
    questions: makeQuestions(['A'])
  }, tokens.TEACHER);
  check('Publishing a quiz without a target class is rejected (400)', missingClassQuiz.status === 400, 'status ' + missingClassQuiz.status);

  const quizEastReg = await req('POST', '/api/quiz/quizzes', {
    title: 'East Class Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 25, className: 'S.1 East',
    questions: makeQuestions(['A', 'B'])
  }, tokens.TEACHER);
  check('Teacher publishes a quiz for S.1 East (201)', quizEastReg.status === 201 && quizEastReg.data && quizEastReg.data.quiz && quizEastReg.data.quiz.class_label === 'S.1 East', 'status ' + quizEastReg.status);
  U.quizEast = quizEastReg.data && quizEastReg.data.quiz;

  const studentQuizList = await req('GET', '/api/quiz/quizzes', null, tokens.STUDENT);
  const listedQuiz1 = ok(studentQuizList) ? byId(studentQuizList.data, U.quiz1.id) : null;
  check('Student lists School A quizzes for their class only', ok(studentQuizList) && arr(studentQuizList.data).length === 3, 'count ' + arr(studentQuizList.data).length);
  check('S.2 West student does not see the S.1 East quiz', ok(studentQuizList) && !arr(studentQuizList.data).some(function (q) { return String(q.id) === String(U.quizEast.id); }));
  check('Quiz list exposes the teacher-set default time', listedQuiz1 && Number(listedQuiz1.default_time_limit_seconds) === 40 && Number(listedQuiz1.total_time_seconds) === 250);
  check('Quiz list exposes the target class label', listedQuiz1 && listedQuiz1.class_label === 'S.2 West');

  const student2QuizList = await req('GET', '/api/quiz/quizzes', null, tokens.STUDENT2);
  check('S.1 East student only sees the S.1 East quiz', ok(student2QuizList) && arr(student2QuizList.data).length === 1 && String(arr(student2QuizList.data)[0].id) === String(U.quizEast.id),
    arr(student2QuizList.data).map(function (q) { return q.title; }).join(','));

  const studentQuestions = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/questions', null, tokens.STUDENT);
  check('Student can load quiz questions (200)', ok(studentQuestions) && arr(studentQuestions.data && studentQuestions.data.questions).length === 5, 'status ' + studentQuestions.status);
  check('Students do not receive answer keys', studentQuestions.data && studentQuestions.data.canSeeAnswers === false && arr(studentQuestions.data.questions).every(function (q) { return q.correct_option === undefined; }));
  const studentQTimes = studentQuestions.data ? arr(studentQuestions.data.questions).map(function (q) { return Number(q.effective_time_limit_seconds); }) : [];
  check('Effective question timings are 90s then 40s each', JSON.stringify(studentQTimes) === JSON.stringify([90, 40, 40, 40, 40]), JSON.stringify(studentQTimes));

  const wrongClassQuestions = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quizEast.id) + '/questions', null, tokens.STUDENT);
  check('S.2 West student cannot load questions for an S.1 East quiz (403)', wrongClassQuestions.status === 403, 'status ' + wrongClassQuestions.status);
  const rightClassQuestions = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quizEast.id) + '/questions', null, tokens.STUDENT2);
  check('S.1 East student can load their class quiz questions (200)', ok(rightClassQuestions) && arr(rightClassQuestions.data && rightClassQuestions.data.questions).length === 2, 'status ' + rightClassQuestions.status);

  const teacherQuestions = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/questions', null, tokens.TEACHER);
  check('Teacher sees answer keys for their school quiz', ok(teacherQuestions) && teacherQuestions.data && teacherQuestions.data.canSeeAnswers === true && arr(teacherQuestions.data.questions)[0].correct_option === 'A');
  const otherSchoolQuestions = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/questions', null, tokens.OWNER_B);
  check('School B admin cannot read School A quiz questions (403)', otherSchoolQuestions.status === 403, 'status ' + otherSchoolQuestions.status);

  /* ------------------------------------------------------------------ */
  group('6. NardoPay deposits, signed webhooks, wallet credits and the 10% developer fee');
  /* ------------------------------------------------------------------ */

  const wallet0 = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('New student wallet starts at zero play and savings', ok(wallet0) && Number(wallet0.data.play_balance) === 0 && Number(wallet0.data.savings_balance) === 0);

  const otherStudentWallet = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT2);
  check('Another student cannot view this wallet (403)', otherStudentWallet.status === 403, 'status ' + otherStudentWallet.status);
  const parentReadsWallet = await req('GET', '/api/users/' + encodeURIComponent(U.student.id) + '/wallet', null, tokens.PARENT);
  check('Linked parent can view the child wallet (200)', ok(parentReadsWallet) && parentReadsWallet.data && Number(parentReadsWallet.data.play_balance) === 0, 'status ' + parentReadsWallet.status);

  const zeroDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 0 }, tokens.PARENT);
  check('Zero deposit amount is rejected (400)', zeroDeposit.status === 400, 'status ' + zeroDeposit.status);
  const hugeDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 10000001 }, tokens.PARENT);
  check('Deposit above UGX 10,000,000 is rejected (400)', hugeDeposit.status === 400, 'status ' + hugeDeposit.status);
  const badCurrencyDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000, currency: 'USD' }, tokens.PARENT);
  check('Non-UGX deposit currency is rejected (400)', badCurrencyDeposit.status === 400, 'status ' + badCurrencyDeposit.status);
  const teacherDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000 }, tokens.TEACHER);
  check('Teacher cannot deposit into a student wallet (403)', teacherDeposit.status === 403, 'status ' + teacherDeposit.status);
  const unrelatedParentDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000 }, tokens.PARENT_B);
  check('Unlinked parent cannot deposit into the wallet (403)', unrelatedParentDeposit.status === 403, 'status ' + unrelatedParentDeposit.status);
  const selfDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student2.id, amount: 1000 }, tokens.STUDENT);
  check('Student cannot deposit into another student wallet (403)', selfDeposit.status === 403, 'status ' + selfDeposit.status);

  const deposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 2000, currency: 'UGX' }, tokens.PARENT);
  check('Parent starts a UGX 2,000 NardoPay deposit for their child (200)', ok(deposit) && deposit.data && deposit.data.status === 'PENDING' && deposit.data.mode === 'live' && deposit.data.provider === 'NardoPay', 'status ' + deposit.status);
  check('Deposit returns a NardoPay checkout URL from the create-link endpoint', deposit.data && typeof deposit.data.checkoutUrl === 'string' && deposit.data.checkoutUrl.indexOf(NARDO_MOCK_ORIGIN + '/checkout/') === 0, deposit.data && deposit.data.checkoutUrl);
  check('Deposit fee is 10% (UGX 200) and net is UGX 1,800', deposit.data && Number(deposit.data.fee) === 200 && Number(deposit.data.netAmount) === 1800);
  U.depositRef = deposit.data && deposit.data.referenceId;
  check('Deposit returns a server reference id', typeof U.depositRef === 'string' && U.depositRef.length > 0);

  const nardoCreateReq = nardoMockRequests[nardoMockRequests.length - 1];
  check('Create-link call sends the deposit amount, webhook URL and metadata',
    nardoCreateReq && nardoCreateReq.body && Number(nardoCreateReq.body.amount) === 2000 && nardoCreateReq.body.currency === 'UGX' &&
    nardoCreateReq.body.webhook_url && nardoCreateReq.body.metadata &&
    nardoCreateReq.body.metadata.deposit_reference === U.depositRef && String(nardoCreateReq.body.metadata.user_id) === String(U.student.id));
  check('Create-link call sends the NardoPay bearer API key', nardoCreateReq && /^Bearer\s+\S+/.test(String(nardoCreateReq.headers && nardoCreateReq.headers.authorization || '')));

  const statusPending = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Deposit stays PENDING and uncredited until NardoPay confirms', ok(statusPending) && statusPending.data && statusPending.data.status === 'PENDING' && statusPending.data.credited === false && Number(statusPending.data.newBalance) === 0, 'status ' + statusPending.status);

  const webhookUrl = '/api/payments/nardo-webhook';
  const baseWebhook = {
    event: 'payment.completed',
    status: 'completed',
    amount: 2000,
    currency: 'UGX',
    reference: 'nardo_' + U.depositRef,
    metadata: { deposit_reference: U.depositRef, user_id: U.student.id }
  };
  const badSig = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET, '0'.repeat(64));
  check('Webhook with an invalid signature is rejected (401)', badSig.status === 401, 'status ' + badSig.status);
  const wrongAmount = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { amount: 1999 }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched amount is rejected (400)', wrongAmount.status === 400, 'status ' + wrongAmount.status);
  const wrongCurrency = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { currency: 'USD' }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched currency is rejected (400)', wrongCurrency.status === 400, 'status ' + wrongCurrency.status);
  const wrongUser = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { metadata: { deposit_reference: U.depositRef, user_id: U.student2.id } }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched user is rejected (400)', wrongUser.status === 400, 'status ' + wrongUser.status);

  const goodWebhook = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET);
  check('Signed payment.completed webhook credits the wallet (200)', ok(goodWebhook) && goodWebhook.data && goodWebhook.data.status === 'SUCCESSFUL' && goodWebhook.data.credited === true && Number(goodWebhook.data.newBalance) === 1800, 'status ' + goodWebhook.status + ' ' + JSON.stringify(goodWebhook.data));
  const dupWebhook = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET);
  check('Duplicate payment.completed webhook is idempotent', ok(dupWebhook) && dupWebhook.data && dupWebhook.data.credited === false && dupWebhook.data.duplicate === true && Number(dupWebhook.data.newBalance) === 1800, JSON.stringify(dupWebhook.data));

  const studentWalletAfterDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet play balance is UGX 1,800 after deposit', ok(studentWalletAfterDeposit) && Number(studentWalletAfterDeposit.data.play_balance) === 1800);
  const adminWalletAfterDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform wallet receives the UGX 200 deposit fee', ok(adminWalletAfterDeposit) && Number(adminWalletAfterDeposit.data.play_balance) === 200);
  const studentDepositTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  check('Deposit is recorded as a net DEPOSIT transaction', ok(studentDepositTx) && arr(studentDepositTx.data).some(function (t) { return String(t.trans_type).toUpperCase() === 'DEPOSIT' && Number(t.amount) === 1800 && t.reference_text === U.depositRef; }));

  const statusCheck = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Initiating parent can check deposit status (200)', ok(statusCheck) && statusCheck.data && statusCheck.data.status === 'SUCCESSFUL' && Number(statusCheck.data.netAmount) === 1800 && Number(statusCheck.data.newBalance) === 1800, 'status ' + statusCheck.status);
  const statusRepeat = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Repeated status checks do not re-credit the wallet', ok(statusRepeat) && Number(statusRepeat.data.newBalance) === 1800);
  const statusAdmin = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.ADMIN);
  check('Super admin can check any deposit status (200)', ok(statusAdmin) && statusAdmin.data && statusAdmin.data.status === 'SUCCESSFUL', 'status ' + statusAdmin.status);
  const statusTeacher = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.TEACHER);
  check('Unrelated user cannot check someone else payment status (403)', statusTeacher.status === 403, 'status ' + statusTeacher.status);
  const statusAnon = await req('POST', '/api/payments/status', { referenceId: U.depositRef });
  check('Anonymous payment status request is rejected (401)', statusAnon.status === 401, 'status ' + statusAnon.status);
  const statusMissing = await req('POST', '/api/payments/status', { referenceId: 'NP-DOES-NOT-EXIST' }, tokens.ADMIN);
  check('Unknown payment reference returns 404', statusMissing.status === 404, 'status ' + statusMissing.status);
  const adminWalletAfterRepeat = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee is credited once (platform balance still UGX 200)', Number(adminWalletAfterRepeat.data.play_balance) === 200);

  const failDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX' }, tokens.PARENT);
  const failRef = failDeposit.data && failDeposit.data.referenceId;
  check('A second deposit starts PENDING with fee 100 and net 900', ok(failDeposit) && failDeposit.data && Number(failDeposit.data.fee) === 100 && Number(failDeposit.data.netAmount) === 900 && typeof failRef === 'string');
  const failWebhook = await sendNardoWebhook(webhookUrl, {
    event: 'payment.failed', status: 'failed', amount: 1000, currency: 'UGX',
    reference: 'nardo_' + failRef,
    metadata: { deposit_reference: failRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed payment.failed webhook marks the deposit FAILED', ok(failWebhook) && failWebhook.data && failWebhook.data.status === 'FAILED' && failWebhook.data.credited === false, JSON.stringify(failWebhook.data));
  const lateCompletion = await sendNardoWebhook(webhookUrl, {
    event: 'payment.completed', status: 'completed', amount: 1000, currency: 'UGX',
    reference: 'nardo_' + failRef,
    metadata: { deposit_reference: failRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Completion event after failure is ignored and does not credit', ok(lateCompletion) && lateCompletion.data && lateCompletion.data.status === 'FAILED' && lateCompletion.data.credited === false, JSON.stringify(lateCompletion.data));
  const walletAfterFailed = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Failed deposit leaves the student balance at UGX 1,800', Number(walletAfterFailed.data.play_balance) === 1800);
  const adminWalletAfterFailed = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Failed deposit credits no developer fee (platform balance still UGX 200)', Number(adminWalletAfterFailed.data.play_balance) === 200);

  /* ------------------------------------------------------------------ */
  group('7. Quiz attempts: teacher timing, 3x payout, weak redirect, 2x payout and tier boundaries');
  /* ------------------------------------------------------------------ */

  const tierExpect = [
    [0, 'savings_redirect', 0], [30, 'savings_redirect', 0], [40, 'savings_redirect', 0],
    [41, 'break_even', 1], [59, 'break_even', 1], [60, 'double', 2], [79, 'double', 2],
    [80, 'triple', 3], [100, 'triple', 3]
  ];
  check('Payout tiers: 40% and below -> savings, 41-59% -> 1x, 60-79% -> 2x, 80-100% -> 3x',
    tierExpect.every(function (row) { const t = determinePayoutTier(row[0]); return t.tier === row[1] && Number(t.multiplier) === row[2]; }),
    JSON.stringify(tierExpect.map(function (row) { const t = determinePayoutTier(row[0]); return row[0] + ':' + t.tier + '/' + t.multiplier; })));

  const lowStake = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz1.id, stakeAmount: 50 }, tokens.STUDENT);
  check('Stake below UGX 100 is rejected (400)', lowStake.status === 400, 'status ' + lowStake.status);

  const wrongClassStart = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quizEast.id, stakeAmount: 500 }, tokens.STUDENT);
  check('S.2 West student cannot start the S.1 East quiz (403)', wrongClassStart.status === 403 && /S\.1 East/.test(String(wrongClassStart.data && wrongClassStart.data.message || '')), 'status ' + wrongClassStart.status);

  const start1 = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz1.id, stakeAmount: 500 }, tokens.STUDENT);
  check('Student starts quiz 1 with a UGX 500 stake (200)', ok(start1) && start1.data && start1.data.attemptId !== undefined, 'status ' + start1.status);
  check('Starting quiz 1 deducts the stake (balance UGX 1,300)', start1.data && Number(start1.data.newBalance) === 1300, start1.data && start1.data.newBalance);
  check('Start response hides answer keys', start1.data && arr(start1.data.questions).length === 5 && arr(start1.data.questions).every(function (q) { return q.correct_option === undefined; }));
  const startTimes = start1.data ? arr(start1.data.questions).map(function (q) { return Number(q.effective_time_limit_seconds); }) : [];
  check('Start response includes the teacher-set effective times', JSON.stringify(startTimes) === JSON.stringify([90, 40, 40, 40, 40]), JSON.stringify(startTimes));
  const attempt1 = start1.data && start1.data.attemptId;

  const dupStart = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz1.id, stakeAmount: 500 }, tokens.STUDENT);
  check('A student can only start each quiz once (400)', dupStart.status === 400, 'status ' + dupStart.status);

  const submit1 = await req('POST', '/api/quiz/submit', {
    attemptId: attempt1, answers: answers1, questionTimes: [12000, 30000, 20000, 15000, 25000]
  }, tokens.STUDENT);
  check('Quiz 1 submission is graded (200)', ok(submit1), 'status ' + submit1.status);
  check('Perfect score reports 100%, 5/5 correct', submit1.data && Number(submit1.data.score) === 100 && Number(submit1.data.correctAnswers) === 5 && Number(submit1.data.totalQuestions) === 5, submit1.data && JSON.stringify({ score: submit1.data.score, correct: submit1.data.correctAnswers, total: submit1.data.totalQuestions }));
  const r1 = submit1.data && submit1.data.result;
  check('100% uses the 3x triple tier', r1 && Number(r1.multiplier) === 3 && r1.tier === 'triple');
  check('3x gross payout is UGX 1,500, profit UGX 1,000', r1 && Number(r1.grossPayout) === 1500 && Number(r1.profit) === 1000);
  check('Winning payout fee is 10% of profit (UGX 100)', r1 && Number(r1.fee) === 100 && Number(r1.payout) === 1400);
  check('New play balance is UGX 2,700 (1,300 + 1,400)', r1 && Number(r1.newPlayBalance) === 2700);
  check('No savings redirect on a winning attempt', r1 && Number(r1.savingsRedirected) === 0 && Number(r1.newSavingsBalance) === 0);

  const dupSubmit = await req('POST', '/api/quiz/submit', { attemptId: attempt1, answers: answers1 }, tokens.STUDENT);
  check('A graded attempt cannot be submitted twice (400)', dupSubmit.status === 400, 'status ' + dupSubmit.status);

  const history = await req('GET', '/api/quiz/attempts/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  const historyAttempt1 = ok(history) ? byId(history.data, attempt1) : null;
  check('Attempt history shows quiz 1 as GRADED with saved timing data', historyAttempt1 && historyAttempt1.status === 'GRADED' && Number(historyAttempt1.score_percentage) === 100 && JSON.stringify(historyAttempt1.question_times) === JSON.stringify([12000, 30000, 20000, 15000, 25000]), historyAttempt1 && JSON.stringify(historyAttempt1.question_times));
  check('Graded attempt stores payout and multiplier', historyAttempt1 && Number(historyAttempt1.payout) === 1400 && Number(historyAttempt1.multiplier) === 3 && Number(historyAttempt1.dev_fee) === 100);
  const adminWalletAfterQuiz1 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer receives the UGX 100 quiz fee (platform balance UGX 300)', Number(adminWalletAfterQuiz1.data.play_balance) === 300);

  const parentReadsAttempts = await req('GET', '/api/quiz/attempts/' + encodeURIComponent(U.student.id), null, tokens.PARENT);
  check('Linked parent can view their child attempts (200)', ok(parentReadsAttempts) && arr(parentReadsAttempts.data).length === 1, 'status ' + parentReadsAttempts.status);
  const otherStudentAttempts = await req('GET', '/api/quiz/attempts/' + encodeURIComponent(U.student.id), null, tokens.STUDENT2);
  check('Another student cannot view these attempts (403)', otherStudentAttempts.status === 403, 'status ' + otherStudentAttempts.status);
  const otherSchoolAttempts = await req('GET', '/api/quiz/attempts/' + encodeURIComponent(U.student.id), null, tokens.PARENT_B);
  check('Parent from another school cannot view attempts (403)', otherSchoolAttempts.status === 403, 'status ' + otherSchoolAttempts.status);

  /* Class leaderboard + teacher analytics after the perfect quiz 1 attempt. */
  const lb1Student = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/leaderboard', null, tokens.STUDENT);
  check('Student loads their class leaderboard for quiz 1 (200)', ok(lb1Student) && lb1Student.data && lb1Student.data.classLabel === 'S.2 West', 'status ' + lb1Student.status);
  const lb1Entries = ok(lb1Student) ? arr(lb1Student.data.entries) : [];
  check('Class leaderboard lists the perfect attempt ranked #1', lb1Entries.length === 1 && lb1Entries[0].rank === 1 && Number(lb1Entries[0].score) === 100 && Number(lb1Entries[0].correct_answers) === 5 && Number(lb1Entries[0].total_questions) === 5 && String(lb1Entries[0].student_id) === String(U.student.id), JSON.stringify(lb1Entries));
  check('Class leaderboard marks the current student and rank', lb1Student.data && lb1Student.data.currentStudentRank === 1 && lb1Entries[0].isCurrentStudent === true && lb1Entries[0].student_name === 'Student Alpha');
  const lb1OtherStudent = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/leaderboard', null, tokens.STUDENT2);
  check('Student in another class cannot view this class leaderboard (403)', lb1OtherStudent.status === 403, 'status ' + lb1OtherStudent.status);
  const lb1Parent = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/leaderboard', null, tokens.PARENT);
  check('Parent cannot access the student class leaderboard (403)', lb1Parent.status === 403, 'status ' + lb1Parent.status);
  const lb1Anon = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/leaderboard');
  check('Anonymous leaderboard request is rejected (401)', lb1Anon.status === 401, 'status ' + lb1Anon.status);
  const lb1Teacher = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/leaderboard', null, tokens.TEACHER);
  check('Teacher can view the quiz leaderboard for all classes (200)', ok(lb1Teacher) && arr(lb1Teacher.data && lb1Teacher.data.entries).length === 1 && lb1Teacher.data.currentStudentRank === null, 'status ' + lb1Teacher.status);
  const lbEastStudent2 = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quizEast.id) + '/leaderboard', null, tokens.STUDENT2);
  check('S.1 East student sees an empty leaderboard before any attempts (200)', ok(lbEastStudent2) && lbEastStudent2.data && lbEastStudent2.data.classLabel === 'S.1 East' && arr(lbEastStudent2.data.entries).length === 0 && lbEastStudent2.data.currentStudentRank === null, 'status ' + lbEastStudent2.status);

  const analytics1 = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz1.id) + '/analytics', null, tokens.TEACHER);
  check('Teacher loads analytics for their quiz 1 (200)', ok(analytics1) && analytics1.data && analytics1.data.quiz && analytics1.data.quiz.class_label === 'S.2 West', 'status ' + analytics1.status);
  check('Analytics lists Student Alpha with no failures on quiz 1', ok(analytics1) && arr(analytics1.data.attempts).length === 1 && analytics1.data.attempts[0].student_name === 'Student Alpha' && arr(analytics1.data.attempts[0].failures).length === 0 && Number(analytics1.data.summary.averageScore) === 100 && Number(analytics1.data.summary.studentsWithFailures) === 0, analytics1.data && JSON.stringify(analytics1.data.summary));

  const start2 = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz2.id, stakeAmount: 500 }, tokens.STUDENT);
  check('Student starts quiz 2 (balance UGX 2,200)', ok(start2) && Number(start2.data.newBalance) === 2200, 'status ' + start2.status);
  const submit2 = await req('POST', '/api/quiz/submit', {
    attemptId: start2.data && start2.data.attemptId, answers: ['A', 'D', 'D', 'D', 'D'], questionTimes: [1000, 1000, 1000, 1000, 1000]
  }, tokens.STUDENT);
  check('Weak quiz 2 submission is graded (200)', ok(submit2) && Number(submit2.data.score) === 20, 'status ' + submit2.status + ' score ' + (submit2.data && submit2.data.score));
  const r2 = submit2.data && submit2.data.result;
  check('20% (40% and below) uses the savings redirect tier with no payout', r2 && r2.tier === 'savings_redirect' && Number(r2.multiplier) === 0 && Number(r2.payout) === 0);
  check('Weak attempt retains 10% fee (UGX 50) and redirects UGX 450', r2 && Number(r2.fee) === 50 && Number(r2.savingsRedirected) === 450);
  check('Weak attempt adds UGX 450 to savings and leaves play at UGX 2,200', r2 && Number(r2.newSavingsBalance) === 450 && Number(r2.newPlayBalance) === 2200);
  const walletAfterWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet shows UGX 2,200 play and UGX 450 savings', Number(walletAfterWeak.data.play_balance) === 2200 && Number(walletAfterWeak.data.savings_balance) === 450);
  const studentTxWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  check('Weak attempt records a SAVINGS_REDIRECT transaction', ok(studentTxWeak) && arr(studentTxWeak.data).some(function (t) { return String(t.trans_type).toUpperCase() === 'SAVINGS_REDIRECT' && Number(t.amount) === 450; }));
  const adminWalletAfterWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer receives the UGX 50 weak-attempt fee (platform balance UGX 350)', Number(adminWalletAfterWeak.data.play_balance) === 350);

  /* Teacher failure analytics + class leaderboard after the weak quiz 2 attempt. */
  const analytics2 = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.TEACHER);
  check('Teacher loads failure analytics for quiz 2 (200)', ok(analytics2) && analytics2.data && analytics2.data.quiz && analytics2.data.quiz.class_label === 'S.2 West', 'status ' + analytics2.status);
  const analytics2Attempts = ok(analytics2) ? arr(analytics2.data.attempts) : [];
  check('Analytics lists the student with their score and class', analytics2Attempts.length === 1 && analytics2Attempts[0].student_name === 'Student Alpha' && analytics2Attempts[0].class_name === 'S.2 West' && Number(analytics2Attempts[0].score) === 20 && Number(analytics2Attempts[0].correct_answers) === 1 && Number(analytics2Attempts[0].total_questions) === 5, analytics2Attempts[0] && JSON.stringify({ name: analytics2Attempts[0].student_name, score: analytics2Attempts[0].score }));
  const failed2 = analytics2Attempts.length ? arr(analytics2Attempts[0].failures) : [];
  check('Analytics pinpoints the four questions the student missed', failed2.length === 4 && JSON.stringify(failed2.map(function (f) { return f.index; })) === JSON.stringify([2, 3, 4, 5]), JSON.stringify(failed2.map(function (f) { return f.index; })));
  check('Each missed question records the chosen and correct answers', failed2.length === 4 && failed2.every(function (f) { return f.student_answer === 'D' && f.correct_option === 'A' && f.text.indexOf('Question') === 0; }));
  const stats2 = ok(analytics2) ? arr(analytics2.data.questionStats) : [];
  check('Question stats show question 1 mastered and question 2 missed by all attempts', stats2.length === 5 && Number(stats2[0].wrong_count) === 0 && Number(stats2[0].correct_count) === 1 && Number(stats2[1].wrong_count) === 1 && Number(stats2[1].wrong_rate) === 100 && stats2[1].correct_option === 'A' && stats2[1].most_common_wrong === 'D' && Number(stats2[1].wrong_choices.D) === 1, stats2[1] && JSON.stringify(stats2[1]));
  check('Analytics summary reports 1 attempt, 20% average, 0% pass rate and 1 student with failures', ok(analytics2) && analytics2.data.summary && Number(analytics2.data.summary.totalAttempts) === 1 && Number(analytics2.data.summary.averageScore) === 20 && Number(analytics2.data.summary.passRate) === 0 && Number(analytics2.data.summary.studentsWithFailures) === 1);
  const mostFailed2 = ok(analytics2) ? arr(analytics2.data.summary.mostFailedQuestions) : [];
  check('Most-failed questions rank the four missed questions', mostFailed2.length === 4 && JSON.stringify(mostFailed2.map(function (q) { return q.index; }).sort()) === JSON.stringify([2, 3, 4, 5]) && mostFailed2.every(function (q) { return Number(q.wrong_count) === 1 && Number(q.wrong_rate) === 100; }), JSON.stringify(mostFailed2.map(function (q) { return q.index; })));

  const analyticsByStudent = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.STUDENT);
  check('Student cannot view quiz analytics (403)', analyticsByStudent.status === 403, 'status ' + analyticsByStudent.status);
  const analyticsByParent = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.PARENT);
  check('Parent cannot view quiz analytics (403)', analyticsByParent.status === 403, 'status ' + analyticsByParent.status);
  const analyticsByOwner = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.OWNER);
  check('School admin can view analytics for their school quiz (200)', ok(analyticsByOwner) && arr(analyticsByOwner.data && analyticsByOwner.data.attempts).length === 1, 'status ' + analyticsByOwner.status);
  const analyticsByAdmin = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.ADMIN);
  check('Super admin can view any quiz analytics (200)', ok(analyticsByAdmin), 'status ' + analyticsByAdmin.status);
  const analyticsByOwnerB = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/analytics', null, tokens.OWNER_B);
  check('School B admin cannot view School A quiz analytics (403)', analyticsByOwnerB.status === 403, 'status ' + analyticsByOwnerB.status);
  const analyticsMissing = await req('GET', '/api/quiz/quizzes/999999/analytics', null, tokens.TEACHER);
  check('Analytics for an unknown quiz returns 404', analyticsMissing.status === 404, 'status ' + analyticsMissing.status);

  const lb2Student = await req('GET', '/api/quiz/quizzes/' + encodeURIComponent(U.quiz2.id) + '/leaderboard', null, tokens.STUDENT);
  const lb2Entries = ok(lb2Student) ? arr(lb2Student.data.entries) : [];
  check('Class leaderboard updates with the weak attempt on quiz 2', ok(lb2Student) && lb2Entries.length === 1 && lb2Entries[0].rank === 1 && Number(lb2Entries[0].score) === 20 && Number(lb2Entries[0].correct_answers) === 1 && lb2Student.data.currentStudentRank === 1, 'status ' + lb2Student.status + ' ' + JSON.stringify(lb2Entries));

  const start3 = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz3.id, stakeAmount: 500 }, tokens.STUDENT);
  check('Student starts quiz 3 (balance UGX 1,700)', ok(start3) && Number(start3.data.newBalance) === 1700, 'status ' + start3.status);
  const submit3 = await req('POST', '/api/quiz/submit', {
    attemptId: start3.data && start3.data.attemptId, answers: ['A', 'A', 'A', 'D', 'D'], questionTimes: [5000, 5000, 5000, 5000, 5000]
  }, tokens.STUDENT);
  check('Quiz 3 submission is graded at 60%', ok(submit3) && Number(submit3.data.score) === 60 && Number(submit3.data.correctAnswers) === 3, 'status ' + submit3.status + ' score ' + (submit3.data && submit3.data.score));
  const r3 = submit3.data && submit3.data.result;
  check('60% uses the 2x double tier', r3 && r3.tier === 'double' && Number(r3.multiplier) === 2);
  check('2x payout is UGX 1,000 gross, UGX 50 fee, UGX 950 net', r3 && Number(r3.grossPayout) === 1000 && Number(r3.fee) === 50 && Number(r3.payout) === 950);
  check('Play balance returns to UGX 2,650 and savings stays UGX 450', r3 && Number(r3.newPlayBalance) === 2650 && Number(r3.newSavingsBalance) === 450);
  const adminWalletAfterQuiz3 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform balance is UGX 400 after quiz fees', Number(adminWalletAfterQuiz3.data.play_balance) === 400);

  const quiz4Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'One Question Balance Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 10, className: 'S.2 West',
    questions: makeQuestions(['A'])
  }, tokens.TEACHER);
  check('Teacher publishes a one-question quiz (201)', quiz4Reg.status === 201, 'status ' + quiz4Reg.status);
  const Uquiz4 = quiz4Reg.data && quiz4Reg.data.quiz;
  const overStake = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: Uquiz4.id, stakeAmount: 5000 }, tokens.STUDENT);
  check('Stake larger than play balance is rejected (400)', overStake.status === 400, 'status ' + overStake.status);
  const studentOtherStart = await req('POST', '/api/quiz/start', { studentId: U.student.id, quizId: U.quiz1.id, stakeAmount: 500 }, tokens.STUDENT2);
  check('Another student cannot start an attempt for this student (403)', studentOtherStart.status === 403, 'status ' + studentOtherStart.status);

  /* ------------------------------------------------------------------ */
  group('8. Withdrawal requests, approval, rejection and manual payouts');
  /* ------------------------------------------------------------------ */

  const missingTeacherPhoneReq = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', reason: 'No teacher phone' }, tokens.STUDENT);
  check('Withdrawal request without a teacher phone is rejected (400)', missingTeacherPhoneReq.status === 400 && /teacher phone/i.test(String(missingTeacherPhoneReq.data && missingTeacherPhoneReq.data.message || '')), 'status ' + missingTeacherPhoneReq.status);
  const badTeacherPhoneReq = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '12345', reason: 'Bad teacher phone' }, tokens.STUDENT);
  check('Withdrawal request with an invalid teacher phone is rejected (400)', badTeacherPhoneReq.status === 400, 'status ' + badTeacherPhoneReq.status);
  const longStudentNameReq = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '0771000010', studentName: 'A'.repeat(101), reason: 'Long name' }, tokens.STUDENT);
  check('Withdrawal request with a student name over 100 characters is rejected (400)', longStudentNameReq.status === 400, 'status ' + longStudentNameReq.status);
  const badSourceReq = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 100, source: 'BONUS', teacherPhone: '0771000010', reason: 'Invalid source' }, tokens.STUDENT);
  check('Withdrawal request with invalid source is rejected (400)', badSourceReq.status === 400, 'status ' + badSourceReq.status);
  const tooMuchSavings = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 5000, source: 'SAVINGS', teacherPhone: '0771000010', reason: 'Too much' }, tokens.STUDENT);
  check('Withdrawal request above balance is rejected (400)', tooMuchSavings.status === 400, 'status ' + tooMuchSavings.status);
  const otherStudentReq = await req('POST', '/api/users/' + encodeURIComponent(U.student2.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '0771000010', reason: 'Not mine' }, tokens.STUDENT);
  check('Student cannot request a withdrawal from another wallet (403)', otherStudentReq.status === 403, 'status ' + otherStudentReq.status);

  const saveReq1 = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 200, source: 'SAVINGS', teacherPhone: '0771000010', studentName: 'Student Alpha', reason: 'Books for term' }, tokens.STUDENT);
  check('Student requests a UGX 200 SAVINGS withdrawal (201)', saveReq1.status === 201 && saveReq1.data && saveReq1.data.requestId !== undefined, 'status ' + saveReq1.status);
  check('Request is PENDING and records the SAVINGS source', saveReq1.data && saveReq1.data.status === 'PENDING' && saveReq1.data.source === 'SAVINGS');
  check('Request stores normalised teacher phone 256771000010 and submitted student name', saveReq1.data && saveReq1.data.teacherPhone === '256771000010' && saveReq1.data.studentName === 'Student Alpha', saveReq1.data && JSON.stringify({ teacherPhone: saveReq1.data.teacherPhone, studentName: saveReq1.data.studentName }));
  const saveReq1Id = saveReq1.data && saveReq1.data.requestId;

  const pendingGuard = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 300, source: 'SAVINGS', teacherPhone: '0771000010', reason: 'Pending guard' }, tokens.STUDENT);
  check('Pending request amount is reserved against the balance (400)', pendingGuard.status === 400, 'status ' + pendingGuard.status);

  const playReq = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '0771000020', reason: 'School shoes' }, tokens.STUDENT);
  check('Student requests a UGX 100 PLAY withdrawal (201)', playReq.status === 201 && playReq.data && playReq.data.requestId !== undefined, 'status ' + playReq.status);
  check('PLAY request defaults to the PLAY source', playReq.data && playReq.data.source === 'PLAY' && playReq.data.status === 'PENDING');
  check('Omitted student name defaults to the student account name', playReq.data && playReq.data.studentName === 'Student Alpha' && playReq.data.teacherPhone === '256771000020', playReq.data && JSON.stringify({ studentName: playReq.data.studentName, teacherPhone: playReq.data.teacherPhone }));
  const playReqId = playReq.data && playReq.data.requestId;

  const parentLists = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/withdrawal-requests', null, tokens.PARENT);
  check('Parent lists their child withdrawal requests (200)', ok(parentLists) && arr(parentLists.data).length === 2, 'status ' + parentLists.status);
  const listedSave = ok(parentLists) ? byId(parentLists.data, saveReq1Id) : null;
  check('Request rows include student name, teacher phone, source and reason', listedSave && listedSave.student_name === 'Student Alpha' && listedSave.teacher_phone === '256771000010' && listedSave.source === 'SAVINGS' && listedSave.reason === 'Books for term' && listedSave.student_email === studentEmail && listedSave.school_code === U.codeA);
  const parentListsByPayments = await req('GET', '/api/payments/withdraw-requests', null, tokens.PARENT);
  check('Payments surface returns the same scoped requests', ok(parentListsByPayments) && arr(parentListsByPayments.data).length === 2);

  const parentStudentPath = await req('GET', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-requests', null, tokens.PARENT);
  check('Parent cannot use the student-scoped requests URL for another user (403)', parentStudentPath.status === 403, 'status ' + parentStudentPath.status);
  const studentOwnList = await req('GET', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-requests', null, tokens.STUDENT);
  check('Student sees their own requests (200)', ok(studentOwnList) && arr(studentOwnList.data).length === 2, 'status ' + studentOwnList.status);
  const studentOtherList = await req('GET', '/api/users/' + encodeURIComponent(U.student2.id) + '/withdrawal-requests', null, tokens.STUDENT);
  check('Student cannot list another student requests (403)', studentOtherList.status === 403, 'status ' + studentOtherList.status);
  const teacherLists = await req('GET', '/api/payments/withdraw-requests', null, tokens.TEACHER);
  check('Teacher cannot list withdrawal requests (403)', teacherLists.status === 403, 'status ' + teacherLists.status);
  const parentBLists = await req('GET', '/api/payments/withdraw-requests', null, tokens.PARENT_B);
  check('Unlinked parent sees no requests for this child', ok(parentBLists) && arr(parentBLists.data).length === 0);

  const unlinkedApprove = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/approve', { reason: 'Not my child' }, tokens.PARENT_B);
  check('Unlinked parent cannot approve the request (403)', unlinkedApprove.status === 403, 'status ' + unlinkedApprove.status);
  const studentApprove = await req('PUT', '/api/users/withdrawal-requests/' + encodeURIComponent(saveReq1Id) + '/approve', { action: 'approve', reason: 'Self approve' }, tokens.STUDENT);
  check('Student cannot approve their own request (403)', studentApprove.status === 403, 'status ' + studentApprove.status);
  const teacherApprove = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/approve', {}, tokens.TEACHER);
  check('Teacher cannot approve withdrawal requests (403)', teacherApprove.status === 403, 'status ' + teacherApprove.status);
  const badAction = await req('PUT', '/api/users/withdrawal-requests/' + encodeURIComponent(saveReq1Id) + '/approve', { action: 'maybe' }, tokens.PARENT);
  check('Invalid review action is rejected (400)', badAction.status === 400, 'status ' + badAction.status);

  const payoutPending = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/payout', { phone: '0770123456' }, tokens.PARENT);
  check('Payout of a PENDING request is rejected (400)', payoutPending.status === 400, 'status ' + payoutPending.status);

  const approvePlay = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/approve', { reason: 'School shoes approved' }, tokens.PARENT);
  check('Parent approves the PLAY request (200)', ok(approvePlay) && approvePlay.data && approvePlay.data.status === 'APPROVED', 'status ' + approvePlay.status);
  check('Approval computes 10% fee (UGX 10) and net UGX 90', approvePlay.data && Number(approvePlay.data.fee) === 10 && Number(approvePlay.data.netAmount) === 90);
  check('Approval deducts the UGX 100 gross from PLAY (balance UGX 2,550)', approvePlay.data && Number(approvePlay.data.newBalance) === 2550);
  const doubleApprove = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/approve', {}, tokens.PARENT);
  check('Approved request cannot be reviewed again (400)', doubleApprove.status === 400, 'status ' + doubleApprove.status);

  const rejectSave = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/reject', { reason: 'Save for next term' }, tokens.PARENT);
  check('Parent rejects the SAVINGS request (200)', ok(rejectSave) && rejectSave.data && rejectSave.data.status === 'REJECTED', 'status ' + rejectSave.status);
  check('Rejection stores the reviewer note', rejectSave.data && rejectSave.data.reason === 'Save for next term');
  const walletAfterReject = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Rejected request leaves SAVINGS unchanged at UGX 450', Number(walletAfterReject.data.savings_balance) === 450);
  const rejectAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/reject', { reason: 'Again' }, tokens.PARENT);
  check('Rejected request cannot be reviewed again (400)', rejectAgain.status === 400, 'status ' + rejectAgain.status);

  const saveReq2 = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 200, source: 'SAVINGS', teacherPhone: '0771000010', studentName: 'Student Alpha', reason: 'Books for term retry' }, tokens.STUDENT);
  check('Student resubmits a UGX 200 SAVINGS request (201)', saveReq2.status === 201 && saveReq2.data && saveReq2.data.requestId !== undefined, 'status ' + saveReq2.status);
  const saveReq2Id = saveReq2.data && saveReq2.data.requestId;
  const approveSave = await req('PUT', '/api/users/withdrawal-requests/' + encodeURIComponent(saveReq2Id) + '/approve', { action: 'approve', reason: 'Approved for books' }, tokens.PARENT);
  check('Parent approves the SAVINGS request via users surface (200)', ok(approveSave) && approveSave.data && approveSave.data.status === 'APPROVED', 'status ' + approveSave.status);
  check('Savings approval deducts gross UGX 200 (new savings UGX 250)', approveSave.data && Number(approveSave.data.newBalance) === 250 && approveSave.data.source === 'SAVINGS');
  check('Savings approval computes UGX 20 fee and UGX 180 net', approveSave.data && Number(approveSave.data.fee) === 20 && Number(approveSave.data.netAmount) === 180);
  const walletAfterApprovals = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet after approvals is UGX 2,550 play and UGX 250 savings', Number(walletAfterApprovals.data.play_balance) === 2550 && Number(walletAfterApprovals.data.savings_balance) === 250);
  const adminWalletBeforePayouts = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer wallet still holds UGX 400 before payouts', Number(adminWalletBeforePayouts.data.play_balance) === 400);

  const studentPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.STUDENT);
  check('Student cannot pay out a withdrawal (403)', studentPayout.status === 403, 'status ' + studentPayout.status);
  const teacherPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.TEACHER);
  check('Teacher cannot pay out a withdrawal (403)', teacherPayout.status === 403, 'status ' + teacherPayout.status);
  const unlinkedPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT_B);
  check('Unlinked parent cannot pay out this request (403)', unlinkedPayout.status === 403, 'status ' + unlinkedPayout.status);

  const parentPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT);
  check('Linked parent records the approved PLAY payout manually (200)', ok(parentPayout), 'status ' + parentPayout.status);
  check('Payout reports PAID with gross 100, fee 10 and net 90', parentPayout.data && parentPayout.data.status === 'PAID' && Number(parentPayout.data.grossAmount) === 100 && Number(parentPayout.data.fee) === 10 && Number(parentPayout.data.netAmount) === 90);
  check('Payout sends to normalised parent phone 256770123456', parentPayout.data && parentPayout.data.phone === '256770123456');
  check('Manual payout is recorded immediately with a payout reference', parentPayout.data && parentPayout.data.mode === 'manual' && parentPayout.data.payoutMode === 'manual' && parentPayout.data.referenceId === 'WR-PAY-' + playReqId);

  const adminWalletAfterPayout1 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee UGX 10 is credited when the payout happens (balance UGX 410)', Number(adminWalletAfterPayout1.data.play_balance) === 410);
  const payoutAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT);
  check('An already PAID request cannot be paid out twice (400)', payoutAgain.status === 400, 'status ' + payoutAgain.status);
  const adminWalletAfterPayoutAgain = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Duplicate payout attempt does not credit another fee', Number(adminWalletAfterPayoutAgain.data.play_balance) === 410);

  const adminPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq2Id) + '/payout', { phone: '0771000001' }, tokens.ADMIN);
  check('Super admin pays out the approved SAVINGS request (200)', ok(adminPayout) && adminPayout.data && adminPayout.data.status === 'PAID', 'status ' + adminPayout.status);
  check('Savings payout reports gross 200, fee 20 and net 180', adminPayout.data && Number(adminPayout.data.grossAmount) === 200 && Number(adminPayout.data.fee) === 20 && Number(adminPayout.data.netAmount) === 180);
  check('Savings manual payout records phone 256771000001 and a payout reference', adminPayout.data && adminPayout.data.mode === 'manual' && adminPayout.data.phone === '256771000001' && adminPayout.data.payoutReference === 'WR-PAY-' + saveReq2Id);
  const adminWalletFinal = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform balance is UGX 430 after both payouts', Number(adminWalletFinal.data.play_balance) === 430);

  const parentPaidList = await req('GET', '/api/payments/withdraw-requests', null, tokens.PARENT);
  const paidPlay = ok(parentPaidList) ? byId(parentPaidList.data, playReqId) : null;
  const paidSave = ok(parentPaidList) ? byId(parentPaidList.data, saveReq2Id) : null;
  check('Paid PLAY request is PAID with payout metadata', paidPlay && paidPlay.status === 'PAID' && paidPlay.payout_phone === '256770123456' && Number(paidPlay.net_amount) === 90 && Boolean(paidPlay.paid_at));
  check('Paid SAVINGS request is PAID with fee and net stored', paidSave && paidSave.status === 'PAID' && Number(paidSave.fee) === 20 && Number(paidSave.net_amount) === 180 && paidSave.payout_phone === '256771000001');

  const directStudentWithdraw = await req('POST', '/api/payments/withdraw', { userId: U.student.id, amount: 100, source: 'PLAY', phone: '0770123456' }, tokens.STUDENT);
  check('Student cannot bypass the request flow with a direct withdrawal (403)', directStudentWithdraw.status === 403, 'status ' + directStudentWithdraw.status);

  const studentTxFinal = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  const txTypes = arr(studentTxFinal.data).map(function (t) { return String(t.trans_type).toUpperCase(); });
  check('Student ledger records DEPOSIT, STAKE, QUIZ_PAYOUT, SAVINGS_REDIRECT and WITHDRAWAL entries', ['DEPOSIT', 'STAKE', 'QUIZ_PAYOUT', 'SAVINGS_REDIRECT', 'WITHDRAWAL'].every(function (type) { return txTypes.indexOf(type) !== -1; }), txTypes.join(','));
  check('Two approved withdrawals are recorded in the ledger', arr(studentTxFinal.data).filter(function (t) { return String(t.trans_type).toUpperCase() === 'WITHDRAWAL'; }).length === 2);

  /* ------------------------------------------------------------------ */
  group('9. Family chat and the 2-per-UTC-day student cap');
  /* ------------------------------------------------------------------ */

  const introQuota = await req('GET', '/api/chat/quota', null, tokens.STUDENT);
  check('Student chat quota starts at 2 remaining today', ok(introQuota) && introQuota.data && Number(introQuota.data.limit) === 2 && Number(introQuota.data.remaining) === 2, introQuota.data && JSON.stringify(introQuota.data));

  const parentMsg1 = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: 'Hello from parent' }, tokens.PARENT);
  check('Linked parent sends a chat message (200)', ok(parentMsg1) && parentMsg1.data && parentMsg1.data.chat && parentMsg1.data.chat.message === 'Hello from parent', 'status ' + parentMsg1.status);
  const parentMsg2 = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: 'Second parent message' }, tokens.PARENT);
  check('Parent can send more than two messages per day', ok(parentMsg2), 'status ' + parentMsg2.status);
  const parentQuota = await req('GET', '/api/chat/quota', null, tokens.PARENT);
  check('Students-only chat cap is reported as null for parents', ok(parentQuota) && parentQuota.data && parentQuota.data.limit === null);

  const studentRead = await req('GET', '/api/chat/messages/' + encodeURIComponent(U.parent.id), null, tokens.STUDENT);
  check('Student reads the linked parent conversation (200)', ok(studentRead) && arr(studentRead.data).length === 2, 'status ' + studentRead.status);
  check('Parent messages are marked isSender=false for the student', ok(studentRead) && arr(studentRead.data).every(function (m) { return m.isSender === false; }));

  const studentMsg1 = await req('POST', '/api/chat/messages', { receiverId: U.parent.id, message: 'Thank you parent' }, tokens.STUDENT);
  check('Student sends chat message 1 (200)', ok(studentMsg1) && studentMsg1.data && studentMsg1.data.quota && Number(studentMsg1.data.quota.remaining) === 1, 'status ' + studentMsg1.status);
  const studentMsg2 = await req('POST', '/api/chat/messages', { receiverId: U.parent.id, message: 'One more question' }, tokens.STUDENT);
  check('Student sends chat message 2 (200)', ok(studentMsg2) && studentMsg2.data && studentMsg2.data.quota && Number(studentMsg2.data.quota.remaining) === 0, 'status ' + studentMsg2.status);
  const studentMsg3 = await req('POST', '/api/chat/messages', { receiverId: U.parent.id, message: 'Third message should fail' }, tokens.STUDENT);
  check('Student third message in one UTC day is capped (429)', studentMsg3.status === 429, 'status ' + studentMsg3.status);
  check('Cap response explains the 2-per-day limit', studentMsg3.data && /2 chat messages per day/i.test(String(studentMsg3.data.message || '')) && Number(studentMsg3.data.limit) === 2);

  const quotaAfter = await req('GET', '/api/chat/quota', null, tokens.STUDENT);
  check('Student quota now reports 2 sent and 0 remaining', ok(quotaAfter) && Number(quotaAfter.data.sent) === 2 && Number(quotaAfter.data.remaining) === 0);
  const parentRead = await req('GET', '/api/chat/messages/' + encodeURIComponent(U.student.id), null, tokens.PARENT);
  check('Parent reads the full conversation of 4 messages', ok(parentRead) && arr(parentRead.data).length === 4, parentRead.data && arr(parentRead.data).length);
  check('Parent sees their own messages as isSender=true and child messages as false', ok(parentRead) && arr(parentRead.data).filter(function (m) { return m.isSender === true; }).length === 2 && arr(parentRead.data).filter(function (m) { return m.isSender === false; }).length === 2);

  const unlinkedParentMsg = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: 'Not linked' }, tokens.PARENT_B);
  check('Unlinked parent cannot message the student (403)', unlinkedParentMsg.status === 403, 'status ' + unlinkedParentMsg.status);
  const studentToUnlinked = await req('POST', '/api/chat/messages', { receiverId: U.parentB.id, message: 'Hello stranger' }, tokens.STUDENT2);
  check('Student cannot message an unlinked parent (403)', studentToUnlinked.status === 403, 'status ' + studentToUnlinked.status);
  const teacherChat = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: 'Teachers cannot use family chat' }, tokens.TEACHER);
  check('Teacher cannot use family chat (403)', teacherChat.status === 403, 'status ' + teacherChat.status);
  const parentToTeacher = await req('POST', '/api/chat/messages', { receiverId: U.teacher.id, message: 'Not a child' }, tokens.PARENT);
  check('Parent cannot chat with a teacher here (403)', parentToTeacher.status === 403, 'status ' + parentToTeacher.status);
  const emptyChat = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: '   ' }, tokens.PARENT);
  check('Empty chat message is rejected (400)', emptyChat.status === 400, 'status ' + emptyChat.status);
  const longChat = await req('POST', '/api/chat/messages', { receiverId: U.student.id, message: 'x'.repeat(1001) }, tokens.PARENT);
  check('Chat message over 1000 characters is rejected (400)', longChat.status === 400, 'status ' + longChat.status);
  const unlinkedRead = await req('GET', '/api/chat/messages/' + encodeURIComponent(U.student.id), null, tokens.PARENT_B);
  check('Unlinked parent cannot read the conversation (403)', unlinkedRead.status === 403, 'status ' + unlinkedRead.status);

  /* ------------------------------------------------------------------ */
  group('10. Platform maintenance lock permissions');
  /* ------------------------------------------------------------------ */

  const studentLock = await req('POST', '/api/admin/lock/lock', { message: 'Student should not lock' }, tokens.STUDENT);
  check('Student cannot lock the platform (403)', studentLock.status === 403, 'status ' + studentLock.status);
  const teacherLock = await req('POST', '/api/admin/lock/lock', { message: 'Teacher should not lock' }, tokens.TEACHER);
  check('Teacher cannot lock the platform (403)', teacherLock.status === 403, 'status ' + teacherLock.status);
  const ownerLock = await req('POST', '/api/admin/lock/lock', { message: 'Owner should not lock' }, tokens.OWNER);
  check('School admin cannot lock the platform (403)', ownerLock.status === 403, 'status ' + ownerLock.status);
  const anonLock = await req('POST', '/api/admin/lock/lock', { message: 'Anon should not lock' });
  check('Anonymous lock request is rejected (403)', anonLock.status === 403, 'status ' + anonLock.status);
  const anonUnlock = await req('POST', '/api/admin/lock/unlock', {});
  check('Anonymous unlock request is rejected (403)', anonUnlock.status === 403, 'status ' + anonUnlock.status);

  const adminLock = await req('POST', '/api/admin/lock/lock', { message: 'Smoke test maintenance window' }, tokens.ADMIN);
  check('Super admin can lock the platform (200)', ok(adminLock), 'status ' + adminLock.status);
  const lockedStatus = await req('GET', '/api/admin/lock/status');
  check('Public lock status reports locked', ok(lockedStatus) && lockedStatus.data && lockedStatus.data.isLocked === true);
  check('Lock status records who locked it and the message', lockedStatus.data && lockedStatus.data.lockedBy === U.admin.username && lockedStatus.data.message === 'Smoke test maintenance window');
  check('Lock status carries the fee config too', lockedStatus.data && Number(lockedStatus.data.feeConfig.parentTermFeeUgx) === 5000 && Number(lockedStatus.data.feeConfig.developerFeePercent) === 10);

  const lockedFeeInfo = await req('GET', '/api/admin/lock/fee-info');
  check('Fee info reports the locked state', ok(lockedFeeInfo) && lockedFeeInfo.data && lockedFeeInfo.data.lockStatus && lockedFeeInfo.data.lockStatus.isLocked === true);

  /* Parent term subscription gate (UGX 5,000, parents pay, linked students inherit). */
  const parentGateLocked = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT);
  check('Locked parent sees an unpaid UGX 5,000 term subscription requirement',
    ok(parentGateLocked) && parentGateLocked.data && parentGateLocked.data.isLocked === true &&
    parentGateLocked.data.gateApplies === true && parentGateLocked.data.active === false &&
    parentGateLocked.data.required === true && Number(parentGateLocked.data.amount) === 5000 &&
    parentGateLocked.data.role === 'PARENT' && parentGateLocked.data.reason === 'unpaid',
    JSON.stringify(parentGateLocked.data));
  const studentGateLocked = await req('GET', '/api/payments/subscription/status', null, tokens.STUDENT);
  check('Locked student inherits the linked parent unpaid subscription state',
    ok(studentGateLocked) && studentGateLocked.data && studentGateLocked.data.gateApplies === true &&
    studentGateLocked.data.active === false && studentGateLocked.data.required === true &&
    String(studentGateLocked.data.parentId) === String(U.parent.id) &&
    studentGateLocked.data.reason === 'parent-unpaid',
    JSON.stringify(studentGateLocked.data));
  const parentApiLocked = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT);
  check('Parent protected API is blocked with 402 SUBSCRIPTION_REQUIRED while unpaid', parentApiLocked.status === 402 && parentApiLocked.data && parentApiLocked.data.code === 'SUBSCRIPTION_REQUIRED', 'status ' + parentApiLocked.status);
  const studentApiLocked = await req('GET', '/api/quiz/subjects', null, tokens.STUDENT);
  check('Student protected API is blocked with 402 SUBSCRIPTION_REQUIRED while parent unpaid', studentApiLocked.status === 402 && studentApiLocked.data && studentApiLocked.data.code === 'SUBSCRIPTION_REQUIRED', 'status ' + studentApiLocked.status);
  const teacherApiLocked = await req('GET', '/api/quiz/subjects', null, tokens.TEACHER);
  check('Teachers are not gated by the parent subscription while locked', ok(teacherApiLocked), 'status ' + teacherApiLocked.status);
  const adminApiLocked = await req('GET', '/api/users', null, tokens.ADMIN);
  check('Super admins are not gated by the parent subscription while locked', ok(adminApiLocked), 'status ' + adminApiLocked.status);
  const studentSubscribe = await req('POST', '/api/payments/subscription', {}, tokens.STUDENT);
  check('Students cannot pay the term subscription (403)', studentSubscribe.status === 403, 'status ' + studentSubscribe.status);
  const parentBGateLocked = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT_B);
  check('A second unsubscribed parent is still required to pay', ok(parentBGateLocked) && parentBGateLocked.data && parentBGateLocked.data.active === false && parentBGateLocked.data.required === true);

  const subCheckout = await req('POST', '/api/payments/subscription', {}, tokens.PARENT);
  check('Parent starts a UGX 5,000 NardoPay term subscription (200)', ok(subCheckout) && subCheckout.data && subCheckout.data.status === 'PENDING' && subCheckout.data.provider === 'NardoPay' && Number(subCheckout.data.amount) === 5000 && subCheckout.data.currency === 'UGX', 'status ' + subCheckout.status + ' ' + JSON.stringify(subCheckout.data));
  check('Subscription checkout returns a NardoPay URL and SUB- reference', subCheckout.data && typeof subCheckout.data.checkoutUrl === 'string' && subCheckout.data.checkoutUrl.indexOf(NARDO_MOCK_ORIGIN + '/checkout/') === 0 && /^SUB-/.test(String(subCheckout.data.referenceId || '')));
  const subRef = subCheckout.data && subCheckout.data.referenceId;
  const subCreateReq = nardoMockRequests[nardoMockRequests.length - 1];
  check('Subscription create-link call sends amount 5000, parent metadata and its webhook URL',
    subCreateReq && subCreateReq.body && Number(subCreateReq.body.amount) === 5000 && subCreateReq.body.currency === 'UGX' &&
    subCreateReq.body.metadata && subCreateReq.body.metadata.parent_user_id === U.parent.id &&
    subCreateReq.body.metadata.subscription_reference === subRef && subCreateReq.body.metadata.purpose === 'parent_term_subscription' &&
    subCreateReq.body.webhook_url && subCreateReq.body.webhook_url.indexOf('/api/payments/nardo-subscription-webhook') !== -1);
  const parentGatePending = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT);
  check('Parent stays locked until the NardoPay subscription webhook arrives', ok(parentGatePending) && parentGatePending.data && parentGatePending.data.active === false);
  const parentApiPending = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT);
  check('Unconfirmed subscription checkout does not grant API access', parentApiPending.status === 402, 'status ' + parentApiPending.status);

  const subWebhookUrl = '/api/payments/nardo-subscription-webhook';
  const subWebhookBase = {
    event: 'payment.completed', status: 'completed', amount: 5000, currency: 'UGX',
    reference: 'nardo_' + subRef,
    metadata: { subscription_reference: subRef, parent_user_id: U.parent.id }
  };
  const subBadSig = await sendNardoWebhook(subWebhookUrl, subWebhookBase, NARDO_SUB_WEBHOOK_SECRET, 'f'.repeat(64));
  check('Subscription webhook with an invalid signature is rejected (401)', subBadSig.status === 401, 'status ' + subBadSig.status);
  const subWrongAmount = await sendNardoWebhook(subWebhookUrl, Object.assign({}, subWebhookBase, { amount: 4999 }), NARDO_SUB_WEBHOOK_SECRET);
  check('Subscription webhook with a wrong amount is rejected (400)', subWrongAmount.status === 400, 'status ' + subWrongAmount.status);
  const subGoodWebhook = await sendNardoWebhook(subWebhookUrl, subWebhookBase, NARDO_SUB_WEBHOOK_SECRET);
  check('Signed subscription webhook marks the parent PAID with a term and expiry',
    ok(subGoodWebhook) && subGoodWebhook.data && subGoodWebhook.data.status === 'PAID' &&
    String(subGoodWebhook.data.parentId) === String(U.parent.id) && subGoodWebhook.data.term &&
    Boolean(subGoodWebhook.data.expiresAt), JSON.stringify(subGoodWebhook.data));
  const subDupWebhook = await sendNardoWebhook(subWebhookUrl, subWebhookBase, NARDO_SUB_WEBHOOK_SECRET);
  check('Duplicate subscription webhook is idempotent', ok(subDupWebhook) && subDupWebhook.data && subDupWebhook.data.duplicate === true && subDupWebhook.data.status === 'PAID');
  const parentGateActive = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT);
  check('Paid parent is active and no longer required to pay', ok(parentGateActive) && parentGateActive.data && parentGateActive.data.active === true && parentGateActive.data.required === false && parentGateActive.data.expiresAt, JSON.stringify(parentGateActive.data));
  const studentGateActive = await req('GET', '/api/payments/subscription/status', null, tokens.STUDENT);
  check('Linked student inherits active access from the paid parent', ok(studentGateActive) && studentGateActive.data && studentGateActive.data.active === true && studentGateActive.data.required === false && studentGateActive.data.expiresAt);
  const parentApiAfterPay = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT);
  check('Paid parent regains protected API access while the platform is still locked', ok(parentApiAfterPay), 'status ' + parentApiAfterPay.status);
  const studentApiAfterPay = await req('GET', '/api/quiz/subjects', null, tokens.STUDENT);
  check('Student of a paid parent regains protected API access while still locked', ok(studentApiAfterPay), 'status ' + studentApiAfterPay.status);
  const parentBApiLocked = await req('GET', '/api/users/' + encodeURIComponent(U.parentB.id) + '/children', null, tokens.PARENT_B);
  check('Another unpaid parent remains blocked (402)', parentBApiLocked.status === 402, 'status ' + parentBApiLocked.status);
  const parentLoginGate = await login(parentEmail, parentReg.data && parentReg.data.temporaryPassword, 'PARENT');
  check('Login response includes the subscription gate state', ok(parentLoginGate) && parentLoginGate.data && parentLoginGate.data.subscription && parentLoginGate.data.subscription.isLocked === true && parentLoginGate.data.subscription.active === true, 'status ' + parentLoginGate.status);

  const parentUnlock = await req('POST', '/api/admin/lock/unlock', {}, tokens.PARENT);
  check('Parent cannot unlock the platform (403)', parentUnlock.status === 403, 'status ' + parentUnlock.status);
  const studentUnlock = await req('POST', '/api/admin/lock/unlock', {}, tokens.STUDENT);
  check('Student cannot unlock the platform (403)', studentUnlock.status === 403, 'status ' + studentUnlock.status);

  const adminUnlock = await req('POST', '/api/admin/lock/unlock', {}, tokens.ADMIN);
  check('Super admin can unlock the platform (200)', ok(adminUnlock), 'status ' + adminUnlock.status);
  const unlockedStatus = await req('GET', '/api/admin/lock/status');
  check('Public lock status is unlocked at the end', ok(unlockedStatus) && unlockedStatus.data && unlockedStatus.data.isLocked === false);
  const parentGateUnlocked = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT_B);
  check('Unlocked platform makes the subscription not required for unpaid parents', ok(parentGateUnlocked) && parentGateUnlocked.data && parentGateUnlocked.data.isLocked === false && parentGateUnlocked.data.required === false && parentGateUnlocked.data.gateApplies === false);

  /* ------------------------------------------------------------------ */
  group('11. Password resets and forgot-password flow');
  /* ------------------------------------------------------------------ */

  const studentResetsTeacher = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'Nope#2026' }, tokens.STUDENT);
  check('Student cannot reset another user password (403)', studentResetsTeacher.status === 403, 'status ' + studentResetsTeacher.status);
  const ownerResetsAdmin = await req('POST', '/api/auth/users/' + encodeURIComponent(U.admin.id) + '/reset-password', { newPassword: 'Nope#2026' }, tokens.OWNER);
  check('School admin cannot reset a super admin password (403)', ownerResetsAdmin.status === 403, 'status ' + ownerResetsAdmin.status);
  const adminResetsWeak = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'short' }, tokens.ADMIN);
  check('Admin reset with a password under 8 characters is rejected (400)', adminResetsWeak.status === 400, 'status ' + adminResetsWeak.status);

  const adminResetTeacher = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'NewTeach#2026' }, tokens.ADMIN);
  check('Super admin resets the teacher password (200)', ok(adminResetTeacher), 'status ' + adminResetTeacher.status);
  const oldTeacherLogin = await login(teacherEmail, U.teacherTempPassword, 'TEACHER');
  check('Teacher old password stops working (401)', oldTeacherLogin.status === 401, 'status ' + oldTeacherLogin.status);
  const newTeacherLogin = await login(teacherEmail, 'NewTeach#2026', 'TEACHER');
  check('Teacher signs in with the new password', ok(newTeacherLogin) && newTeacherLogin.data && newTeacherLogin.data.user.role === 'TEACHER', 'status ' + newTeacherLogin.status);

  const ownerResetTeacher = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'OwnerTeach#2026' }, tokens.OWNER);
  check('School admin can reset a teacher in their own school (200)', ok(ownerResetTeacher), 'status ' + ownerResetTeacher.status);
  const ownerBResetTeacher = await req('POST', '/api/auth/users/' + encodeURIComponent(U.teacher.id) + '/reset-password', { newPassword: 'CrossSchool#2026' }, tokens.OWNER_B);
  check('School B admin cannot reset a School A teacher (403)', ownerBResetTeacher.status === 403, 'status ' + ownerBResetTeacher.status);
  tokens.TEACHER = newTeacherLogin.data && newTeacherLogin.data.token;

  const forgotUnknown = await req('POST', '/api/auth/forgot-password', { email: 'unknown.' + suffix + '@example.com' });
  check('Forgot-password for an unknown email returns the generic 200', ok(forgotUnknown) && forgotUnknown.data && forgotUnknown.data.message, 'status ' + forgotUnknown.status);
  check('Unknown email never receives a reset code', forgotUnknown.data && forgotUnknown.data.resetCode === undefined);

  const forgotStudent = await req('POST', '/api/auth/forgot-password', { email: studentEmail });
  check('Forgot-password works without a school code (200)', ok(forgotStudent), 'status ' + forgotStudent.status);
  if (EXPOSE_RESET_CODE) {
    check('Development mode returns a six-digit reset code', forgotStudent.data && /^\d{6}$/.test(String(forgotStudent.data.resetCode || '')));
  } else {
    check('Reset code is not returned when EXPOSE_RESET_CODE is off', forgotStudent.data && forgotStudent.data.resetCode === undefined);
  }

  if (forgotStudent.data && forgotStudent.data.resetCode) {
    const realCode = String(forgotStudent.data.resetCode);
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    const badReset = await req('POST', '/api/auth/reset-password', { email: studentEmail, code: wrongCode, newPassword: 'Student#2026' });
    check('An incorrect reset code is rejected (400)', badReset.status === 400, 'status ' + badReset.status);
    const weakReset = await req('POST', '/api/auth/reset-password', { email: studentEmail, code: realCode, newPassword: 'short' });
    check('A new password under 8 characters is rejected (400)', weakReset.status === 400, 'status ' + weakReset.status);
    const goodReset = await req('POST', '/api/auth/reset-password', { email: studentEmail, code: realCode, newPassword: 'Student#2026' });
    check('Password reset with the emailed code succeeds (200)', ok(goodReset), 'status ' + goodReset.status);
    const reuseReset = await req('POST', '/api/auth/reset-password', { email: studentEmail, code: realCode, newPassword: 'Student#2027' });
    check('A used reset code cannot be reused (400)', reuseReset.status === 400, 'status ' + reuseReset.status);
    const oldStudentLogin = await login(studentEmail, U.studentTempPassword, 'STUDENT');
    check('Student old password stops working after reset (401)', oldStudentLogin.status === 401, 'status ' + oldStudentLogin.status);
    const newStudentLogin = await login(studentEmail, 'Student#2026', 'STUDENT');
    check('Student signs in with the reset password', ok(newStudentLogin) && newStudentLogin.data && newStudentLogin.data.user.role === 'STUDENT', 'status ' + newStudentLogin.status);
    if (newStudentLogin.data && newStudentLogin.data.token) tokens.STUDENT = newStudentLogin.data.token;
  } else {
    check('Reset-code flow skipped because EXPOSE_RESET_CODE is off', !EXPOSE_RESET_CODE);
  }

  /* SMS OTP + phone verification */
  const forgotMissing = await req('POST', '/api/auth/forgot-password', {});
  check('Forgot-password without an email or phone is rejected (400)', forgotMissing.status === 400, 'status ' + forgotMissing.status);
  const forgotBadPhone = await req('POST', '/api/auth/forgot-password', { identifier: '12345' });
  check('Forgot-password with an invalid phone number is rejected (400)', forgotBadPhone.status === 400, 'status ' + forgotBadPhone.status);

  const phoneStatusAnon = await req('GET', '/api/auth/phone/status');
  check('Phone verification status requires sign-in (401)', phoneStatusAnon.status === 401, 'status ' + phoneStatusAnon.status);
  const phoneStatusStudent = await req('GET', '/api/auth/phone/status', null, tokens.STUDENT);
  check('Student phone verification status starts unverified', ok(phoneStatusStudent) && phoneStatusStudent.data && phoneStatusStudent.data.phone_verified === false, JSON.stringify(phoneStatusStudent.data));
  const phoneSendInvalid = await req('POST', '/api/auth/phone/send-code', { phoneNumber: '123' }, tokens.STUDENT);
  check('Phone verification rejects an invalid phone number (400)', phoneSendInvalid.status === 400, 'status ' + phoneSendInvalid.status);
  const phoneVerifyMalformed = await req('POST', '/api/auth/phone/verify', { code: 'abc' }, tokens.STUDENT);
  check('Phone verification rejects a malformed code (400)', phoneVerifyMalformed.status === 400, 'status ' + phoneVerifyMalformed.status);

  const smsStatusStudent = await req('GET', '/api/auth/sms/status', null, tokens.STUDENT);
  check('SMS provider status is restricted to super admins (403)', smsStatusStudent.status === 403, 'status ' + smsStatusStudent.status);
  const smsStatusAdmin = await req('GET', '/api/auth/sms/status', null, tokens.ADMIN);
  check('Super admin can read SMS provider status (200)', ok(smsStatusAdmin) && smsStatusAdmin.data && typeof smsStatusAdmin.data.configured === 'boolean', 'status ' + smsStatusAdmin.status);
  const smsTestStudent = await req('POST', '/api/auth/sms/test', { phoneNumber: '0771000099' }, tokens.STUDENT);
  check('SMS test send is restricted to super admins (403)', smsTestStudent.status === 403, 'status ' + smsTestStudent.status);

  if (!SMS_LIVE && EXPOSE_RESET_CODE) {
    const forgotByPhone = await req('POST', '/api/auth/forgot-password', { phone: '0771000001' });
    check('Forgot-password accepts a registered phone number (200)', ok(forgotByPhone) && forgotByPhone.data && /^\d{6}$/.test(String(forgotByPhone.data.resetCode || '')), 'status ' + forgotByPhone.status);
    if (forgotByPhone.data && forgotByPhone.data.resetCode) {
      const phoneCode = String(forgotByPhone.data.resetCode);
      const phoneReset = await req('POST', '/api/auth/reset-password', { phone: '0771000001', code: phoneCode, newPassword: 'Parent#2026' });
      check('Password reset works with a phone number + SMS code (200)', ok(phoneReset), 'status ' + phoneReset.status);
      const parentNewLogin = await login(parentEmail, 'Parent#2026', 'PARENT');
      check('Parent signs in with the SMS-reset password', ok(parentNewLogin) && parentNewLogin.data && parentNewLogin.data.user.role === 'PARENT', 'status ' + parentNewLogin.status);
    }

    const sendPhoneCode = await req('POST', '/api/auth/phone/send-code', { phoneNumber: '0771000099' }, tokens.STUDENT);
    check('Phone verification sends a 6-digit SMS code', ok(sendPhoneCode) && sendPhoneCode.data && /^\d{6}$/.test(String(sendPhoneCode.data.code || '')) && sendPhoneCode.data.phone === '+256 771 *** 099', 'status ' + sendPhoneCode.status + ' ' + (sendPhoneCode.data && sendPhoneCode.data.delivery));
    if (sendPhoneCode.data && sendPhoneCode.data.code) {
      const verifyCode = String(sendPhoneCode.data.code);
      const wrongPhoneCode = verifyCode === '000000' ? '111111' : '000000';
      const badVerify = await req('POST', '/api/auth/phone/verify', { code: wrongPhoneCode }, tokens.STUDENT);
      check('Wrong SMS verification code is rejected (400)', badVerify.status === 400, 'status ' + badVerify.status);
      const goodVerify = await req('POST', '/api/auth/phone/verify', { code: verifyCode }, tokens.STUDENT);
      check('Correct SMS code verifies the phone number (200)', ok(goodVerify) && goodVerify.data && goodVerify.data.user && goodVerify.data.user.phone_verified === true && goodVerify.data.user.phone_number === '256771000099', 'status ' + goodVerify.status);
      const reusePhoneCode = await req('POST', '/api/auth/phone/verify', { code: verifyCode }, tokens.STUDENT);
      check('Used SMS verification code cannot be reused (400)', reusePhoneCode.status === 400, 'status ' + reusePhoneCode.status);
      const verifiedStatus = await req('GET', '/api/auth/phone/status', null, tokens.STUDENT);
      check('Phone status reports the number verified', ok(verifiedStatus) && verifiedStatus.data && verifiedStatus.data.phone_verified === true && verifiedStatus.data.phone_number === '256771000099', JSON.stringify(verifiedStatus.data));
      const verifiedMe = await req('GET', '/api/auth/me', null, tokens.STUDENT);
      check('Auth /me exposes phone_verified true', ok(verifiedMe) && verifiedMe.data && verifiedMe.data.user && verifiedMe.data.user.phone_verified === true, verifiedMe.data && JSON.stringify(verifiedMe.data.user));
    }
  } else {
    check('Live SMS sending checks skipped to avoid real messages/charges', SMS_LIVE || !EXPOSE_RESET_CODE);
  }

  /* ------------------------------------------------------------------ */
  group('12. Final dashboards, developer ledger and school reports');
  /* ------------------------------------------------------------------ */

  const summary = await req('GET', '/api/dashboard/summary', null, tokens.ADMIN);
  check('Final dashboard summary loads (200)', ok(summary), 'status ' + summary.status);
  const counts = (summary.data && summary.data.counts) || {};
  check('Summary counts 9 users, 2 schools, 3 students and no pending accounts',
    Number(counts.users) === 9 && Number(counts.schools) === 2 && Number(counts.students) === 3 && Number(counts.teachers) === 1 &&
    Number(counts.parents) === 2 && Number(counts.schoolAdmins) === 2 && Number(counts.admins) === 1 &&
    Number(counts.pendingSchools) === 0 && Number(counts.pendingUsers) === 0,
    JSON.stringify(counts));
  check('Summary totals match the ledger (staked 1500, savings 250, payouts 2350, dev fees 430)',
    Number(summary.data.totalStaked) === 1500 && Number(summary.data.totalSavings) === 250 &&
    Number(summary.data.totalPayouts) === 2350 && Number(summary.data.totalDevFees) === 430,
    summary.data && JSON.stringify({ staked: summary.data.totalStaked, savings: summary.data.totalSavings, payouts: summary.data.totalPayouts, dev: summary.data.totalDevFees }));
  check('Summary counts 3 attempts and 3 graded attempts', Number(counts.attempts) === 3 && Number(counts.gradedAttempts) === 3);
  check('Summary average score is 60%', Number(summary.data.avgScores) === 60, summary.data && summary.data.avgScores);
  const top = arr(summary.data && summary.data.topStudents);
  check('Top students list contains Student Alpha with 3 attempts', top.length === 1 && String(top[0].id) === String(U.student.id) && Number(top[0].attempts) === 3 && Number(top[0].bestScore) === 100, JSON.stringify(top.map(function (t) { return { id: t.id, attempts: t.attempts, avg: t.avgScore }; })));
  check('Top student wallet reflects play 2550 and savings 250', top[0] && Number(top[0].play_balance) === 2550 && Number(top[0].savings_balance) === 250);

  const developer = await req('GET', '/api/dashboard/developer', null, tokens.ADMIN);
  check('Developer dashboard returns 10% fee stats (6 fees totalling UGX 430)', ok(developer) && developer.data && Number(developer.data.totalDevFees) === 430 && Number(developer.data.feeCount) === 6 && Number(developer.data.developerFeePercent) === 10, 'status ' + developer.status);
  check('Developer platform wallet balance is UGX 430', developer.data && Number(developer.data.platformWalletBalance) === 430);
  check('Developer fee config is reported correctly', developer.data && developer.data.feeConfig && Number(developer.data.feeConfig.parentTermFeeUgx) === 5000 && Number(developer.data.feeConfig.developerFeePercent) === 10);

  const devLogs = await req('GET', '/api/dashboard/developer/logs', null, tokens.ADMIN);
  const logRows = arr(devLogs.data);
  check('Developer log lists all 6 DEV_FEE transactions', ok(devLogs) && logRows.length === 6 && logRows.every(function (t) { return String(t.trans_type).toUpperCase() === 'DEV_FEE'; }));
  const feeAmounts = logRows.map(function (t) { return Number(t.amount); }).sort(function (a, b) { return a - b; });
  check('Fee ledger amounts are 10, 20, 50, 50, 100 and 200', JSON.stringify(feeAmounts) === JSON.stringify([10, 20, 50, 50, 100, 200]), JSON.stringify(feeAmounts));
  check('Developer logs are enriched with the platform wallet owner', logRows.every(function (t) { return t.user_name === U.admin.username && t.wallet_user_id === U.admin.id; }));
  check('Fee ledger references are unique', new Set(logRows.map(function (t) { return t.reference_text; })).size === 6);

  const adminTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id) + '/transactions', null, tokens.ADMIN);
  check('Platform wallet ledger contains only the 6 developer fees', ok(adminTx) && arr(adminTx.data).length === 6 && arr(adminTx.data).every(function (t) { return String(t.trans_type).toUpperCase() === 'DEV_FEE'; }));
  check('Platform wallet transaction total equals UGX 430', ok(adminTx) && arr(adminTx.data).reduce(function (sum, t) { return sum + Number(t.amount); }, 0) === 430);

  const studentTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.PARENT);
  const withdrawalTxs = arr(studentTx.data).filter(function (t) { return String(t.trans_type).toUpperCase() === 'WITHDRAWAL'; });
  check('Parent sees the two WITHDRAWAL ledger entries at gross amounts', ok(studentTx) && withdrawalTxs.length === 2 && withdrawalTxs.some(function (t) { return Number(t.amount) === 100; }) && withdrawalTxs.some(function (t) { return Number(t.amount) === 200; }));
  check('Withdrawal ledger entries describe the 10% developer fee', withdrawalTxs.every(function (t) { return /10% developer fee/i.test(String(t.description || '')); }));

  const adminSchools = await req('GET', '/api/schools', null, tokens.ADMIN);
  const schoolARow = ok(adminSchools) ? arr(adminSchools.data).find(function (s) { return s.code === U.codeA; }) : null;
  check('Admin school list shows School A approved with 6 members and 3 students', schoolARow && schoolARow.approved === true && Number(schoolARow.member_count) === 6 && Number(schoolARow.student_count) === 3 && schoolARow.owner_email === ownerAEmail, schoolARow && JSON.stringify({ members: schoolARow.member_count, students: schoolARow.student_count }));
  check('Admin school list never leaks password hashes', ok(adminSchools) && !hasPasswordField(adminSchools.data));

  const report = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.ADMIN);
  check('School A report loads for the super admin (200)', ok(report) && report.data && report.data.school && report.data.school.code === U.codeA, 'status ' + report.status);
  const totals = (report.data && report.data.totals) || {};
  check('Report totals reflect 3 students, 3 graded attempts, staked 1500, payouts 2350, savings 250', Number(totals.students) === 3 && Number(totals.gradedAttempts) === 3 && Number(totals.totalStaked) === 1500 && Number(totals.totalPayouts) === 2350 && Number(totals.totalSavings) === 250, JSON.stringify(totals));
  check('Report attempts developer fees total UGX 200', Number(totals.totalDevFees) === 200);
  const rankings = arr(report.data && report.data.rankings);
  check('Rankings put Student Alpha first with 60% average', rankings.length === 3 && String(rankings[0].student_id) === String(U.student.id) && rankings[0].rank === 1 && Number(rankings[0].avgScore) === 60, JSON.stringify(rankings.map(function (r) { return { rank: r.rank, avg: r.avgScore }; })));
  check('Subject performance includes Mathematics with 3 attempts', arr(report.data && report.data.subjectPerformance).some(function (s) { return s.subject_name === 'Mathematics' && Number(s.attempts) === 3 && Number(s.avgScore) === 60; }));

  const reportOwner = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.OWNER);
  check('School admin can read their own school report (200)', ok(reportOwner), 'status ' + reportOwner.status);
  const reportTeacher = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.TEACHER);
  check('Teacher can read their school report (200)', ok(reportTeacher), 'status ' + reportTeacher.status);
  const reportParent = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.PARENT);
  check('Parent cannot read school reports (403)', reportParent.status === 403, 'status ' + reportParent.status);
  const reportStudent = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.STUDENT);
  check('Student cannot read school reports (403)', reportStudent.status === 403, 'status ' + reportStudent.status);
  const reportOtherSchool = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.OWNER_B);
  check('School B admin cannot read School A reports (403)', reportOtherSchool.status === 403, 'status ' + reportOtherSchool.status);
  const reportRanking = await req('GET', '/api/reports/student/rankings/' + encodeURIComponent(U.codeA), null, tokens.ADMIN);
  check('Rankings endpoint returns all 3 students', ok(reportRanking) && arr(reportRanking.data).length === 3);
  const reportMissing = await req('GET', '/api/reports/SCH-999', null, tokens.ADMIN);
  check('Report for an unknown school returns 404', reportMissing.status === 404, 'status ' + reportMissing.status);

  /* ------------------------------------------------------------------ */
  group('13. Finance super admin: school-scoped deposits, reviews and payouts');
  /* ------------------------------------------------------------------ */

  const financeEmail = 'finance.a.' + suffix + '@example.com';
  const gammaEmail = 'student.gamma.' + suffix + '@example.com';
  const ownerCreatesFinance = await req('POST', '/api/users/register', { username: 'Rogue Finance', email: 'rogue.finance.' + suffix + '@example.com', role: 'FINANCE_ADMIN', schoolCode: U.codeA }, tokens.OWNER);
  check('School admin cannot create a finance super admin (403)', ownerCreatesFinance.status === 403, 'status ' + ownerCreatesFinance.status);
  const financeNoSchool = await req('POST', '/api/users/register', { username: 'Finance No School', email: 'finance.noschool.' + suffix + '@example.com', role: 'FINANCE_ADMIN' }, tokens.ADMIN);
  check('Finance super admin requires a selected school (400)', financeNoSchool.status === 400, 'status ' + financeNoSchool.status);
  const financeReg = await req('POST', '/api/users/register', { username: 'Finance Alpha', email: financeEmail, role: 'FINANCE_ADMIN', schoolCode: U.codeA }, tokens.ADMIN);
  check('Super admin creates a finance admin for School A (201)', financeReg.status === 201 && financeReg.data && financeReg.data.user && financeReg.data.user.role === 'FINANCE_ADMIN' && financeReg.data.user.school_code === U.codeA && typeof financeReg.data.temporaryPassword === 'string', 'status ' + financeReg.status);
  U.finance = financeReg.data && financeReg.data.user;

  const financeWrongSchool = await login(financeEmail, financeReg.data && financeReg.data.temporaryPassword, 'FINANCE_ADMIN', U.codeB);
  check('Finance admin cannot sign in with another school code (401)', financeWrongSchool.status === 401, 'status ' + financeWrongSchool.status);
  const financeWrongRole = await login(financeEmail, financeReg.data && financeReg.data.temporaryPassword, 'ADMIN', U.codeA);
  check('Finance admin cannot sign in with a different role (401)', financeWrongRole.status === 401, 'status ' + financeWrongRole.status);
  const financeLogin = await login(financeEmail, financeReg.data && financeReg.data.temporaryPassword, 'FINANCE_ADMIN', U.codeA);
  check('Finance admin signs in for their selected school', ok(financeLogin) && financeLogin.data && financeLogin.data.user && financeLogin.data.user.role === 'FINANCE_ADMIN' && financeLogin.data.user.school_code === U.codeA, 'status ' + financeLogin.status);
  tokens.FINANCE = financeLogin.data && financeLogin.data.token;

  const financeUsers = await req('GET', '/api/users', null, tokens.FINANCE);
  const financeUserRows = ok(financeUsers) ? arr(financeUsers.data) : [];
  check('Finance admin user list is scoped to School A', ok(financeUsers) && financeUserRows.length === 7 && financeUserRows.every(function (u) { return u.school_code === U.codeA; }) && !financeUserRows.some(function (u) { return u.email === ownerBEmail || u.id === U.parentB.id; }), 'count ' + financeUserRows.length);
  check('Finance admin sees School A students and wallets', financeUserRows.some(function (u) { return u.id === U.student2.id; }) && financeUserRows.some(function (u) { return u.id === U.student.id; }));
  const financeOwnSchoolView = await req('GET', '/api/schools/' + encodeURIComponent(U.codeA), null, tokens.FINANCE);
  check('Finance admin can read their selected school (200)', ok(financeOwnSchoolView) && financeOwnSchoolView.data && financeOwnSchoolView.data.code === U.codeA, 'status ' + financeOwnSchoolView.status);
  const financeOtherSchoolView = await req('GET', '/api/schools/' + encodeURIComponent(U.codeB), null, tokens.FINANCE);
  check('Finance admin cannot read another school (403)', financeOtherSchoolView.status === 403, 'status ' + financeOtherSchoolView.status);
  const financeReadsStudentWallet = await req('GET', '/api/users/' + encodeURIComponent(U.student.id) + '/wallet', null, tokens.FINANCE);
  check('Finance admin can view a School A student wallet (200)', ok(financeReadsStudentWallet) && Number(financeReadsStudentWallet.data.play_balance) === 2550 && Number(financeReadsStudentWallet.data.savings_balance) === 250, 'status ' + financeReadsStudentWallet.status);
  const financeReadsOtherWallet = await req('GET', '/api/wallet/' + encodeURIComponent(U.parentB.id), null, tokens.FINANCE);
  check('Finance admin cannot view a School B wallet (403)', financeReadsOtherWallet.status === 403, 'status ' + financeReadsOtherWallet.status);
  const financeSummary = await req('GET', '/api/dashboard/summary', null, tokens.FINANCE);
  check('Finance admin cannot access the platform super-admin dashboard (403)', financeSummary.status === 403, 'status ' + financeSummary.status);
  const financeCreatesUser = await req('POST', '/api/users/register', { username: 'Finance Made', email: 'finance.made.' + suffix + '@example.com', role: 'STUDENT', schoolCode: U.codeA }, tokens.FINANCE);
  check('Finance admin cannot create user accounts (403)', financeCreatesUser.status === 403, 'status ' + financeCreatesUser.status);

  const financeOldDepositStatus = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.FINANCE);
  check('Finance admin can check a same-school deposit initiated by someone else (200)', ok(financeOldDepositStatus) && financeOldDepositStatus.data && financeOldDepositStatus.data.status === 'SUCCESSFUL', 'status ' + financeOldDepositStatus.status);

  const financeCrossDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.parentB.id, amount: 1000 }, tokens.FINANCE);
  check('Finance admin cannot deposit into a School B wallet (403)', financeCrossDeposit.status === 403, 'status ' + financeCrossDeposit.status);
  const financeDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student2.id, amount: 1000, currency: 'UGX' }, tokens.FINANCE);
  check('Finance admin starts a UGX 1,000 NardoPay deposit for a School A student (200)', ok(financeDeposit) && financeDeposit.data && financeDeposit.data.status === 'PENDING' && financeDeposit.data.mode === 'live', 'status ' + financeDeposit.status);
  check('Finance deposit quotes UGX 900 net after the UGX 100 developer fee', financeDeposit.data && Number(financeDeposit.data.fee) === 100 && Number(financeDeposit.data.netAmount) === 900);
  const financeDepositRef = financeDeposit.data && financeDeposit.data.referenceId;
  const financeWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.completed', status: 'completed', amount: 1000, currency: 'UGX',
    reference: 'nardo_' + financeDepositRef,
    metadata: { deposit_reference: financeDepositRef, user_id: U.student2.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed NardoPay webhook credits the finance deposit', ok(financeWebhook) && financeWebhook.data && financeWebhook.data.credited === true && Number(financeWebhook.data.newBalance) === 900, JSON.stringify(financeWebhook.data));
  const financeStatus = await req('POST', '/api/payments/status', { referenceId: financeDepositRef }, tokens.FINANCE);
  check('Finance admin can check their own deposit status (200)', ok(financeStatus) && financeStatus.data && financeStatus.data.status === 'SUCCESSFUL' && Number(financeStatus.data.newBalance) === 900 && financeStatus.data.credited === true, 'status ' + financeStatus.status);
  const devWalletAfterFinanceDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee wallet rises to UGX 530 after the finance deposit', Number(devWalletAfterFinanceDeposit.data.play_balance) === 530);

  const gammaReg = await req('POST', '/api/users/register', { username: 'Student Gamma', email: gammaEmail, role: 'STUDENT', schoolCode: U.codeB, className: 'S.1 East' }, tokens.ADMIN);
  check('Super admin creates a School B student for scoping checks (201)', gammaReg.status === 201 && gammaReg.data && gammaReg.data.user && gammaReg.data.user.school_code === U.codeB, 'status ' + gammaReg.status);
  const gammaLogin = await login(gammaEmail, gammaReg.data && gammaReg.data.temporaryPassword, 'STUDENT', U.codeB);
  check('School B student signs in', ok(gammaLogin) && gammaLogin.data && gammaLogin.data.token, 'status ' + gammaLogin.status);
  const gammaToken = gammaLogin.data && gammaLogin.data.token;
  const gammaUserId = gammaReg.data && gammaReg.data.user && gammaReg.data.user.id;
  const gammaDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: gammaUserId, amount: 100, currency: 'UGX' }, tokens.ADMIN);
  check('Super admin starts a UGX 100 NardoPay deposit for the School B student (200)', ok(gammaDeposit) && gammaDeposit.data && gammaDeposit.data.status === 'PENDING', 'status ' + gammaDeposit.status);
  const gammaWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.completed', status: 'completed', amount: 100, currency: 'UGX',
    reference: 'nardo_' + (gammaDeposit.data && gammaDeposit.data.referenceId),
    metadata: { deposit_reference: gammaDeposit.data && gammaDeposit.data.referenceId, user_id: gammaUserId }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed webhook credits the School B student UGX 90 net', ok(gammaWebhook) && gammaWebhook.data && gammaWebhook.data.credited === true && Number(gammaWebhook.data.newBalance) === 90, JSON.stringify(gammaWebhook.data));
  const financeCrossStatus = await req('POST', '/api/payments/status', { referenceId: gammaDeposit.data && gammaDeposit.data.referenceId }, tokens.FINANCE);
  check('Finance admin cannot check a School B deposit status (403)', financeCrossStatus.status === 403, 'status ' + financeCrossStatus.status);
  const gammaRequest = await req('POST', '/api/users/' + encodeURIComponent(gammaReg.data && gammaReg.data.user.id) + '/withdrawal-request', { amount: 50, source: 'PLAY', teacherPhone: '0771000052', studentName: 'Student Gamma', reason: 'School B request' }, gammaToken);
  check('School B student submits a withdrawal request (201)', gammaRequest.status === 201 && gammaRequest.data && gammaRequest.data.requestId !== undefined, 'status ' + gammaRequest.status);
  const gammaRequestId = gammaRequest.data && gammaRequest.data.requestId;

  const financeRequest = await req('POST', '/api/users/' + encodeURIComponent(U.student2.id) + '/withdrawal-request', { amount: 300, source: 'PLAY', teacherPhone: '0771000055', studentName: 'Student Beta', reason: 'Finance payout test' }, tokens.STUDENT2);
  check('School A student submits a UGX 300 withdrawal request with teacher phone (201)', financeRequest.status === 201 && financeRequest.data && financeRequest.data.requestId !== undefined && financeRequest.data.teacherPhone === '256771000055' && financeRequest.data.studentName === 'Student Beta', 'status ' + financeRequest.status);
  const financeRequestId = financeRequest.data && financeRequest.data.requestId;

  const financeReqList = await req('GET', '/api/payments/withdraw-requests', null, tokens.FINANCE);
  const financeReqRows = ok(financeReqList) ? arr(financeReqList.data) : [];
  const financeReqRow = financeReqRows.find(function (r) { return String(r.id) === String(financeRequestId); }) || null;
  check('Finance admin withdrawal list is scoped to School A only', ok(financeReqList) && financeReqRows.length > 0 && financeReqRows.every(function (r) { return r.school_code === U.codeA; }) && !financeReqRows.some(function (r) { return String(r.id) === String(gammaRequestId); }), 'count ' + financeReqRows.length);
  check('Finance admin sees submitted student name and teacher phone on the request', financeReqRow && financeReqRow.student_name === 'Student Beta' && financeReqRow.student_account_name === 'Student Beta' && financeReqRow.teacher_phone === '256771000055' && financeReqRow.status === 'PENDING');
  const financeCrossReview = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(gammaRequestId) + '/approve', { reason: 'Not my school' }, tokens.FINANCE);
  check('Finance admin cannot approve another school withdrawal request (403)', financeCrossReview.status === 403, 'status ' + financeCrossReview.status);
  const financeCrossPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(gammaRequestId) + '/payout', { phone: '0771000052' }, tokens.FINANCE);
  check('Finance admin cannot pay out another school withdrawal request (403)', financeCrossPayout.status === 403, 'status ' + financeCrossPayout.status);

  const financeApprove = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRequestId) + '/approve', { reason: 'Approved by finance' }, tokens.FINANCE);
  check('Finance admin approves a same-school withdrawal request (200)', ok(financeApprove) && financeApprove.data && financeApprove.data.status === 'APPROVED', 'status ' + financeApprove.status);
  check('Finance approval deducts UGX 300 gross (balance UGX 600), fee UGX 30 and net UGX 270', financeApprove.data && Number(financeApprove.data.newBalance) === 600 && Number(financeApprove.data.fee) === 30 && Number(financeApprove.data.netAmount) === 270);
  const financeApproveAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRequestId) + '/approve', {}, tokens.FINANCE);
  check('Finance admin cannot review an already approved request (400)', financeApproveAgain.status === 400, 'status ' + financeApproveAgain.status);
  const financePayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRequestId) + '/payout', { phone: '0771000055' }, tokens.FINANCE);
  check('Finance admin records the approved withdrawal payout manually (200)', ok(financePayout) && financePayout.data && financePayout.data.status === 'PAID' && financePayout.data.mode === 'manual', 'status ' + financePayout.status);
  check('Finance payout reports gross 300, fee 30, net 270 and teacher phone 256771000055', financePayout.data && Number(financePayout.data.grossAmount) === 300 && Number(financePayout.data.fee) === 30 && Number(financePayout.data.netAmount) === 270 && financePayout.data.phone === '256771000055' && financePayout.data.payoutMode === 'manual');
  const financePaidRowList = await req('GET', '/api/payments/withdraw-requests', null, tokens.FINANCE);
  const financePaidRow = ok(financePaidRowList) ? byId(financePaidRowList.data, financeRequestId) : null;
  check('Finance-admin paid request stores PAID, net and payout phone', financePaidRow && financePaidRow.status === 'PAID' && Number(financePaidRow.fee) === 30 && Number(financePaidRow.net_amount) === 270 && financePaidRow.payout_phone === '256771000055' && financePaidRow.teacher_phone === '256771000055' && financePaidRow.reviewer_name === 'Finance Alpha');

  const financeRejectRequest = await req('POST', '/api/users/' + encodeURIComponent(U.student2.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '0771000056', studentName: 'Student Beta', reason: 'Reject test' }, tokens.STUDENT2);
  check('School A student submits a second request for finance rejection (201)', financeRejectRequest.status === 201 && financeRejectRequest.data && financeRejectRequest.data.requestId !== undefined, 'status ' + financeRejectRequest.status);
  const financeRejectId = financeRejectRequest.data && financeRejectRequest.data.requestId;
  const financeReject = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRejectId) + '/reject', { reason: 'Missing receipt' }, tokens.FINANCE);
  check('Finance admin rejects a same-school withdrawal request with a reason (200)', ok(financeReject) && financeReject.data && financeReject.data.status === 'REJECTED' && financeReject.data.reason === 'Missing receipt', 'status ' + financeReject.status);
  const financeWalletAfter = await req('GET', '/api/users/' + encodeURIComponent(U.student2.id) + '/wallet', null, tokens.FINANCE);
  check('Rejected request leaves student2 balance at UGX 600 after the paid withdrawal', ok(financeWalletAfter) && Number(financeWalletAfter.data.play_balance) === 600 && Number(financeWalletAfter.data.savings_balance) === 0, 'status ' + financeWalletAfter.status);

  const financeDevSummary = await req('GET', '/api/dashboard/developer', null, tokens.ADMIN);
  check('Developer ledger records 9 fee events totalling UGX 570 after finance flows', ok(financeDevSummary) && Number(financeDevSummary.data.feeCount) === 9 && Number(financeDevSummary.data.totalDevFees) === 570 && Number(financeDevSummary.data.platformWalletBalance) === 570, financeDevSummary.data && JSON.stringify({ feeCount: financeDevSummary.data.feeCount, totalDevFees: financeDevSummary.data.totalDevFees, balance: financeDevSummary.data.platformWalletBalance }));
  const financeAdminSummaryCheck = await req('GET', '/api/users', null, tokens.FINANCE);
  check('Finance admin remains scoped after processing flows', ok(financeAdminSummaryCheck) && arr(financeAdminSummaryCheck.data).every(function (u) { return u.school_code === U.codeA; }));

  const logout = await req('POST', '/api/auth/logout', {}, tokens.ADMIN);
  check('Logout endpoint responds successfully', ok(logout), 'status ' + logout.status);

  await stopNardoMock();

  /* ------------------------------------------------------------------ */
  console.log('\n' + '='.repeat(64));
  console.log('Smoke test complete: ' + passed + ' passed, ' + failed + ' failed, ' + (passed + failed) + ' checks.');
  console.log('Finished: ' + new Date().toISOString());
  console.log('='.repeat(64));

  if (failed > 0) process.exitCode = 1;
}

main().catch(function (err) {
  console.error('\nSmoke test crashed: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
