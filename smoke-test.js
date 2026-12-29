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
const formMailer = require('./formMailer');

const BASE = String(process.env.SMOKE_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const NARDO_MOCK_PORT = parseInt(process.env.SMOKE_NARDO_MOCK_PORT || '43111', 10);
const NARDO_MOCK_ORIGIN = 'http://127.0.0.1:' + NARDO_MOCK_PORT;
/* The checkout response and webhook events must match the NardoPay API key
 * mode: np_live_ keys only accept livemode=true, np_test_ keys only false. */
const NARDO_API_KEY = String(process.env.NARDOPAY_API_KEY || '').trim();
const NARDO_LIVEMODE = /^np_test_/i.test(NARDO_API_KEY) ? false : true;
let nardoMockMode = 'ok';
const NARDO_WEBHOOK_SECRET = String(process.env.NARDOPAY_WEBHOOK_SECRET || '').trim();
const NARDO_SUB_WEBHOOK_SECRET = String(
  process.env.NARDOPAY_SUBSCRIPTION_WEBHOOK_SECRET || process.env.NARDOPAY_WEBHOOK_SECRET || ''
).trim();
let nardoMockServer = null;
const nardoMockRequests = [];
const FORM_MOCK_PORT = parseInt(process.env.SMOKE_FORM_MOCK_PORT || '43112', 10);
const FORM_MOCK_ORIGIN = 'http://127.0.0.1:' + FORM_MOCK_PORT;
let formMockServer = null;
const formMockRequests = [];
const PANDORA_MOCK_PORT = parseInt(process.env.SMOKE_PANDORA_MOCK_PORT || '43113', 10);
const PANDORA_MOCK_ORIGIN = 'http://127.0.0.1:' + PANDORA_MOCK_PORT;
const PANDORA_API_KEY = String(process.env.PANDORAPAY_API_KEY || '').trim();
const PANDORA_WEBHOOK_TOKEN = String(process.env.PANDORAPAY_WEBHOOK_TOKEN || '').trim();
const PANDORA_WEBHOOK_URL = String(process.env.PANDORAPAY_WEBHOOK_URL || '').trim();
const PANDORA_API_URL = String(process.env.PANDORAPAY_API_URL || '').trim();
const PANDORA_MOCK_ACTIVE = Boolean(PANDORA_API_KEY && PANDORA_WEBHOOK_TOKEN && PANDORA_WEBHOOK_URL &&
  PANDORA_API_URL.indexOf(PANDORA_MOCK_ORIGIN + '/') === 0);
let pandoraMockMode = 'ok';
let pandoraMockServer = null;
const pandoraMockRequests = [];

function startPandoraMock() {
  return new Promise(function (resolve) {
    pandoraMockServer = http.createServer(function (httpReq, httpRes) {
      let raw = '';
      httpReq.on('data', function (chunk) { raw += chunk; });
      httpReq.on('end', function () {
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = null; }
        pandoraMockRequests.push({ method: httpReq.method, url: httpReq.url, headers: httpReq.headers, body: parsed });
        if (httpReq.method === 'POST' && httpReq.url === '/mobile-money') {
          if (pandoraMockMode === 'provider-error') {
            httpRes.writeHead(400, { 'Content-Type': 'application/json' });
            httpRes.end(JSON.stringify({ statusCode: 400, success: false, messages: ['Merchant account not configured'], data: [] }));
            return;
          }
          const ref = String((parsed && parsed.transaction_ref) || 'PP-MOCK');
          const amount = Number(parsed && parsed.amount) || 0;
          const item = {
            status: pandoraMockMode === 'failed-response' ? 'failed' : 'processing',
            transaction_reference: 'PP-PROV-' + ref,
            amount: amount.toFixed(2),
            transaction_charge: '35.00',
            narrative: parsed && parsed.narrative,
            callback_url: parsed && parsed.callback_url,
            sub_account: 'Schoolar Hub UG',
            transaction_type: 'Deposit',
            network: 'MTN UG',
            processing_method: 'mobile_money',
            initiated_at: new Date().toISOString(),
            processed_on: null
          };
          if (pandoraMockMode === 'amount-mismatch') item.amount = (amount + 1).toFixed(2);
          else if (pandoraMockMode === 'missing-reference') delete item.transaction_reference;
          else if (pandoraMockMode === 'bad-status') item.status = 'queued';
          httpRes.writeHead(200, { 'Content-Type': 'application/json' });
          httpRes.end(JSON.stringify({ statusCode: 200, success: true, messages: ['Mobile money request initiated'], data: [item] }));
          return;
        }
        httpRes.writeHead(404, { 'Content-Type': 'application/json' });
        httpRes.end(JSON.stringify({ success: false, message: 'Not found' }));
      });
    });
    pandoraMockServer.on('error', function (err) {
      console.log('PandoraPay mock server error: ' + err.message);
      resolve(false);
    });
    pandoraMockServer.listen(PANDORA_MOCK_PORT, '127.0.0.1', function () { resolve(true); });
  });
}

function stopPandoraMock() {
  return new Promise(function (resolve) {
    if (!pandoraMockServer) return resolve();
    pandoraMockServer.close(function () { resolve(); });
  });
}

async function sendPandoraWebhook(payload, options) {
  const opts = options || {};
  let query = '';
  if (opts.token !== null) {
    const token = opts.token === undefined ? PANDORA_WEBHOOK_TOKEN : opts.token;
    if (token) query = '?token=' + encodeURIComponent(token);
  }
  const raw = opts.raw !== undefined ? opts.raw : JSON.stringify(payload);
  try {
    const res = await fetch(BASE + '/api/payments/pandora-webhook' + query, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: raw
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    return { status: res.status, data: data, text: text };
  } catch (err) {
    return { status: 0, data: null, text: '', error: err.message };
  }
}

function startFormMock() {
  return new Promise(function (resolve) {
    formMockServer = http.createServer(function (httpReq, httpRes) {
      let raw = '';
      httpReq.on('data', function (chunk) { raw += chunk; });
      httpReq.on('end', function () {
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = null; }
        formMockRequests.push({ method: httpReq.method, url: httpReq.url, headers: httpReq.headers, body: parsed });
        if (httpReq.method === 'POST' && httpReq.url === '/formsubmit') {
          /* Simulates FormSubmit's single-request HTTP failure path. */
          const shouldFail = parsed && String(parsed.email || '') === 'relay-fail@example.com';
          httpRes.writeHead(shouldFail ? 500 : 200, { 'Content-Type': 'application/json' });
          httpRes.end(JSON.stringify({ success: !shouldFail }));
          return;
        }
        httpRes.writeHead(404, { 'Content-Type': 'application/json' });
        httpRes.end(JSON.stringify({ success: false, message: 'Not found' }));
      });
    });
    formMockServer.on('error', function (err) {
      console.log('FormSubmit mock server error: ' + err.message);
      resolve(false);
    });
    formMockServer.listen(FORM_MOCK_PORT, '127.0.0.1', function () { resolve(true); });
  });
}

