'use strict';

/*
 * Browser test for the mobile offline layer.
 *
 * It serves the generated mobile/www bundle from a local HTTP server, injects
 * test-only Capacitor + API mocks (test/mock-runtime.js), and drives real
 * Chrome (puppeteer-core). It verifies:
 *   1. API calls are routed to https://schoolarhubug.com.
 *   2. Online GET responses populate the device cache.
 *   3. An offline reload renders the student dashboard from cached data.
 *   4. Uncached GETs and all mutations are rejected with clear 503 JSON errors.
 *   5. The offline banner and back-online banner behave correctly.
 *   6. Cache entries are isolated per signed-in session.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createServer } = require('./server');

function loadPuppeteer() {
  const candidates = [
    'puppeteer-core',
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'puppeteer-core')
  ];
  for (const candidate of candidates) {
    try { return require(candidate); } catch (e) { /* try next */ }
  }
  throw new Error('puppeteer-core is required to run this test.');
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('No Chrome or Edge executable found.');
}

const STUDENT = {
  id: 6,
  username: 'Test Student',
  role: 'STUDENT',
  school_code: 'SCH-001',
  school_name: 'KATARGA PRIMARY SCHOOL',
  class_name: 'P4',
  parent_id: null,
  phone_verified: true,
  phone_number: '0700123456',
  email: 'student@example.test'
};
const TOKEN = 'test-token-abcdef123456';

const results = [];
function check(name, detail) {
  results.push({ name, detail });
  console.log('PASS ' + name + (detail ? ' - ' + detail : ''));
}

