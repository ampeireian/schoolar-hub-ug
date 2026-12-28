/* Test-only runtime that simulates the Capacitor native shell and the live
 * Schoolar Hub UG API. It is never copied into www/ or the APK. */
(function () {
  'use strict';

  window.__testRequests = [];
  window.__nativeHttpCalls = [];
  window.__lastReceiptUpload = null;
  var originalFetch = window.fetch.bind(window);

  window.Capacitor = {
    isNativePlatform: function () { return true; },
    getPlatform: function () { return 'android'; },
    nativePromise: function (pluginName, methodName, options) {
      options = options || {};
      var call = {
        plugin: pluginName,
        method: methodName,
        url: options.url,
        httpMethod: options.method,
        dataType: options.dataType,
        headers: options.headers || {},
        dataLength: (options.data || '').length
      };
      window.__nativeHttpCalls.push(call);
      if (localStorage.getItem('__testOffline') === '1') {
        return Promise.reject(new Error('Failed to connect (simulated offline native HTTP)'));
      }
      if (pluginName === 'CapacitorHttp' && methodName === 'request' && options.url === 'https://schoolarhubug.com/api/payments/receipt') {
        try {
          var raw = atob(options.data || '');
          var bytes = [];
          for (var i = 0; i < raw.length; i += 1) bytes.push(raw.charCodeAt(i));
          window.__lastReceiptUpload = { bytes: bytes, method: options.method, dataType: options.dataType, headers: options.headers || {} };
        } catch (e) {
          window.__lastReceiptUpload = { error: String(e) };
        }
        return Promise.resolve({
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          data: { message: 'Receipt matched and funds added.', reference: 'TEST-REF' },
          url: options.url
        });
      }
      return Promise.reject(new Error('Unexpected native call: ' + pluginName + '/' + methodName));
    }
  };

  var API_ORIGIN = 'https://schoolarhubug.com';

  var STUDENT = {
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

  var QUIZ = {
    id: 1,
    title: 'Fractions Check',
    subject_name: 'Mathematics',
    class_label: 'P4',
    question_count: 3,
    default_time_limit_seconds: 30,
    expires_at: '2027-12-31T12:00:00.000Z',
    teacher_name: 'Teacher A'
  };

  function json(data, status) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  function route(method, path) {
    if (path === '/api/payments/subscription/status') return { data: { isLocked: false, active: true } };
    if (path === '/api/auth/schools' || path === '/api/public/schools') {
      return { data: [{ code: 'SCH-001', name: 'KATARGA PRIMARY SCHOOL' }] };
    }
    if (path === '/api/wallet/6') return { data: { play_balance: 12000, savings_balance: 3000 } };
    if (path.indexOf('/api/quiz/quizzes') === 0) return { data: [QUIZ] };
    if (path === '/api/quiz/attempts/6') {
      return {
        data: [{
          id: 1, quiz_id: 1, quiz_title: 'Fractions Check', subject_name: 'Mathematics',
          stake_amount: 500, status: 'GRADED', score_percentage: 80, payout: 700,
          timestamp: '2026-12-28T09:00:00.000Z'
        }]
      };
    }
    if (path === '/api/users/6/withdrawal-requests') return { data: [] };
    if (path === '/api/chat/quota') return { data: { limit: 2, sent: 0, remaining: 2 } };
    if (path === '/api/users/6') return { data: STUDENT };
    if (method !== 'GET') return { status: 400, data: { error: 'Mock runtime does not implement ' + method + ' ' + path + ' in this test.' } };
    return { status: 404, data: { error: 'Unmocked endpoint: ' + path } };
  }

  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : (input && input.url ? input.url : String(input || ''));
    if (raw.indexOf(API_ORIGIN + '/api/') !== 0) return originalFetch(input, init);

    var url = new URL(raw);
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var entry = { method: method, path: url.pathname + url.search, offline: false };
    window.__testRequests.push(entry);

    if (localStorage.getItem('__testOffline') === '1') {
      entry.offline = true;
      return Promise.reject(new TypeError('Failed to fetch (simulated offline)'));
    }

    var result = route(method, url.pathname);
    return Promise.resolve(json(result.data, result.status));
  };
})();