function stopFormMock() {
  return new Promise(function (resolve) {
    if (!formMockServer) return resolve();
    formMockServer.close(function () { resolve(); });
  });
}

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
          if (nardoMockMode === 'link-failed') {
            httpRes.writeHead(400, { 'Content-Type': 'application/json' });
            httpRes.end(JSON.stringify({ success: false, message: 'Amount must be at least UGX 500' }));
            return;
          }
          /* Production create-link shape: top-level success fields. */
          const link = {
            success: true,
            link_id: 'lnk_' + ref,
            link_code: 'code_' + ref,
            reference: 'nardo_' + ref,
            currency: (parsed && parsed.currency) || 'UGX',
            livemode: NARDO_LIVEMODE,
            url: NARDO_MOCK_ORIGIN + '/checkout/' + encodeURIComponent(ref)
          };
          if (nardoMockMode === 'missing-currency') delete link.currency;
          else if (nardoMockMode === 'usd-currency') link.currency = 'USD';
          else if (nardoMockMode === 'mode-mismatch') link.livemode = !NARDO_LIVEMODE;
          else if (nardoMockMode === 'bad-url') link.url = 'javascript:alert(1)';
          httpRes.writeHead(200, { 'Content-Type': 'application/json' });
          httpRes.end(JSON.stringify(link));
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
async function uploadReceipt(buffer, contentType, extraHeaders, token) {
  const headers = { Accept: 'application/json', 'Content-Type': contentType };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (k) { if (extraHeaders[k] !== undefined && extraHeaders[k] !== null) headers[k] = String(extraHeaders[k]); });
  }
  try {
    const res = await fetch(BASE + '/api/payments/receipt', { method: 'POST', headers: headers, body: buffer });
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

function hostReq(method, host, urlPath, body, token) {
  return new Promise(function (resolve) {
    const baseUrl = new URL(BASE);
    const headers = { Accept: 'application/json', Host: host };
    if (token) headers.Authorization = 'Bearer ' + token;
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const client = baseUrl.protocol === 'https:' ? require('https') : http;
    const r = client.request({
      hostname: baseUrl.hostname,
      port: baseUrl.port || (baseUrl.protocol === 'https:' ? 443 : 80),
      path: urlPath,
      method: method,
      headers: headers
    }, function (res) {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { text += c; });
      res.on('end', function () {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
        const responseHeaders = new Headers();
        Object.keys(res.headers).forEach(function (k) {
          const v = res.headers[k];
          if (Array.isArray(v)) v.forEach(function (x) { responseHeaders.append(k, x); });
          else if (v !== undefined) responseHeaders.set(k, String(v));
        });
        resolve({ status: res.statusCode, data: data, text: text, headers: responseHeaders });
      });
    });
    r.on('error', function (err) {
      resolve({ status: 0, data: null, text: '', headers: new Headers(), error: err.message });
    });
    if (payload) r.write(payload);
    r.end();
  });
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
  const formMockStarted = await startFormMock();
  console.log('FormSubmit mock: ' + (formMockStarted ? FORM_MOCK_ORIGIN + '/formsubmit' : 'not started'));
  const pandoraMockStarted = await startPandoraMock();
  console.log('PandoraPay mock: ' + (pandoraMockStarted ? PANDORA_MOCK_ORIGIN + '/mobile-money' : 'not started'));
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
  check('health reports PandoraPay deposit status as configured or not-configured', health.data && health.data.checks && health.data.checks.pandoraPay && ['configured', 'not-configured'].indexOf(health.data.checks.pandoraPay.status) !== -1 && health.data.checks.pandoraPay.provider === 'PandoraPay', health.data && health.data.checks && health.data.checks.pandoraPay && JSON.stringify(health.data.checks.pandoraPay));
  check('health reports parent term subscription status and 5,000 UGX amount', health.data && health.data.checks && health.data.checks.subscription && ['configured', 'not-configured'].indexOf(health.data.checks.subscription.status) !== -1 && Number(health.data.checks.subscription.amountUgx) === 5000, health.data && health.data.checks && health.data.checks.subscription && JSON.stringify(health.data.checks.subscription));
  check('health reports SMS status as configured or simulated', health.data && health.data.checks && health.data.checks.sms && ['configured', 'simulated'].indexOf(health.data.checks.sms.status) !== -1, health.data && health.data.checks && health.data.checks.sms && health.data.checks.sms.status);
  check('health reports no root-level public duplicates in a clean deployment', health.data && Array.isArray(health.data.warnings) && health.data.warnings.length === 0, health.data && JSON.stringify(health.data.warnings));

  const pages = [
    { path: '/index.html', page: 'login' },
    { path: '/login.html', page: 'login' },
    { path: '/careers.html', page: 'careers' },
    { path: '/partnership.html', page: 'partnership' },
    { path: '/schools.html', page: 'schools' },
    { path: '/payments.html', page: 'payments' },
    { path: '/support.html', page: 'support' },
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

  const rootHome = await req('GET', '/');
  check('GET / serves the sign-in home page with the shared login markup', rootHome.status === 200 && String(rootHome.text || '') === pageTexts['/index.html'] && String(rootHome.text || '').indexOf('data-page="login"') !== -1 && String(rootHome.text || '').indexOf('id="loginForm"') !== -1, 'status ' + rootHome.status);

  /* Current brand logo must be used everywhere: /favicon.ico, /favicon.svg
   * and every page's icon links. The retired brown graduation-cap icon must
   * never be served again. */
  const faviconRes = await fetch(BASE + '/favicon.ico');
  const faviconBuf = Buffer.from(await faviconRes.arrayBuffer());
  const logoAssetRes = await fetch(BASE + '/logo.png');
  const logoAssetBuf = Buffer.from(await logoAssetRes.arrayBuffer());
  const faviconSvgRes = await req('GET', '/favicon.svg');
  const faviconSvg = String(faviconSvgRes.text || '');
  check('GET /favicon.ico serves the current brand logo PNG with no-cache headers',
    faviconRes.status === 200 &&
    String(faviconRes.headers.get('content-type') || '').toLowerCase().indexOf('image/png') === 0 &&
    /no-cache/i.test(String(faviconRes.headers.get('cache-control') || '')) &&
    faviconBuf.length > 1000 && faviconBuf.equals(logoAssetBuf),
    'status ' + faviconRes.status + ' type ' + faviconRes.headers.get('content-type') + ' bytes ' + faviconBuf.length + ' logo ' + logoAssetBuf.length);
  check('GET /logo.png serves the current brand logo with no-cache headers',
    logoAssetRes.status === 200 &&
    String(logoAssetRes.headers.get('content-type') || '').toLowerCase().indexOf('image/png') === 0 &&
    /no-cache/i.test(String(logoAssetRes.headers.get('cache-control') || '')) &&
    logoAssetBuf.length > 1000,
    'status ' + logoAssetRes.status + ' bytes ' + logoAssetBuf.length);
  check('favicon.svg uses the current brand mark, not the retired brown graduation-cap icon',
    faviconSvgRes.status === 200 && faviconSvg.indexOf('<svg') !== -1 &&
    faviconSvg.indexOf('#8b4513') === -1 && faviconSvg.indexOf('#73380f') === -1 &&
    faviconSvg.indexOf('#f8f0e3') === -1 && faviconSvg.indexOf('#0d2f70') !== -1,
    'status ' + faviconSvgRes.status);
  check('Every public and portal page links logo.png as its favicon and apple-touch-icon',
    Object.keys(pageTexts).every(function (p) {
      return /rel="icon" type="image\/png" href="\/?logo\.png(?:\?v=\d+)?"/.test(pageTexts[p]) &&
        /rel="apple-touch-icon" href="\/?logo\.png(?:\?v=\d+)?"/.test(pageTexts[p]) &&
        pageTexts[p].indexOf('favicon.svg') === -1;
    }));
  check('Every page loads versioned cache-busting style.css, app.js and logo.png URLs',
    Object.keys(pageTexts).every(function (p) {
      return /href="\/?style\.css\?v=\d+"/.test(pageTexts[p]) &&
        /src="\/?app\.js\?v=\d+"/.test(pageTexts[p]) &&
        /logo\.png\?v=\d+/.test(pageTexts[p]);
    }));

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
  check('Auth text-link buttons reset browser button chrome and stay readable on the dark login card',
    /\.auth-text-link\s*\{[^}]*background:\s*transparent[^}]*border:\s*0/.test(css) &&
    /\.auth-card \.auth-switch\s*\{[^}]*color:\s*rgba\(255, 253, 248/.test(css) &&
    /\.auth-card \.auth-switch \.auth-text-link\s*\{[^}]*text-decoration:\s*underline/.test(css));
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
  check('app.js opens NardoPay checkout in a new tab while the dashboard stays open', appJs.indexOf('function openNardoPayTab') !== -1 && appJs.indexOf('function directNardoPayTab') !== -1 && appJs.indexOf("window.open('about:blank', '_blank')") !== -1 && appJs.indexOf('checkPendingDeposit([userId], onUpdate, { maxTries: 400, silentStart: true })') !== -1);
  check('Manual deposit UI sends the SMS code to the finance admin own phone', appJs.indexOf('Send SMS code to my phone') !== -1 && appJs.indexOf('6-digit code sent to your phone') !== -1 && appJs.indexOf("from the student's phone") === -1);
  check('CSS styles the phone verification control', css.indexOf('.phone-verify-top') !== -1);
  check('teacher portal exposes class-targeted publishing controls', pageTexts['/teacher.html'].indexOf('id="quizClass"') !== -1 && pageTexts['/teacher.html'].indexOf('id="quizAllClasses"') !== -1);
  check('CSS styles analytics and leaderboard views', css.indexOf('.analytics-students') !== -1 && css.indexOf('.failure-bullets') !== -1 && css.indexOf('.leader-current') !== -1);

  const legalPages = ['/terms.html', '/privacy.html', '/data-protection.html'];
  const legalTexts = {};
  for (const legalPath of legalPages) {
    const res = await req('GET', legalPath);
    const text = String(res.text || '');
    legalTexts[legalPath] = text;
    check('GET ' + legalPath + ' returns a public legal page', res.status === 200 && text.indexOf('<!DOCTYPE html>') !== -1 && text.indexOf('data-page="legal"') !== -1, 'status ' + res.status);
    check(legalPath + ' has no inline event handlers or inline scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(text) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(text));
    const pageCsp = String(res.headers.get('content-security-policy') || '');
    check(legalPath + ' keeps strict CSP and nosniff headers', /script-src\s+'self'/.test(pageCsp) && /script-src-attr\s+'none'/.test(pageCsp) && /frame-ancestors\s+'none'/.test(pageCsp) && String(res.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  }
  check('Terms page covers accounts, fees, subscriptions and Uganda governing law', ['Terms and Conditions', 'Eligibility and accounts', 'UGX 5,000 per parent per term', '8% developer fee', 'courts of Uganda', 'not a substitute for legal advice'].every(function (s) { return legalTexts['/terms.html'].indexOf(s) !== -1; }));
  check('Privacy page cites Ugandan data protection law, PDPO rights and FormSubmit', ['Data Protection and Privacy Act, 2019', 'Data Protection and Privacy Regulations, 2021', 'Personal Data Protection Office (PDPO)', 'FormSubmit.co', 'not legal advice'].every(function (s) { return legalTexts['/privacy.html'].indexOf(s) !== -1; }));
  check('Data & Idea Protection page carries legal notice, duties, breach notice and e-signature clauses', ['does not replace legal advice', 'does not guarantee', '24 hours', 'Data Protection and Privacy Act, 2019', 'Computer Misuse Act, 2011', 'Electronic Transactions Act, 2011', 'Electronic Signatures Act, 2011', 'typed full legal name', 'advocate'].every(function (s) { return legalTexts['/data-protection.html'].indexOf(s) !== -1; }));
  check('Data & Idea Protection page includes its acknowledgement form fields', ['id="dataProtectionForm"', 'name="signature"', 'name="acceptAgreement"', 'name="acceptConfidentiality"', 'name="acceptBreachNotice"', 'name="acceptEvidence"', 'name="infoTypes"', 'name="relationship"', 'name="_honey"'].every(function (s) { return legalTexts['/data-protection.html'].indexOf(s) !== -1; }));

  const supportRes = await req('GET', '/support.html');
  const supportText = String(supportRes.text || '');
  check('GET /support.html returns the support and error help page', supportRes.status === 200 && supportText.indexOf('<!DOCTYPE html>') !== -1 && supportText.indexOf('data-page="support"') !== -1 && supportText.indexOf('Support and error help') !== -1, 'status ' + supportRes.status);
  check('Support page has no inline event handlers or inline scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(supportText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(supportText));
  const supportCsp = String(supportRes.headers.get('content-security-policy') || '');
  check('Support page keeps strict CSP and nosniff headers', /script-src\s+'self'/.test(supportCsp) && /script-src-attr\s+'none'/.test(supportCsp) && /frame-ancestors\s+'none'/.test(supportCsp) && String(supportRes.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  check('Support page lookup table covers common sign-in, approval, reset code, subscription, deposit, withdrawal, quiz and rate-limit errors', ['Invalid email, password, school code or role.', 'Your account is pending approval by a school administrator.', 'Invalid or expired reset code.', 'Unable to reach NardoPay. Please try again.', 'Only parents can pay the term subscription. Students do not pay.', 'Insufficient play balance.', 'Each student may attempt a quiz only once.', 'This quiz has expired and can no longer be attempted.', 'This withdrawal request has already been reviewed.', 'Too many sign-in attempts.', 'We could not send your form right now.'].every(function (s) { return supportText.indexOf(s) !== -1; }));
  check('Support page explains the 8% developer fee, UGX 5,000 term subscription and UGX 100 minimum stake', ['8% developer fee', 'UGX 5,000 per parent per term', 'UGX 100'].every(function (s) { return supportText.indexOf(s) !== -1; }));
  check('Support page table of contents links to matching section anchors', ['before-you-start', 'error-lookup', 'sign-in', 'passwords', 'subscription', 'withdrawals', 'quizzes', 'roles', 'limits-browser', 'contact-support'].every(function (id) { return supportText.indexOf('href="#' + id + '"') !== -1 && supportText.indexOf('id="' + id + '"') !== -1; }));
  check('Support page links to sign in, legal pages and the support email', ['href="login.html"', 'href="terms.html"', 'href="privacy.html"', 'href="data-protection.html"', 'href="mailto:schoolarhubug@gmail.com"', 'schoolarhubug@gmail.com', 'not legal advice'].every(function (s) { return supportText.indexOf(s) !== -1; }));

  const schoolsPageRes = pageResponses['/schools.html'];
  const schoolsText = pageTexts['/schools.html'];
  const schoolsCsp = String(schoolsPageRes.headers.get('content-security-policy') || '');
  check('Schools page has no inline event handlers or inline scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(schoolsText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(schoolsText));
  check('Schools page keeps strict CSP and nosniff headers', /script-src\s+'self'/.test(schoolsCsp) && /script-src-attr\s+'none'/.test(schoolsCsp) && /frame-ancestors\s+'none'/.test(schoolsCsp) && String(schoolsPageRes.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  check('Schools page has search controls and directory containers', ['id="schoolSearchForm"', 'id="schoolSearch"', 'id="schoolSearchClear"', 'id="schoolDirectoryStatus"', 'id="schoolDirectoryList"', 'role="search"', 'aria-live="polite"'].every(function (s) { return schoolsText.indexOf(s) !== -1; }));
  check('Schools page table of contents links to matching section anchors', ['before-you-search', 'school-directory', 'find-code', 'register-school', 'join-partnership', 'contact-schools'].every(function (id) { return schoolsText.indexOf('href="#' + id + '"') !== -1 && schoolsText.indexOf('id="' + id + '"') !== -1; }));
  check('Schools page uses schools subdomain canonical, origin-relative assets and absolute apex links', ['rel="canonical" href="https://schools.schoolarhubug.com/"', 'href="/style.css?v=2026122902"', 'src="/app.js?v=2026122902"', 'src="/logo.png?v=2026122902"', 'href="https://schoolarhubug.com/index.html"', 'href="https://schoolarhubug.com/login.html"', 'href="https://schoolarhubug.com/partnership.html"', 'href="https://schoolarhubug.com/careers.html"', 'href="https://schoolarhubug.com/support.html"', 'href="https://schoolarhubug.com/terms.html"', 'href="https://schoolarhubug.com/privacy.html"', 'href="https://schoolarhubug.com/data-protection.html"'].every(function (s) { return schoolsText.indexOf(s) !== -1; }));
  check('Schools page explains approved-only listings, sign-in codes and terms', ['Approved schools only', '8% developer fee', 'UGX 5,000 per term', 'schoolarhubug@gmail.com', 'not legal advice'].every(function (s) { return schoolsText.indexOf(s) !== -1; }));
  const homeText = pageTexts['/index.html'];
  const loginText = pageTexts['/login.html'];
  const careersText = pageTexts['/careers.html'];
  const partnershipText = pageTexts['/partnership.html'];

  check('Partnership page uses partnership subdomain canonical and absolute apex links', ['rel="canonical" href="https://partnership.schoolarhubug.com/"', 'href="https://schoolarhubug.com/index.html"', 'href="https://schoolarhubug.com/careers.html"', 'href="https://schoolarhubug.com/support.html"', 'href="https://schoolarhubug.com/login.html"', 'href="https://schoolarhubug.com/terms.html"', 'href="https://schoolarhubug.com/privacy.html"', 'href="https://schoolarhubug.com/data-protection.html"'].every(function (s) { return partnershipText.indexOf(s) !== -1; }));

  const paymentsText = pageTexts['/payments.html'];
  const paymentsPageRes = pageResponses['/payments.html'];
  const paymentsCsp = String(paymentsPageRes.headers.get('content-security-policy') || '');
  check('Payments page has no inline event handlers or inline scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(paymentsText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(paymentsText));
  check('Payments page keeps strict CSP and nosniff headers', /script-src\s+'self'/.test(paymentsCsp) && /script-src-attr\s+'none'/.test(paymentsCsp) && /frame-ancestors\s+'none'/.test(paymentsCsp) && String(paymentsPageRes.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff');
  check('Payments page uses payments subdomain canonical, origin-relative assets and absolute apex links', ['rel="canonical" href="https://payments.schoolarhubug.com/"', 'href="/style.css?v=2026122902"', 'src="/app.js?v=2026122902"', 'src="/logo.png?v=2026122902"', 'href="https://schools.schoolarhubug.com/"', 'href="https://partnership.schoolarhubug.com/"', 'href="https://schoolarhubug.com/index.html"', 'href="https://schoolarhubug.com/login.html"', 'href="https://schoolarhubug.com/support.html"', 'href="https://schoolarhubug.com/terms.html"', 'href="https://schoolarhubug.com/privacy.html"', 'href="https://schoolarhubug.com/data-protection.html"'].every(function (s) { return paymentsText.indexOf(s) !== -1; }));
  check('Payments page table of contents links to matching section anchors', ['deposits', 'subscription', 'withdrawals', 'fees'].every(function (id) { return paymentsText.indexOf('href="#' + id + '"') !== -1 && paymentsText.indexOf('id="' + id + '"') !== -1; }));
  check('Payments page explains the 8% developer fee, UGX 5,000 term subscription, deposits and withdrawals', ['8% developer fee', 'UGX 5,000 per parent per term', 'UGX 400', 'UGX 4,600', 'UGX 160', 'UGX 1,840', 'UGX 800', 'UGX 9,200', 'Student deposits', 'Withdrawal requests', 'NardoPay', 'schoolarhubug@gmail.com', 'not legal advice'].every(function (s) { return paymentsText.indexOf(s) !== -1; }));

  const signInMarkup = [homeText, loginText];
  check('Home page and /login.html are the same focused sign-in experience', homeText === loginText && signInMarkup.every(function (text) { return text.indexOf('data-page="login"') !== -1 && text.indexOf('id="loginForm"') !== -1 && text.indexOf('id="registerForm"') !== -1; }));
  check('Sign-in home contains only sign-in and registration UI, with no landing or careers marketing', signInMarkup.every(function (text) {
    return ['data-hero-slide', 'id="heroSlideshow"', 'id="involved"', 'id="schools"', 'class="landing-hero', 'landing-audience-card', 'landing-school-card', 'data-career-form', 'id="careers"', 'Why get involved', 'Schools we want to work with'].every(function (marker) { return text.indexOf(marker) === -1; });
  }));
  check('Sign-in home uses the full-bleed hero, ambient light, gridlines and layered glass structure', signInMarkup.every(function (text) {
    return ['class="auth-shell"', 'class="auth-backdrop"', 'images/schools/school-1.jpg', 'class="auth-ambient"', 'class="auth-light auth-light-gold"', 'class="auth-gridlines"', 'class="auth-story"', 'class="auth-story-title"', 'class="auth-value-list"', 'class="auth-trust-row"', 'class="auth-card"', 'class="role-picker"'].every(function (marker) { return text.indexOf(marker) !== -1; });
  }));
  check('Sign-in home retains links to schools, payments, partnership, careers, support and legal pages', signInMarkup.every(function (text) {
    return ['href="index.html"', 'href="https://schools.schoolarhubug.com/"', 'href="https://payments.schoolarhubug.com/"', 'href="partnership.html"', 'href="careers.html"', 'href="support.html"', 'href="terms.html"', 'href="privacy.html"', 'href="data-protection.html"', 'schoolarhubug@gmail.com'].every(function (marker) { return text.indexOf(marker) !== -1; });
  }));
  check('Sign-in home preloads the hero photograph and keeps strict CSP-compatible markup', ['rel="preload" as="image" href="images/schools/school-1.jpg"', 'fetchpriority="high"', 'rel="canonical" href="https://schoolarhubug.com/"', 'meta property="og:image" content="https://schoolarhubug.com/images/schools/school-1.jpg"'].every(function (marker) { return homeText.indexOf(marker) !== -1; }));
  check('Careers page includes both role tabs and interview forms', ['data-page="careers"', 'id="careers"', 'data-career-tab="MARKETING_OFFICER"', 'data-career-tab="FINANCE_ADMINISTRATOR"', 'id="careerPanelMarketing"', 'id="careerPanelFinance"'].every(function (s) { return careersText.indexOf(s) !== -1; }));
  check('Marketing Officer interview form has applicant, scope, term, pay and consent fields', ['id="careerFormMarketing"', 'data-career-form="MARKETING_OFFICER"', 'id="mktFullName"', 'name="services"', 'value="Social media management"', 'id="mktStartDate"', 'id="mktEngagement"', 'id="mktInterviewMode"', 'id="mktExpectedPay"', 'id="mktConsentAccurate"', 'id="mktConsentLegal"', 'name="_honey"'].every(function (s) { return careersText.indexOf(s) !== -1; }));
  check('Finance Administrator interview form has applicant, scope, term, pay and consent fields', ['id="careerFormFinance"', 'data-career-form="FINANCE_ADMINISTRATOR"', 'id="finFullName"', 'name="services"', 'value="Bookkeeping and financial records"', 'id="finStartDate"', 'id="finEngagement"', 'id="finInterviewMode"', 'id="finExpectedPay"', 'id="finConsentAccurate"', 'id="finConsentLegal"', 'name="_honey"'].every(function (s) { return careersText.indexOf(s) !== -1; }));
  check('Careers page states no applicant fees and that sign-up is not an employment offer', careersText.indexOf('No applicant fees') !== -1 && careersText.indexOf('not an offer of employment') !== -1);
  check('Partnership page includes the application form with organisation, contact, interests, message and consent fields', ['data-page="partnership"', 'id="partnershipForm"', 'name="organisationName"', 'name="organisationType"', 'value="Secondary school"', 'name="district"', 'name="website"', 'name="learnerCount"', 'name="contactName"', 'name="roleTitle"', 'name="email"', 'name="phone"', 'name="partnershipTypes"', 'value="School launch partnership"', 'name="message"', 'name="consentContact"', 'name="consentLegal"', 'name="agreementVersion"', 'name="_honey"', 'schoolarhubug@gmail.com'].every(function (s) { return partnershipText.indexOf(s) !== -1; }));
  check('Partnership page links to legal pages and explains a submission is an enquiry only', ['href="https://schoolarhubug.com/terms.html"', 'href="https://schoolarhubug.com/privacy.html"', 'href="https://schoolarhubug.com/data-protection.html"', 'does not create a partnership', 'separate written agreement'].every(function (s) { return partnershipText.indexOf(s) !== -1; }));
  check('Legal pages link to home, partnership, careers, support and sign-in pages', legalPages.every(function (p) { return ['href="index.html"', 'href="partnership.html"', 'href="careers.html"', 'href="support.html"', 'href="login.html"'].every(function (s) { return legalTexts[p].indexOf(s) !== -1; }); }));
  check('Careers and partnership pages link to the support page', careersText.indexOf('href="support.html"') !== -1 && partnershipText.indexOf('href="https://schoolarhubug.com/support.html"') !== -1);
  check('Public pages link to the registered schools directory', ['/index.html', '/login.html', '/careers.html', '/partnership.html', '/support.html', '/schools.html', '/payments.html', '/terms.html', '/privacy.html', '/data-protection.html'].every(function (p) {
    const text = p === '/schools.html' ? schoolsText : (p === '/payments.html' ? paymentsText : (pageTexts[p] !== undefined ? pageTexts[p] : legalTexts[p]));
    return text.indexOf('https://schools.schoolarhubug.com/') !== -1;
  }));
  check('Public pages link to the payments portal subdomain', ['/index.html', '/login.html', '/careers.html', '/partnership.html', '/support.html', '/schools.html', '/payments.html', '/terms.html', '/privacy.html', '/data-protection.html'].every(function (p) {
    const text = p === '/schools.html' ? schoolsText : (p === '/payments.html' ? paymentsText : (pageTexts[p] !== undefined ? pageTexts[p] : legalTexts[p]));
    return text.indexOf('https://payments.schoolarhubug.com/') !== -1;
  }));
  let schoolImagesOk = true;
  for (let imgIndex = 1; imgIndex <= 7; imgIndex++) {
    const imgRes = await req('GET', '/images/schools/school-' + imgIndex + '.jpg');
    const imgType = String(imgRes.headers.get('content-type') || '').toLowerCase();
    const imgLength = Number(imgRes.headers.get('content-length') || 0);
    if (imgRes.status !== 200 || imgType.indexOf('image/jpeg') !== 0 || imgLength < 20000) schoolImagesOk = false;
  }
  check('School imagery is served locally as JPEG files', schoolImagesOk);
  check('Legal pages mention partnership applications alongside jobs and public forms', ['partnership application', 'FormSubmit.co'].every(function (s) { return legalTexts['/privacy.html'].indexOf(s) !== -1 && legalTexts['/terms.html'].indexOf(s) !== -1; }));
  check('app.js wires sign-in and public legal, careers, partnership, schools, support and payments pages', ['function initLogin', 'function initCareerSignup', 'function initLegalPages', 'function initSchoolsPage', 'function initSupportPage', 'function bindDataProtectionForm', 'function initPartnershipPage', 'function bindPartnershipForm', '/api/public/careers/application', '/api/public/data-protection/accept', '/api/public/partnerships/application', '/api/public/schools', 'data-career-form', 'dataProtectionForm', '#supportYear', '#schoolsYear', '#paymentsYear', 'function initPaymentsPage', "page === 'login'", "page === 'careers'", "page === 'partnership'", "page === 'schools'", "page === 'payments'", "page === 'support'"].every(function (s) { return appJs.indexOf(s) !== -1; }));
  check('app.js and markup no longer carry the retired landing slideshow', appJs.indexOf('initHeroSlideshow') === -1 && appJs.indexOf('initLandingPage') === -1 && appJs.indexOf('data-hero-slide') === -1 && css.indexOf('.landing-hero') === -1 && css.indexOf('.landing-slide') === -1);
  check('app.js sends signed-out and unauthorised users to login.html, not the landing page', appJs.indexOf("replace('login.html')") !== -1 && appJs.indexOf("replace('index.html')") === -1 && appJs.indexOf("|| 'login.html'") !== -1);
  check('app.js remains ES5-style (no arrow functions, let/const or template literals)', !/=>/.test(appJs) && !/\b(?:let|const)\s+[A-Za-z_$]/.test(appJs) && appJs.indexOf(String.fromCharCode(96)) === -1);
  check('CSS styles public legal pages, support table, careers forms, schools directory and print output', ['.public-careers', '.career-form', '.legal-doc', '.legal-doc code', '.support-table', '.support-table-wrap', '.dpa-form', '.legal-toc', '.landing-text-link', '.careers-page-main', '.partnership-form', '.schools-search', '.school-directory-grid', '.school-card', '.school-code', '.school-empty', '@media print'].every(function (s) { return css.indexOf(s) !== -1; }));
  check('CSS defines an explicit 8-point spatial grid and modular type scale', ['--grid: 8px', '--grid-1: 8px', '--grid-4: 32px', '--grid-8: 64px', '--text-xs: 0.75rem', '--text-sm: 0.875rem', '--text-base: 1rem', '--text-md: 1.125rem', '--text-2xl: 2rem', '--text-display: clamp(3rem, 5.5vw, 4.5rem)'].every(function (token) { return css.indexOf(token) !== -1; }));
  check('CSS gives the sign-in home its full-bleed hero, ambient light, gridlines and layered glass card', ['.auth-backdrop', '.auth-backdrop img', '.auth-shell::before', '.auth-ambient', '.auth-light-gold', '.auth-light-coral', '.auth-gridlines', '.auth-story-title', '.auth-story-lead', '.auth-value-list', '.auth-trust-chip', '.auth-card {', '.auth-card::before', 'backdrop-filter: blur(32px)', 'grid-template-columns: minmax(0, 1.04fr) minmax(400px, 456px)'].every(function (marker) { return css.indexOf(marker) !== -1; }));

  /* Host-based public subdomain routing (uses the Host header against this server). */
  const schoolsRoot = await hostReq('GET', 'schools.schoolarhubug.com', '/');
  const schoolsRootText = String(schoolsRoot.text || '');
  check('GET / on schools.schoolarhubug.com serves the registered schools page', schoolsRoot.status === 200 && schoolsRootText.indexOf('data-page="schools"') !== -1 && schoolsRootText.indexOf('<!DOCTYPE html>') !== -1, 'status ' + schoolsRoot.status);
  const schoolsRootCsp = String(schoolsRoot.headers.get('content-security-policy') || '');
  check('Subdomain page keeps strict CSP, nosniff and no X-Powered-By', /script-src\s+'self'/.test(schoolsRootCsp) && /script-src-attr\s+'none'/.test(schoolsRootCsp) && /frame-ancestors\s+'none'/.test(schoolsRootCsp) && String(schoolsRoot.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff' && !schoolsRoot.headers.get('x-powered-by'));
  check('Schools page served on the subdomain has no inline handlers or scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(schoolsRootText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(schoolsRootText));
  const schoolsIndex = await hostReq('GET', 'schools.schoolarhubug.com', '/index.html');
  const schoolsAlias = await hostReq('GET', 'schools.schoolarhubug.com:443', '/schools.html');
  check('Schools subdomain serves schools.html at /index.html and /schools.html (port stripped from Host)', schoolsIndex.status === 200 && schoolsAlias.status === 200 && String(schoolsIndex.text).indexOf('data-page="schools"') !== -1 && String(schoolsAlias.text).indexOf('data-page="schools"') !== -1);
  const schoolsCss = await hostReq('GET', 'schools.schoolarhubug.com', '/style.css');
  const schoolsJs = await hostReq('GET', 'schools.schoolarhubug.com', '/app.js');
  check('Schools subdomain serves shared CSS and JS assets', schoolsCss.status === 200 && String(schoolsCss.text).indexOf('--color-accent-primary') !== -1 && schoolsJs.status === 200 && String(schoolsJs.text).indexOf('function initSchoolsPage') !== -1);
  const schoolsApiOnSub = await hostReq('GET', 'schools.schoolarhubug.com', '/api/public/schools');
  check('Schools subdomain serves /api/public/schools as JSON', schoolsApiOnSub.status === 200 && Array.isArray(schoolsApiOnSub.data), 'status ' + schoolsApiOnSub.status);
  const schoolsLoginRedirect = await hostReq('GET', 'schools.schoolarhubug.com', '/login.html?school=SCH-001');
  check('Schools subdomain redirects other pages to the canonical apex with query preserved', schoolsLoginRedirect.status === 302 && String(schoolsLoginRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/login.html?school=SCH-001', 'status ' + schoolsLoginRedirect.status + ' location ' + schoolsLoginRedirect.headers.get('location'));
  const schoolsStudentRedirect = await hostReq('GET', 'schools.schoolarhubug.com', '/student.html');
  check('Schools subdomain redirects portal pages to apex', schoolsStudentRedirect.status === 302 && String(schoolsStudentRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/student.html', 'status ' + schoolsStudentRedirect.status + ' location ' + schoolsStudentRedirect.headers.get('location'));

  const partnershipRoot = await hostReq('GET', 'partnership.schoolarhubug.com', '/');
  const partnershipRootText = String(partnershipRoot.text || '');
  check('GET / on partnership.schoolarhubug.com serves the partnership page', partnershipRoot.status === 200 && partnershipRootText.indexOf('data-page="partnership"') !== -1 && partnershipRootText.indexOf('id="partnershipForm"') !== -1, 'status ' + partnershipRoot.status);
  check('Partnership page served on the subdomain has no inline handlers or scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(partnershipRootText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(partnershipRootText));
  const partnershipIndex = await hostReq('GET', 'partnership.schoolarhubug.com', '/index.html');
  const partnershipAlias = await hostReq('GET', 'partnership.schoolarhubug.com', '/partnership.html');
  check('Partnership subdomain serves partnership.html at /index.html and /partnership.html', partnershipIndex.status === 200 && partnershipAlias.status === 200 && String(partnershipIndex.text).indexOf('data-page="partnership"') !== -1 && String(partnershipAlias.text).indexOf('data-page="partnership"') !== -1);
  const partnershipCss = await hostReq('GET', 'partnership.schoolarhubug.com', '/style.css');
  const partnershipApi = await hostReq('GET', 'partnership.schoolarhubug.com', '/api/public/forms/status');
  check('Partnership subdomain serves shared assets and public API routes', partnershipCss.status === 200 && String(partnershipCss.text).indexOf('--color-accent-primary') !== -1 && partnershipApi.status === 200 && partnershipApi.data && partnershipApi.data.provider === 'FormSubmit.co');
  const partnershipLoginRedirect = await hostReq('GET', 'partnership.schoolarhubug.com', '/login.html');
  const partnershipTermsRedirect = await hostReq('GET', 'partnership.schoolarhubug.com', '/terms.html');
  check('Partnership subdomain redirects non-partnership pages to apex', partnershipLoginRedirect.status === 302 && String(partnershipLoginRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/login.html' && partnershipTermsRedirect.status === 302 && String(partnershipTermsRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/terms.html');

  const paymentsRoot = await hostReq('GET', 'payments.schoolarhubug.com', '/');
  const paymentsRootText = String(paymentsRoot.text || '');
  check('GET / on payments.schoolarhubug.com serves the payments page', paymentsRoot.status === 200 && paymentsRootText.indexOf('data-page="payments"') !== -1 && paymentsRootText.indexOf('id="paymentSection"') !== -1, 'status ' + paymentsRoot.status);
  check('Payments page served on the subdomain has no inline handlers or scripts', !/\son(?:click|change|submit|input|keydown|keyup|load|error)\s*=/i.test(paymentsRootText) && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(paymentsRootText));
  const paymentsIndex = await hostReq('GET', 'payments.schoolarhubug.com', '/index.html');
  const paymentsAlias = await hostReq('GET', 'payments.schoolarhubug.com:443', '/payments.html');
  check('Payments subdomain serves payments.html at /index.html and /payments.html (port stripped from Host)', paymentsIndex.status === 200 && paymentsAlias.status === 200 && String(paymentsIndex.text).indexOf('data-page="payments"') !== -1 && String(paymentsAlias.text).indexOf('data-page="payments"') !== -1);
  const paymentsCssAsset = await hostReq('GET', 'payments.schoolarhubug.com', '/style.css');
  const paymentsJsAsset = await hostReq('GET', 'payments.schoolarhubug.com', '/app.js');
  const paymentsApi = await hostReq('GET', 'payments.schoolarhubug.com', '/api/public/forms/status');
  check('Payments subdomain serves shared assets and public API routes', paymentsCssAsset.status === 200 && String(paymentsCssAsset.text).indexOf('--color-accent-primary') !== -1 && paymentsJsAsset.status === 200 && String(paymentsJsAsset.text).indexOf('function initPaymentsPage') !== -1 && paymentsApi.status === 200 && paymentsApi.data && paymentsApi.data.provider === 'FormSubmit.co');
  const paymentsLoginRedirect = await hostReq('GET', 'payments.schoolarhubug.com', '/login.html?next=payments');
  const paymentsTermsRedirect = await hostReq('GET', 'payments.schoolarhubug.com', '/terms.html');
  check('Payments subdomain redirects non-payments pages to apex with query preserved', paymentsLoginRedirect.status === 302 && String(paymentsLoginRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/login.html?next=payments' && paymentsTermsRedirect.status === 302 && String(paymentsTermsRedirect.headers.get('location') || '') === 'https://schoolarhubug.com/terms.html');

  const apexHome = await hostReq('GET', 'schoolarhubug.com', '/');
  check('Apex host serves the sign-in home page', apexHome.status === 200 && String(apexHome.text).indexOf('data-page="login"') !== -1 && String(apexHome.text).indexOf('id="loginForm"') !== -1);
  const otherHost = await hostReq('GET', 'not-a-configured-host.example', '/');
  check('Unconfigured host headers are not routed to subdomain pages', otherHost.status === 200 && String(otherHost.text).indexOf('data-page="login"') !== -1);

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

  const blankDirectory = await req('GET', '/api/public/schools');
  check('Blank public registered-schools directory is an empty JSON array', ok(blankDirectory) && Array.isArray(blankDirectory.data) && blankDirectory.data.length === 0, 'status ' + blankDirectory.status);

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
  check('Fee config is 5,000 parent term fee and 8% developer fee', ok(feeInfo0) && feeInfo0.data && feeInfo0.data.feeConfig && Number(feeInfo0.data.feeConfig.parentTermFeeUgx) === 5000 && Number(feeInfo0.data.feeConfig.developerFeePercent) === 8);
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
  check('Registration creates the school before linking its owner account',
    regA.data && regA.data.school && regA.data.owner &&
      regA.data.school.code === regA.data.code &&
      String(regA.data.school.owner_user_id) === String(regA.data.owner.id) &&
      regA.data.owner.school_code === regA.data.code &&
      regA.data.owner.role === 'SCHOOL_ADMIN');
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

  const pendingDirectory = await req('GET', '/api/public/schools');
  check('Pending school is hidden from the public registered-schools directory', ok(pendingDirectory) && Array.isArray(pendingDirectory.data) && pendingDirectory.data.length === 0, 'status ' + pendingDirectory.status);

  const studentViewSchools = await req('GET', '/api/schools', null, tokens.ADMIN);
  check('Admin school list does not leak owner password fields', ok(studentViewSchools) && !hasPasswordField(studentViewSchools.data));

  const approveA = await req('POST', '/api/schools/' + encodeURIComponent(U.codeA) + '/approve', { approved: true }, tokens.ADMIN);
  check('Super admin approves School A (200)', ok(approveA) && approveA.data && approveA.data.school && approveA.data.school.approved === true, 'status ' + approveA.status);
  check('Approval activates the owner account', approveA.data && approveA.data.school && approveA.data.school.approved === true);

  const publicSchools2 = await req('GET', '/api/auth/schools');
  check('Approved School A appears in the public school list', ok(publicSchools2) && arr(publicSchools2.data).some(function (s) { return s.code === U.codeA; }));

  const directoryA = await req('GET', '/api/public/schools');
  const directoryEntryA = arr(directoryA.data)[0] || null;
  check('Approved School A appears in the public registered-schools directory', ok(directoryA) && Array.isArray(directoryA.data) && directoryA.data.length === 1 && directoryEntryA && directoryEntryA.code === U.codeA && directoryEntryA.approved === true && directoryEntryA.name === schoolPayloadA.name, 'status ' + directoryA.status);
  check('Public directory exposes only safe school fields (no owner email, name, password or member data)', directoryEntryA && Object.keys(directoryEntryA).sort().join(',') === 'approved,code,created_at,name' && ['ownerEmail', 'ownerName', 'owner_name', 'owner_email', 'owner_user_id', 'password', 'password_hash', 'auth_id'].every(function (k) { return !(k in directoryEntryA); }) && JSON.stringify(directoryA.data).indexOf(ownerAEmail) === -1 && JSON.stringify(directoryA.data).indexOf(schoolPayloadA.ownerName) === -1);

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

  const directoryAB = await req('GET', '/api/public/schools');
  check('Public directory lists both approved schools sorted by name', ok(directoryAB) && Array.isArray(directoryAB.data) && directoryAB.data.length === 2 && directoryAB.data[0].name === schoolPayloadA.name && directoryAB.data[1].name === schoolPayloadB.name, 'status ' + directoryAB.status);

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

  const futureExpiry = new Date(Date.now() + 7 * 86400000).toISOString();
  const missingExpiryQuiz = await req('POST', '/api/quiz/quizzes', {
    title: 'No Expiry Quiz', subjectId: U.subject.id, defaultTimeLimitSeconds: 30, className: 'S.2 West',
    questions: makeQuestions(['A'])
  }, tokens.TEACHER);
  check('Publishing a quiz without an expiry date is rejected (400)', missingExpiryQuiz.status === 400 && /expir/i.test(String(missingExpiryQuiz.data && missingExpiryQuiz.data.message || '')), 'status ' + missingExpiryQuiz.status + ' ' + JSON.stringify(missingExpiryQuiz.data));
  const pastExpiryQuiz = await req('POST', '/api/quiz/quizzes', {
    title: 'Past Expiry Quiz', subjectId: U.subject.id, defaultTimeLimitSeconds: 30, className: 'S.2 West',
    expiresAt: new Date(Date.now() - 86400000).toISOString(),
    questions: makeQuestions(['A'])
  }, tokens.TEACHER);
  check('Publishing a quiz with a past expiry date is rejected (400)', pastExpiryQuiz.status === 400 && /expir/i.test(String(pastExpiryQuiz.data && pastExpiryQuiz.data.message || '')), 'status ' + pastExpiryQuiz.status);

  const invalidDefaultTime = await req('POST', '/api/quiz/quizzes', {
    title: 'Too Fast Quiz', subjectId: U.subject.id, defaultTimeLimitSeconds: 4, expiresAt: futureExpiry,
    questions: makeQuestions(['A', 'B', 'C', 'D', 'A'])
  }, tokens.TEACHER);
  check('Default question time below 5 seconds is rejected (400)', invalidDefaultTime.status === 400, 'status ' + invalidDefaultTime.status);
  const invalidProblemTime = await req('POST', '/api/quiz/quizzes', {
    title: 'Too Long Question', subjectId: U.subject.id, defaultTimeLimitSeconds: 30, expiresAt: futureExpiry,
    questions: makeQuestions(['A'], [900])
  }, tokens.TEACHER);
  check('Per-question time above 600 seconds is rejected (400)', invalidProblemTime.status === 400, 'status ' + invalidProblemTime.status);

  const answers1 = ['A', 'B', 'C', 'D', 'A'];
  const quiz1Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'Algebra Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 40, className: 'S.2 West', expiresAt: futureExpiry,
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
    title: 'Weak Attempt Practice', subjectId: U.subject.id, defaultTimeLimitSeconds: 20, className: 'S.2 West', expiresAt: futureExpiry,
    questions: makeQuestions(['A', 'A', 'A', 'A', 'A'])
  }, tokens.TEACHER);
  check('Teacher publishes quiz 2 (201)', quiz2Reg.status === 201, 'status ' + quiz2Reg.status);
  U.quiz2 = quiz2Reg.data && quiz2Reg.data.quiz;

  const quiz3Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'Double Payout Practice', subjectId: U.subject.id, defaultTimeLimitSeconds: 15, className: 'S.2 West', expiresAt: futureExpiry,
    questions: makeQuestions(['A', 'A', 'A', 'A', 'A'])
  }, tokens.TEACHER);
  check('Teacher publishes quiz 3 (201)', quiz3Reg.status === 201, 'status ' + quiz3Reg.status);
  U.quiz3 = quiz3Reg.data && quiz3Reg.data.quiz;

  /* Class targeting: a quiz is only visible/attemptable by its target class. */
  check('Quiz stores its target class and label', quiz1Reg.data && quiz1Reg.data.quiz && Array.isArray(quiz1Reg.data.quiz.target_classes) && quiz1Reg.data.quiz.target_classes[0] === 'S.2 West' && quiz1Reg.data.quiz.class_label === 'S.2 West',
    quiz1Reg.data && quiz1Reg.data.quiz && JSON.stringify(quiz1Reg.data.quiz.target_classes));
  const missingClassQuiz = await req('POST', '/api/quiz/quizzes', {
    title: 'No Class Selected', subjectId: U.subject.id, defaultTimeLimitSeconds: 20, expiresAt: futureExpiry,
    questions: makeQuestions(['A'])
  }, tokens.TEACHER);
  check('Publishing a quiz without a target class is rejected (400)', missingClassQuiz.status === 400, 'status ' + missingClassQuiz.status);

  const quizEastReg = await req('POST', '/api/quiz/quizzes', {
    title: 'East Class Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 25, className: 'S.1 East', expiresAt: futureExpiry,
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
  group('6. NardoPay deposits, signed webhooks, wallet credits and the 8% developer fee');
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
  check('Deposit fee is 8% (UGX 160) and net is UGX 1,840', deposit.data && Number(deposit.data.fee) === 160 && Number(deposit.data.netAmount) === 1840);
  U.depositRef = deposit.data && deposit.data.referenceId;
  check('Deposit returns a server reference id', typeof U.depositRef === 'string' && U.depositRef.length > 0);

  const nardoCreateReq = nardoMockRequests[nardoMockRequests.length - 1];
  check('Create-link call sends the deposit amount, webhook URL and metadata',
    nardoCreateReq && nardoCreateReq.body && Number(nardoCreateReq.body.amount) === 2000 && nardoCreateReq.body.currency === 'UGX' &&
    nardoCreateReq.body.webhook_url && nardoCreateReq.body.metadata &&
    nardoCreateReq.body.metadata.deposit_reference === U.depositRef && String(nardoCreateReq.body.metadata.user_id) === String(U.student.id));
  check('Create-link call sends only documented top-level fields (no client_reference_id/customer_id/success_url)',
    nardoCreateReq && nardoCreateReq.body &&
    nardoCreateReq.body.link_type === 'payment' && nardoCreateReq.body.amount_mode === 'fixed' &&
    nardoCreateReq.body.product_name === 'Schoolar Hub UG Wallet Deposit' &&
    typeof nardoCreateReq.body.description === 'string' && nardoCreateReq.body.description.indexOf(U.depositRef) !== -1 &&
    nardoCreateReq.body.client_reference_id === undefined &&
    nardoCreateReq.body.customer_id === undefined &&
    nardoCreateReq.body.success_url === undefined &&
    nardoCreateReq.body.cancel_url === undefined,
    JSON.stringify(nardoCreateReq && nardoCreateReq.body && Object.keys(nardoCreateReq.body)));
  check('Create-link call puts customer_id and the unique top-up client_reference_id in metadata',
    nardoCreateReq && nardoCreateReq.body && nardoCreateReq.body.metadata &&
    String(nardoCreateReq.body.metadata.customer_id) === String(U.student.id) &&
    nardoCreateReq.body.metadata.client_reference_id === U.depositRef);
  check('Create-link redirect_url returns to the parent portal with the payment reference',
    nardoCreateReq && nardoCreateReq.body && typeof nardoCreateReq.body.redirect_url === 'string' &&
    nardoCreateReq.body.redirect_url.indexOf('parent.html?payment=return') !== -1 &&
    nardoCreateReq.body.redirect_url.indexOf('reference=' + encodeURIComponent(U.depositRef)) !== -1,
    nardoCreateReq && nardoCreateReq.body && nardoCreateReq.body.redirect_url);
  check('Create-link call sends the NardoPay bearer API key', nardoCreateReq && /^Bearer\s+\S+/.test(String(nardoCreateReq.headers && nardoCreateReq.headers.authorization || '')));

  const statusPending = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Deposit stays PENDING and uncredited until NardoPay confirms', ok(statusPending) && statusPending.data && statusPending.data.status === 'PENDING' && statusPending.data.credited === false && Number(statusPending.data.newBalance) === 0, 'status ' + statusPending.status);
  check('Pending status carries clear guidance, next step and receipt path',
    statusPending.data && statusPending.data.code === 'PAYMENT_PENDING' &&
    /not confirmed/i.test(String(statusPending.data.message || '')) &&
    /receipt/i.test(String(statusPending.data.nextStep || '')) &&
    statusPending.data.guidance && statusPending.data.guidance.code === 'PAYMENT_PENDING' &&
    statusPending.data.receiptPath === '/api/payments/receipt/' + encodeURIComponent(U.depositRef),
    JSON.stringify(statusPending.data));

  /* Checkout responses that are missing currency, use another currency, use a
   * different live/test mode, or return an unsafe URL must be rejected before
   * any checkout is shown. The rejected payment is marked FAILED and the wallet
   * is never touched. */
  const modeCases = [
    ['missing-currency', 1100, 'NARDO_CURRENCY_MISSING', /currency/i],
    ['usd-currency', 1200, 'NARDO_CURRENCY_MISMATCH', /USD/],
    ['mode-mismatch', 1300, 'NARDO_MODE_MISMATCH', /live|test/i],
    ['bad-url', 1400, 'NARDO_INVALID_URL', /checkout URL/i],
    ['link-failed', 1500, 'NARDO_LINK_FAILED', /at least UGX 500/]
  ];
  for (const [mode, amount, expectedCode, pattern] of modeCases) {
    nardoMockMode = mode;
    const rejected = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount, currency: 'UGX' }, tokens.PARENT);
    check('Checkout response "' + mode + '" is rejected with ' + expectedCode + ' (502)',
      rejected.status === 502 && rejected.data && rejected.data.code === expectedCode && pattern.test(String(rejected.data.message || '')) && !rejected.data.checkoutUrl,
      'status ' + rejected.status + ' ' + JSON.stringify(rejected.data));
  }
  nardoMockMode = 'ok';
  const walletAfterRejectedCheckouts = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Rejected checkouts leave the wallet at zero and credit nothing', Number(walletAfterRejectedCheckouts.data && walletAfterRejectedCheckouts.data.play_balance) === 0);

  const webhookUrl = '/api/payments/nardo-webhook';
  const baseWebhook = {
    event: 'payment.completed',
    status: 'completed',
    amount: 2000,
    currency: 'UGX',
    livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-' + U.depositRef,
    reference: 'nardo_' + U.depositRef,
    client_reference_id: U.depositRef,
    customer_id: String(U.student.id),
    metadata: { deposit_reference: U.depositRef, user_id: U.student.id }
  };
  const badSig = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET, '0'.repeat(64));
  check('Webhook with an invalid signature is rejected (401)', badSig.status === 401, 'status ' + badSig.status);
  const missingLive = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { livemode: undefined }), NARDO_WEBHOOK_SECRET);
  check('Webhook missing the livemode flag is rejected (400 NARDO_LIVEMODE_MISMATCH)', missingLive.status === 400 && missingLive.data && missingLive.data.code === 'NARDO_LIVEMODE_MISMATCH', 'status ' + missingLive.status + ' ' + JSON.stringify(missingLive.data));
  const wrongLive = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { livemode: !NARDO_LIVEMODE }), NARDO_WEBHOOK_SECRET);
  check('Webhook from the other live/test mode is rejected (400 NARDO_LIVEMODE_MISMATCH)', wrongLive.status === 400 && wrongLive.data && wrongLive.data.code === 'NARDO_LIVEMODE_MISMATCH', 'status ' + wrongLive.status + ' ' + JSON.stringify(wrongLive.data));
  const conflictingRefs = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { client_reference_id: 'NP-CONFLICT-000000' }), NARDO_WEBHOOK_SECRET);
  check('Webhook with conflicting internal references is rejected (400)', conflictingRefs.status === 400 && /do not match/i.test(String(conflictingRefs.data && conflictingRefs.data.message)), 'status ' + conflictingRefs.status + ' ' + JSON.stringify(conflictingRefs.data));
  const unknownRefWebhook = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, {
    transaction_id: 'TXN-UNKNOWN-' + U.depositRef,
    reference: 'nardo_unknown',
    client_reference_id: 'NP-DOES-NOT-EXIST',
    metadata: { deposit_reference: 'NP-DOES-NOT-EXIST', user_id: U.student.id }
  }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook for an unknown payment is acknowledged without crediting (200)', unknownRefWebhook.status === 200 && unknownRefWebhook.data && /not found/i.test(String(unknownRefWebhook.data.message || '')), 'status ' + unknownRefWebhook.status + ' ' + JSON.stringify(unknownRefWebhook.data));
  const walletAfterUnknownWebhook = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Unknown-reference webhook leaves the wallet unchanged', Number(walletAfterUnknownWebhook.data && walletAfterUnknownWebhook.data.play_balance) === 0);
  const wrongAmount = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { amount: 1999 }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched amount is rejected (400)', wrongAmount.status === 400, 'status ' + wrongAmount.status);
  const wrongCurrency = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { currency: 'USD' }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched currency is rejected (400)', wrongCurrency.status === 400, 'status ' + wrongCurrency.status);
  const wrongUser = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { metadata: { deposit_reference: U.depositRef, user_id: U.student2.id } }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched user is rejected (400)', wrongUser.status === 400, 'status ' + wrongUser.status);
  const wrongCustomer = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { customer_id: String(U.student2.id) }), NARDO_WEBHOOK_SECRET);
  check('Signed webhook with a mismatched customer_id is rejected (400)', wrongCustomer.status === 400, 'status ' + wrongCustomer.status);
  const missingTxn = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { transaction_id: undefined }), NARDO_WEBHOOK_SECRET);
  check('Completed webhook without transaction_id is rejected (400)', missingTxn.status === 400, 'status ' + missingTxn.status);
  const nonCompletedStatus = await sendNardoWebhook(webhookUrl, Object.assign({}, baseWebhook, { status: 'successful' }), NARDO_WEBHOOK_SECRET);
  check('payment.completed with status other than completed does not credit', ok(nonCompletedStatus) && nonCompletedStatus.data && /no action taken/i.test(String(nonCompletedStatus.data.message || '')), JSON.stringify(nonCompletedStatus.data));

  const goodWebhook = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET);
  check('Signed payment.completed webhook credits the wallet (200)', ok(goodWebhook) && goodWebhook.data && goodWebhook.data.status === 'SUCCESSFUL' && goodWebhook.data.credited === true && Number(goodWebhook.data.newBalance) === 1840, 'status ' + goodWebhook.status + ' ' + JSON.stringify(goodWebhook.data));
  check('Crediting webhook response logs the NardoPay transaction_id', ok(goodWebhook) && goodWebhook.data && goodWebhook.data.transactionId === baseWebhook.transaction_id);
  const dupWebhook = await sendNardoWebhook(webhookUrl, baseWebhook, NARDO_WEBHOOK_SECRET);
  check('Duplicate payment.completed webhook is idempotent', ok(dupWebhook) && dupWebhook.data && dupWebhook.data.credited === false && dupWebhook.data.duplicate === true && Number(dupWebhook.data.newBalance) === 1840, JSON.stringify(dupWebhook.data));

  const studentWalletAfterDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet play balance is UGX 1,840 after deposit', ok(studentWalletAfterDeposit) && Number(studentWalletAfterDeposit.data.play_balance) === 1840);
  const adminWalletAfterDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform wallet receives the UGX 160 deposit fee', ok(adminWalletAfterDeposit) && Number(adminWalletAfterDeposit.data.play_balance) === 160);
  const studentDepositTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  check('Deposit is recorded as a net DEPOSIT transaction', ok(studentDepositTx) && arr(studentDepositTx.data).some(function (t) { return String(t.trans_type).toUpperCase() === 'DEPOSIT' && Number(t.amount) === 1840 && t.reference_text === U.depositRef; }));

  const statusCheck = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Initiating parent can check deposit status (200)', ok(statusCheck) && statusCheck.data && statusCheck.data.status === 'SUCCESSFUL' && Number(statusCheck.data.netAmount) === 1840 && Number(statusCheck.data.newBalance) === 1840, 'status ' + statusCheck.status);
  const statusRepeat = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.PARENT);
  check('Repeated status checks do not re-credit the wallet', ok(statusRepeat) && Number(statusRepeat.data.newBalance) === 1840);
  const statusAdmin = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.ADMIN);
  check('Super admin can check any deposit status (200)', ok(statusAdmin) && statusAdmin.data && statusAdmin.data.status === 'SUCCESSFUL', 'status ' + statusAdmin.status);
  const statusTeacher = await req('POST', '/api/payments/status', { referenceId: U.depositRef }, tokens.TEACHER);
  check('Unrelated user cannot check someone else payment status (403)', statusTeacher.status === 403, 'status ' + statusTeacher.status);
  const statusAnon = await req('POST', '/api/payments/status', { referenceId: U.depositRef });
  check('Anonymous payment status request is rejected (401)', statusAnon.status === 401, 'status ' + statusAnon.status);
  const statusMissing = await req('POST', '/api/payments/status', { referenceId: 'NP-DOES-NOT-EXIST' }, tokens.ADMIN);
  check('Unknown payment reference returns 404', statusMissing.status === 404, 'status ' + statusMissing.status);
  const adminWalletAfterRepeat = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee is credited once (platform balance still UGX 160)', Number(adminWalletAfterRepeat.data.play_balance) === 160);

  const idemDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX' }, tokens.PARENT);
  const idemRef = idemDeposit.data && idemDeposit.data.referenceId;
  const reusedTxn = await sendNardoWebhook(webhookUrl, {
    event: 'payment.completed', status: 'completed', amount: 1000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: baseWebhook.transaction_id,
    client_reference_id: idemRef,
    customer_id: String(U.student.id),
    metadata: { deposit_reference: idemRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Reused NardoPay transaction_id is ignored for another top-up', ok(reusedTxn) && reusedTxn.data && reusedTxn.data.duplicate === true && reusedTxn.data.credited === false, JSON.stringify(reusedTxn.data));
  const walletAfterReusedTxn = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Reused transaction_id leaves student balance at UGX 1,840', Number(walletAfterReusedTxn.data.play_balance) === 1840);
  const adminAfterReusedTxn = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Reused transaction_id credits no extra developer fee (platform balance still UGX 160)', Number(adminAfterReusedTxn.data.play_balance) === 160);
  await sendNardoWebhook(webhookUrl, {
    event: 'payment.failed', status: 'failed', amount: 1000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-FAIL-' + idemRef,
    client_reference_id: idemRef,
    metadata: { deposit_reference: idemRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);

  const failDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX' }, tokens.PARENT);
  const failRef = failDeposit.data && failDeposit.data.referenceId;
  check('A second deposit starts PENDING with fee 80 and net 920', ok(failDeposit) && failDeposit.data && Number(failDeposit.data.fee) === 80 && Number(failDeposit.data.netAmount) === 920 && typeof failRef === 'string');
  const failWebhook = await sendNardoWebhook(webhookUrl, {
    event: 'payment.failed', status: 'failed', amount: 1000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-FAIL-' + failRef,
    client_reference_id: failRef,
    reference: 'nardo_' + failRef,
    metadata: { deposit_reference: failRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed payment.failed webhook marks the deposit FAILED', ok(failWebhook) && failWebhook.data && failWebhook.data.status === 'FAILED' && failWebhook.data.credited === false, JSON.stringify(failWebhook.data));
  const lateCompletion = await sendNardoWebhook(webhookUrl, {
    event: 'payment.completed', status: 'completed', amount: 1000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-LATE-' + failRef,
    client_reference_id: failRef,
    reference: 'nardo_' + failRef,
    metadata: { deposit_reference: failRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Completion event after failure is ignored and does not credit', ok(lateCompletion) && lateCompletion.data && lateCompletion.data.status === 'FAILED' && lateCompletion.data.credited === false, JSON.stringify(lateCompletion.data));
  const walletAfterFailed = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Failed deposit leaves the student balance at UGX 1,840', Number(walletAfterFailed.data.play_balance) === 1840);
  const adminWalletAfterFailed = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Failed deposit credits no developer fee (platform balance still UGX 160)', Number(adminWalletAfterFailed.data.play_balance) === 160);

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
  check('Starting quiz 1 deducts the stake (balance UGX 1,340)', start1.data && Number(start1.data.newBalance) === 1340, start1.data && start1.data.newBalance);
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
  check('Winning payout fee is 8% of profit (UGX 80)', r1 && Number(r1.fee) === 80 && Number(r1.payout) === 1420);
  check('New play balance is UGX 2,760 (1,340 + 1,420)', r1 && Number(r1.newPlayBalance) === 2760);
  check('No savings redirect on a winning attempt', r1 && Number(r1.savingsRedirected) === 0 && Number(r1.newSavingsBalance) === 0);

  const dupSubmit = await req('POST', '/api/quiz/submit', { attemptId: attempt1, answers: answers1 }, tokens.STUDENT);
  check('A graded attempt cannot be submitted twice (400)', dupSubmit.status === 400, 'status ' + dupSubmit.status);

  const history = await req('GET', '/api/quiz/attempts/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  const historyAttempt1 = ok(history) ? byId(history.data, attempt1) : null;
  check('Attempt history shows quiz 1 as GRADED with saved timing data', historyAttempt1 && historyAttempt1.status === 'GRADED' && Number(historyAttempt1.score_percentage) === 100 && JSON.stringify(historyAttempt1.question_times) === JSON.stringify([12000, 30000, 20000, 15000, 25000]), historyAttempt1 && JSON.stringify(historyAttempt1.question_times));
  check('Graded attempt stores payout and multiplier', historyAttempt1 && Number(historyAttempt1.payout) === 1420 && Number(historyAttempt1.multiplier) === 3 && Number(historyAttempt1.dev_fee) === 80);
  const adminWalletAfterQuiz1 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer receives the UGX 80 quiz fee (platform balance UGX 240)', Number(adminWalletAfterQuiz1.data.play_balance) === 240);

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
  check('Student starts quiz 2 (balance UGX 2,260)', ok(start2) && Number(start2.data.newBalance) === 2260, 'status ' + start2.status);
  const submit2 = await req('POST', '/api/quiz/submit', {
    attemptId: start2.data && start2.data.attemptId, answers: ['A', 'D', 'D', 'D', 'D'], questionTimes: [1000, 1000, 1000, 1000, 1000]
  }, tokens.STUDENT);
  check('Weak quiz 2 submission is graded (200)', ok(submit2) && Number(submit2.data.score) === 20, 'status ' + submit2.status + ' score ' + (submit2.data && submit2.data.score));
  const r2 = submit2.data && submit2.data.result;
  check('20% (40% and below) uses the savings redirect tier with no payout', r2 && r2.tier === 'savings_redirect' && Number(r2.multiplier) === 0 && Number(r2.payout) === 0);
  check('Weak attempt retains 8% fee (UGX 40) and redirects UGX 460', r2 && Number(r2.fee) === 40 && Number(r2.savingsRedirected) === 460);
  check('Weak attempt adds UGX 460 to savings and leaves play at UGX 2,260', r2 && Number(r2.newSavingsBalance) === 460 && Number(r2.newPlayBalance) === 2260);
  const walletAfterWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet shows UGX 2,260 play and UGX 460 savings', Number(walletAfterWeak.data.play_balance) === 2260 && Number(walletAfterWeak.data.savings_balance) === 460);
  const studentTxWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  check('Weak attempt records a SAVINGS_REDIRECT transaction', ok(studentTxWeak) && arr(studentTxWeak.data).some(function (t) { return String(t.trans_type).toUpperCase() === 'SAVINGS_REDIRECT' && Number(t.amount) === 460; }));
  const adminWalletAfterWeak = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer receives the UGX 40 weak-attempt fee (platform balance UGX 280)', Number(adminWalletAfterWeak.data.play_balance) === 280);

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
  check('Student starts quiz 3 (balance UGX 1,760)', ok(start3) && Number(start3.data.newBalance) === 1760, 'status ' + start3.status);
  const submit3 = await req('POST', '/api/quiz/submit', {
    attemptId: start3.data && start3.data.attemptId, answers: ['A', 'A', 'A', 'D', 'D'], questionTimes: [5000, 5000, 5000, 5000, 5000]
  }, tokens.STUDENT);
  check('Quiz 3 submission is graded at 60%', ok(submit3) && Number(submit3.data.score) === 60 && Number(submit3.data.correctAnswers) === 3, 'status ' + submit3.status + ' score ' + (submit3.data && submit3.data.score));
  const r3 = submit3.data && submit3.data.result;
  check('60% uses the 2x double tier', r3 && r3.tier === 'double' && Number(r3.multiplier) === 2);
  check('2x payout is UGX 1,000 gross, UGX 40 fee, UGX 960 net', r3 && Number(r3.grossPayout) === 1000 && Number(r3.fee) === 40 && Number(r3.payout) === 960);
  check('Play balance returns to UGX 2,720 and savings stays UGX 460', r3 && Number(r3.newPlayBalance) === 2720 && Number(r3.newSavingsBalance) === 460);
  const adminWalletAfterQuiz3 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform balance is UGX 320 after quiz fees', Number(adminWalletAfterQuiz3.data.play_balance) === 320);

  const quiz4Reg = await req('POST', '/api/quiz/quizzes', {
    title: 'One Question Balance Check', subjectId: U.subject.id, defaultTimeLimitSeconds: 10, className: 'S.2 West', expiresAt: futureExpiry,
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
  check('Approval computes 8% fee (UGX 8) and net UGX 92', approvePlay.data && Number(approvePlay.data.fee) === 8 && Number(approvePlay.data.netAmount) === 92);
  check('Approval deducts the UGX 100 gross from PLAY (balance UGX 2,620)', approvePlay.data && Number(approvePlay.data.newBalance) === 2620);
  const doubleApprove = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/approve', {}, tokens.PARENT);
  check('Approved request cannot be reviewed again (400)', doubleApprove.status === 400, 'status ' + doubleApprove.status);

  const rejectSave = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/reject', { reason: 'Save for next term' }, tokens.PARENT);
  check('Parent rejects the SAVINGS request (200)', ok(rejectSave) && rejectSave.data && rejectSave.data.status === 'REJECTED', 'status ' + rejectSave.status);
  check('Rejection stores the reviewer note', rejectSave.data && rejectSave.data.reason === 'Save for next term');
  const walletAfterReject = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Rejected request leaves SAVINGS unchanged at UGX 460', Number(walletAfterReject.data.savings_balance) === 460);
  const rejectAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq1Id) + '/reject', { reason: 'Again' }, tokens.PARENT);
  check('Rejected request cannot be reviewed again (400)', rejectAgain.status === 400, 'status ' + rejectAgain.status);

  const saveReq2 = await req('POST', '/api/users/' + encodeURIComponent(U.student.id) + '/withdrawal-request', { amount: 200, source: 'SAVINGS', teacherPhone: '0771000010', studentName: 'Student Alpha', reason: 'Books for term retry' }, tokens.STUDENT);
  check('Student resubmits a UGX 200 SAVINGS request (201)', saveReq2.status === 201 && saveReq2.data && saveReq2.data.requestId !== undefined, 'status ' + saveReq2.status);
  const saveReq2Id = saveReq2.data && saveReq2.data.requestId;
  const approveSave = await req('PUT', '/api/users/withdrawal-requests/' + encodeURIComponent(saveReq2Id) + '/approve', { action: 'approve', reason: 'Approved for books' }, tokens.PARENT);
  check('Parent approves the SAVINGS request via users surface (200)', ok(approveSave) && approveSave.data && approveSave.data.status === 'APPROVED', 'status ' + approveSave.status);
  check('Savings approval deducts gross UGX 200 (new savings UGX 260)', approveSave.data && Number(approveSave.data.newBalance) === 260 && approveSave.data.source === 'SAVINGS');
  check('Savings approval computes UGX 16 fee and UGX 184 net', approveSave.data && Number(approveSave.data.fee) === 16 && Number(approveSave.data.netAmount) === 184);
  const walletAfterApprovals = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Wallet after approvals is UGX 2,620 play and UGX 260 savings', Number(walletAfterApprovals.data.play_balance) === 2620 && Number(walletAfterApprovals.data.savings_balance) === 260);
  const adminWalletBeforePayouts = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer wallet still holds UGX 320 before payouts', Number(adminWalletBeforePayouts.data.play_balance) === 320);

  const studentPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.STUDENT);
  check('Student cannot pay out a withdrawal (403)', studentPayout.status === 403, 'status ' + studentPayout.status);
  const teacherPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.TEACHER);
  check('Teacher cannot pay out a withdrawal (403)', teacherPayout.status === 403, 'status ' + teacherPayout.status);
  const unlinkedPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT_B);
  check('Unlinked parent cannot pay out this request (403)', unlinkedPayout.status === 403, 'status ' + unlinkedPayout.status);

  const parentPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT);
  check('Linked parent records the approved PLAY payout manually (200)', ok(parentPayout), 'status ' + parentPayout.status);
  check('Payout reports PAID with gross 100, fee 8 and net 92', parentPayout.data && parentPayout.data.status === 'PAID' && Number(parentPayout.data.grossAmount) === 100 && Number(parentPayout.data.fee) === 8 && Number(parentPayout.data.netAmount) === 92);
  check('Payout sends to normalised parent phone 256770123456', parentPayout.data && parentPayout.data.phone === '256770123456');
  check('Manual payout is recorded immediately with a payout reference', parentPayout.data && parentPayout.data.mode === 'manual' && parentPayout.data.payoutMode === 'manual' && parentPayout.data.referenceId === 'WR-PAY-' + playReqId);

  const adminWalletAfterPayout1 = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee UGX 8 is credited when the payout happens (balance UGX 328)', Number(adminWalletAfterPayout1.data.play_balance) === 328);
  const payoutAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(playReqId) + '/payout', { phone: '0770123456' }, tokens.PARENT);
  check('An already PAID request cannot be paid out twice (400)', payoutAgain.status === 400, 'status ' + payoutAgain.status);
  const adminWalletAfterPayoutAgain = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Duplicate payout attempt does not credit another fee', Number(adminWalletAfterPayoutAgain.data.play_balance) === 328);

  const adminPayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(saveReq2Id) + '/payout', { phone: '0771000001' }, tokens.ADMIN);
  check('Super admin pays out the approved SAVINGS request (200)', ok(adminPayout) && adminPayout.data && adminPayout.data.status === 'PAID', 'status ' + adminPayout.status);
  check('Savings payout reports gross 200, fee 16 and net 184', adminPayout.data && Number(adminPayout.data.grossAmount) === 200 && Number(adminPayout.data.fee) === 16 && Number(adminPayout.data.netAmount) === 184);
  check('Savings manual payout records phone 256771000001 and a payout reference', adminPayout.data && adminPayout.data.mode === 'manual' && adminPayout.data.phone === '256771000001' && adminPayout.data.payoutReference === 'WR-PAY-' + saveReq2Id);
  const adminWalletFinal = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer platform balance is UGX 344 after both payouts', Number(adminWalletFinal.data.play_balance) === 344);

  const parentPaidList = await req('GET', '/api/payments/withdraw-requests', null, tokens.PARENT);
  const paidPlay = ok(parentPaidList) ? byId(parentPaidList.data, playReqId) : null;
  const paidSave = ok(parentPaidList) ? byId(parentPaidList.data, saveReq2Id) : null;
  check('Paid PLAY request is PAID with payout metadata', paidPlay && paidPlay.status === 'PAID' && paidPlay.payout_phone === '256770123456' && Number(paidPlay.net_amount) === 92 && Boolean(paidPlay.paid_at));
  check('Paid SAVINGS request is PAID with fee and net stored', paidSave && paidSave.status === 'PAID' && Number(paidSave.fee) === 16 && Number(paidSave.net_amount) === 184 && paidSave.payout_phone === '256771000001');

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
  check('Lock status carries the fee config too', lockedStatus.data && Number(lockedStatus.data.feeConfig.parentTermFeeUgx) === 5000 && Number(lockedStatus.data.feeConfig.developerFeePercent) === 8);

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
    subCreateReq.body.metadata.client_reference_id === subRef && String(subCreateReq.body.metadata.customer_id) === String(U.parent.id) &&
    subCreateReq.body.webhook_url && subCreateReq.body.webhook_url.indexOf('/api/payments/nardo-subscription-webhook') !== -1);
  check('Subscription create-link call sends only documented top-level fields',
    subCreateReq && subCreateReq.body && subCreateReq.body.link_type === 'payment' && subCreateReq.body.amount_mode === 'fixed' &&
    subCreateReq.body.client_reference_id === undefined && subCreateReq.body.customer_id === undefined &&
    subCreateReq.body.success_url === undefined && subCreateReq.body.cancel_url === undefined &&
    typeof subCreateReq.body.redirect_url === 'string' && subCreateReq.body.redirect_url.indexOf('subscription=1') !== -1);
  const parentGatePending = await req('GET', '/api/payments/subscription/status', null, tokens.PARENT);
  check('Parent stays locked until the NardoPay subscription webhook arrives', ok(parentGatePending) && parentGatePending.data && parentGatePending.data.active === false);
  const parentApiPending = await req('GET', '/api/users/' + encodeURIComponent(U.parent.id) + '/children', null, tokens.PARENT);
  check('Unconfirmed subscription checkout does not grant API access', parentApiPending.status === 402, 'status ' + parentApiPending.status);

  const subWebhookUrl = '/api/payments/nardo-subscription-webhook';
  const subWebhookBase = {
    event: 'payment.completed', status: 'completed', amount: 5000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-' + subRef,
    reference: 'nardo_' + subRef,
    client_reference_id: subRef,
    customer_id: String(U.parent.id),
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
  check('Summary totals match the ledger (staked 1500, savings 260, payouts 2380, dev fees 344)',
    Number(summary.data.totalStaked) === 1500 && Number(summary.data.totalSavings) === 260 &&
    Number(summary.data.totalPayouts) === 2380 && Number(summary.data.totalDevFees) === 344,
    summary.data && JSON.stringify({ staked: summary.data.totalStaked, savings: summary.data.totalSavings, payouts: summary.data.totalPayouts, dev: summary.data.totalDevFees }));
  check('Summary counts 3 attempts and 3 graded attempts', Number(counts.attempts) === 3 && Number(counts.gradedAttempts) === 3);
  check('Summary average score is 60%', Number(summary.data.avgScores) === 60, summary.data && summary.data.avgScores);
  const top = arr(summary.data && summary.data.topStudents);
  check('Top students list contains Student Alpha with 3 attempts', top.length === 1 && String(top[0].id) === String(U.student.id) && Number(top[0].attempts) === 3 && Number(top[0].bestScore) === 100, JSON.stringify(top.map(function (t) { return { id: t.id, attempts: t.attempts, avg: t.avgScore }; })));
  check('Top student wallet reflects play 2620 and savings 260', top[0] && Number(top[0].play_balance) === 2620 && Number(top[0].savings_balance) === 260);

  const developer = await req('GET', '/api/dashboard/developer', null, tokens.ADMIN);
  check('Developer dashboard returns 8% fee stats (6 fees totalling UGX 344)', ok(developer) && developer.data && Number(developer.data.totalDevFees) === 344 && Number(developer.data.feeCount) === 6 && Number(developer.data.developerFeePercent) === 8, 'status ' + developer.status);
  check('Developer platform wallet balance is UGX 344', developer.data && Number(developer.data.platformWalletBalance) === 344);
  check('Developer fee config is reported correctly', developer.data && developer.data.feeConfig && Number(developer.data.feeConfig.parentTermFeeUgx) === 5000 && Number(developer.data.feeConfig.developerFeePercent) === 8);

  const devLogs = await req('GET', '/api/dashboard/developer/logs', null, tokens.ADMIN);
  const logRows = arr(devLogs.data);
  check('Developer log lists all 6 DEV_FEE transactions', ok(devLogs) && logRows.length === 6 && logRows.every(function (t) { return String(t.trans_type).toUpperCase() === 'DEV_FEE'; }));
  const feeAmounts = logRows.map(function (t) { return Number(t.amount); }).sort(function (a, b) { return a - b; });
  check('Fee ledger amounts are 8, 16, 40, 40, 80 and 160', JSON.stringify(feeAmounts) === JSON.stringify([8, 16, 40, 40, 80, 160]), JSON.stringify(feeAmounts));
  check('Developer logs are enriched with the platform wallet owner', logRows.every(function (t) { return t.user_name === U.admin.username && t.wallet_user_id === U.admin.id; }));
  check('Fee ledger references are unique', new Set(logRows.map(function (t) { return t.reference_text; })).size === 6);

  const adminTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id) + '/transactions', null, tokens.ADMIN);
  check('Platform wallet ledger contains only the 6 developer fees', ok(adminTx) && arr(adminTx.data).length === 6 && arr(adminTx.data).every(function (t) { return String(t.trans_type).toUpperCase() === 'DEV_FEE'; }));
  check('Platform wallet transaction total equals UGX 344', ok(adminTx) && arr(adminTx.data).reduce(function (sum, t) { return sum + Number(t.amount); }, 0) === 344);

  const studentTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.PARENT);
  const withdrawalTxs = arr(studentTx.data).filter(function (t) { return String(t.trans_type).toUpperCase() === 'WITHDRAWAL'; });
  check('Parent sees the two WITHDRAWAL ledger entries at gross amounts', ok(studentTx) && withdrawalTxs.length === 2 && withdrawalTxs.some(function (t) { return Number(t.amount) === 100; }) && withdrawalTxs.some(function (t) { return Number(t.amount) === 200; }));
  check('Withdrawal ledger entries describe the 8% developer fee', withdrawalTxs.every(function (t) { return /8% developer fee/i.test(String(t.description || '')); }));

  const adminSchools = await req('GET', '/api/schools', null, tokens.ADMIN);
  const schoolARow = ok(adminSchools) ? arr(adminSchools.data).find(function (s) { return s.code === U.codeA; }) : null;
  check('Admin school list shows School A approved with 6 members and 3 students', schoolARow && schoolARow.approved === true && Number(schoolARow.member_count) === 6 && Number(schoolARow.student_count) === 3 && schoolARow.owner_email === ownerAEmail, schoolARow && JSON.stringify({ members: schoolARow.member_count, students: schoolARow.student_count }));
  check('Admin school list never leaks password hashes', ok(adminSchools) && !hasPasswordField(adminSchools.data));

  const report = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.ADMIN);
  check('School A report loads for the super admin (200)', ok(report) && report.data && report.data.school && report.data.school.code === U.codeA, 'status ' + report.status);
  const totals = (report.data && report.data.totals) || {};
  check('Report totals reflect 3 students, 3 graded attempts, staked 1500, payouts 2380, savings 260', Number(totals.students) === 3 && Number(totals.gradedAttempts) === 3 && Number(totals.totalStaked) === 1500 && Number(totals.totalPayouts) === 2380 && Number(totals.totalSavings) === 260, JSON.stringify(totals));
  check('Report attempts developer fees total UGX 160', Number(totals.totalDevFees) === 160);
  const rankings = arr(report.data && report.data.rankings);
  check('Rankings put Student Alpha first with 60% average', rankings.length === 3 && String(rankings[0].student_id) === String(U.student.id) && rankings[0].rank === 1 && Number(rankings[0].avgScore) === 60, JSON.stringify(rankings.map(function (r) { return { rank: r.rank, avg: r.avgScore }; })));
  check('Subject performance includes Mathematics with 3 attempts', arr(report.data && report.data.subjectPerformance).some(function (s) { return s.subject_name === 'Mathematics' && Number(s.attempts) === 3 && Number(s.avgScore) === 60; }));

  const reportOwner = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.OWNER);
  check('School admin can read their own school report (200)', ok(reportOwner), 'status ' + reportOwner.status);
  const reportTeacher = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.TEACHER);
  check('Teacher can read their school report (200)', ok(reportTeacher), 'status ' + reportTeacher.status);
  const reportParent = await req('GET', '/api/reports/' + encodeURIComponent(U.codeA), null, tokens.PARENT);
  check('Parent can read their school report with class/stream performance (200)', ok(reportParent) && Array.isArray(reportParent.data && reportParent.data.classPerformance), 'status ' + reportParent.status);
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

  const financeNoPhoneCode = await req('POST', '/api/payments/manual-deposit/send-code', { studentId: U.student.id }, tokens.FINANCE);
  check('Manual deposit SMS verification uses the finance admin own phone (ADMIN_PHONE_REQUIRED when missing)', financeNoPhoneCode.status === 400 && financeNoPhoneCode.data && financeNoPhoneCode.data.code === 'ADMIN_PHONE_REQUIRED', 'status ' + financeNoPhoneCode.status);

  const financeUsers = await req('GET', '/api/users', null, tokens.FINANCE);
  const financeUserRows = ok(financeUsers) ? arr(financeUsers.data) : [];
  check('Finance admin user list is scoped to School A', ok(financeUsers) && financeUserRows.length === 7 && financeUserRows.every(function (u) { return u.school_code === U.codeA; }) && !financeUserRows.some(function (u) { return u.email === ownerBEmail || u.id === U.parentB.id; }), 'count ' + financeUserRows.length);
  check('Finance admin sees School A students and wallets', financeUserRows.some(function (u) { return u.id === U.student2.id; }) && financeUserRows.some(function (u) { return u.id === U.student.id; }));
  const financeOwnSchoolView = await req('GET', '/api/schools/' + encodeURIComponent(U.codeA), null, tokens.FINANCE);
  check('Finance admin can read their selected school (200)', ok(financeOwnSchoolView) && financeOwnSchoolView.data && financeOwnSchoolView.data.code === U.codeA, 'status ' + financeOwnSchoolView.status);
  const financeOtherSchoolView = await req('GET', '/api/schools/' + encodeURIComponent(U.codeB), null, tokens.FINANCE);
  check('Finance admin cannot read another school (403)', financeOtherSchoolView.status === 403, 'status ' + financeOtherSchoolView.status);
  const financeReadsStudentWallet = await req('GET', '/api/users/' + encodeURIComponent(U.student.id) + '/wallet', null, tokens.FINANCE);
  check('Finance admin can view a School A student wallet (200)', ok(financeReadsStudentWallet) && Number(financeReadsStudentWallet.data.play_balance) === 2620 && Number(financeReadsStudentWallet.data.savings_balance) === 260, 'status ' + financeReadsStudentWallet.status);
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
  check('Finance deposit quotes UGX 920 net after the UGX 80 developer fee', financeDeposit.data && Number(financeDeposit.data.fee) === 80 && Number(financeDeposit.data.netAmount) === 920);
  const financeDepositRef = financeDeposit.data && financeDeposit.data.referenceId;
  const financeWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.completed', status: 'completed', amount: 1000, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-' + financeDepositRef,
    reference: 'nardo_' + financeDepositRef,
    client_reference_id: financeDepositRef,
    customer_id: String(U.student2.id),
    metadata: { deposit_reference: financeDepositRef, user_id: U.student2.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed NardoPay webhook credits the finance deposit', ok(financeWebhook) && financeWebhook.data && financeWebhook.data.credited === true && Number(financeWebhook.data.newBalance) === 920, JSON.stringify(financeWebhook.data));
  const financeStatus = await req('POST', '/api/payments/status', { referenceId: financeDepositRef }, tokens.FINANCE);
  check('Finance admin can check their own deposit status (200)', ok(financeStatus) && financeStatus.data && financeStatus.data.status === 'SUCCESSFUL' && Number(financeStatus.data.newBalance) === 920 && financeStatus.data.credited === true, 'status ' + financeStatus.status);
  const devWalletAfterFinanceDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Developer fee wallet rises to UGX 424 after the finance deposit', Number(devWalletAfterFinanceDeposit.data.play_balance) === 424);

  const gammaReg = await req('POST', '/api/users/register', { username: 'Student Gamma', email: gammaEmail, role: 'STUDENT', schoolCode: U.codeB, className: 'S.1 East' }, tokens.ADMIN);
  check('Super admin creates a School B student for scoping checks (201)', gammaReg.status === 201 && gammaReg.data && gammaReg.data.user && gammaReg.data.user.school_code === U.codeB, 'status ' + gammaReg.status);
  const gammaLogin = await login(gammaEmail, gammaReg.data && gammaReg.data.temporaryPassword, 'STUDENT', U.codeB);
  check('School B student signs in', ok(gammaLogin) && gammaLogin.data && gammaLogin.data.token, 'status ' + gammaLogin.status);
  const gammaToken = gammaLogin.data && gammaLogin.data.token;
  const gammaUserId = gammaReg.data && gammaReg.data.user && gammaReg.data.user.id;
  const gammaDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: gammaUserId, amount: 100, currency: 'UGX' }, tokens.ADMIN);
  check('Super admin starts a UGX 100 NardoPay deposit for the School B student (200)', ok(gammaDeposit) && gammaDeposit.data && gammaDeposit.data.status === 'PENDING', 'status ' + gammaDeposit.status);
  const gammaWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.completed', status: 'completed', amount: 100, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-' + (gammaDeposit.data && gammaDeposit.data.referenceId),
    reference: 'nardo_' + (gammaDeposit.data && gammaDeposit.data.referenceId),
    client_reference_id: gammaDeposit.data && gammaDeposit.data.referenceId,
    customer_id: String(gammaUserId),
    metadata: { deposit_reference: gammaDeposit.data && gammaDeposit.data.referenceId, user_id: gammaUserId }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed webhook credits the School B student UGX 92 net', ok(gammaWebhook) && gammaWebhook.data && gammaWebhook.data.credited === true && Number(gammaWebhook.data.newBalance) === 92, JSON.stringify(gammaWebhook.data));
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
  check('Finance approval deducts UGX 300 gross (balance UGX 620), fee UGX 24 and net UGX 276', financeApprove.data && Number(financeApprove.data.newBalance) === 620 && Number(financeApprove.data.fee) === 24 && Number(financeApprove.data.netAmount) === 276);
  const financeApproveAgain = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRequestId) + '/approve', {}, tokens.FINANCE);
  check('Finance admin cannot review an already approved request (400)', financeApproveAgain.status === 400, 'status ' + financeApproveAgain.status);
  const financePayout = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRequestId) + '/payout', { phone: '0771000055' }, tokens.FINANCE);
  check('Finance admin records the approved withdrawal payout manually (200)', ok(financePayout) && financePayout.data && financePayout.data.status === 'PAID' && financePayout.data.mode === 'manual', 'status ' + financePayout.status);
  check('Finance payout reports gross 300, fee 24, net 276 and teacher phone 256771000055', financePayout.data && Number(financePayout.data.grossAmount) === 300 && Number(financePayout.data.fee) === 24 && Number(financePayout.data.netAmount) === 276 && financePayout.data.phone === '256771000055' && financePayout.data.payoutMode === 'manual');
  const financePaidRowList = await req('GET', '/api/payments/withdraw-requests', null, tokens.FINANCE);
  const financePaidRow = ok(financePaidRowList) ? byId(financePaidRowList.data, financeRequestId) : null;
  check('Finance-admin paid request stores PAID, net and payout phone', financePaidRow && financePaidRow.status === 'PAID' && Number(financePaidRow.fee) === 24 && Number(financePaidRow.net_amount) === 276 && financePaidRow.payout_phone === '256771000055' && financePaidRow.teacher_phone === '256771000055' && financePaidRow.reviewer_name === 'Finance Alpha');

  const financeRejectRequest = await req('POST', '/api/users/' + encodeURIComponent(U.student2.id) + '/withdrawal-request', { amount: 100, source: 'PLAY', teacherPhone: '0771000056', studentName: 'Student Beta', reason: 'Reject test' }, tokens.STUDENT2);
  check('School A student submits a second request for finance rejection (201)', financeRejectRequest.status === 201 && financeRejectRequest.data && financeRejectRequest.data.requestId !== undefined, 'status ' + financeRejectRequest.status);
  const financeRejectId = financeRejectRequest.data && financeRejectRequest.data.requestId;
  const financeReject = await req('POST', '/api/payments/withdraw-requests/' + encodeURIComponent(financeRejectId) + '/reject', { reason: 'Missing receipt' }, tokens.FINANCE);
  check('Finance admin rejects a same-school withdrawal request with a reason (200)', ok(financeReject) && financeReject.data && financeReject.data.status === 'REJECTED' && financeReject.data.reason === 'Missing receipt', 'status ' + financeReject.status);
  const financeWalletAfter = await req('GET', '/api/users/' + encodeURIComponent(U.student2.id) + '/wallet', null, tokens.FINANCE);
  check('Rejected request leaves student2 balance at UGX 620 after the paid withdrawal', ok(financeWalletAfter) && Number(financeWalletAfter.data.play_balance) === 620 && Number(financeWalletAfter.data.savings_balance) === 0, 'status ' + financeWalletAfter.status);

  const financeDevSummary = await req('GET', '/api/dashboard/developer', null, tokens.ADMIN);
  check('Developer ledger records 9 fee events totalling UGX 456 after finance flows', ok(financeDevSummary) && Number(financeDevSummary.data.feeCount) === 9 && Number(financeDevSummary.data.totalDevFees) === 456 && Number(financeDevSummary.data.platformWalletBalance) === 456, financeDevSummary.data && JSON.stringify({ feeCount: financeDevSummary.data.feeCount, totalDevFees: financeDevSummary.data.totalDevFees, balance: financeDevSummary.data.platformWalletBalance }));
  const financeAdminSummaryCheck = await req('GET', '/api/users', null, tokens.FINANCE);
  check('Finance admin remains scoped after processing flows', ok(financeAdminSummaryCheck) && arr(financeAdminSummaryCheck.data).every(function (u) { return u.school_code === U.codeA; }));

  /* ------------------------------------------------------------------ */
  group('14. Public careers, partnership and Data & Idea Protection forms (FormSubmit relay)');
  /* ------------------------------------------------------------------ */

  const formStatus = await req('GET', '/api/public/forms/status');
  check('Public form status reports the FormSubmit relay as configured', ok(formStatus) && formStatus.data && formStatus.data.provider === 'FormSubmit.co' && formStatus.data.relayConfigured === true);
  check('Public form status never exposes the relay URL or secrets', ok(formStatus) && !/https?:\/\//i.test(JSON.stringify(formStatus.data)));
  check('Public form status reports local mail availability and delivery path safely', ok(formStatus) && typeof formStatus.data.localMailAvailable === 'boolean' && ['local-mail-fallback-formsubmit', 'formsubmit'].indexOf(formStatus.data.deliveryPath) !== -1);

  const mailBuilt = formMailer.buildFormEmail({
    _subject: '[SH-TEST] Hello é',
    _replyto: 'aisha@example.com',
    _template: 'table',
    message: 'Line one\r\nLine two',
    phone: '256700123456'
  });
  const mailHeaders = mailBuilt.message.split('\r\n\r\n')[0] || '';
  check('Local form mail builder creates a UTF-8 multipart email to the support inbox',
    mailBuilt.to === 'schoolarhubug@gmail.com' &&
    /^From: Schoolar Hub UG <no-reply@schoolarhubug\.com>$/m.test(mailHeaders) &&
    /^Reply-To: <aisha@example\.com>$/mi.test(mailHeaders) &&
    /multipart\/alternative; boundary=/.test(mailHeaders) &&
    /^Subject: =\?UTF-8\?B\?/m.test(mailHeaders),
    mailBuilt.to + ' ' + mailBuilt.subject);
  const mailInjection = formMailer.buildFormEmail({
    _subject: 'Hello\r\nBcc: evil@example.com',
    _replyto: 'bad@example.com\r\nBcc: evil@example.com',
    message: 'Line one\r\nLine two'
  });
  const injectionHeaders = mailInjection.message.split('\r\n\r\n')[0] || '';
  check('Local form mail builder prevents header injection from subject and reply-to',
    !/^Bcc:/mi.test(injectionHeaders) && !/^Reply-To:/mi.test(injectionHeaders) &&
    /^Subject: Hello Bcc: evil@example\.com$/m.test(injectionHeaders));
  const formMockMode = formStatus.data && formStatus.data.testRelay === true;

  const careerBase = {
    role: 'MARKETING_OFFICER',
    fullName: 'Aisha Nakato',
    email: 'aisha.' + suffix + '@example.com',
    phone: '0700123456',
    location: 'Kampala',
    currentRole: 'Communications student',
    portfolioUrl: 'https://example.com/portfolio',
    services: ['Social media management', 'Content creation and copywriting'],
    otherServices: 'Photography',
    startDate: '2027-01-10',
    engagement: 'Part-time',
    workArrangement: 'Hybrid',
    interviewMode: 'Video call',
    interviewDate: '2027-01-15',
    expectedPayUgx: 800000,
    commissionExpectation: 'Discuss at interview',
    notes: 'Available after 2pm.',
    consentAccurate: true,
    consentLegal: true,
    agreementVersion: '1.0'
  };
  const careerBad = function (patch) { return Object.assign({}, careerBase, patch); };

  const careerRoleBad = await req('POST', '/api/public/careers/application', careerBad({ role: 'DESIGNER' }));
  check('Career form rejects an unknown role (400 role)', careerRoleBad.status === 400 && careerRoleBad.data && careerRoleBad.data.field === 'role');
  const careerNameBad = await req('POST', '/api/public/careers/application', careerBad({ fullName: ' ' }));
  check('Career form requires a full name (400 fullName)', careerNameBad.status === 400 && careerNameBad.data && careerNameBad.data.field === 'fullName');
  const careerEmailBad = await req('POST', '/api/public/careers/application', careerBad({ email: 'not-an-email' }));
  check('Career form rejects an invalid email (400 email)', careerEmailBad.status === 400 && careerEmailBad.data && careerEmailBad.data.field === 'email');
  const careerPhoneBad = await req('POST', '/api/public/careers/application', careerBad({ phone: '12345' }));
  check('Career form rejects an invalid Ugandan phone (400 phone)', careerPhoneBad.status === 400 && careerPhoneBad.data && careerPhoneBad.data.field === 'phone');
  const careerLinkBad = await req('POST', '/api/public/careers/application', careerBad({ portfolioUrl: 'javascript:alert(1)' }));
  check('Career form rejects a non-http portfolio link (400 portfolioUrl)', careerLinkBad.status === 400 && careerLinkBad.data && careerLinkBad.data.field === 'portfolioUrl');
  const careerServiceBad = await req('POST', '/api/public/careers/application', careerBad({ services: ['Invented service'] }));
  check('Career form rejects services outside the role list (400 services)', careerServiceBad.status === 400 && careerServiceBad.data && careerServiceBad.data.field === 'services');
  const careerDateBad = await req('POST', '/api/public/careers/application', careerBad({ startDate: '2026-02-31' }));
  check('Career form rejects an impossible start date (400 startDate)', careerDateBad.status === 400 && careerDateBad.data && careerDateBad.data.field === 'startDate');
  const careerPayBad = await req('POST', '/api/public/careers/application', careerBad({ expectedPayUgx: -10 }));
  check('Career form rejects a negative expected pay (400 expectedPayUgx)', careerPayBad.status === 400 && careerPayBad.data && careerPayBad.data.field === 'expectedPayUgx');
  const careerConsentBad = await req('POST', '/api/public/careers/application', careerBad({ consentLegal: false }));
  check('Career form requires legal and data-protection consent (400 consentLegal)', careerConsentBad.status === 400 && careerConsentBad.data && careerConsentBad.data.field === 'consentLegal');
  const careerVersionBad = await req('POST', '/api/public/careers/application', careerBad({ agreementVersion: '0.9' }));
  check('Career form rejects a stale agreement version (400 agreementVersion)', careerVersionBad.status === 400 && careerVersionBad.data && careerVersionBad.data.field === 'agreementVersion');

  const honeyCountBefore = formMockRequests.length;
  const careerHoney = await req('POST', '/api/public/careers/application', careerBad({ _honey: 'https://spam.example' }));
  check('Career honeypot returns a silent success without relaying', ok(careerHoney) && careerHoney.data && careerHoney.data.success === true && (!formMockMode || formMockRequests.length === honeyCountBefore));

  if (formMockMode) {
    const beforeMkt = formMockRequests.length;
    const mktSubmit = await req('POST', '/api/public/careers/application', careerBase);
    const marketingRef = String(mktSubmit.data && mktSubmit.data.reference || '');
    check('Marketing Officer application is accepted with a JOB-MKT reference', ok(mktSubmit) && mktSubmit.data && mktSubmit.data.success === true && /^SH-JOB-MKT-\d{8}-[A-F0-9]{6}$/.test(marketingRef) && /Marketing Officer/.test(String(mktSubmit.data.message || '')), 'status ' + mktSubmit.status);
    check('Accepted application response does not expose password fields or full applicant PII', ok(mktSubmit) && !hasPasswordField(mktSubmit.data) && JSON.stringify(mktSubmit.data).indexOf(careerBase.email) === -1);
    const mktReq = formMockRequests[beforeMkt];
    const mktBody = (mktReq && mktReq.body) || {};
    check('Marketing submission relays to FormSubmit as JSON with reply-to and template options', Boolean(mktReq) && mktReq.method === 'POST' && mktReq.url === '/formsubmit' && /application\/json/i.test(String(mktReq.headers['content-type'] || '')) && /application\/json/i.test(String(mktReq.headers.accept || '')) && mktBody._replyto === careerBase.email && mktBody._template === 'table' && mktBody._captcha === 'false');
    check('Relayed marketing payload carries reference, normalized phone, services and consent', String(mktBody._subject || '').indexOf(marketingRef) !== -1 && mktBody.reference === marketingRef && mktBody.role === 'Marketing Officer' && mktBody.full_name === 'Aisha Nakato' && mktBody.phone === '256700123456' && mktBody.services_can_provide === 'Social media management; Content creation and copywriting' && mktBody.expected_monthly_pay_ugx === '800000' && /version 1\.0/.test(String(mktBody.legal_acceptance || '')) && Boolean(mktBody.submitted_ip) && Boolean(mktBody.submitted_user_agent));

    const financeCareer = Object.assign({}, careerBase, {
      role: 'FINANCE_ADMINISTRATOR',
      fullName: 'Brian Okello',
      email: 'finance.' + suffix + '@example.com',
      phone: '+256 772 000 111',
      portfolioUrl: '',
      services: ['Bookkeeping and financial records']
    });
    delete financeCareer.expectedPayUgx;
    const beforeFin = formMockRequests.length;
    const finSubmit = await req('POST', '/api/public/careers/application', financeCareer);
    const financeRef = String(finSubmit.data && finSubmit.data.reference || '');
    check('Finance Administrator application is accepted with a JOB-FIN reference', ok(finSubmit) && finSubmit.data && finSubmit.data.success === true && /^SH-JOB-FIN-\d{8}-[A-F0-9]{6}$/.test(financeRef) && finSubmit.data.role === 'Finance Administrator', 'status ' + finSubmit.status);
    const finReq = formMockRequests[beforeFin];
    const finBody = (finReq && finReq.body) || {};
    check('Relayed finance payload normalizes the +256 phone and marks unspecified pay', finBody.role === 'Finance Administrator' && finBody.phone === '256772000111' && finBody.expected_monthly_pay_ugx === 'Not specified' && finBody.portfolio_or_cv_link === 'Not provided' && finBody.services_can_provide === 'Bookkeeping and financial records');

    const beforeFail = formMockRequests.length;
    const relayFail = await req('POST', '/api/public/careers/application', careerBad({ email: 'relay-fail@example.com' }));
    check('FormSubmit relay failure returns 502 with a support-email fallback', relayFail.status === 502 && /schoolarhubug@gmail\.com/.test(String(relayFail.data && relayFail.data.message || '')) && formMockRequests.length === beforeFail + 1, 'status ' + relayFail.status);
  } else {
    console.log('  SKIP  FormSubmit mock relay checks (server FORM_SUBMIT_URL is not pointing at the local mock)');
  }

  const dpBase = {
    fullName: 'Brian Okello',
    email: 'brian.' + suffix + '@example.com',
    phone: '0772000111',
    organisation: 'Example School',
    relationship: 'Contractor or consultant',
    infoTypes: ['Personal data', 'Source code or designs'],
    acceptAgreement: true,
    acceptConfidentiality: true,
    acceptBreachNotice: true,
    acceptEvidence: true,
    signature: 'Brian Okello',
    agreementVersion: '1.0'
  };
  const dpBad = function (patch) { return Object.assign({}, dpBase, patch); };

  const dpEmailBad = await req('POST', '/api/public/data-protection/accept', dpBad({ email: 'not-an-email' }));
  check('Agreement form rejects an invalid email (400 email)', dpEmailBad.status === 400 && dpEmailBad.data && dpEmailBad.data.field === 'email');
  const dpPhoneBad = await req('POST', '/api/public/data-protection/accept', dpBad({ phone: '123' }));
  check('Agreement form rejects an invalid Ugandan phone (400 phone)', dpPhoneBad.status === 400 && dpPhoneBad.data && dpPhoneBad.data.field === 'phone');
  const dpRelBad = await req('POST', '/api/public/data-protection/accept', dpBad({ relationship: 'Stranger' }));
  check('Agreement form rejects an unknown relationship (400 relationship)', dpRelBad.status === 400 && dpRelBad.data && dpRelBad.data.field === 'relationship');
  const dpSigBad = await req('POST', '/api/public/data-protection/accept', dpBad({ signature: 'Someone Else' }));
  check('Agreement form requires the typed signature to match the legal name (400 signature)', dpSigBad.status === 400 && dpSigBad.data && dpSigBad.data.field === 'signature');
  const dpAgreementBad = await req('POST', '/api/public/data-protection/accept', dpBad({ acceptAgreement: false }));
  check('Agreement form requires acceptance of the agreement (400 acceptAgreement)', dpAgreementBad.status === 400 && dpAgreementBad.data && dpAgreementBad.data.field === 'acceptAgreement');
  const dpEvidenceBad = await req('POST', '/api/public/data-protection/accept', dpBad({ acceptEvidence: false }));
  check('Agreement form requires the electronic-evidence acknowledgement (400 acceptEvidence)', dpEvidenceBad.status === 400 && dpEvidenceBad.data && dpEvidenceBad.data.field === 'acceptEvidence');
  const dpVersionBad = await req('POST', '/api/public/data-protection/accept', dpBad({ agreementVersion: '0.9' }));
  check('Agreement form rejects a stale agreement version (400 agreementVersion)', dpVersionBad.status === 400 && dpVersionBad.data && dpVersionBad.data.field === 'agreementVersion');

  if (formMockMode) {
    const beforeDp = formMockRequests.length;
    const dpSubmit = await req('POST', '/api/public/data-protection/accept', dpBase);
    const dpRef = String(dpSubmit.data && dpSubmit.data.reference || '');
    check('Signed Data & Idea Protection Agreement returns a DPA reference and timestamp', ok(dpSubmit) && dpSubmit.data && dpSubmit.data.success === true && /^SH-DPA-\d{8}-[A-F0-9]{6}$/.test(dpRef) && !isNaN(new Date(String(dpSubmit.data.acceptedAt || '')).getTime()) && String(dpSubmit.data.message || '').indexOf(dpRef) !== -1, 'status ' + dpSubmit.status);
    const dpReq = formMockRequests[beforeDp];
    const dpBody = (dpReq && dpReq.body) || {};
    check('Relayed agreement payload records acknowledgements, typed signature and audit metadata', String(dpBody._subject || '').indexOf(dpRef) !== -1 && dpBody.agreement_version === '1.0' && dpBody.full_legal_name === 'Brian Okello' && dpBody.phone === '256772000111' && dpBody.organisation === 'Example School' && dpBody.relationship_to_schoolar_hub === 'Contractor or consultant' && dpBody.information_involved === 'Personal data; Source code or designs' && dpBody.electronic_signature === 'Brian Okello' && dpBody.accepted_agreement === 'Yes' && dpBody.accepted_confidentiality_undertaking === 'Yes' && dpBody.accepted_breach_notification_24h === 'Yes' && dpBody.accepted_electronic_evidence_notice === 'Yes' && Boolean(dpBody.submitted_ip) && Boolean(dpBody.submitted_user_agent));
  }

  const partnershipBase = {
    organisationName: 'Nakato Secondary School',
    organisationType: 'Secondary school',
    district: 'Kampala',
    website: 'https://school.example/partnership',
    learnerCount: 850,
    contactName: 'Amina Okello',
    roleTitle: 'Head Teacher',
    email: 'amina.' + suffix + '@example.com',
    phone: '0700123456',
    partnershipTypes: ['School launch partnership', 'Funding, CSR or sponsorship'],
    message: 'We would like to launch Schoolar Hub UG with our senior classes next term.',
    consentContact: true,
    consentLegal: true,
    agreementVersion: '1.0'
  };
  const partnershipBad = function (patch) { return Object.assign({}, partnershipBase, patch); };

  const partNameBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ organisationName: ' ' }));
  check('Partnership form requires an organisation name (400 organisationName)', partNameBad.status === 400 && partNameBad.data && partNameBad.data.field === 'organisationName');
  const partTypeBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ organisationType: 'Bank' }));
  check('Partnership form rejects an unknown organisation type (400 organisationType)', partTypeBad.status === 400 && partTypeBad.data && partTypeBad.data.field === 'organisationType');
  const partDistrictBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ district: '' }));
  check('Partnership form requires a district or city (400 district)', partDistrictBad.status === 400 && partDistrictBad.data && partDistrictBad.data.field === 'district');
  const partWebsiteBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ website: 'javascript:alert(1)' }));
  check('Partnership form rejects a non-http website link (400 website)', partWebsiteBad.status === 400 && partWebsiteBad.data && partWebsiteBad.data.field === 'website');
  const partLearnersBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ learnerCount: 12.5 }));
  check('Partnership form rejects a non-whole learner count (400 learnerCount)', partLearnersBad.status === 400 && partLearnersBad.data && partLearnersBad.data.field === 'learnerCount');
  const partEmailBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ email: 'not-an-email' }));
  check('Partnership form rejects an invalid email (400 email)', partEmailBad.status === 400 && partEmailBad.data && partEmailBad.data.field === 'email');
  const partPhoneBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ phone: '12345' }));
  check('Partnership form rejects an invalid Ugandan phone (400 phone)', partPhoneBad.status === 400 && partPhoneBad.data && partPhoneBad.data.field === 'phone');
  const partInterestsBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ partnershipTypes: ['Invented partnership'] }));
  check('Partnership form rejects partnership interests outside the list (400 partnershipTypes)', partInterestsBad.status === 400 && partInterestsBad.data && partInterestsBad.data.field === 'partnershipTypes');
  const partInterestsEmpty = await req('POST', '/api/public/partnerships/application', partnershipBad({ partnershipTypes: [] }));
  check('Partnership form requires at least one partnership interest (400 partnershipTypes)', partInterestsEmpty.status === 400 && partInterestsEmpty.data && partInterestsEmpty.data.field === 'partnershipTypes');
  const partMessageBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ message: 'Too short' }));
  check('Partnership form requires a message of at least 10 characters (400 message)', partMessageBad.status === 400 && partMessageBad.data && partMessageBad.data.field === 'message');
  const partConsentBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ consentContact: false }));
  check('Partnership form requires contact consent (400 consentContact)', partConsentBad.status === 400 && partConsentBad.data && partConsentBad.data.field === 'consentContact');
  const partLegalBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ consentLegal: false }));
  check('Partnership form requires legal and data-protection consent (400 consentLegal)', partLegalBad.status === 400 && partLegalBad.data && partLegalBad.data.field === 'consentLegal');
  const partVersionBad = await req('POST', '/api/public/partnerships/application', partnershipBad({ agreementVersion: '0.9' }));
  check('Partnership form rejects a stale agreement version (400 agreementVersion)', partVersionBad.status === 400 && partVersionBad.data && partVersionBad.data.field === 'agreementVersion');

  const partHoneyBefore = formMockRequests.length;
  const partHoney = await req('POST', '/api/public/partnerships/application', partnershipBad({ _honey: 'https://spam.example' }));
  check('Partnership honeypot returns a silent success without relaying', ok(partHoney) && partHoney.data && partHoney.data.success === true && (!formMockMode || formMockRequests.length === partHoneyBefore));

  if (formMockMode) {
    const beforePart = formMockRequests.length;
    const partSubmit = await req('POST', '/api/public/partnerships/application', partnershipBase);
    const partRef = String(partSubmit.data && partSubmit.data.reference || '');
    check('Partnership application is accepted with a SH-PART reference and organisation name', ok(partSubmit) && partSubmit.data && partSubmit.data.success === true && /^SH-PART-\d{8}-[A-F0-9]{6}$/.test(partRef) && partSubmit.data.organisationName === partnershipBase.organisationName && String(partSubmit.data.message || '').indexOf(partRef) !== -1 && /does not create a partnership until a separate written agreement/.test(String(partSubmit.data.message || '')), 'status ' + partSubmit.status);
    check('Accepted partnership response does not expose full applicant PII or password fields', ok(partSubmit) && !hasPasswordField(partSubmit.data) && JSON.stringify(partSubmit.data).indexOf(partnershipBase.email) === -1);
    const partReq = formMockRequests[beforePart];
    const partBody = (partReq && partReq.body) || {};
    check('Partnership submission relays to FormSubmit as JSON with reply-to and template options', Boolean(partReq) && partReq.method === 'POST' && partReq.url === '/formsubmit' && /application\/json/i.test(String(partReq.headers['content-type'] || '')) && /application\/json/i.test(String(partReq.headers.accept || '')) && partBody._replyto === partnershipBase.email && partBody._template === 'table' && partBody._captcha === 'false');
    check('Relayed partnership payload carries organisation, district, learners, contact, interests, message and legal version', String(partBody._subject || '').indexOf(partRef) !== -1 && partBody.reference === partRef && partBody.form_type === 'Partnership application (Schoolar Hub UG)' && partBody.organisation_name === 'Nakato Secondary School' && partBody.organisation_type === 'Secondary school' && partBody.district_or_city === 'Kampala' && partBody.website_or_social_link === 'https://school.example/partnership' && partBody.learner_count === '850' && partBody.contact_person === 'Amina Okello' && partBody.contact_role === 'Head Teacher' && partBody.email === partnershipBase.email && partBody.phone === '256700123456' && partBody.partnership_interests === 'School launch partnership; Funding, CSR or sponsorship' && String(partBody.message || '').indexOf('senior classes') !== -1 && partBody.contact_consent === 'Yes' && /version 1\.0/.test(String(partBody.legal_acceptance || '')) && Boolean(partBody.submitted_ip) && Boolean(partBody.submitted_user_agent));

    const beforePartFail = formMockRequests.length;
    const partRelayFail = await req('POST', '/api/public/partnerships/application', partnershipBad({ email: 'relay-fail@example.com' }));
    check('Partnership relay failure returns 502 with a support-email fallback', partRelayFail.status === 502 && /schoolarhubug@gmail\.com/.test(String(partRelayFail.data && partRelayFail.data.message || '')) && formMockRequests.length === beforePartFail + 1, 'status ' + partRelayFail.status);
  }

  /* ------------------------------------------------------------------ */
  group('15. Super-admin CSV user import/export and school data backup');
  /* ------------------------------------------------------------------ */

  const bulkParentEmail = 'bulk.parent.' + suffix + '@example.com';
  const bulkStudentEmail = 'bulk.student.' + suffix + '@example.com';
  const bulkTeacherEmail = 'bulk.teacher.' + suffix + '@example.com';
  const bulkExplicitEmail = 'bulk.explicit.' + suffix + '@example.com';
  const dupBulkEmail = 'bulk.dup.' + suffix + '@example.com';

  const usersBeforeDataTools = await req('GET', '/api/users', null, tokens.ADMIN);
  check('Platform starts the data-tools tests with 11 accounts (bootstrap + 7 School A + 3 School B)',
    ok(usersBeforeDataTools) && arr(usersBeforeDataTools.data).length === 11,
    'count ' + arr(usersBeforeDataTools && usersBeforeDataTools.data).length);

  const anonUserExport = await req('GET', '/api/admin/data/users/export?ids=' + encodeURIComponent(U.student.id));
  check('Anonymous selected-user export is rejected (401)', anonUserExport.status === 401, 'status ' + anonUserExport.status);
  const ownerUserExport = await req('GET', '/api/admin/data/users/export?ids=' + encodeURIComponent(U.student.id), null, tokens.OWNER);
  check('School admin cannot export platform users (403)', ownerUserExport.status === 403, 'status ' + ownerUserExport.status);
  const financeUserExport = await req('GET', '/api/admin/data/users/export?ids=' + encodeURIComponent(U.student.id), null, tokens.FINANCE);
  check('Finance admin cannot export platform users (403)', financeUserExport.status === 403, 'status ' + financeUserExport.status);
  const studentUserExport = await req('GET', '/api/admin/data/users/export?ids=' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Student cannot export platform users (403)', studentUserExport.status === 403, 'status ' + studentUserExport.status);

  const anonCsvImport = await req('POST', '/api/admin/data/users/import', { csv: 'username,email,role\nA,a@example.com,TEACHER' });
  check('Anonymous CSV user import is rejected (401)', anonCsvImport.status === 401, 'status ' + anonCsvImport.status);
  const ownerCsvImport = await req('POST', '/api/admin/data/users/import', { csv: 'username,email,role\nA,a@example.com,TEACHER' }, tokens.OWNER);
  check('School admin cannot bulk import users (403)', ownerCsvImport.status === 403, 'status ' + ownerCsvImport.status);
  const teacherCsvImport = await req('POST', '/api/admin/data/users/import', { csv: 'username,email,role\nA,a@example.com,TEACHER' }, tokens.TEACHER);
  check('Teacher cannot bulk import users (403)', teacherCsvImport.status === 403, 'status ' + teacherCsvImport.status);

  const emptyCsv = await req('POST', '/api/admin/data/users/import', { csv: '   ' }, tokens.ADMIN);
  check('CSV import rejects an empty file (400)', emptyCsv.status === 400 && emptyCsv.data && emptyCsv.data.message, 'status ' + emptyCsv.status);
  const missingHeaderCsv = await req('POST', '/api/admin/data/users/import', { csv: 'email,role\na@example.com,TEACHER' }, tokens.ADMIN);
  check('CSV import requires username, email and role headers (400)', missingHeaderCsv.status === 400 && /username, email and role/.test(String(missingHeaderCsv.data && missingHeaderCsv.data.message)), 'status ' + missingHeaderCsv.status);
  const duplicateHeaderCsv = await req('POST', '/api/admin/data/users/import', { csv: 'username,email,role,email\nA,a@example.com,TEACHER,b@example.com' }, tokens.ADMIN);
  check('CSV import rejects duplicate mapped headers (400)', duplicateHeaderCsv.status === 400 && /more than once/.test(String(duplicateHeaderCsv.data && duplicateHeaderCsv.data.message)), 'status ' + duplicateHeaderCsv.status);
  const tooManyCsvRows = ['username,email,role', ...Array.from({ length: 251 }, function (_, i) { return 'Row ' + i + ',row' + i + '@example.com,TEACHER'; })].join('\n');
  const tooManyRowsRes = await req('POST', '/api/admin/data/users/import', { csv: tooManyCsvRows }, tokens.ADMIN);
  check('CSV import rejects more than 250 user rows (400)', tooManyRowsRes.status === 400 && /at most 250/.test(String(tooManyRowsRes.data && tooManyRowsRes.data.message)), 'status ' + tooManyRowsRes.status);
  const oversizedCsv = 'username,email,role\n' + 'A,a@example.com,TEACHER\n' + 'x'.repeat(360 * 1024) + '\n';
  const oversizedCsvRes = await req('POST', '/api/admin/data/users/import', { csv: oversizedCsv }, tokens.ADMIN);
  check('CSV import rejects a file over 350 KB (400)', oversizedCsvRes.status === 400 && /350 KB/.test(String(oversizedCsvRes.data && oversizedCsvRes.data.message)), 'status ' + oversizedCsvRes.status);

  const bulkRows = [
    ['username', 'email', 'role', 'school_code', 'phone_number', 'class_name', 'parent_email', 'password', 'approved'],
    ['Bulk Parent', bulkParentEmail, 'PARENT', U.codeA, '0700111222', '', '', '', 'true'],
    ['Bulk Student', bulkStudentEmail, 'STUDENT', U.codeA, '0700111333', 'S.3 North, Day', bulkParentEmail, '', 'true'],
    ['Bulk Teacher', bulkTeacherEmail, 'TEACHER', U.codeA, '0770111444', '', '', '', 'true'],
    ['=1+1', bulkExplicitEmail, 'SCHOOL_ADMIN', U.codeA, '', '', '', 'BulkPass#2026', 'false'],
    ['Existing Student', studentEmail, 'STUDENT', U.codeA, '', '', parentEmail, '', 'true'],
    ['Bad Role', 'bad.role.' + suffix + '@example.com', 'PRINCIPAL', U.codeA, '', '', '', '', 'true'],
    ['Bad School', 'bad.school.' + suffix + '@example.com', 'STUDENT', 'SCH-999', '', '', '', '', 'true'],
    ['Ghost Parent', 'bad.parent.' + suffix + '@example.com', 'STUDENT', U.codeA, '', '', 'missing.' + suffix + '@example.com', '', 'true'],
    ['Dup One', dupBulkEmail, 'TEACHER', U.codeA, '', '', '', '', 'true'],
    ['Dup Two', dupBulkEmail, 'TEACHER', U.codeA, '', '', '', '', 'true']
  ];
  const bulkCsv = bulkRows.map(function (row) {
    return row.map(function (cell) {
      const text = String(cell === undefined || cell === null ? '' : cell);
      return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }).join(',');
  }).join('\r\n') + '\r\n';

  const bulkImport = await req('POST', '/api/admin/data/users/import', { csv: bulkCsv }, tokens.ADMIN);
  const bulkSummary = (bulkImport.data && bulkImport.data.summary) || {};
  const bulkCreated = arr(bulkImport.data && bulkImport.data.created);
  const bulkSkipped = arr(bulkImport.data && bulkImport.data.skipped);
  check('Super admin imports a mixed CSV: 5 created and 5 skipped',
    ok(bulkImport) && bulkSummary.totalRows === 10 && bulkSummary.created === 5 && bulkSummary.skipped === 5 && bulkCreated.length === 5 && bulkSkipped.length === 5,
    JSON.stringify(bulkSummary));
  check('CSV import reports temporary passwords for 4 rows and links 1 parent',
    bulkSummary.temporaryPasswords === 4 && bulkSummary.linkedParents === 1, JSON.stringify(bulkSummary));
  check('CSV import response never includes password hashes or auth identifiers',
    !hasPasswordField(bulkImport.data) && JSON.stringify(bulkImport.data).indexOf('password_hash') === -1 && JSON.stringify(bulkImport.data).indexOf('auth_id') === -1);
  const skippedByEmail = {};
  bulkSkipped.forEach(function (s) { skippedByEmail[String(s.email || '')] = s; });
  check('CSV import skips an existing email and a duplicate email inside the file',
    skippedByEmail[studentEmail] && /already exists/.test(skippedByEmail[studentEmail].message) &&
    skippedByEmail[dupBulkEmail] && /Duplicate email in CSV/.test(skippedByEmail[dupBulkEmail].message), JSON.stringify(skippedByEmail[dupBulkEmail] || {}));
  check('CSV import skips an invalid role, an unknown school and an unresolved parent',
    skippedByEmail['bad.role.' + suffix + '@example.com'] && /Role must be one of/.test(skippedByEmail['bad.role.' + suffix + '@example.com'].message) &&
    skippedByEmail['bad.school.' + suffix + '@example.com'] && /Unknown school_code/.test(skippedByEmail['bad.school.' + suffix + '@example.com'].message) &&
    skippedByEmail['bad.parent.' + suffix + '@example.com'] && /Parent email is not registered/.test(skippedByEmail['bad.parent.' + suffix + '@example.com'].message));
  const tempEntry = function (email) {
    return bulkCreated.find(function (c) { return String(c.email || '') === email; }) || null;
  };
  check('Bulk Parent, Student and Teacher receive one-time temporary passwords while the explicit-password row does not',
    tempEntry(bulkParentEmail) && typeof tempEntry(bulkParentEmail).temporaryPassword === 'string' && tempEntry(bulkParentEmail).temporaryPassword.length >= 8 &&
    tempEntry(bulkStudentEmail) && typeof tempEntry(bulkStudentEmail).temporaryPassword === 'string' &&
    tempEntry(bulkTeacherEmail) && typeof tempEntry(bulkTeacherEmail).temporaryPassword === 'string' &&
    tempEntry(bulkExplicitEmail) && tempEntry(bulkExplicitEmail).temporaryPassword === undefined);

  const usersAfterCsv = await req('GET', '/api/users', null, tokens.ADMIN);
  const usersAfterCsvRows = arr(usersAfterCsv.data);
  const bulkParentRow = usersAfterCsvRows.find(function (u) { return u.email === bulkParentEmail; }) || null;
  const bulkStudentRow = usersAfterCsvRows.find(function (u) { return u.email === bulkStudentEmail; }) || null;
  const bulkTeacherRow = usersAfterCsvRows.find(function (u) { return u.email === bulkTeacherEmail; }) || null;
  const bulkExplicitRow = usersAfterCsvRows.find(function (u) { return u.email === bulkExplicitEmail; }) || null;
  const dupBulkRow = usersAfterCsvRows.find(function (u) { return u.email === dupBulkEmail; }) || null;
  check('Imported CSV accounts appear in the user directory with school scoping',
    ok(usersAfterCsv) && usersAfterCsvRows.length === 16 &&
    usersAfterCsvRows.filter(function (u) { return u.school_code === U.codeA; }).length === 12 &&
    bulkParentRow && bulkStudentRow && bulkTeacherRow && bulkExplicitRow && dupBulkRow &&
    bulkParentRow.school_code === U.codeA && bulkStudentRow.school_code === U.codeA && dupBulkRow.school_code === U.codeA,
    'total ' + usersAfterCsvRows.length);
  check('Imported student stores the quoted class, normalized phone and parent link',
    bulkStudentRow && bulkStudentRow.class_name === 'S.3 North, Day' && bulkStudentRow.phone_number === '256700111333' &&
    bulkParentRow && bulkParentRow.phone_number === '256700111222' &&
    bulkStudentRow.parent_id !== null && String(bulkStudentRow.parent_id) === String(bulkParentRow.id));
  check('Imported explicit-password account is pending and stored without exposing its password',
    bulkExplicitRow && bulkExplicitRow.approved === false && bulkExplicitRow.role === 'SCHOOL_ADMIN' &&
    !hasPasswordField(usersAfterCsv.data) && usersAfterCsv.text.indexOf('BulkPass#2026') === -1);
  const bulkParentTemp = tempEntry(bulkParentEmail) && tempEntry(bulkParentEmail).temporaryPassword;
  const bulkParentLogin = await login(bulkParentEmail, bulkParentTemp, 'PARENT', U.codeA);
  check('Imported parent can sign in with the generated temporary password', ok(bulkParentLogin) && bulkParentLogin.data && bulkParentLogin.data.user && bulkParentLogin.data.user.school_code === U.codeA, 'status ' + bulkParentLogin.status);
  const bulkTeacherLogin = await login(bulkTeacherEmail, tempEntry(bulkTeacherEmail) && tempEntry(bulkTeacherEmail).temporaryPassword, 'TEACHER', U.codeA);
  check('Imported teacher can sign in with the generated temporary password', ok(bulkTeacherLogin) && bulkTeacherLogin.data && bulkTeacherLogin.data.user && bulkTeacherLogin.data.user.role === 'TEACHER' && bulkTeacherLogin.data.user.school_code === U.codeA, 'status ' + bulkTeacherLogin.status);
  const bulkExplicitLogin = await login(bulkExplicitEmail, 'BulkPass#2026', 'SCHOOL_ADMIN', U.codeA);
  check('Imported explicit-password pending account cannot sign in yet (403)', bulkExplicitLogin.status === 403, 'status ' + bulkExplicitLogin.status);

  const bulkReimport = await req('POST', '/api/admin/data/users/import', { csv: bulkCsv }, tokens.ADMIN);
  check('Re-importing the same CSV creates 0 accounts and skips all 10 rows',
    ok(bulkReimport) && bulkReimport.data && bulkReimport.data.summary && bulkReimport.data.summary.created === 0 &&
    bulkReimport.data.summary.skipped === 10 && arr(bulkReimport.data.created).length === 0,
    JSON.stringify(bulkReimport.data && bulkReimport.data.summary));

  const exportIds = [String(U.student.id), String(bulkExplicitRow.id)].join(',');
  const selectedExport = await req('GET', '/api/admin/data/users/export?ids=' + encodeURIComponent(exportIds), null, tokens.ADMIN);
  const selectedCsv = String(selectedExport.text || '');
  const selectedLines = selectedCsv.trim().split(/\r?\n/);
  check('Selected-user export returns a CSV attachment with a header and only the 2 selected rows',
    ok(selectedExport) && /text\/csv/.test(String(selectedExport.headers.get('content-type') || '')) &&
    /attachment; filename="schoolarhub-selected-users-/.test(String(selectedExport.headers.get('content-disposition') || '')) &&
    selectedLines.length === 3 && selectedLines[0] === 'username,email,role,school_code,phone_number,class_name,parent_email,approved,created_at',
    'status ' + selectedExport.status + ', lines ' + selectedLines.length);
  check('Selected-user CSV contains parent email, selected accounts and no password columns',
    selectedCsv.indexOf('Student Alpha') !== -1 && selectedCsv.indexOf(studentEmail) !== -1 && selectedCsv.indexOf(parentEmail) !== -1 &&
    selectedCsv.indexOf('Parent Alpha') === -1 && selectedCsv.indexOf('Bulk Teacher') === -1 && selectedCsv.indexOf(bulkExplicitEmail) !== -1 &&
    !/password/i.test(selectedCsv) && selectedCsv.indexOf('password_hash') === -1);
  check('Exported CSV neutralises a username that begins with a spreadsheet formula',
    selectedCsv.indexOf("'=1+1") !== -1 && selectedCsv.indexOf('\n=1+1') === -1, JSON.stringify(selectedLines[2] || ''));
  check('Selected-user export rejects invalid IDs (400)', (await req('GET', '/api/admin/data/users/export?ids=abc', null, tokens.ADMIN)).status === 400);
  check('Selected-user export requires at least one ID (400)', (await req('GET', '/api/admin/data/users/export', null, tokens.ADMIN)).status === 400);
  check('Selected-user export returns 404 for unknown users', (await req('GET', '/api/admin/data/users/export?ids=987654321', null, tokens.ADMIN)).status === 404);
  const tooManyExportIds = Array.from({ length: 501 }, function (_, i) { return i + 1; }).join(',');
  check('Selected-user export rejects more than 500 IDs (400)', (await req('GET', '/api/admin/data/users/export?ids=' + tooManyExportIds, null, tokens.ADMIN)).status === 400);

  const anonSchoolExport = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(U.codeA) + '/export');
  check('Anonymous school backup export is rejected (401)', anonSchoolExport.status === 401, 'status ' + anonSchoolExport.status);
  const ownerSchoolExport = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(U.codeA) + '/export', null, tokens.OWNER);
  check('School admin cannot export school backups (403)', ownerSchoolExport.status === 403, 'status ' + ownerSchoolExport.status);
  const financeSchoolExport = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(U.codeA) + '/export', null, tokens.FINANCE);
  check('Finance admin cannot export school backups (403)', financeSchoolExport.status === 403, 'status ' + financeSchoolExport.status);
  const missingSchoolExport = await req('GET', '/api/admin/data/schools/SCH-999/export', null, tokens.ADMIN);
  check('School backup export returns 404 for an unknown school', missingSchoolExport.status === 404, 'status ' + missingSchoolExport.status);

  const schoolAExport = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(U.codeA) + '/export', null, tokens.ADMIN);
  const backup = schoolAExport.data && typeof schoolAExport.data === 'object' ? schoolAExport.data : {};
  check('School A backup export returns a JSON attachment',
    ok(schoolAExport) && /application\/json/.test(String(schoolAExport.headers.get('content-type') || '')) &&
    /attachment; filename="schoolarhub-SCH-\d+-backup-/.test(String(schoolAExport.headers.get('content-disposition') || '')) &&
    /no-store/.test(String(schoolAExport.headers.get('cache-control') || '')),
    'status ' + schoolAExport.status);
  check('School backup identifies format, version, school and owner',
    backup.format === 'schoolarhub-ug.school-data' && backup.version === 1 &&
    backup.school && backup.school.code === U.codeA && backup.school.name === schoolPayloadA.name &&
    backup.school.approved === true && String(backup.school.owner_ref) === String(U.owner.id));
  const backupCounts = backup.counts || {};
  check('School backup counts match the School A records (12 users after CSV import)',
    backupCounts.users === 12 && arr(backup.users).length === 12 && arr(backup.wallets).length === 12 &&
    backupCounts.wallets === 12 &&
    backupCounts.subjects === arr(backup.subjects).length && backupCounts.subjects > 0 &&
    backupCounts.quizzes === arr(backup.quizzes).length && backupCounts.quizzes > 0 &&
    backupCounts.questions === arr(backup.questions).length && backupCounts.questions > 0 &&
    backupCounts.attempts === arr(backup.attempts).length && backupCounts.attempts === 3 &&
    backupCounts.transactions === arr(backup.transactions).length && backupCounts.transactions > 0 &&
    backupCounts.withdrawal_requests === arr(backup.withdrawal_requests).length && backupCounts.withdrawal_requests > 0,
    JSON.stringify(backupCounts));
  const backupText = JSON.stringify(backup);
  check('School backup never includes password hashes, auth IDs or plaintext passwords',
    backupText.indexOf('password_hash') === -1 && backupText.indexOf('auth_id') === -1 && backupText.indexOf('password') === -1 &&
    arr(backup.users).every(function (u) { return !('password_hash' in u) && !('auth_id' in u) && !('password' in u); }));
  const backupStudent = arr(backup.users).find(function (u) { return u.ref === String(U.student.id); }) || null;
  const backupParent = arr(backup.users).find(function (u) { return u.ref === String(U.parent.id); }) || null;
  const backupStudentRow = arr(backup.users).find(function (u) { return u.email === bulkStudentEmail; }) || null;
  const backupParentRow = arr(backup.users).find(function (u) { return u.email === bulkParentEmail; }) || null;
  check('School backup keeps parent references scoped to the school',
    backupStudent && backupParent && backupStudent.parent_ref === String(U.parent.id) && backupParent.role === 'PARENT' &&
    backupStudentRow && backupParentRow && backupStudentRow.parent_ref === backupParentRow.ref &&
    arr(backup.users).filter(function (u) { return Boolean(u.parent_ref); }).length === 2);
  check('School backup wallet balances use two-decimal numbers and only school users',
    arr(backup.wallets).every(function (w) { return Number.isFinite(Number(w.play_balance)) && Number.isFinite(Number(w.savings_balance)); }) &&
    arr(backup.wallets).every(function (w) { return arr(backup.users).some(function (u) { return u.ref === w.user_ref; }); }));

  const anonSchoolImport = await req('POST', '/api/admin/data/schools/import', { data: backup });
  check('Anonymous school backup import is rejected (401)', anonSchoolImport.status === 401, 'status ' + anonSchoolImport.status);
  const ownerSchoolImport = await req('POST', '/api/admin/data/schools/import', { data: backup }, tokens.OWNER);
  check('School admin cannot import school backups (403)', ownerSchoolImport.status === 403, 'status ' + ownerSchoolImport.status);
  const financeSchoolImport = await req('POST', '/api/admin/data/schools/import', { data: backup }, tokens.FINANCE);
  check('Finance admin cannot import school backups (403)', financeSchoolImport.status === 403, 'status ' + financeSchoolImport.status);

  const schoolImportOne = await req('POST', '/api/admin/data/schools/import', { data: backup }, tokens.ADMIN);
  const importedSchoolOne = (schoolImportOne.data && schoolImportOne.data.school) || {};
  const importSummaryOne = (schoolImportOne.data && schoolImportOne.data.summary) || {};
  const importCredentialsOne = arr(schoolImportOne.data && schoolImportOne.data.credentials);
  const importedCodeOne = String(importedSchoolOne.code || '');
  check('Super admin imports the School A backup as a new approved school (201)',
    schoolImportOne.status === 201 && /^SCH-\d{3,}$/.test(importedCodeOne) && importedCodeOne !== U.codeA &&
    importedSchoolOne.name === schoolPayloadA.name + ' (Imported)' && importedSchoolOne.approved === true,
    'status ' + schoolImportOne.status + ', code ' + importedCodeOne + ', name ' + importedSchoolOne.name);
  check('Imported school summary matches the backup exactly',
    importSummaryOne.users === 12 && importSummaryOne.linkedParents === 2 && importSummaryOne.wallets === 12 &&
    importSummaryOne.subjects === backupCounts.subjects && importSummaryOne.quizzes === backupCounts.quizzes &&
    importSummaryOne.questions === backupCounts.questions && importSummaryOne.attempts === backupCounts.attempts &&
    importSummaryOne.transactions === backupCounts.transactions && importSummaryOne.withdrawal_requests === backupCounts.withdrawal_requests,
    JSON.stringify(importSummaryOne));
  check('Imported school returns one-time temporary credentials for every imported user',
    importCredentialsOne.length === 12 &&
    importCredentialsOne.every(function (c) { return typeof c.temporaryPassword === 'string' && c.temporaryPassword.length >= 8 && c.school_code === importedCodeOne; }) &&
    importCredentialsOne.every(function (c) { return c.email && c.role && c.id !== undefined; }) &&
    hasPasswordField(schoolImportOne.data) === false &&
    JSON.stringify(schoolImportOne.data).indexOf('password_hash') === -1 &&
    JSON.stringify(schoolImportOne.data).indexOf('auth_id') === -1);
  const importedTeacherCred = importCredentialsOne.find(function (c) { return c.email === bulkTeacherEmail; }) || null;
  const importedTeacherLogin = await login(bulkTeacherEmail, importedTeacherCred && importedTeacherCred.temporaryPassword, 'TEACHER', importedCodeOne);
  check('An imported teacher can sign in to the new school with the one-time password',
    ok(importedTeacherLogin) && importedTeacherLogin.data && importedTeacherLogin.data.user &&
    importedTeacherLogin.data.user.school_code === importedCodeOne && importedTeacherLogin.data.user.role === 'TEACHER' &&
    bulkTeacherRow && String(importedTeacherLogin.data.user.id) !== String(bulkTeacherRow.id),
    'status ' + importedTeacherLogin.status);

  const importedExportOne = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(importedCodeOne) + '/export', null, tokens.ADMIN);
  const importedBundleOne = importedExportOne.data && typeof importedExportOne.data === 'object' ? importedExportOne.data : {};
  const importedOwnerRow = arr(importedBundleOne.users).find(function (u) { return u.ref === String(importedBundleOne.school && importedBundleOne.school.owner_ref); }) || null;
  const importedParentRow = arr(importedBundleOne.users).find(function (u) { return u.email === bulkParentEmail; }) || null;
  const importedStudentRow = arr(importedBundleOne.users).find(function (u) { return u.email === bulkStudentEmail; }) || null;
  check('Exported imported school keeps remapped IDs, owner and parent links',
    ok(importedExportOne) && importedBundleOne.school && importedBundleOne.school.code === importedCodeOne &&
    importedOwnerRow && importedOwnerRow.role === 'SCHOOL_ADMIN' && importedOwnerRow.email === ownerAEmail &&
    importedParentRow && importedStudentRow && importedStudentRow.parent_ref === importedParentRow.ref &&
    importedStudentRow.ref !== String(U.student.id) && importedParentRow.ref !== String(U.parent.id) &&
    importedBundleOne.school.owner_ref !== String(U.owner.id) &&
    arr(importedBundleOne.users).length === 12 && arr(importedBundleOne.attempts).length === 3 &&
    arr(importedBundleOne.quizzes).length === backupCounts.quizzes && arr(importedBundleOne.questions).length === backupCounts.questions &&
    arr(importedBundleOne.transactions).length === backupCounts.transactions &&
    arr(importedBundleOne.withdrawal_requests).length === backupCounts.withdrawal_requests,
    'status ' + importedExportOne.status);

  const schoolImportTwo = await req('POST', '/api/admin/data/schools/import', { data: backup }, tokens.ADMIN);
  const importedSchoolTwo = (schoolImportTwo.data && schoolImportTwo.data.school) || {};
  check('Importing the same backup again creates a third distinct school copy (201)',
    schoolImportTwo.status === 201 && /^SCH-\d{3,}$/.test(String(importedSchoolTwo.code || '')) &&
    importedSchoolTwo.code !== U.codeA && importedSchoolTwo.code !== importedCodeOne &&
    importedSchoolTwo.name === schoolPayloadA.name + ' (Imported 2)' &&
    schoolImportTwo.data && schoolImportTwo.data.summary && schoolImportTwo.data.summary.users === 12,
    'status ' + schoolImportTwo.status + ', code ' + importedSchoolTwo.code + ', name ' + importedSchoolTwo.name);

  const schoolAExportAfterImports = await req('GET', '/api/admin/data/schools/' + encodeURIComponent(U.codeA) + '/export', null, tokens.ADMIN);
  check('Original School A data is unchanged after importing its backup twice',
    ok(schoolAExportAfterImports) && schoolAExportAfterImports.data && schoolAExportAfterImports.data.counts &&
    schoolAExportAfterImports.data.counts.users === 12 && schoolAExportAfterImports.data.counts.attempts === 3 &&
    schoolAExportAfterImports.data.users.length === 12);

  const schoolsBeforeInvalid = await req('GET', '/api/schools', null, tokens.ADMIN);
  const schoolCountBeforeInvalid = arr(schoolsBeforeInvalid.data).length;
  const usersBeforeInvalid = await req('GET', '/api/users', null, tokens.ADMIN);
  const userCountBeforeInvalid = arr(usersBeforeInvalid.data).length;
  check('After two imports the platform has 4 schools and 40 accounts',
    schoolCountBeforeInvalid === 4 && userCountBeforeInvalid === 40,
    'schools ' + schoolCountBeforeInvalid + ', users ' + userCountBeforeInvalid);

  const badFormatImport = await req('POST', '/api/admin/data/schools/import', { data: { format: 'not-schoolarhub', version: 1 } }, tokens.ADMIN);
  check('School import rejects an unknown backup format (400)', badFormatImport.status === 400 && /not a Schoolar Hub UG school backup/.test(String(badFormatImport.data && badFormatImport.data.message)), 'status ' + badFormatImport.status);
  const badJsonImport = await req('POST', '/api/admin/data/schools/import', { data: '{not valid json' }, tokens.ADMIN);
  check('School import rejects malformed JSON (400)', badJsonImport.status === 400 && /valid JSON/.test(String(badJsonImport.data && badJsonImport.data.message)), 'status ' + badJsonImport.status);
  const badVersionImport = await req('POST', '/api/admin/data/schools/import', { data: Object.assign({}, backup, { version: 99 }) }, tokens.ADMIN);
  check('School import rejects an unsupported backup version (400)', badVersionImport.status === 400 && /Unsupported school backup version/.test(String(badVersionImport.data && badVersionImport.data.message)), 'status ' + badVersionImport.status);
  const badRoleClone = JSON.parse(JSON.stringify(backup));
  badRoleClone.users[0].role = 'ADMIN';
  const badRoleImport = await req('POST', '/api/admin/data/schools/import', { data: badRoleClone }, tokens.ADMIN);
  check('School import rejects ADMIN users inside a school backup (400)', badRoleImport.status === 400 && /role must be one of/.test(String(badRoleImport.data && badRoleImport.data.message)), 'status ' + badRoleImport.status);
  const badParentClone = JSON.parse(JSON.stringify(backup));
  const badParentStudent = badParentClone.users.find(function (u) { return u.role === 'STUDENT'; });
  badParentStudent.parent_ref = 'missing-parent-ref';
  const badParentImport = await req('POST', '/api/admin/data/schools/import', { data: badParentClone }, tokens.ADMIN);
  check('School import rejects a parent reference that is not in the backup (400)', badParentImport.status === 400 && /parent_ref does not match an imported user/.test(String(badParentImport.data && badParentImport.data.message)), 'status ' + badParentImport.status);
  const badOwnerClone = JSON.parse(JSON.stringify(backup));
  badOwnerClone.school.owner_ref = badOwnerClone.users.find(function (u) { return u.role === 'TEACHER'; }).ref;
  const badOwnerImport = await req('POST', '/api/admin/data/schools/import', { data: badOwnerClone }, tokens.ADMIN);
  check('School import rejects an owner_ref that is not a SCHOOL_ADMIN (400)', badOwnerImport.status === 400 && /owner_ref must reference an imported SCHOOL_ADMIN/.test(String(badOwnerImport.data && badOwnerImport.data.message)), 'status ' + badOwnerImport.status);

  const schoolsAfterInvalid = await req('GET', '/api/schools', null, tokens.ADMIN);
  const usersAfterInvalid = await req('GET', '/api/users', null, tokens.ADMIN);
  check('Failed backup imports leave no partial schools or users behind',
    arr(schoolsAfterInvalid.data).length === schoolCountBeforeInvalid && arr(usersAfterInvalid.data).length === userCountBeforeInvalid,
    'schools ' + arr(schoolsAfterInvalid.data).length + ', users ' + arr(usersAfterInvalid.data).length);

  /* ------------------------------------------------------------------ */
  group('16. Parent receipt upload: scan reference, match payment, reject reuse');
  /* ------------------------------------------------------------------ */

  const receiptDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX' }, tokens.PARENT);
  const receiptRef = receiptDeposit.data && receiptDeposit.data.referenceId;
  check('Receipt-flow deposit starts PENDING with a reference', ok(receiptDeposit) && typeof receiptRef === 'string' && receiptRef.indexOf('NP-') === 0, 'status ' + receiptDeposit.status);
  const walletBeforeReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  const adminBeforeReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  const balanceBeforeReceipt = Number(walletBeforeReceipt.data && walletBeforeReceipt.data.play_balance);
  const adminBeforeReceiptBalance = Number(adminBeforeReceipt.data && adminBeforeReceipt.data.play_balance);

  const htmlReceipt = await uploadReceipt(Buffer.from('<html><body>' + receiptRef + '</body></html>', 'utf8'), 'text/plain', { 'X-File-Name': 'receipt.txt' }, tokens.PARENT);
  check('Receipt upload rejects HTML disguised as text (415)', htmlReceipt.status === 415, 'status ' + htmlReceipt.status);
  const badMimeReceipt = await uploadReceipt(Buffer.from('receipt', 'utf8'), 'application/zip', {}, tokens.PARENT);
  check('Receipt upload rejects unsupported content types (415)', badMimeReceipt.status === 415, 'status ' + badMimeReceipt.status);
  const fakeHtmlReceipt = await uploadReceipt(Buffer.from('plain text that is not HTML', 'utf8'), 'text/html', { 'X-File-Name': 'fake.html' }, tokens.PARENT);
  check('Receipt upload rejects non-HTML bodies declared as text/html (415)', fakeHtmlReceipt.status === 415 && fakeHtmlReceipt.data && fakeHtmlReceipt.data.code === 'RECEIPT_INVALID_FILE', 'status ' + fakeHtmlReceipt.status + ' ' + JSON.stringify(fakeHtmlReceipt.data));
  const anonReceipt = await uploadReceipt(Buffer.from('Reference: ' + receiptRef, 'utf8'), 'text/plain', {}, null);
  check('Anonymous receipt upload is rejected (401)', anonReceipt.status === 401, 'status ' + anonReceipt.status);

  const noRefReceipt = await uploadReceipt(Buffer.from('NardoPay receipt\nAmount: UGX 1,000\nThank you', 'utf8'), 'text/plain', { 'X-File-Name': 'blank.txt' }, tokens.PARENT);
  check('Receipt with no readable reference is rejected (422)', noRefReceipt.status === 422 && noRefReceipt.data && noRefReceipt.data.code === 'RECEIPT_UNREADABLE', 'status ' + noRefReceipt.status + ' ' + JSON.stringify(noRefReceipt.data));
  const fakeRefReceipt = await uploadReceipt(Buffer.from('NardoPay receipt without a reference', 'utf8'), 'text/plain', { 'X-File-Name': 'fake.txt', 'X-Receipt-Reference': receiptRef }, tokens.PARENT);
  check('Typed reference header cannot bypass scanning (422)', fakeRefReceipt.status === 422, 'status ' + fakeRefReceipt.status);
  const unknownRefReceipt = await uploadReceipt(Buffer.from('NardoPay receipt\nReference: NP-UNKNOWN-0000000000\nStatus: completed', 'utf8'), 'text/plain', { 'X-File-Name': 'unknown.txt' }, tokens.PARENT);
  check('Receipt whose reference matches no payment is rejected (422)', unknownRefReceipt.status === 422 && unknownRefReceipt.data && unknownRefReceipt.data.code === 'RECEIPT_NOT_MATCHED', 'status ' + unknownRefReceipt.status + ' ' + JSON.stringify(unknownRefReceipt.data));

  const receiptBody = Buffer.from('NardoPay payment receipt\nReference: ' + receiptRef + '\nAmount: UGX 1,000\nStatus: Completed\nThank you for using NardoPay', 'utf8');
  const otherParentReceipt = await uploadReceipt(receiptBody, 'text/plain', { 'X-File-Name': 'parent-b.txt' }, tokens.PARENT_B);
  check('Another parent cannot use a receipt for a child they do not manage (403)', otherParentReceipt.status === 403 && otherParentReceipt.data && otherParentReceipt.data.code === 'RECEIPT_NOT_YOURS', 'status ' + otherParentReceipt.status + ' ' + JSON.stringify(otherParentReceipt.data));

  const goodReceipt = await uploadReceipt(receiptBody, 'text/plain', { 'X-File-Name': 'receipt.txt' }, tokens.PARENT);
  check('Parent uploads a receipt; reference is scanned and matched to the payment (201)',
    goodReceipt.status === 201 && goodReceipt.data && goodReceipt.data.credited === true &&
    goodReceipt.data.referenceId === receiptRef && Number(goodReceipt.data.amount) === 1000 &&
    Number(goodReceipt.data.fee) === 80 && Number(goodReceipt.data.netAmount) === 920 &&
    goodReceipt.data.scan && goodReceipt.data.scan.reference === receiptRef,
    'status ' + goodReceipt.status + ' ' + JSON.stringify(goodReceipt.data));
  const walletAfterReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Receipt credit adds the UGX 920 net exactly once', Number(walletAfterReceipt.data.play_balance) === balanceBeforeReceipt + 920,
    balanceBeforeReceipt + ' -> ' + Number(walletAfterReceipt.data.play_balance));
  const adminAfterReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Receipt credit adds the UGX 80 developer fee once', Number(adminAfterReceipt.data.play_balance) === adminBeforeReceiptBalance + 80,
    adminBeforeReceiptBalance + ' -> ' + Number(adminAfterReceipt.data.play_balance));

  const reuseSameFile = await uploadReceipt(receiptBody, 'text/plain', { 'X-File-Name': 'receipt-again.txt' }, tokens.PARENT);
  check('Re-uploading the same receipt is rejected (409 RECEIPT_ALREADY_USED)', reuseSameFile.status === 409 && reuseSameFile.data && reuseSameFile.data.code === 'RECEIPT_ALREADY_USED', 'status ' + reuseSameFile.status + ' ' + JSON.stringify(reuseSameFile.data));
  const reuseSamePayment = await uploadReceipt(Buffer.from('NardoPay payment receipt\nReference: ' + receiptRef + '\nAmount: UGX 1,000\nStatus: Completed\nDuplicate copy', 'utf8'), 'text/plain', { 'X-File-Name': 'receipt-copy.txt' }, tokens.PARENT);
  check('A different receipt for an already-credited payment is rejected (409 RECEIPT_ALREADY_CREDITED)', reuseSamePayment.status === 409 && reuseSamePayment.data && reuseSamePayment.data.code === 'RECEIPT_ALREADY_CREDITED', 'status ' + reuseSamePayment.status + ' ' + JSON.stringify(reuseSamePayment.data));

  const walletAfterReceiptReuse = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Rejected receipt reuse leaves the wallet balance unchanged', Number(walletAfterReceiptReuse.data.play_balance) === balanceBeforeReceipt + 920);
  const adminAfterReceiptReuse = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('Rejected receipt reuse credits no extra developer fee', Number(adminAfterReceiptReuse.data.play_balance) === adminBeforeReceiptBalance + 80);
  const receiptTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
  check('Receipt-credited deposit appears once in wallet transactions',
    arr(receiptTx.data).filter(function (t) { return String(t.trans_type).toUpperCase() === 'DEPOSIT' && String(t.reference_text) === receiptRef; }).length === 1);

  const uuidDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 400, currency: 'UGX' }, tokens.PARENT);
  const uuidDepositRef = uuidDeposit.data && uuidDeposit.data.referenceId;
  const receiptUuid = '14543e1e-328c-41fa-957f-06d86cda052f';
  check('Deposit for HTML/UUID receipt test starts PENDING', ok(uuidDeposit) && typeof uuidDepositRef === 'string' && uuidDepositRef.indexOf('NP-') === 0, 'status ' + uuidDeposit.status);
  const pendingUuidWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.pending', status: 'pending', amount: 400, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-PENDING-' + uuidDepositRef,
    reference: receiptUuid,
    client_reference_id: uuidDepositRef,
    metadata: { deposit_reference: uuidDepositRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed pending webhook stores the NardoPay receipt Reference UUID without crediting',
    ok(pendingUuidWebhook) && pendingUuidWebhook.data && /no action taken/i.test(String(pendingUuidWebhook.data.message || '')),
    'status ' + pendingUuidWebhook.status + ' ' + JSON.stringify(pendingUuidWebhook.data));
  const walletAfterPendingUuid = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Pending webhook with a UUID reference leaves the wallet unchanged', Number(walletAfterPendingUuid.data && walletAfterPendingUuid.data.play_balance) === balanceBeforeReceipt + 920);

  const walletBeforeHtmlReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  const adminBeforeHtmlReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  const balanceBeforeHtmlReceipt = Number(walletBeforeHtmlReceipt.data && walletBeforeHtmlReceipt.data.play_balance);
  const adminBalanceBeforeHtmlReceipt = Number(adminBeforeHtmlReceipt.data && adminBeforeHtmlReceipt.data.play_balance);

  const decoyOnlyHtml = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Receipt - 99999999-9999-4999-8999-999999999999</title>',
    '<style>.logo{background:url("https://cdn.example/88888888-8888-4888-8888-888888888888.png")}</style>',
    '</head><body>',
    '<img src="https://cdn.example/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png" alt="SCHOOLAR HUB UG">',
    '<p>NardoPay receipt with no visible payment reference.</p>',
    '</body></html>'
  ].join('\n');
  const decoyHtmlReceipt = await uploadReceipt(Buffer.from(decoyOnlyHtml, 'utf8'), 'text/html', { 'X-File-Name': 'decoy.html' }, tokens.PARENT);
  check('HTML receipt UUIDs in tags/styles/attributes are ignored (422 RECEIPT_UNREADABLE)',
    decoyHtmlReceipt.status === 422 && decoyHtmlReceipt.data && decoyHtmlReceipt.data.code === 'RECEIPT_UNREADABLE',
    'status ' + decoyHtmlReceipt.status + ' ' + JSON.stringify(decoyHtmlReceipt.data));

  const nardoHtmlReceipt = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8" /><title>Receipt - ' + receiptUuid + '</title>',
    '<style>.page{background:url("https://cdn.example/99999999-9999-4999-8999-999999999999.png")}</style></head>',
    '<body>',
    '<div class="page">',
    '<div class="hero"><img src="https://cdn.example/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png" alt="SCHOOLAR HUB UG" />',
    '<p>Paid to SCHOOLAR HUB UG</p><h1 class="amount">UGX 462.00</h1><div class="badge">Payment successful</div></div>',
    '<div class="body"><p>Hi ABANGIRA JAMES NIXON, thanks for your payment for <strong>Payment</strong>.</p>',
    '<div class="row"><span class="k">Merchant</span><span class="v">SCHOOLAR HUB UG</span></div>',
    '<div class="row"><span class="k">Method</span><span class="v">mobile money</span></div>',
    '<div class="row"><span class="k">Date</span><span class="v">12/27/2026, 3:58:41 PM</span></div>',
    '<div class="row"><span class="k">Reference</span><span class="v mono">' + receiptUuid + '</span></div>',
    '<div class="row"><span class="k">Settled</span><span class="v">UGX 400.00</span></div>',
    '<div class="total"><span class="k">Total paid</span><span class="v">UGX 462.00</span></div>',
    '</div></div>',
    '</body></html>'
  ].join('\n');
  const htmlGoodReceipt = await uploadReceipt(Buffer.from(nardoHtmlReceipt, 'utf8'), 'text/html', {
    'X-File-Name': 'nardopay-receipt-' + receiptUuid + '.html'
  }, tokens.PARENT);
  check('HTML NardoPay receipt with a NardoPay UUID reference scans and credits the pending deposit (201)',
    htmlGoodReceipt.status === 201 && htmlGoodReceipt.data && htmlGoodReceipt.data.credited === true &&
    htmlGoodReceipt.data.referenceId === uuidDepositRef && Number(htmlGoodReceipt.data.amount) === 400 &&
    Number(htmlGoodReceipt.data.fee) === 32 && Number(htmlGoodReceipt.data.netAmount) === 368 &&
    htmlGoodReceipt.data.scan && htmlGoodReceipt.data.scan.source === 'html' &&
    htmlGoodReceipt.data.scan.reference === receiptUuid,
    'status ' + htmlGoodReceipt.status + ' ' + JSON.stringify(htmlGoodReceipt.data));
  const walletAfterHtmlReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('HTML receipt credit adds the UGX 368 net exactly once', Number(walletAfterHtmlReceipt.data && walletAfterHtmlReceipt.data.play_balance) === balanceBeforeHtmlReceipt + 368,
    balanceBeforeHtmlReceipt + ' -> ' + Number(walletAfterHtmlReceipt.data && walletAfterHtmlReceipt.data.play_balance));
  const adminAfterHtmlReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
  check('HTML receipt credit adds the UGX 32 developer fee once', Number(adminAfterHtmlReceipt.data && adminAfterHtmlReceipt.data.play_balance) === adminBalanceBeforeHtmlReceipt + 32,
    adminBalanceBeforeHtmlReceipt + ' -> ' + Number(adminAfterHtmlReceipt.data && adminAfterHtmlReceipt.data.play_balance));

  /* ------------------------------------------------------------------ */
  group('17. Deposit history, friendly receipts, provider-link webhooks and search');
  /* ------------------------------------------------------------------ */

  const walletBeforeLinkDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  const balanceBeforeLinkDeposit = Number(walletBeforeLinkDeposit.data && walletBeforeLinkDeposit.data.play_balance);
  const linkDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 500, currency: 'UGX' }, tokens.PARENT);
  const linkDepositRef = linkDeposit.data && linkDeposit.data.referenceId;
  check('Deposit for provider-link webhook test starts PENDING', ok(linkDeposit) && typeof linkDepositRef === 'string' && linkDepositRef.indexOf('NP-') === 0, 'status ' + linkDeposit.status);
  const linkWebhook = await sendNardoWebhook('/api/payments/nardo-webhook', {
    event: 'payment.completed', status: 'completed', amount: 500, currency: 'UGX', livemode: NARDO_LIVEMODE,
    transaction_id: 'TXN-LINK-' + linkDepositRef,
    metadata: { link_id: 'lnk_' + linkDepositRef, user_id: U.student.id }
  }, NARDO_WEBHOOK_SECRET);
  check('Signed webhook with only the stored provider link_id resolves and credits the payment',
    ok(linkWebhook) && linkWebhook.data && linkWebhook.data.credited === true && linkWebhook.data.reference === linkDepositRef && Number(linkWebhook.data.newBalance) === balanceBeforeLinkDeposit + 460,
    'status ' + linkWebhook.status + ' ' + JSON.stringify(linkWebhook.data));
  const walletAfterLinkDeposit = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
  check('Provider-link credit adds the UGX 460 net exactly once', Number(walletAfterLinkDeposit.data && walletAfterLinkDeposit.data.play_balance) === balanceBeforeLinkDeposit + 460);

  const parentDeposits = await req('GET', '/api/payments/deposits', null, tokens.PARENT);
  const parentDepositRows = ok(parentDeposits) && Array.isArray(parentDeposits.data && parentDeposits.data.deposits) ? parentDeposits.data.deposits : [];
  const parentLinkRow = parentDepositRows.find(function (r) { return r.referenceId === linkDepositRef; });
  check('GET /api/payments/deposits returns the parent own deposits (200)', ok(parentDeposits) && parentDepositRows.length > 0 && Array.isArray(parentDeposits.data.payments) && parentDeposits.data.count === parentDepositRows.length, 'status ' + parentDeposits.status + ' count ' + parentDepositRows.length);
  check('Parent deposit history only contains deposits for their own child', parentDepositRows.length > 0 && parentDepositRows.every(function (r) { return String(r.targetUserId) === String(U.student.id); }));
  check('Deposit history exposes friendly NP- references, credited status and receipt path',
    parentLinkRow && parentLinkRow.credited === true && parentLinkRow.status === 'SUCCESSFUL' &&
    /^NP-[A-Z0-9-]+$/.test(String(parentLinkRow.referenceId || '')) &&
    Number(parentLinkRow.amount) === 500 && Number(parentLinkRow.fee) === 40 && Number(parentLinkRow.netAmount) === 460 &&
    parentLinkRow.receiptPath === '/api/payments/receipt/' + encodeURIComponent(linkDepositRef) &&
    parentLinkRow.guidance && parentLinkRow.guidance.code === 'PAYMENT_CREDITED' && /receipt/i.test(String(parentLinkRow.nextStep || '')),
    JSON.stringify(parentLinkRow));
  const parentFailedRow = parentDepositRows.find(function (r) { return r.status === 'FAILED'; });
  check('Deposit history shows failure guidance and next steps for rejected/failed deposits',
    parentFailedRow && parentFailedRow.credited === false && parentFailedRow.guidance && parentFailedRow.guidance.code === 'PAYMENT_FAILED' &&
    /schoolarhubug@gmail\.com/.test(String(parentFailedRow.nextStep || '')) && Boolean(parentFailedRow.receiptPath),
    JSON.stringify(parentFailedRow));
  check('Deposit history never exposes a raw UUID as the receipt reference',
    parentDepositRows.every(function (r) { return !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(String(r.referenceId || '')); }));
  const parentPhotos = parentDepositRows.find(function (r) { return r.status === 'FAILED' && r.referenceId === failRef; });
  check('Failed payment released by signed webhook appears as FAILED in history', Boolean(parentPhotos));

  const studentDeposits = await req('GET', '/api/payments/deposits', null, tokens.STUDENT);
  const studentDepositRows = ok(studentDeposits) && Array.isArray(studentDeposits.data && studentDeposits.data.deposits) ? studentDeposits.data.deposits : [];
  check('Student deposit history only lists their own deposits', ok(studentDeposits) && studentDepositRows.length > 0 && studentDepositRows.every(function (r) { return String(r.targetUserId) === String(U.student.id); }) && studentDepositRows.some(function (r) { return r.referenceId === linkDepositRef; }));
  const student2Deposits = await req('GET', '/api/payments/deposits', null, tokens.STUDENT2);
  const student2DepositRows = ok(student2Deposits) && Array.isArray(student2Deposits.data && student2Deposits.data.deposits) ? student2Deposits.data.deposits : [];
  check('Another student sees their own deposit (finance top-up) but not the first student deposits',
    student2DepositRows.some(function (r) { return r.referenceId === financeDepositRef; }) &&
    !student2DepositRows.some(function (r) { return r.referenceId === linkDepositRef; }));
  const financeDeposits = await req('GET', '/api/payments/deposits', null, tokens.FINANCE);
  const financeDepositRows = ok(financeDeposits) && Array.isArray(financeDeposits.data && financeDeposits.data.deposits) ? financeDeposits.data.deposits : [];
  check('Finance admin deposit history is scoped to their school and excludes other schools',
    ok(financeDeposits) && financeDepositRows.length > 0 &&
    financeDepositRows.every(function (r) { return r.schoolCode === U.codeA; }) &&
    financeDepositRows.some(function (r) { return r.referenceId === financeDepositRef; }) &&
    !financeDepositRows.some(function (r) { return String(r.targetUserId) === String(gammaUserId); }),
    'count ' + financeDepositRows.length);
  const adminDeposits = await req('GET', '/api/payments/deposits', null, tokens.ADMIN);
  const adminDepositRows = ok(adminDeposits) && Array.isArray(adminDeposits.data && adminDeposits.data.deposits) ? adminDeposits.data.deposits : [];
  check('Super admin deposit history spans schools and includes both School A and School B deposits',
    adminDepositRows.some(function (r) { return r.referenceId === financeDepositRef; }) &&
    adminDepositRows.some(function (r) { return r.referenceId === (gammaDeposit.data && gammaDeposit.data.referenceId); }));
  const anonDeposits = await req('GET', '/api/payments/deposits', null, null);
  check('Anonymous deposit history request is rejected (401)', anonDeposits.status === 401, 'status ' + anonDeposits.status);

  async function fetchReceipt(ref, token, query) {
    const headers = { Accept: '*/*' };
    if (token) headers.Authorization = 'Bearer ' + token;
    try {
      const res = await fetch(BASE + '/api/payments/receipt/' + encodeURIComponent(ref) + (query || ''), { headers: headers });
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        contentType: String(res.headers.get('content-type') || ''),
        disposition: String(res.headers.get('content-disposition') || ''),
        cacheControl: String(res.headers.get('cache-control') || ''),
        buf: buf,
        text: buf.toString('utf8')
      };
    } catch (err) {
      return { status: 0, contentType: '', disposition: '', buf: Buffer.alloc(0), text: '', error: err.message };
    }
  }

  const parentPdf = await fetchReceipt(U.depositRef, tokens.PARENT);
  check('Parent downloads a credited deposit receipt as a real PDF (200)',
    parentPdf.status === 200 && /^application\/pdf/.test(parentPdf.contentType) && parentPdf.buf.slice(0, 5).toString('ascii') === '%PDF-' && parentPdf.buf.slice(-6).toString('ascii').indexOf('%%EOF') !== -1,
    'status ' + parentPdf.status + ' ' + parentPdf.contentType);
  check('Receipt PDF filename is friendly (SchoolarHub-Receipt-NP-....pdf) and not a UUID',
    parentPdf.disposition.indexOf('SchoolarHub-Receipt-' + U.depositRef + '.pdf') !== -1 &&
    !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(parentPdf.disposition) && /no-store/.test(parentPdf.cacheControl),
    parentPdf.disposition);
  const pdfRefFound = parentPdf.text.indexOf('Receipt reference: ' + U.depositRef) !== -1;
  const pdfGrossFound = parentPdf.text.indexOf('Amount paid: UGX 2,000') !== -1;
  const pdfFeeFound = parentPdf.text.indexOf('Developer fee \\(8%\\): UGX 160') !== -1;
  const pdfNetFound = parentPdf.text.indexOf('Net amount credited to wallet: UGX 1,840') !== -1;
  const pdfStatusFound = parentPdf.text.indexOf('PAID - WALLET CREDITED') !== -1;
  check('Receipt PDF embeds the friendly reference, gross, fee and net amounts',
    pdfRefFound && pdfGrossFound && pdfFeeFound && pdfNetFound && pdfStatusFound,
    'ref=' + pdfRefFound + ' gross=' + pdfGrossFound + ' fee=' + pdfFeeFound + ' net=' + pdfNetFound + ' status=' + pdfStatusFound);
  if (!(pdfRefFound && pdfGrossFound && pdfFeeFound && pdfNetFound && pdfStatusFound)) {
    console.log('PDF TEXT SNIPPET:', parentPdf.text.replace(/\n/g, ' | ').slice(0, 1600));
  }
  check('Receipt PDF is never an HTML page', parentPdf.text.indexOf('<html') === -1 && parentPdf.text.indexOf('<!DOCTYPE') === -1);

  const parentTxt = await fetchReceipt(U.depositRef, tokens.PARENT, '?format=txt');
  check('Receipt can be downloaded as plain text with a .txt filename',
    parentTxt.status === 200 && /^text\/plain/.test(parentTxt.contentType) &&
    parentTxt.disposition.indexOf('SchoolarHub-Receipt-' + U.depositRef + '.txt') !== -1 &&
    parentTxt.text.indexOf('Receipt reference: ' + U.depositRef) !== -1 && parentTxt.text.indexOf('UGX 1,840') !== -1,
    'status ' + parentTxt.status + ' ' + parentTxt.disposition);

  const uuidRefReceipt = await fetchReceipt(receiptUuid, tokens.PARENT);
  check('Receipt download works by the NardoPay Reference UUID and keeps the friendly NP-... filename',
    uuidRefReceipt.status === 200 && /^application\/pdf/.test(uuidRefReceipt.contentType) &&
    uuidRefReceipt.buf.slice(0, 5).toString('ascii') === '%PDF-' &&
    uuidRefReceipt.disposition.indexOf('SchoolarHub-Receipt-' + uuidDepositRef + '.pdf') !== -1 &&
    !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(uuidRefReceipt.disposition),
    'status ' + uuidRefReceipt.status + ' ' + uuidRefReceipt.disposition);

  const studentOwnReceipt = await fetchReceipt(U.depositRef, tokens.STUDENT);
  check('Student can download the receipt for their own credited deposit', studentOwnReceipt.status === 200 && studentOwnReceipt.buf.slice(0, 5).toString('ascii') === '%PDF-');
  const financeReceipt = await fetchReceipt(financeDepositRef, tokens.FINANCE);
  check('Finance admin can download a receipt for a same-school credited deposit', financeReceipt.status === 200 && financeReceipt.buf.slice(0, 5).toString('ascii') === '%PDF-' && financeReceipt.disposition.indexOf('SchoolarHub-Receipt-' + financeDepositRef + '.pdf') !== -1);
  const financeOtherReceipt = await fetchReceipt(gammaDeposit.data && gammaDeposit.data.referenceId, tokens.FINANCE);
  check('Finance admin cannot download a receipt for another school deposit (403 RECEIPT_FORBIDDEN)',
    financeOtherReceipt.status === 403 && /RECEIPT_FORBIDDEN/.test(financeOtherReceipt.text), 'status ' + financeOtherReceipt.status + ' ' + financeOtherReceipt.text);
  const studentOtherReceipt = await fetchReceipt(U.depositRef, tokens.STUDENT2);
  check('Another student cannot download this receipt (403 RECEIPT_FORBIDDEN)', studentOtherReceipt.status === 403 && /RECEIPT_FORBIDDEN/.test(studentOtherReceipt.text));
  const otherParentReceiptGet = await fetchReceipt(U.depositRef, tokens.PARENT_B);
  check('Unrelated parent cannot download this receipt (403 RECEIPT_FORBIDDEN)', otherParentReceiptGet.status === 403 && /RECEIPT_FORBIDDEN/.test(otherParentReceiptGet.text));
  const anonReceiptGet = await fetchReceipt(U.depositRef, null);
  check('Anonymous receipt download is rejected (401)', anonReceiptGet.status === 401);
  const missingReceiptGet = await fetchReceipt('NP-DOES-NOT-EXIST', tokens.ADMIN);
  check('Unknown receipt reference returns clear guidance (404 RECEIPT_NOT_FOUND)',
    missingReceiptGet.status === 404 && /RECEIPT_NOT_FOUND/.test(missingReceiptGet.text) && /No payment matches/i.test(missingReceiptGet.text));
  const failedReceiptGet = await fetchReceipt(failRef, tokens.PARENT);
  let failedReceiptData = {};
  try { failedReceiptData = JSON.parse(failedReceiptGet.text); } catch (e) { failedReceiptData = {}; }
  check('Failed payment receipt request returns 409 guidance instead of a misleading receipt',
    failedReceiptGet.status === 409 && failedReceiptData.code === 'PAYMENT_FAILED' &&
    /not complete this payment/i.test(String(failedReceiptData.message || '')) &&
    /schoolarhubug@gmail\.com/.test(String(failedReceiptData.nextStep || '')) &&
    !/^%PDF/.test(failedReceiptGet.text),
    'status ' + failedReceiptGet.status + ' ' + failedReceiptGet.text);

  const pendingReceiptDeposit = await req('POST', '/api/payments/nardo-deposit', { userId: U.student.id, amount: 600, currency: 'UGX' }, tokens.PARENT);
  const pendingReceiptRef = pendingReceiptDeposit.data && pendingReceiptDeposit.data.referenceId;
  const pendingReceiptGet = await fetchReceipt(pendingReceiptRef, tokens.PARENT);
  let pendingReceiptData = {};
  try { pendingReceiptData = JSON.parse(pendingReceiptGet.text); } catch (e) { pendingReceiptData = {}; }
  check('Pending payment receipt request returns 409 guidance and no PDF',
    pendingReceiptGet.status === 409 && pendingReceiptData.code === 'PAYMENT_PENDING' &&
    /not confirmed this payment yet/i.test(String(pendingReceiptData.message || '')) &&
    /Do not pay twice/i.test(String(pendingReceiptData.nextStep || '')) &&
    pendingReceiptData.guidance && pendingReceiptData.guidance.code === 'PAYMENT_PENDING' &&
    Number(pendingReceiptData.credited) === 0 && !/PDF|%PDF/.test(pendingReceiptGet.text),
    'status ' + pendingReceiptGet.status + ' ' + pendingReceiptGet.text);
  const pendingStatus = await req('POST', '/api/payments/status', { referenceId: pendingReceiptRef }, tokens.PARENT);
  check('Pending deposit status surfaces the same next-step guidance in the UI payload',
    ok(pendingStatus) && pendingStatus.data.code === 'PAYMENT_PENDING' && /receipt|schoolarhubug@gmail\.com/i.test(String(pendingStatus.data.nextStep || '')) && pendingStatus.data.guidance && pendingStatus.data.guidance.code === 'PAYMENT_PENDING');

  const adminSearchFriendly = await req('GET', '/api/payments/search?q=' + encodeURIComponent(U.depositRef), null, tokens.ADMIN);
  const friendlySearchRow = ok(adminSearchFriendly) && Array.isArray(adminSearchFriendly.data.results)
    ? adminSearchFriendly.data.results.find(function (r) { return r.kind === 'NARDO_DEPOSIT' && r.reference === U.depositRef; })
    : null;
  check('Finance search returns the friendly NardoPay description, credited flag, receipt path and guidance',
    friendlySearchRow && friendlySearchRow.description === 'NardoPay deposit' &&
    friendlySearchRow.credited === true && friendlySearchRow.receipt_path === '/api/payments/receipt/' + encodeURIComponent(U.depositRef) &&
    friendlySearchRow.guidance && friendlySearchRow.guidance.code === 'PAYMENT_CREDITED',
    JSON.stringify(friendlySearchRow));
  const adminSearchProviderTxn = await req('GET', '/api/payments/search?q=' + encodeURIComponent('TXN-' + U.depositRef), null, tokens.ADMIN);
  const providerSearchRow = ok(adminSearchProviderTxn) && Array.isArray(adminSearchProviderTxn.data.results)
    ? adminSearchProviderTxn.data.results.find(function (r) { return r.kind === 'NARDO_DEPOSIT' && r.reference === U.depositRef; })
    : null;
  check('Searching by the provider transaction ID still returns the friendly NP- reference without echoing a UUID description',
    providerSearchRow && providerSearchRow.reference === U.depositRef && providerSearchRow.description === 'NardoPay deposit', JSON.stringify(providerSearchRow));
  const adminSearchReceiptUuid = await req('GET', '/api/payments/search?q=' + encodeURIComponent(receiptUuid), null, tokens.ADMIN);
  const receiptUuidSearchRow = ok(adminSearchReceiptUuid) && Array.isArray(adminSearchReceiptUuid.data.results)
    ? adminSearchReceiptUuid.data.results.find(function (r) { return r.kind === 'NARDO_DEPOSIT' && r.reference === uuidDepositRef; })
    : null;
  check('Searching by the NardoPay Reference UUID returns the friendly NP-... deposit reference',
    receiptUuidSearchRow && receiptUuidSearchRow.reference === uuidDepositRef && receiptUuidSearchRow.description === 'NardoPay deposit',
    JSON.stringify(receiptUuidSearchRow));

  /* ------------------------------------------------------------------ */
  group('18. PandoraPay mobile-money deposits, token-verified webhooks and provider coverage');
  /* ------------------------------------------------------------------ */

  check('Frontend exposes PandoraPay deposit flow, provider selection and phone field',
    appJs.indexOf('/api/payments/pandora-deposit') !== -1 && appJs.indexOf('function startPandoraPayDeposit') !== -1 &&
    appJs.indexOf('id="depositProvider"') !== -1 && appJs.indexOf('financeDepositProvider') !== -1 &&
    appJs.indexOf('Send mobile-money prompt') !== -1);
  check('Parent, finance, payments and support pages explain PandoraPay as an optional deposit provider',
    pageTexts['/parent.html'].indexOf('PandoraPay') !== -1 &&
    pageTexts['/finance.html'].indexOf('id="financeDepositProvider"') !== -1 &&
    pageTexts['/finance.html'].indexOf('PandoraPay') !== -1 &&
    pageTexts['/payments.html'].indexOf('PandoraPay') !== -1 &&
    pageTexts['/support.html'].indexOf('PandoraPay') !== -1);

  if (!PANDORA_MOCK_ACTIVE) {
    check('PandoraPay mock env is not configured; set PANDORAPAY_API_KEY, PANDORAPAY_API_URL and PANDORAPAY_WEBHOOK_TOKEN to run live-path tests', true, 'skipped');
  } else {
    const ppHealth = await req('GET', '/api/health');
    check('Health reports PandoraPay configured when API key, API URL and webhook token are set',
      ppHealth.data && ppHealth.data.checks && ppHealth.data.checks.pandoraPay && ppHealth.data.checks.pandoraPay.status === 'configured',
      ppHealth.data && JSON.stringify(ppHealth.data.checks && ppHealth.data.checks.pandoraPay));

    const ppBaselineWallet = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
    const ppBaselinePlay = Number(ppBaselineWallet.data && ppBaselineWallet.data.play_balance) || 0;
    const ppBaselineAdminWallet = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
    const ppBaselineAdmin = Number(ppBaselineAdminWallet.data && ppBaselineAdminWallet.data.play_balance) || 0;

    const ppZero = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 0, phone: '0700123456' }, tokens.PARENT);
    check('PandoraPay zero amount is rejected (400)', ppZero.status === 400, 'status ' + ppZero.status);
    const ppHuge = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 10000001, phone: '0700123456' }, tokens.PARENT);
    check('PandoraPay amount above UGX 10,000,000 is rejected (400)', ppHuge.status === 400, 'status ' + ppHuge.status);
    const ppCurrency = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 1000, currency: 'USD', phone: '0700123456' }, tokens.PARENT);
    check('PandoraPay non-UGX currency is rejected (400)', ppCurrency.status === 400, 'status ' + ppCurrency.status);
    const ppNoPhone = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX' }, tokens.PARENT);
    check('PandoraPay deposit without a mobile-money phone is rejected (400)', ppNoPhone.status === 400, 'status ' + ppNoPhone.status);
    const ppBadPhone = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 1000, currency: 'UGX', phone: '12345' }, tokens.PARENT);
    check('PandoraPay deposit with an invalid phone is rejected (400)', ppBadPhone.status === 400, 'status ' + ppBadPhone.status);
    const ppTeacher = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 1000, phone: '0700123456' }, tokens.TEACHER);
    check('Teacher cannot start a PandoraPay deposit for a student (403)', ppTeacher.status === 403, 'status ' + ppTeacher.status);
    const ppUnlinked = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount: 1000, phone: '0700123456' }, tokens.PARENT_B);
    check('Unlinked parent cannot start a PandoraPay deposit (403)', ppUnlinked.status === 403, 'status ' + ppUnlinked.status);

    const ppDeposit = await req('POST', '/api/payments/pandora-deposit', {
      userId: U.student.id, amount: 2000, currency: 'UGX', phone: '0700123456'
    }, tokens.PARENT);
    const ppRef = ppDeposit.data && ppDeposit.data.referenceId;
    const ppProviderRef = ppDeposit.data && ppDeposit.data.providerReference;
    check('Parent starts a UGX 2,000 PandoraPay deposit with a PP- reference (200)',
      ok(ppDeposit) && ppDeposit.data && ppDeposit.data.status === 'PENDING' && ppDeposit.data.provider === 'PandoraPay' &&
      /^PP-[A-Z0-9]+-[A-F0-9]+$/.test(String(ppRef || '')) && typeof ppProviderRef === 'string' && ppProviderRef.indexOf('PP-PROV-') === 0 &&
      !ppDeposit.data.checkoutUrl, 'status ' + ppDeposit.status + ' ' + JSON.stringify(ppDeposit.data));
    check('PandoraPay deposit normalizes the phone, network and 8% fee (UGX 160 / net UGX 1,840)',
      ppDeposit.data && ppDeposit.data.phone === '256700123456' && ppDeposit.data.network === 'MTN UG' &&
      Number(ppDeposit.data.fee) === 160 && Number(ppDeposit.data.netAmount) === 1840 && ppDeposit.data.providerStatus === 'processing');

    const ppReq = pandoraMockRequests[pandoraMockRequests.length - 1];
    check('PandoraPay request sends the X-API-Key header and only documented fields',
      ppReq && ppReq.method === 'POST' && ppReq.headers && ppReq.headers['x-api-key'] === PANDORA_API_KEY &&
      ppReq.body && Object.keys(ppReq.body).sort().join(',') === 'amount,callback_url,contact,narrative,transaction_ref' &&
      ppReq.body.amount === 2000 && ppReq.body.transaction_ref === ppRef && ppReq.body.contact === '256700123456' &&
      String(ppReq.body.narrative || '').indexOf(ppRef) !== -1,
      JSON.stringify(ppReq && ppReq.body));
    check('PandoraPay callback_url points at the webhook and carries the shared token',
      ppReq && ppReq.body && String(ppReq.body.callback_url || '').indexOf(PANDORA_WEBHOOK_URL) === 0 &&
      String(ppReq.body.callback_url).indexOf('token=' + encodeURIComponent(PANDORA_WEBHOOK_TOKEN)) !== -1);

    const ppPendingStatus = await req('POST', '/api/payments/status', { referenceId: ppRef }, tokens.PARENT);
    check('PandoraPay deposit stays PENDING and uncredited with provider-specific guidance',
      ok(ppPendingStatus) && ppPendingStatus.data && ppPendingStatus.data.provider === 'PandoraPay' &&
      ppPendingStatus.data.status === 'PENDING' && ppPendingStatus.data.credited === false &&
      /PandoraPay/i.test(String(ppPendingStatus.data.message || '')) && /not confirmed/i.test(String(ppPendingStatus.data.message || '')) &&
      /receipt/i.test(String(ppPendingStatus.data.nextStep || '')) && /Do not pay twice/i.test(String(ppPendingStatus.data.nextStep || '')),
      JSON.stringify(ppPendingStatus.data));

    const ppRejectCases = [
      ['provider-error', 1000, 'PANDORA_DEPOSIT_FAILED', /Merchant account not configured/i],
      ['failed-response', 1000, 'PANDORA_DEPOSIT_FAILED', /failed/i],
      ['missing-reference', 1000, 'PANDORA_INVALID_RESPONSE', /transaction reference/i],
      ['amount-mismatch', 1000, 'PANDORA_AMOUNT_MISMATCH', /different amount/i],
      ['bad-status', 1000, 'PANDORA_INVALID_RESPONSE', /unexpected request status/i]
    ];
    for (const [mode, amount, expectedCode, pattern] of ppRejectCases) {
      pandoraMockMode = mode;
      const rejected = await req('POST', '/api/payments/pandora-deposit', { userId: U.student.id, amount, phone: '0700123456' }, tokens.PARENT);
      check('PandoraPay response "' + mode + '" is rejected with ' + expectedCode + ' (502)',
        rejected.status === 502 && rejected.data && rejected.data.code === expectedCode && pattern.test(String(rejected.data.message || '')),
        'status ' + rejected.status + ' ' + JSON.stringify(rejected.data));
    }
    pandoraMockMode = 'ok';
    const ppWalletAfterRejected = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
    check('Rejected PandoraPay requests credit nothing', Number(ppWalletAfterRejected.data && ppWalletAfterRejected.data.play_balance) === ppBaselinePlay);

    const ppNoToken = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'completed', amount: '2000.00', transaction_type: 'Deposit' }, { token: null });
    check('PandoraPay webhook without the shared token is rejected (401)', ppNoToken.status === 401 && ppNoToken.data && ppNoToken.data.code === 'PANDORA_INVALID_WEBHOOK_TOKEN', 'status ' + ppNoToken.status);
    const ppWrongToken = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'completed', amount: '2000.00', transaction_type: 'Deposit' }, { token: 'wrong-token' });
    check('PandoraPay webhook with a wrong shared token is rejected (401)', ppWrongToken.status === 401 && ppWrongToken.data && ppWrongToken.data.code === 'PANDORA_INVALID_WEBHOOK_TOKEN', 'status ' + ppWrongToken.status);
    const ppBadStatus = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'pending-review', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay webhook with an unsupported status is rejected (400)', ppBadStatus.status === 400 && ppBadStatus.data && ppBadStatus.data.code === 'PANDORA_INVALID_STATUS', 'status ' + ppBadStatus.status);
    const ppWrongType = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'completed', amount: '2000.00', transaction_type: 'Withdrawal' });
    check('PandoraPay webhook with a non-deposit transaction type is rejected (400)', ppWrongType.status === 400 && ppWrongType.data && ppWrongType.data.code === 'PANDORA_INVALID_TYPE', 'status ' + ppWrongType.status);
    const ppMissingRef = await sendPandoraWebhook({ status: 'completed', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay webhook without transaction_reference is rejected (400)', ppMissingRef.status === 400 && ppMissingRef.data && ppMissingRef.data.code === 'PANDORA_MISSING_REFERENCE', 'status ' + ppMissingRef.status);
    const ppUnknownRef = await sendPandoraWebhook({ transaction_reference: 'PP-UNKNOWN-00000000', status: 'completed', amount: '2000.00', transaction_type: 'Deposit' });
    check('Token-verified PandoraPay webhook for an unknown payment is acknowledged without crediting (200)', ppUnknownRef.status === 200 && ppUnknownRef.data && /not found/i.test(String(ppUnknownRef.data.message || '')), 'status ' + ppUnknownRef.status + ' ' + JSON.stringify(ppUnknownRef.data));
    const ppWrongAmount = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'completed', amount: '1999.00', transaction_type: 'Deposit' });
    check('PandoraPay webhook with a mismatched amount is rejected (400)', ppWrongAmount.status === 400 && ppWrongAmount.data && ppWrongAmount.data.code === 'PANDORA_AMOUNT_MISMATCH', 'status ' + ppWrongAmount.status);
    const ppNardoRef = await sendPandoraWebhook({ transaction_reference: U.depositRef, status: 'completed', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay webhook cannot mark a NardoPay payment as completed (400 PANDORA_PROVIDER_MISMATCH)', ppNardoRef.status === 400 && ppNardoRef.data && ppNardoRef.data.code === 'PANDORA_PROVIDER_MISMATCH', 'status ' + ppNardoRef.status + ' ' + JSON.stringify(ppNardoRef.data));
    const ppProcessing = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'processing', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay processing webhook is acknowledged without crediting', ppProcessing.status === 200 && ppProcessing.data && ppProcessing.data.credited === false && ppProcessing.data.status === 'PENDING', JSON.stringify(ppProcessing.data));
    const ppWalletWhilePending = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
    check('Processing callback leaves the wallet unchanged', Number(ppWalletWhilePending.data && ppWalletWhilePending.data.play_balance) === ppBaselinePlay);

    const ppCompleted = await sendPandoraWebhook({
      transaction_reference: ppProviderRef, status: 'completed', amount: '2000.00',
      transaction_charge: '35.00', narrative: 'Schoolar Hub UG wallet deposit ' + ppRef,
      sub_account: 'Schoolar Hub UG', transaction_type: 'Deposit', network: 'MTN UG',
      completed_on: new Date().toISOString()
    });
    check('Token-verified PandoraPay completed webhook credits the wallet once (200)',
      ppCompleted.status === 200 && ppCompleted.data && ppCompleted.data.status === 'SUCCESSFUL' &&
      ppCompleted.data.credited === true && Number(ppCompleted.data.newBalance) === ppBaselinePlay + 1840 &&
      ppCompleted.data.transactionId === ppProviderRef && ppCompleted.data.reference === ppRef,
      'status ' + ppCompleted.status + ' ' + JSON.stringify(ppCompleted.data));
    const ppAdminAfterCredit = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
    check('PandoraPay deposit credits the UGX 160 developer fee once',
      Number(ppAdminAfterCredit.data && ppAdminAfterCredit.data.play_balance) === ppBaselineAdmin + 160);
    const ppDuplicate = await sendPandoraWebhook({ transaction_reference: ppProviderRef, status: 'completed', amount: '2000.00', transaction_type: 'Deposit' });
    check('Duplicate PandoraPay completed webhook is idempotent',
      ppDuplicate.status === 200 && ppDuplicate.data && ppDuplicate.data.credited === false && ppDuplicate.data.duplicate === true &&
      Number(ppDuplicate.data.newBalance) === ppBaselinePlay + 1840, JSON.stringify(ppDuplicate.data));
    const ppDuplicateByMerchantRef = await sendPandoraWebhook({ transaction_reference: ppRef, status: 'completed', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay completion replay using the merchant reference is also idempotent',
      ppDuplicateByMerchantRef.status === 200 && ppDuplicateByMerchantRef.data && ppDuplicateByMerchantRef.data.credited === false &&
      Number(ppDuplicateByMerchantRef.data.newBalance) === ppBaselinePlay + 1840, JSON.stringify(ppDuplicateByMerchantRef.data));
    const ppLateFailure = await sendPandoraWebhook({ transaction_reference: ppProviderRef, status: 'failed', amount: '2000.00', transaction_type: 'Deposit' });
    check('PandoraPay failure callback cannot reverse an already credited payment',
      ppLateFailure.status === 200 && ppLateFailure.data && ppLateFailure.data.status === 'SUCCESSFUL' &&
      ppLateFailure.data.credited === false && ppLateFailure.data.duplicate === true, JSON.stringify(ppLateFailure.data));
    const ppStatusAfter = await req('POST', '/api/payments/status', { referenceId: ppRef }, tokens.PARENT);
    check('Credited PandoraPay payment status reports SUCCESSFUL with provider guidance and receipt path',
      ok(ppStatusAfter) && ppStatusAfter.data && ppStatusAfter.data.provider === 'PandoraPay' &&
      ppStatusAfter.data.status === 'SUCCESSFUL' && ppStatusAfter.data.credited === true &&
      ppStatusAfter.data.code === 'PAYMENT_CREDITED' && /PandoraPay/i.test(String(ppStatusAfter.data.message || '')) &&
      ppStatusAfter.data.receiptPath === '/api/payments/receipt/' + encodeURIComponent(ppRef), JSON.stringify(ppStatusAfter.data));
    const ppTx = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id) + '/transactions', null, tokens.STUDENT);
    const ppDepositTx = arr(ppTx.data).find(function (t) {
      return String(t.trans_type).toUpperCase() === 'DEPOSIT' && t.reference_text === ppRef;
    });
    check('PandoraPay deposit ledger row uses the PandoraPay provider label and net UGX 1,840',
      ppDepositTx && Number(ppDepositTx.amount) === 1840 && /PandoraPay deposit/i.test(String(ppDepositTx.description || '')) &&
      String(ppDepositTx.description || '').indexOf(ppProviderRef) !== -1, JSON.stringify(ppDepositTx));

    const ppDepositsList = await req('GET', '/api/payments/deposits', null, tokens.PARENT);
    const ppListRow = ok(ppDepositsList) && Array.isArray(ppDepositsList.data && ppDepositsList.data.deposits)
      ? ppDepositsList.data.deposits.find(function (d) { return d.referenceId === ppRef; }) : null;
    check('Deposit history lists the PandoraPay deposit with provider, guidance and receipt path',
      ppListRow && ppListRow.provider === 'PandoraPay' && ppListRow.status === 'SUCCESSFUL' && ppListRow.credited === true &&
      ppListRow.guidance && ppListRow.guidance.code === 'PAYMENT_CREDITED' &&
      ppListRow.receiptPath === '/api/payments/receipt/' + encodeURIComponent(ppRef), JSON.stringify(ppListRow));

    const ppSearch = await req('GET', '/api/payments/search?q=' + encodeURIComponent(ppRef), null, tokens.ADMIN);
    const ppSearchRow = ok(ppSearch) && Array.isArray(ppSearch.data.results)
      ? ppSearch.data.results.find(function (r) { return r.kind === 'PANDORA_DEPOSIT' && r.reference === ppRef; }) : null;
    check('Finance search returns a PandoraPay deposit record with its provider label and receipt path',
      ppSearchRow && ppSearchRow.record_type === 'PandoraPay deposit' && ppSearchRow.description === 'PandoraPay deposit' &&
      ppSearchRow.credited === true && ppSearchRow.receipt_path === '/api/payments/receipt/' + encodeURIComponent(ppRef),
      JSON.stringify(ppSearchRow));
    const ppSearchProvider = await req('GET', '/api/payments/search?q=' + encodeURIComponent(ppProviderRef), null, tokens.ADMIN);
    const ppSearchProviderRow = ok(ppSearchProvider) && Array.isArray(ppSearchProvider.data.results)
      ? ppSearchProvider.data.results.find(function (r) { return r.kind === 'PANDORA_DEPOSIT' && r.reference === ppRef; }) : null;
    check('Finance search also finds the PandoraPay deposit by its provider transaction reference',
      Boolean(ppSearchProviderRow), JSON.stringify(ppSearchProviderRow));

    const ppReceiptTxt = await fetchReceipt(ppRef, tokens.PARENT, '?format=txt');
    check('Credited PandoraPay deposit downloads a friendly PP-... PDF/text receipt labelled with PandoraPay',
      ppReceiptTxt.status === 200 && /^text\/plain/.test(ppReceiptTxt.contentType) &&
      ppReceiptTxt.disposition.indexOf('SchoolarHub-Receipt-' + ppRef + '.txt') !== -1 &&
      ppReceiptTxt.text.indexOf('Receipt reference: ' + ppRef) !== -1 &&
      ppReceiptTxt.text.indexOf('PandoraPay') !== -1 && ppReceiptTxt.text.indexOf('UGX 1,840') !== -1,
      'status ' + ppReceiptTxt.status + ' ' + ppReceiptTxt.disposition);
    const ppReceiptPdf = await fetchReceipt(ppRef, tokens.PARENT);
    check('Credited PandoraPay deposit receipt is a real PDF named with the PP-... reference',
      ppReceiptPdf.status === 200 && /^application\/pdf/.test(ppReceiptPdf.contentType) &&
      ppReceiptPdf.buf.slice(0, 5).toString('ascii') === '%PDF-' &&
      ppReceiptPdf.disposition.indexOf('SchoolarHub-Receipt-' + ppRef + '.pdf') !== -1,
      'status ' + ppReceiptPdf.status + ' ' + ppReceiptPdf.disposition);

    const ppFailDeposit = await req('POST', '/api/payments/pandora-deposit', {
      userId: U.student.id, amount: 1000, currency: 'UGX', phone: '0750123456'
    }, tokens.PARENT);
    const ppFailRef = ppFailDeposit.data && ppFailDeposit.data.referenceId;
    const ppFailProviderRef = ppFailDeposit.data && ppFailDeposit.data.providerReference;
    check('Second PandoraPay deposit starts PENDING for an Airtel number with fee 80 / net 920',
      ok(ppFailDeposit) && ppFailDeposit.data && ppFailDeposit.data.phone === '256750123456' &&
      Number(ppFailDeposit.data.fee) === 80 && Number(ppFailDeposit.data.netAmount) === 920 &&
      /^PP-/.test(String(ppFailRef || '')));
    const ppFailedWebhook = await sendPandoraWebhook({ transaction_reference: ppFailProviderRef, status: 'failed', amount: '1000.00', transaction_type: 'Deposit' });
    check('Token-verified PandoraPay failed webhook marks an uncredited deposit FAILED',
      ppFailedWebhook.status === 200 && ppFailedWebhook.data && ppFailedWebhook.data.status === 'FAILED' &&
      ppFailedWebhook.data.credited === false, JSON.stringify(ppFailedWebhook.data));
    const ppLateCompletion = await sendPandoraWebhook({ transaction_reference: ppFailProviderRef, status: 'completed', amount: '1000.00', transaction_type: 'Deposit' });
    check('PandoraPay completion after failure is ignored and does not credit',
      ppLateCompletion.status === 200 && ppLateCompletion.data && ppLateCompletion.data.status === 'FAILED' &&
      ppLateCompletion.data.credited === false, JSON.stringify(ppLateCompletion.data));
    const ppWalletAfterFailed = await req('GET', '/api/wallet/' + encodeURIComponent(U.student.id), null, tokens.STUDENT);
    check('Failed PandoraPay deposit leaves the wallet unchanged',
      Number(ppWalletAfterFailed.data && ppWalletAfterFailed.data.play_balance) === ppBaselinePlay + 1840);

    const ppReceiptDeposit = await req('POST', '/api/payments/pandora-deposit', {
      userId: U.student.id, amount: 1000, currency: 'UGX', phone: '0700123456'
    }, tokens.PARENT);
    const ppReceiptDepositRef = ppReceiptDeposit.data && ppReceiptDeposit.data.referenceId;
    check('Pending PandoraPay deposit for receipt-upload fallback has a PP- reference',
      ok(ppReceiptDeposit) && /^PP-/.test(String(ppReceiptDepositRef || '')));
    const ppReceiptBody = Buffer.from('PandoraPay payment receipt\nReference: ' + ppReceiptDepositRef + '\nAmount: UGX 1,000\nStatus: Completed\nThank you for using PandoraPay', 'utf8');
    const ppReceiptUpload = await uploadReceipt(ppReceiptBody, 'text/plain', { 'X-File-Name': 'pandora-receipt.txt' }, tokens.PARENT);
    check('Uploaded PandoraPay receipt with a PP- reference is scanned and credits once (200)',
      ok(ppReceiptUpload) && ppReceiptUpload.data && ppReceiptUpload.data.credited === true &&
      ppReceiptUpload.data.referenceId === ppReceiptDepositRef &&
      ppReceiptUpload.data.scan && ppReceiptUpload.data.scan.reference === ppReceiptDepositRef &&
      Number(ppReceiptUpload.data.netAmount) === 920 && Number(ppReceiptUpload.data.newBalance) === ppBaselinePlay + 1840 + 920,
      'status ' + ppReceiptUpload.status + ' ' + JSON.stringify(ppReceiptUpload.data));
    const ppReceiptReuse = await uploadReceipt(ppReceiptBody, 'text/plain', { 'X-File-Name': 'pandora-receipt-again.txt' }, tokens.PARENT);
    check('Re-uploading the same PandoraPay receipt is rejected as already used/credited (409)',
      ppReceiptReuse.status === 409, 'status ' + ppReceiptReuse.status + ' ' + JSON.stringify(ppReceiptReuse.data));
    const ppAdminAfterReceipt = await req('GET', '/api/wallet/' + encodeURIComponent(U.admin.id), null, tokens.ADMIN);
    check('PandoraPay receipt credit also sends the 8% fee to the platform wallet',
      Number(ppAdminAfterReceipt.data && ppAdminAfterReceipt.data.play_balance) === ppBaselineAdmin + 160 + 80);
  }

  const logout = await req('POST', '/api/auth/logout', {}, tokens.ADMIN);
  check('Logout endpoint responds successfully', ok(logout), 'status ' + logout.status);

  await stopFormMock();
  await stopNardoMock();
  await stopPandoraMock();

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