(async () => {
  const puppeteer = loadPuppeteer();
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const artifacts = path.join(__dirname, 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--font-render-hinting=none']
  });

  const pageErrors = [];
  const consoleErrors = [];
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.evaluateOnNewDocument((student, token) => {
      try {
        if (!localStorage.getItem('schoolarUser')) localStorage.setItem('schoolarUser', JSON.stringify(student));
        if (!localStorage.getItem('schoolarToken')) localStorage.setItem('schoolarToken', token);
      } catch (e) { /* about:blank */ }
    }, STUDENT, TOKEN);

    // -------- 1. Online load ------------------------------------------------
    await page.goto(base + '/student.html', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.querySelector('#statPlay') && /12,000/.test(document.querySelector('#statPlay').textContent),
      { timeout: 15000 }
    );
    await page.waitForFunction(
      () => /Fractions Check/.test((document.querySelector('#quizList') || {}).textContent || ''),
      { timeout: 15000 }
    );
    const onlineState = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('schoolarMobileCache:v1:') === 0);
      const banner = document.getElementById('schoolar-mobile-banner');
      return {
        play: document.querySelector('#statPlay').textContent.trim(),
        savings: document.querySelector('#statSavings').textContent.trim(),
        quizzes: document.querySelector('#statQuizzes').textContent.trim(),
        attempts: document.querySelector('#statAttempts').textContent.trim(),
        greeting: document.querySelector('#studentGreeting').textContent.trim(),
        bannerVisible: !!(banner && getComputedStyle(banner).display !== 'none'),
        cacheKeys: keys.length,
        requests: window.__testRequests.map((r) => ({ method: r.method, path: r.path, offline: r.offline }))
      };
    });
    assert(/12,000/.test(onlineState.play), 'play balance should render');
    assert(/3,000/.test(onlineState.savings), 'savings balance should render');
    assert.strictEqual(onlineState.quizzes, '1');
    assert.strictEqual(onlineState.attempts, '1');
    assert(/Karibu, Test\./.test(onlineState.greeting), 'student greeting should render');
    assert.strictEqual(onlineState.bannerVisible, false, 'banner should stay hidden online');
    assert(onlineState.requests.length >= 5, 'expected API requests');
    assert(onlineState.requests.every((r) => r.offline === false), 'online requests should reach API');
    assert(onlineState.requests.some((r) => r.path.indexOf('/api/quiz/quizzes?schoolCode=SCH-001') === 0), 'quizzes endpoint called with school code');
    check('Online student dashboard loads live API data', onlineState.requests.length + ' API requests rewritten to production origin');

    await page.waitForFunction(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('schoolarMobileCache:v1:') === 0);
      return keys.length >= 5;
    }, { timeout: 10000 });
    const cacheInfo = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.indexOf('schoolarMobileCache:v1:') === 0);
      const sample = keys.find((k) => k.indexOf('/api/quiz/quizzes') !== -1);
      return { keys, sampleKey: sample || '', sampleBody: sample ? JSON.parse(localStorage.getItem(sample)).body : '' };
    });
    assert(cacheInfo.keys.every((k) => decodeURIComponent(k).indexOf('6:STUDENT:SCH-001:abcdef123456') !== -1), 'cache keys should include session fingerprint');
    assert(/Fractions Check/.test(cacheInfo.sampleBody), 'cached quiz payload should be stored');
    check('Online GET responses cached on device', cacheInfo.keys.length + ' cache entries');

    await page.screenshot({ path: path.join(artifacts, 'student-online.png') });

    // -------- 1b. Raw binary receipt upload uses native file bridge --------
    const receiptUpload = await page.evaluate(async () => {
      const bytes = new Uint8Array(256);
      for (let i = 0; i < 256; i += 1) bytes[i] = i;
      const res = await fetch('/api/payments/receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-File-Name': 'receipt.png',
          'X-Receipt-Reference': 'NP-TEST-0001',
          'Authorization': 'Bearer test-token-abcdef123456'
        },
        body: bytes.buffer
      });
      const data = await res.json();
      const firstUpload = window.__lastReceiptUpload;
      const blob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
      const blobRes = await fetch('/api/payments/receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'X-File-Name': 'blob.png' },
        body: blob
      });
      const blobData = await blobRes.json();
      return {
        status: res.status,
        data,
        firstUpload,
        calls: window.__nativeHttpCalls,
        blobStatus: blobRes.status,
        blobData,
        secondUpload: window.__lastReceiptUpload
      };
    });
    assert.strictEqual(receiptUpload.status, 200, 'receipt upload should succeed online');
    assert.strictEqual(receiptUpload.data.message, 'Receipt matched and funds added.');
    assert.strictEqual(receiptUpload.calls.length, 2, 'both binary uploads should use native bridge');
    assert.strictEqual(receiptUpload.calls[0].plugin, 'CapacitorHttp');
    assert.strictEqual(receiptUpload.calls[0].method, 'request');
    assert.strictEqual(receiptUpload.calls[0].httpMethod, 'POST');
    assert.strictEqual(receiptUpload.calls[0].dataType, 'file', 'binary body must use raw file dataType');
    assert.strictEqual(receiptUpload.calls[0].url, 'https://schoolarhubug.com/api/payments/receipt');
    assert.strictEqual(receiptUpload.calls[0].headers['content-type'], 'image/png');
    assert.strictEqual(receiptUpload.calls[0].headers['x-file-name'], 'receipt.png');
    assert.strictEqual(receiptUpload.calls[0].headers['x-receipt-reference'], 'NP-TEST-0001');
    assert.strictEqual(receiptUpload.calls[0].headers['authorization'], 'Bearer test-token-abcdef123456');
    assert.strictEqual(receiptUpload.firstUpload.error, undefined, 'base64 payload should decode');
    assert.strictEqual(receiptUpload.firstUpload.bytes.length, 256, 'all 256 binary bytes must arrive');
    assert(receiptUpload.firstUpload.bytes.every((b, i) => b === i), 'every byte value 0-255 must be preserved exactly');
    assert.strictEqual(receiptUpload.blobStatus, 200, 'Blob upload should succeed');
    assert.deepStrictEqual(receiptUpload.secondUpload.bytes, [137, 80, 78, 71, 13, 10, 26, 10], 'Blob bytes must be preserved');
    check('Binary receipt uploads preserve exact bytes (ArrayBuffer and Blob)', 'sent as base64 with dataType "file" to https://schoolarhubug.com');

    // -------- 1c. Local notifications ---------------------------------------
    const notifyState = await page.evaluate(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await fetch('/api/chat/messages/9');
      await wait(80);
      window.__testData.chatMessages.push({
        id: 101, senderId: 9, receiverId: 6, message: 'Please check your new quiz',
        timestamp: '2026-12-28T10:00:00.000Z', isSender: false
      });
      await fetch('/api/chat/messages/9');
      await wait(120);

      window.__testData.quizzes.push({
        id: 2, title: 'Algebra Starter', subject_name: 'Mathematics', class_label: 'P4',
        expires_at: '2027-12-31T12:00:00.000Z'
      });
      await fetch('/api/quiz/quizzes?schoolCode=SCH-001');
      await wait(120);

      window.__testData.paymentResult = {
        referenceId: 'NP-77', status: 'SUCCESSFUL', credited: true, netAmount: 4500, currency: 'UGX'
      };
      const postStatus = () => fetch('/api/payments/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ referenceId: 'NP-77' })
      });
      await postStatus();
      await wait(120);
      await postStatus();
      await wait(120);

      window.__testData.withdrawals = [{ id: 55, status: 'PENDING', amount: 2000, student_name: 'Test Student' }];
      await fetch('/api/users/6/withdrawal-requests');
      await wait(80);
      window.__testData.withdrawals = [{ id: 55, status: 'APPROVED', amount: 2000, student_name: 'Test Student' }];
      await fetch('/api/users/6/withdrawal-requests');
      await wait(120);

      return {
        permission: localStorage.getItem('__testNotifyPermission'),
        permissionRequests: window.__testPermissionRequests,
        channels: window.__testNotificationChannels,
        notifications: window.__testNotifications,
        listeners: Object.keys(window.__testPluginListeners)
      };
    });
    assert.strictEqual(notifyState.permission, 'granted', 'notification permission should be requested');
    assert(notifyState.permissionRequests >= 1, 'runtime should request notification permission');
    assert(notifyState.channels.some((c) => c.id === 'schoolar_updates'), 'Android notification channel should be created');
    assert(notifyState.listeners.indexOf('LocalNotifications:localNotificationActionPerformed') !== -1, 'notification tap listener should be registered');
    const titles = notifyState.notifications.map((n) => n.title);
    assert(titles.indexOf('New message on Schoolar Hub UG') !== -1, 'new chat message should notify');
    assert(titles.indexOf('New quiz available') !== -1, 'new quiz should notify');
    assert.strictEqual(titles.filter((t) => t === 'Deposit confirmed').length, 1, 'confirmed deposit should notify exactly once');
    assert(titles.indexOf('Withdrawal request updated') !== -1, 'withdrawal status change should notify');
    const chatNote = notifyState.notifications.find((n) => n.title === 'New message on Schoolar Hub UG');
    const quizNote = notifyState.notifications.find((n) => n.title === 'New quiz available');
    const payNote = notifyState.notifications.find((n) => n.title === 'Deposit confirmed');
    const withdrawNote = notifyState.notifications.find((n) => n.title === 'Withdrawal request updated');
    assert(/Please check your new quiz/.test(chatNote.body), 'chat notification should include the message');
    assert.strictEqual(chatNote.extra.hash, 'chat');
    assert(/Algebra Starter/.test(quizNote.body), 'quiz notification should include the quiz title');
    assert.strictEqual(quizNote.extra.hash, 'quizzes');
    assert(/4,500/.test(payNote.body), 'payment notification should include the credited amount');
    assert(/APPROVED/.test(withdrawNote.body), 'withdrawal notification should include the new status');
    assert(notifyState.notifications.every((n) => n.channelId === 'schoolar_updates' && n.smallIcon === 'ic_stat_schoolar' && n.extra.page === 'student.html'), 'notifications should use channel, small icon and route back to the portal');
    check('Local notifications fire for new app data', notifyState.notifications.length + ' notifications scheduled (chat, quiz, payment, withdrawal)');

    // -------- 1d. Per-tab portal pages --------------------------------------
    const paging = await page.evaluate(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const q = (selector) => document.querySelector(selector);
      const visible = (el) => !!el && !el.closest('.schoolar-page-hidden') && el.getClientRects().length > 0;
      const snapshot = () => ({
        active: document.body.getAttribute('data-active-page'),
        hash: location.hash,
        overview: visible(q('#overview')),
        stats: visible(q('#mainContent > section.stats-grid')),
        widgets: visible(q('#mainContent > .dash-widgets')),
        quizzes: visible(q('#quizzes')),
        quizListHasText: /Fractions Check/.test((q('#quizList') || {}).textContent || ''),
        attempts: visible(q('#attempts')),
        withdrawals: visible(q('#withdrawals')),
        payoutRules: visible(q('section[aria-labelledby="payoutRulesTitle"]')),
        myRequests: visible(q('section[aria-labelledby="myRequestsTitle"]')),
        chat: visible(q('#chat')),
        layoutHidden: q('#mainContent .layout-main').classList.contains('schoolar-page-hidden'),
        activeLinks: Array.from(document.querySelectorAll('#portalSidebar a.side-link.active')).map((a) => a.getAttribute('href'))
      });
      const initial = snapshot();
      const click = async (hash) => {
        q('#portalSidebar a.side-link[href="' + hash + '"]').click();
        await wait(80);
        return snapshot();
      };
      const quizzes = await click('#quizzes');
      const withdrawals = await click('#withdrawals');
      const overview = await click('#overview');
      return { initial, quizzes, withdrawals, overview };
    });
    assert.strictEqual(paging.initial.active, 'overview');
    assert(paging.initial.overview && paging.initial.stats && paging.initial.widgets, 'overview page should show hero, stats and widgets');
    assert(!paging.initial.quizzes && !paging.initial.withdrawals && !paging.initial.payoutRules && !paging.initial.myRequests && !paging.initial.chat, 'other portal pages should be hidden initially');
    assert.strictEqual(paging.initial.layoutHidden, true, 'hidden content wrapper should be hidden on overview');
    assert.deepStrictEqual(paging.initial.activeLinks, ['#overview']);
    assert.strictEqual(paging.quizzes.active, 'quizzes');
    assert.strictEqual(paging.quizzes.hash, '#quizzes');
    assert(paging.quizzes.quizzes && paging.quizzes.quizListHasText, 'quizzes page should show quiz list');
    assert(!paging.quizzes.overview && !paging.quizzes.stats && !paging.quizzes.withdrawals && !paging.quizzes.attempts && !paging.quizzes.chat, 'only quizzes page should be visible');
    assert.strictEqual(paging.quizzes.layoutHidden, false);
    assert.deepStrictEqual(paging.quizzes.activeLinks, ['#quizzes']);
    assert.strictEqual(paging.withdrawals.active, 'withdrawals');
    assert(paging.withdrawals.withdrawals && paging.withdrawals.payoutRules && paging.withdrawals.myRequests, 'withdrawals page should include payout rules and request history');
    assert(!paging.withdrawals.quizzes && !paging.withdrawals.chat && !paging.withdrawals.overview, 'other sections hidden on withdrawals page');
    assert.deepStrictEqual(paging.withdrawals.activeLinks, ['#withdrawals']);
    assert.strictEqual(paging.overview.active, 'overview');
    assert(paging.overview.overview && paging.overview.stats && paging.overview.widgets, 'returning to overview shows overview content');
    assert(!paging.overview.quizzes && !paging.overview.withdrawals, 'returning to overview hides other sections');
    assert.strictEqual(paging.overview.layoutHidden, true);
    assert.deepStrictEqual(paging.overview.activeLinks, ['#overview']);
    check('Sidebar tabs switch portal pages without long scrolling', 'overview, quizzes and withdrawals each rendered alone with active state');

    // -------- 1e. NardoPay checkout via native browser ----------------------
    const nardoPay = await page.evaluate(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const tab = window.open('about:blank', '_blank');
      const stubReady = !!tab && tab.location.href === '' && !!tab.document && !!tab.document.body;
      const opensAfterBlank = window.__testBrowserOpens.length;
      tab.document.title = 'Opening NardoPay...';
      tab.document.body.innerHTML = 'Opening...';
      tab.location.href = 'https://checkout.nardopay.com/pay/NP-77';
      await wait(40);
      const afterAssign = window.__testBrowserOpens.slice();
      tab.location.href = 'https://checkout.nardopay.com/pay/NP-77';
      await wait(40);
      const afterRepeat = window.__testBrowserOpens.slice();
      const direct = window.open('https://checkout.nardopay.com/pay/NP-88', '_blank');
      await wait(40);
      return {
        stubReady,
        opensAfterBlank,
        afterAssign,
        afterRepeat,
        directOk: !!direct,
        all: window.__testBrowserOpens.slice(),
        listeners: Object.keys(window.__testPluginListeners)
      };
    });
    assert.strictEqual(nardoPay.stubReady, true, 'window.open(about:blank) should return a usable tab stub');
    assert.strictEqual(nardoPay.opensAfterBlank, 0, 'about:blank itself must not open the browser');
    assert.strictEqual(nardoPay.afterAssign.length, 1, 'assigning checkout URL should open native browser once');
    assert.strictEqual(nardoPay.afterAssign[0].url, 'https://checkout.nardopay.com/pay/NP-77');
    assert.strictEqual(nardoPay.afterAssign[0].toolbarColor, '#0d7f8f');
    assert.strictEqual(nardoPay.afterRepeat.length, 1, 'same checkout URL should not open twice');
    assert.strictEqual(nardoPay.directOk, true, 'direct window.open(checkoutUrl) should succeed');
    assert.strictEqual(nardoPay.all.length, 2, 'both checkout URLs should reach the native browser');
    assert.strictEqual(nardoPay.all[1].url, 'https://checkout.nardopay.com/pay/NP-88');
    assert(nardoPay.listeners.indexOf('Browser:browserFinished') !== -1, 'browser return listener should be registered');
    check('NardoPay checkout opens in native browser instead of about:blank', 'stub assignment and direct window.open both routed to Browser.open');

    // -------- 1f. Same-site links and sign-in stay inside the app -----------
    await page.goto(base + '/schools.html', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const links = Array.from(document.querySelectorAll('a[href]'));
      const link = links.find((a) => /Sign in with this code/i.test(a.textContent || ''));
      return !!link && link.getAttribute('href') === 'login.html?school=SCH-001';
    }, { timeout: 15000 });
    const schoolsLink = await page.evaluate(() => {
      const link = Array.from(document.querySelectorAll('a[href]')).find((a) => /Sign in with this code/i.test(a.textContent || ''));
      return { href: link.getAttribute('href'), absolute: link.href, target: link.getAttribute('target') };
    });
    assert.strictEqual(schoolsLink.href, 'login.html?school=SCH-001');
    assert(schoolsLink.absolute.indexOf(base + '/login.html?school=SCH-001') === 0, 'school sign-in link should resolve inside the app: ' + schoolsLink.absolute);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }),
      page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a[href]')).find((a) => /Sign in with this code/i.test(a.textContent || ''));
        link.click();
      })
    ]);
    assert.strictEqual(page.url(), base + '/login.html?school=SCH-001', 'sign-in link must open bundled login page inside the app');
    await page.waitForFunction(() => {
      const input = document.querySelector('#loginSchoolCode');
      return !!input && input.value === 'SCH-001';
    }, { timeout: 15000 });
    await page.waitForFunction(() => {
      return !!document.querySelector('a[href="schools.html"]') && !!document.querySelector('a[href="payments.html"]');
    }, { timeout: 10000 });
    const loginLinks = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('a[href]'));
      const external = anchors.filter((a) => /^https?:\/\/([a-z0-9-]+\.)?schoolarhubug\.com/i.test(a.getAttribute('href') || ''));
      return {
        externalCount: external.length,
        schoolsLinks: anchors.filter((a) => a.getAttribute('href') === 'schools.html').length,
        paymentsLinks: anchors.filter((a) => a.getAttribute('href') === 'payments.html').length,
        loginLinks: anchors.filter((a) => a.getAttribute('href') === 'login.html').length
      };
    });
    assert.strictEqual(loginLinks.externalCount, 0, 'all same-site links on login page should be rewritten to bundled pages');
    assert(loginLinks.schoolsLinks >= 1 && loginLinks.paymentsLinks >= 1, 'subdomain links should map to local schools/payments pages');
    await page.click('#loginEmail');
    await page.type('#loginEmail', 'student@example.test');
    await page.click('#loginPassword');
    await page.type('#loginPassword', 'secret123');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }),
      page.click('#loginSubmit')
    ]);
    await page.waitForFunction(() => document.querySelector('#statPlay') && /12,000/.test(document.querySelector('#statPlay').textContent), { timeout: 15000 });
    const loginSession = await page.evaluate(() => ({
      url: location.href,
      token: localStorage.getItem('schoolarToken'),
      user: JSON.parse(localStorage.getItem('schoolarUser') || 'null')
    }));
    assert.strictEqual(loginSession.url, base + '/student.html', 'successful in-app sign-in should open the student portal');
    assert.strictEqual(loginSession.token, 'login-token-abcdef123456', 'sign-in should use the live login API from inside the app');
    assert.strictEqual(loginSession.user && loginSession.user.role, 'STUDENT');
    check('Sign-in and site links stay inside the app', 'schools page sign-in link opened bundled login.html and signed in to student portal');

    // Restore the original test session so cached dashboard checks below use the original cache.
    await page.evaluate((student, token) => {
      localStorage.setItem('schoolarUser', JSON.stringify(student));
      localStorage.setItem('schoolarToken', token);
    }, STUDENT, TOKEN);
    await page.goto(base + '/student.html', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#statPlay') && /12,000/.test(document.querySelector('#statPlay').textContent), { timeout: 15000 });

    // -------- 2. Offline reload from cache ----------------------------------
    await page.evaluate(() => localStorage.setItem('__testOffline', '1'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.querySelector('#statPlay') && /12,000/.test(document.querySelector('#statPlay').textContent),
      { timeout: 15000 }
    );
    await page.waitForFunction(
      () => /Fractions Check/.test((document.querySelector('#quizList') || {}).textContent || ''),
      { timeout: 15000 }
    );
    const offlineState = await page.evaluate(() => {
      const banner = document.getElementById('schoolar-mobile-banner');
      return {
        play: document.querySelector('#statPlay').textContent.trim(),
        savings: document.querySelector('#statSavings').textContent.trim(),
        quizzes: document.querySelector('#statQuizzes').textContent.trim(),
        attempts: document.querySelector('#statAttempts').textContent.trim(),
        quizList: document.querySelector('#quizList').textContent,
        bannerVisible: !!(banner && getComputedStyle(banner).display !== 'none'),
        bannerText: banner ? banner.textContent : '',
        bannerClass: banner ? banner.className : '',
        bannerDisplay: banner ? getComputedStyle(banner).display : 'missing',
        bodyPaddingBottom: getComputedStyle(document.body).paddingBottom,
        bodyHasBannerClass: document.body.classList.contains('schoolar-mobile-banner-on'),
        requests: window.__testRequests.map((r) => ({ method: r.method, path: r.path, offline: r.offline }))
      };
    });
    assert(/12,000/.test(offlineState.play), 'cached play balance should render offline');
    assert(/3,000/.test(offlineState.savings), 'cached savings should render offline');
    assert.strictEqual(offlineState.quizzes, '1');
    assert.strictEqual(offlineState.attempts, '1');
    assert(/Fractions Check/.test(offlineState.quizList), 'cached quiz list should render offline');
    assert(offlineState.bannerVisible, 'offline banner should be visible');
    assert(/^Offline - showing saved data synced at /.test(offlineState.bannerText.trim()), 'offline banner should mention last sync time: ' + offlineState.bannerText);
    assert(offlineState.bodyHasBannerClass, 'body should reserve space for banner');
    assert(offlineState.requests.some((r) => r.offline === true), 'offline load should have attempted network calls');
    check('Offline reload renders saved dashboard data', offlineState.bannerText.trim());

    await page.screenshot({ path: path.join(artifacts, 'student-offline.png') });

    // -------- 3. Cached GET / uncached GET / mutation offline ---------------
    const offlineApi = await page.evaluate(async () => {
      const cached = await fetch('/api/chat/quota');
      const cachedJson = await cached.json();
      const uncached = await fetch('/api/never-cached-endpoint');
      const uncachedJson = await uncached.json();
      const mutation = await fetch('/api/chat/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiverId: 1, message: 'hello while offline' })
      });
      const mutationJson = await mutation.json();
      const putMutation = await fetch('/api/auth/profile', { method: 'PUT', body: '{}' });
      const putJson = await putMutation.json();
      const binaryMutation = await fetch('/api/payments/receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', 'X-File-Name': 'offline.png' },
        body: new Uint8Array([1, 2, 3, 4]).buffer
      });
      const binaryJson = await binaryMutation.json();
      return {
        cachedStatus: cached.status,
        cachedHeader: cached.headers.get('X-Schoolar-Offline-Cache'),
        cachedJson,
        uncachedStatus: uncached.status,
        uncachedHeader: uncached.headers.get('X-Schoolar-Offline'),
        uncachedJson,
        mutationStatus: mutation.status,
        mutationJson,
        putStatus: putMutation.status,
        putJson,
        binaryStatus: binaryMutation.status,
        binaryJson
      };
    });
    assert.strictEqual(offlineApi.cachedStatus, 200, 'cached GET should return 200 offline');
    assert.strictEqual(offlineApi.cachedHeader, '1', 'cached response should carry cache header');
    assert.strictEqual(offlineApi.cachedJson.remaining, 2, 'cached JSON body should be intact');
    assert.strictEqual(offlineApi.uncachedStatus, 503, 'uncached GET should return 503 offline');
    assert.strictEqual(offlineApi.uncachedHeader, '1');
    assert(/You are offline and this screen has not been saved/.test(offlineApi.uncachedJson.error), 'uncached error message');
    assert.strictEqual(offlineApi.mutationStatus, 503, 'POST should return 503 offline');
    assert.strictEqual(offlineApi.mutationJson.error, 'You are offline. This change was not saved. Reconnect to the internet and try again.');
    assert.strictEqual(offlineApi.putStatus, 503, 'PUT should return 503 offline');
    assert(/This change was not saved/.test(offlineApi.putJson.error));
    assert.strictEqual(offlineApi.binaryStatus, 503, 'binary receipt upload should return 503 offline');
    assert.strictEqual(offlineApi.binaryJson.error, 'You are offline. This change was not saved. Reconnect to the internet and try again.');
    check('Offline API handling: cached GET served, uncached GET and mutations rejected', '503 JSON errors are explicit and user-friendly');

    // -------- 4. Session cache isolation ------------------------------------
    const isolation = await page.evaluate(async (student) => {
      const before = await fetch('/api/chat/quota');
      localStorage.setItem('schoolarToken', 'different-session-token-999999');
      const otherSession = await fetch('/api/chat/quota');
      const otherJson = await otherSession.json();
      localStorage.setItem('schoolarToken', 'test-token-abcdef123456');
      const otherUser = Object.assign({}, student, { id: 7 });
      localStorage.setItem('schoolarUser', JSON.stringify(otherUser));
      localStorage.setItem('schoolarToken', 'test-token-abcdef123456');
      const otherUserRes = await fetch('/api/quiz/quizzes?schoolCode=SCH-001');
      const otherUserJson = await otherUserRes.json();
      localStorage.setItem('schoolarUser', JSON.stringify(student));
      const restored = await fetch('/api/chat/quota');
      return {
        before: before.status,
        otherSession: otherSession.status,
        otherError: otherJson.error,
        otherUser: otherUserRes.status,
        otherUserError: otherUserJson.error,
        restored: restored.status
      };
    }, STUDENT);
    assert.strictEqual(isolation.before, 200);
    assert.strictEqual(isolation.otherSession, 503, 'new token must not see previous cache');
    assert(/not been saved/.test(isolation.otherError));
    assert.strictEqual(isolation.otherUser, 503, 'different user must not see previous cache');
    assert(/not been saved/.test(isolation.otherUserError));
    assert.strictEqual(isolation.restored, 200, 'original session cache still works');
    check('Cache entries are isolated per signed-in session', 'token and user changes cannot read another session cache');

    // -------- 5. Back online banner -----------------------------------------
    await page.evaluate(() => localStorage.setItem('__testOffline', '0'));
    const recovered = await page.evaluate(async () => {
      const res = await fetch('/api/chat/quota');
      const body = await res.json();
      const banner = document.getElementById('schoolar-mobile-banner');
      return {
        status: res.status,
        remaining: body.remaining,
        bannerText: banner ? banner.textContent.trim() : '',
        bannerClass: banner ? banner.className : ''
      };
    });
    assert.strictEqual(recovered.status, 200);
    assert.strictEqual(recovered.remaining, 2);
    assert(/^Back online - syncing latest data\./.test(recovered.bannerText), 'back-online banner shown: ' + recovered.bannerText);
    assert(/is-visible/.test(recovered.bannerClass) && /is-online/.test(recovered.bannerClass));
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const afterHide = await page.evaluate(() => {
      const banner = document.getElementById('schoolar-mobile-banner');
      return {
        visible: !!(banner && getComputedStyle(banner).display !== 'none'),
        bodyHasClass: document.body.classList.contains('schoolar-mobile-banner-on')
      };
    });
    assert.strictEqual(afterHide.visible, false, 'back-online banner should auto-hide');
    assert.strictEqual(afterHide.bodyHasClass, false, 'body padding class should be removed');
    check('Back-online banner appears and auto-hides', '2.2s after reconnection');

    // -------- 6. Every portal tab maps to an isolated page ------------------
    const PORTALS = [
      {
        file: 'student.html',
        links: ['overview', 'quizzes', 'attempts', 'withdrawals', 'chat'],
        totalBlocks: 9
      },
      {
        file: 'parent.html',
        links: ['overview', 'children', 'wallet', 'transactions', 'requests', 'chat', 'performance'],
        totalBlocks: 10
      },
      {
        file: 'teacher.html',
        links: ['overview', 'builder', 'subjects', 'published'],
        totalBlocks: 6
      },
      {
        file: 'school-admin.html',
        links: ['overview', 'users', 'pending', 'performance', 'profile'],
        totalBlocks: 8
      },
      {
        file: 'finance.html',
        links: ['overview', 'school-wallets', 'deposit', 'search', 'withdrawals', 'parents-chat'],
        totalBlocks: 7
      },
      {
        file: 'admin.html',
        links: ['overview', 'roster', 'schools', 'users', 'data-tools', 'withdrawals', 'top-students', 'developer-fees', 'register-school', 'lock'],
        totalBlocks: 13
      }
    ];
    const pagingPage = await browser.newPage();
    const pagingErrors = [];
    pagingPage.on('pageerror', (err) => pagingErrors.push(String(err)));
    await pagingPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await pagingPage.setRequestInterception(true);
    pagingPage.on('request', (request) => {
      try {
        const requestUrl = new URL(request.url());
        if (requestUrl.pathname.endsWith('/app.js')) {
          request.respond({ status: 200, contentType: 'application/javascript', body: '' });
          return;
        }
      } catch (e) { /* continue below */ }
      request.continue();
    });
    let portalPagesChecked = 0;
    let portalTabsChecked = 0;
    try {
      for (const portal of PORTALS) {
        await pagingPage.goto(base + '/' + portal.file, { waitUntil: 'domcontentloaded' });
        await pagingPage.waitForFunction(() => document.body.getAttribute('data-active-page') === 'overview', { timeout: 10000 });
        const state = await pagingPage.evaluate((expectedLinks) => {
          const sidebarLinks = Array.from(document.querySelectorAll('#portalSidebar a.side-link'));
          const visibleBlocks = () => Array.from(document.querySelectorAll('#mainContent [data-schoolar-page]'))
            .filter((el) => !el.closest('.schoolar-page-hidden') && getComputedStyle(el).display !== 'none')
            .map((el) => el.getAttribute('data-schoolar-page'));
          const snapshot = () => ({
            active: document.body.getAttribute('data-active-page'),
            hash: location.hash,
            activeLinks: sidebarLinks.filter((link) => link.classList.contains('active')).map((link) => link.getAttribute('href')),
            visiblePages: Array.from(new Set(visibleBlocks())),
            visibleBlockCount: visibleBlocks().length,
            scrollTop: window.scrollY || document.documentElement.scrollTop || 0
          });
          const initial = snapshot();
          const steps = [];
          for (const link of sidebarLinks) {
            const id = (link.getAttribute('href') || '').slice(1);
            // Put the page at a scrolled position to confirm tab paging returns to top.
            window.scrollTo(0, 600);
            link.click();
            steps.push(Object.assign({ id: id, scrolledTop: snapshot().scrollTop }, snapshot()));
          }
          return {
            linkIds: sidebarLinks.map((link) => (link.getAttribute('href') || '').slice(1)),
            totalBlocks: document.querySelectorAll('#mainContent [data-schoolar-page]').length,
            initial: initial,
            steps: steps
          };
        }, portal.links);
        assert.deepStrictEqual(state.linkIds, portal.links, portal.file + ' sidebar links changed');
        assert(state.totalBlocks >= portal.totalBlocks, portal.file + ' expected at least ' + portal.totalBlocks + ' page blocks, got ' + state.totalBlocks);
        assert.strictEqual(state.initial.active, 'overview', portal.file + ' should open on overview');
        assert.deepStrictEqual(state.initial.visiblePages, ['overview'], portal.file + ' overview should be the only visible page initially');
        assert.deepStrictEqual(state.initial.activeLinks, ['#overview']);
        for (const step of state.steps) {
          assert.strictEqual(step.active, step.id, portal.file + ' active page mismatch for ' + step.id);
          assert.strictEqual(step.hash, '#' + step.id, portal.file + ' hash mismatch for ' + step.id);
          assert.deepStrictEqual(step.visiblePages, [step.id], portal.file + ' should show only ' + step.id + ', saw ' + step.visiblePages.join(','));
          assert(step.visibleBlockCount >= 1, portal.file + ' ' + step.id + ' should show at least one content block');
          assert.deepStrictEqual(step.activeLinks, ['#' + step.id], portal.file + ' sidebar active state mismatch for ' + step.id);
          assert(step.scrolledTop <= 1, portal.file + ' ' + step.id + ' should scroll to top, got ' + step.scrolledTop);
          portalTabsChecked += 1;
        }
        portalPagesChecked += 1;
      }
      assert.strictEqual(pagingErrors.length, 0, 'portal paging errors: ' + pagingErrors.join(' | '));
    } finally {
      await pagingPage.close();
    }
    check('All six portals show one isolated page per sidebar tab', portalTabsChecked + ' tabs across ' + portalPagesChecked + ' portals');

    // -------- 7. No runtime errors ------------------------------------------
    const relevantConsoleErrors = consoleErrors.filter((e) => !/favicon|404 \(Not Found\)/i.test(e));
    assert.strictEqual(pageErrors.length, 0, 'page errors: ' + pageErrors.join(' | '));
    assert.strictEqual(relevantConsoleErrors.length, 0, 'console errors: ' + relevantConsoleErrors.join(' | '));
    check('No uncaught page errors during test');

    console.log('\nALL ' + results.length + ' OFFLINE CHECKS PASSED');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((err) => {
  console.error('\nOFFLINE TEST FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
