/* Schoolar Hub UG mobile runtime.
 *
 * Runs only inside the Capacitor Android/iOS app. It keeps the bundled pages
 * working without internet by:
 *   - sending /api/* calls to the live Schoolar Hub UG backend;
 *   - caching successful GET JSON responses on the device;
 *   - serving the last saved response when the phone is offline;
 *   - showing an unobtrusive offline / back-online status bar.
 *
 * Mutations (login, profile edits, payments, messages, etc.) always require a
 * connection and fail with a clear message rather than pretending to succeed.
 */
(function () {
  'use strict';

  if (window.__schoolarMobileInit) return;

  var cap = window.Capacitor;
  var isNative = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  if (!isNative) return;

  window.__schoolarMobileInit = true;

  var API_ORIGIN = 'https://schoolarhubug.com';
  var CACHE_PREFIX = 'schoolarMobileCache:v1:';
  var MAX_CACHE_ENTRIES = 180;
  var MAX_CACHE_CHARS = 3500000;
  var MAX_ENTRY_CHARS = 500000;

  var nativeFetch = window.fetch.bind(window);
  var bannerEl = null;
  var bannerTextEl = null;
  var bannerHideTimer = null;
  var offlineVisible = false;

  var LOCAL_PAGE_SET = {
    'index.html': true,
    'login.html': true,
    'schools.html': true,
    'payments.html': true,
    'partnership.html': true,
    'careers.html': true,
    'support.html': true,
    'privacy.html': true,
    'terms.html': true,
    'data-protection.html': true,
    'student.html': true,
    'parent.html': true,
    'teacher.html': true,
    'school-admin.html': true,
    'finance.html': true,
    'admin.html': true
  };

  var OVERVIEW_SELECTORS = ['#overview', '#mainContent > section.stats-grid', '#mainContent > .dash-widgets'];

  /* Each portal sidebar link becomes its own page. Selectors cover every
   * content block under <main id="mainContent"> so no long scrolling page is
   * left behind when a tab is selected. */
  var PORTAL_CONFIGS = {
    student: {
      file: 'student.html',
      defaultTab: 'overview',
      chatTab: 'chat',
      withdrawTab: 'withdrawals',
      paymentTab: 'overview',
      pages: {
        overview: OVERVIEW_SELECTORS,
        quizzes: ['#quizzes'],
        attempts: ['#attempts'],
        withdrawals: ['#withdrawals', '#mainContent section[aria-labelledby="payoutRulesTitle"]', '#mainContent section[aria-labelledby="myRequestsTitle"]'],
        chat: ['#chat']
      }
    },
    parent: {
      file: 'parent.html',
      defaultTab: 'overview',
      chatTab: 'chat',
      withdrawTab: 'requests',
      paymentTab: 'wallet',
      pages: {
        overview: OVERVIEW_SELECTORS,
        children: ['#children'],
        wallet: ['#wallet', '#parentDeposits'],
        transactions: ['#transactions'],
        requests: ['#requests'],
        chat: ['#chat'],
        performance: ['#performance', '#mainContent section[aria-labelledby="parentTipsTitle"]']
      }
    },
    teacher: {
      file: 'teacher.html',
      defaultTab: 'overview',
      chatTab: 'overview',
      withdrawTab: 'overview',
      paymentTab: 'overview',
      pages: {
        overview: OVERVIEW_SELECTORS,
        builder: ['#builder'],
        subjects: ['#subjects'],
        published: ['#published']
      }
    },
    'school-admin': {
      file: 'school-admin.html',
      defaultTab: 'overview',
      chatTab: 'overview',
      withdrawTab: 'overview',
      paymentTab: 'overview',
      pages: {
        overview: OVERVIEW_SELECTORS,
        users: ['#users', '#mainContent section[aria-labelledby="saGuideTitle"]'],
        pending: ['#pending'],
        performance: ['#performance'],
        profile: ['#profile']
      }
    },
    finance: {
      file: 'finance.html',
      defaultTab: 'overview',
      chatTab: 'parents-chat',
      withdrawTab: 'withdrawals',
      paymentTab: 'deposit',
      pages: {
        overview: OVERVIEW_SELECTORS,
        'school-wallets': ['#school-wallets'],
        deposit: ['#deposit', '#financeDeposits'],
        search: ['#search'],
        withdrawals: ['#withdrawals'],
        'parents-chat': ['#parents-chat']
      }
    },
    admin: {
      file: 'admin.html',
      defaultTab: 'overview',
      chatTab: 'overview',
      withdrawTab: 'withdrawals',
      paymentTab: 'overview',
      pages: {
        overview: OVERVIEW_SELECTORS,
        roster: ['#roster'],
        schools: ['#schools'],
        users: ['#users'],
        'data-tools': ['#data-tools', '#revoke-funds'],
        withdrawals: ['#withdrawals', '#adminDeposits'],
        'top-students': ['#top-students'],
        'developer-fees': ['#developer-fees'],
        'register-school': ['#register-school'],
        lock: ['#lock']
      }
    }
  };

  var NOTIFY_STATE_PREFIX = 'schoolarMobileNotify:v1:';
  var NOTIFICATION_CHANNEL_ID = 'schoolar_updates';
  var notificationPermissionState = 'unknown';
  var notificationPermissionPromise = null;
  var notificationChannelPromise = null;
  var notificationTapRegistered = false;
  var notificationIdSeq = 0;

  /* ------------------------------------------------------------------ */
  /* Cache helpers                                                       */
  /* ------------------------------------------------------------------ */

  function sessionFingerprint() {
    try {
      var token = localStorage.getItem('schoolarToken') || '';
      var rawUser = localStorage.getItem('schoolarUser');
      var user = rawUser ? JSON.parse(rawUser) : null;
      var who = user && user.id ? [user.id, user.role || '', user.school_code || ''].join(':') : 'anon';
      return who + ':' + (token ? token.slice(-12) : 'none');
    } catch (e) {
      return 'anon:none';
    }
  }

  function cacheKeyFor(apiUrl) {
    return CACHE_PREFIX + encodeURIComponent(sessionFingerprint()) + ':' + apiUrl;
  }

  function cacheEntries() {
    var list = [];
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var key = localStorage.key(i);
        if (!key || key.indexOf(CACHE_PREFIX) !== 0) continue;
        var entry = null;
        try { entry = JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { entry = null; }
        if (entry && typeof entry.body === 'string') {
          list.push({ key: key, ts: Number(entry.ts) || 0, size: entry.body.length + 200 });
        } else {
          try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { /* ignore */ }
    list.sort(function (a, b) { return a.ts - b.ts; });
    return list;
  }

  function pruneCache(extraOver, incomingCount) {
    var entries = cacheEntries();
    var total = entries.reduce(function (sum, item) { return sum + item.size; }, 0);
    var remaining = entries.length;
    var incoming = incomingCount || 0;
    for (var i = 0; i < entries.length; i += 1) {
      if (remaining + incoming <= MAX_CACHE_ENTRIES && total + (extraOver || 0) <= MAX_CACHE_CHARS) break;
      try { localStorage.removeItem(entries[i].key); } catch (e) { /* ignore */ }
      total -= entries[i].size;
      remaining -= 1;
    }
  }

  function cacheGet(apiUrl) {
    try {
      var raw = localStorage.getItem(cacheKeyFor(apiUrl));
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || typeof entry.body !== 'string') return null;
      return entry;
    } catch (e) {
      return null;
    }
  }

  function cacheSet(apiUrl, res, body) {
    if (typeof body !== 'string' || !body || body.length > MAX_ENTRY_CHARS) return;
    var contentType = '';
    try { contentType = res.headers.get('Content-Type') || ''; } catch (e) { contentType = ''; }
    if (!/json/i.test(contentType) && !/^[\s]*[\[{]/.test(body)) return;
    var entry = {
      ts: Date.now(),
      status: res.status || 200,
      contentType: contentType || 'application/json; charset=utf-8',
      body: body
    };
    var serialized = JSON.stringify(entry);
    var key = cacheKeyFor(apiUrl);
    try {
      var existing = localStorage.getItem(key);
      if (existing && existing.length > entry.body.length + 200) {
        /* overwrite anyway; existing is about to be replaced */
      }
      if (!existing) pruneCache(serialized.length, 1);
      localStorage.setItem(key, serialized);
    } catch (e) {
      pruneCache(serialized.length + 4000, 1);
      try { localStorage.setItem(key, serialized); } catch (e2) { /* storage full: keep app working */ }
    }
  }

  function clearCache() {
    var entries = cacheEntries();
    entries.forEach(function (item) {
      try { localStorage.removeItem(item.key); } catch (e) { /* ignore */ }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Offline status banner                                               */
  /* ------------------------------------------------------------------ */

  function injectBannerStyles() {
    if (document.getElementById('schoolar-mobile-banner-style')) return;
    var style = document.createElement('style');
    style.id = 'schoolar-mobile-banner-style';
    style.textContent =
      '#schoolar-mobile-banner{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:2147483647;display:none;align-items:center;justify-content:center;gap:8px;padding:11px 16px;border-radius:12px;background:#7c2d12;color:#fff;font:600 13px/1.35 "Segoe UI",system-ui,-apple-system,sans-serif;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.28);pointer-events:none;}' +
      '#schoolar-mobile-banner.is-visible{display:flex;}' +
      '#schoolar-mobile-banner.is-online{background:#0f6b4f;}' +
      '#schoolar-mobile-banner .schoolar-mobile-banner-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:#fbbf24;}' +
      '#schoolar-mobile-banner.is-online .schoolar-mobile-banner-dot{background:#86efac;}' +
      'body.schoolar-mobile-banner-on{padding-bottom:64px;}';
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureBanner() {
    if (bannerEl) return bannerEl;
    if (!document.body) return null;
    var existing = document.getElementById('schoolar-mobile-banner');
    if (existing) {
      bannerEl = existing;
      bannerTextEl = existing.querySelector('.schoolar-mobile-banner-text');
      return bannerEl;
    }
    bannerEl = document.createElement('div');
    bannerEl.id = 'schoolar-mobile-banner';
    bannerEl.setAttribute('role', 'status');
    bannerEl.setAttribute('aria-live', 'polite');
    var dot = document.createElement('span');
    dot.className = 'schoolar-mobile-banner-dot';
    dot.setAttribute('aria-hidden', 'true');
    bannerTextEl = document.createElement('span');
    bannerTextEl.className = 'schoolar-mobile-banner-text';
    bannerEl.appendChild(dot);
    bannerEl.appendChild(bannerTextEl);
    document.body.appendChild(bannerEl);
    return bannerEl;
  }

  function setBanner(message, online) {
    if (!document.body) return;
    injectBannerStyles();
    var el = ensureBanner();
    if (!el) return;
    bannerTextEl.textContent = message;
    el.classList.add('is-visible');
    el.classList.toggle('is-online', !!online);
    if (online) document.body.classList.remove('schoolar-mobile-banner-on');
    else document.body.classList.add('schoolar-mobile-banner-on');
    offlineVisible = !online;
  }

  function clearBannerTimer() {
    if (bannerHideTimer) { window.clearTimeout(bannerHideTimer); bannerHideTimer = null; }
  }

  function formatSyncTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  }

  function showOfflineBanner(cachedTs) {
    if (bannerHideTimer) { clearBannerTimer(); }
    if (cachedTs) setBanner('Offline - showing saved data synced at ' + formatSyncTime(cachedTs) + '.', false);
    else setBanner('Offline - saved data will appear after you reconnect and open this screen once.', false);
  }

  function showBackOnline() {
    if (!offlineVisible && !bannerEl) return;
    clearBannerTimer();
    setBanner('Back online - syncing latest data.', true);
    bannerHideTimer = window.setTimeout(function () {
      if (bannerEl) bannerEl.classList.remove('is-visible');
      if (document.body) document.body.classList.remove('schoolar-mobile-banner-on');
      offlineVisible = false;
      bannerHideTimer = null;
    }, 1800);
  }

  /* ------------------------------------------------------------------ */
  /* Native plugin helpers                                               */
  /* ------------------------------------------------------------------ */

  function callPluginWithArgs(pluginName, methodName, args) {
    var plugin = cap && cap.Plugins && cap.Plugins[pluginName];
    if (plugin && typeof plugin[methodName] === 'function') {
      try {
        return Promise.resolve(plugin[methodName].apply(plugin, args || []));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    if (cap && typeof cap.nativePromise === 'function') {
      var payload = !args || args.length === 0 ? {} : (args.length === 1 ? args[0] : args);
      return cap.nativePromise(pluginName, methodName, payload);
    }
    return Promise.reject(new Error('Native plugin unavailable: ' + pluginName + '.' + methodName));
  }

  function callPlugin(pluginName, methodName, options) {
    return callPluginWithArgs(pluginName, methodName, [options]);
  }

  /* ------------------------------------------------------------------ */
  /* Session + portal helpers                                            */
  /* ------------------------------------------------------------------ */

  function getStoredUser() {
    try {
      var raw = localStorage.getItem('schoolarUser');
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function hasSignedInSession() {
    try {
      return Boolean(localStorage.getItem('schoolarToken') && localStorage.getItem('schoolarUser'));
    } catch (e) {
      return false;
    }
  }

  function getCurrentRole() {
    var user = getStoredUser();
    return String((user && user.role) || '').toUpperCase();
  }

  function getCurrentPageName() {
    return String((document.body && document.body.getAttribute('data-page')) || '').toLowerCase();
  }

  function getCurrentPortalConfig() {
    return PORTAL_CONFIGS[getCurrentPageName()] || null;
  }

  function currentPortalFile() {
    var config = getCurrentPortalConfig();
    return config ? config.file : 'student.html';
  }

  function truncateText(value, max) {
    var text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    return text.slice(0, Math.max(1, max - 1)).trim() + '...';
  }

  function formatMoneyText(value, currency) {
    var number = Number(value);
    var prefix = String(currency || 'UGX').toUpperCase() + ' ';
    if (!isFinite(number)) return prefix + String(value === undefined || value === null ? '0' : value);
    try {
      return prefix + number.toLocaleString('en-US');
    } catch (e) {
      return prefix + String(number);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Local notifications (chat, quizzes, payments, withdrawals, users)   */
  /* ------------------------------------------------------------------ */

  function notifyStateKey(name) {
    return NOTIFY_STATE_PREFIX + encodeURIComponent(sessionFingerprint()) + ':' + name;
  }

  function loadNotifyState(name, fallback) {
    try {
      var raw = localStorage.getItem(notifyStateKey(name));
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function saveNotifyState(name, value) {
    try {
      localStorage.setItem(notifyStateKey(name), JSON.stringify(value));
    } catch (e) {
      /* Notifications still work; duplicate suppression is best effort. */
    }
  }

  function ensureNotificationChannel() {
    if (cap && typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'android') {
      return Promise.resolve();
    }
    if (!notificationChannelPromise) {
      notificationChannelPromise = callPlugin('LocalNotifications', 'createChannel', {
        id: NOTIFICATION_CHANNEL_ID,
        name: 'Schoolar Hub UG updates',
        description: 'Chat messages, quiz alerts, payments and approvals',
        importance: 4,
        visibility: 1,
        vibration: true
      }).catch(function () { /* channel setup is best effort */ });
    }
    return notificationChannelPromise;
  }

  function ensureNotificationPermission(request) {
    if (notificationPermissionState === 'granted') return Promise.resolve(true);
    if (notificationPermissionState === 'denied') return Promise.resolve(false);
    if (request) {
      if (!notificationPermissionPromise) {
        notificationPermissionPromise = callPlugin('LocalNotifications', 'checkPermissions').then(function (status) {
          if (status && status.display === 'granted') {
            notificationPermissionState = 'granted';
            return true;
          }
          return callPlugin('LocalNotifications', 'requestPermissions').then(function (result) {
            notificationPermissionState = result && result.display === 'granted' ? 'granted' : 'denied';
            return notificationPermissionState === 'granted';
          });
        }).catch(function () {
          notificationPermissionState = 'denied';
          return false;
        });
      }
      return notificationPermissionPromise;
    }
    return callPlugin('LocalNotifications', 'checkPermissions').then(function (status) {
      if (status && status.display === 'granted') {
        notificationPermissionState = 'granted';
        return true;
      }
      return false;
    }).catch(function () {
      return false;
    });
  }

  function nextNotificationId() {
    notificationIdSeq += 1;
    return (Math.floor(Date.now() / 1000) % 2000000) * 1000 + (notificationIdSeq % 1000);
  }

  function sendLocalNotification(title, body, extra) {
    return ensureNotificationPermission(true).then(function (granted) {
      if (!granted) return false;
      return ensureNotificationChannel().then(function () {
        return callPlugin('LocalNotifications', 'schedule', {
          notifications: [{
            id: nextNotificationId(),
            title: String(title || 'Schoolar Hub UG'),
            body: truncateText(body, 240),
            largeBody: String(body || ''),
            channelId: NOTIFICATION_CHANNEL_ID,
            smallIcon: 'ic_stat_schoolar',
            iconColor: '#0d7f8f',
            autoCancel: true,
            extra: extra || {}
          }]
        });
      }).then(function () {
        return true;
      });
    }).catch(function () {
      return false;
    });
  }

  function handleNotificationTap(action) {
    try {
      var notification = action && action.notification ? action.notification : action;
      var extra = notification && notification.extra;
      if (!extra) return;
      var page = String(extra.page || '');
      var hash = String(extra.hash || '');
      if (!page) return;
      var config = getCurrentPortalConfig();
      if (config && config.file === page) {
        var pageExists = hash && (config.pages[hash] ||
          (document.querySelector('#mainContent [data-portal-page="' + hash + '"]')));
        if (pageExists) navigateToPortalPage(hash, true);
        return;
      }
      window.location.href = page + (hash ? '#' + hash : '');
    } catch (e) { /* ignore */ }
  }

  function initNotificationSystem() {
    ensureNotificationChannel();
    if (!notificationTapRegistered) {
      notificationTapRegistered = true;
      callPluginWithArgs('LocalNotifications', 'addListener', [
        'localNotificationActionPerformed',
        handleNotificationTap
      ]).catch(function () { /* listener is optional */ });
    }
    if (getCurrentPortalConfig() && hasSignedInSession()) {
      ensureNotificationPermission(true);
    }
  }

  function notifyChatMessages(path, data) {
    if (!Array.isArray(data)) return;
    var partnerId = path.slice('/api/chat/messages/'.length);
    var stateName = 'chat:' + partnerId;
    function messageKey(m) {
      if (m && m.id !== undefined && m.id !== null && m.id !== '') return String(m.id);
      return [m && m.senderId, m && m.timestamp, m && m.message].join('|');
    }
    var saved = loadNotifyState(stateName, null);
    if (!saved || !Array.isArray(saved.ids)) {
      saveNotifyState(stateName, { ids: data.filter(Boolean).map(messageKey).slice(-200) });
      return;
    }
    var seen = Object.create(null);
    saved.ids.forEach(function (id) { seen[String(id)] = true; });
    var merged = saved.ids.slice();
    var freshIncoming = [];
    data.forEach(function (m) {
      if (!m || typeof m !== 'object') return;
      var key = messageKey(m);
      if (!seen[key]) {
        seen[key] = true;
        merged.push(key);
        if (m.isSender !== true) freshIncoming.push(m);
      }
    });
    if (merged.length > 200) merged = merged.slice(-200);
    saveNotifyState(stateName, { ids: merged });
    if (!freshIncoming.length) return;
    var latest = freshIncoming[freshIncoming.length - 1];
    var text = String(latest.message || 'You have a new message.');
    if (freshIncoming.length > 1) text += ' (+' + (freshIncoming.length - 1) + ' more)';
    var config = getCurrentPortalConfig();
    sendLocalNotification('New message on Schoolar Hub UG', text, {
      page: currentPortalFile(),
      hash: config && config.chatTab ? config.chatTab : '',
      kind: 'chat'
    });
  }

  function notifyQuizList(data) {
    if (!Array.isArray(data) || getCurrentRole() !== 'STUDENT') return;
    function quizKey(q) {
      if (q && q.id !== undefined && q.id !== null && q.id !== '') return String(q.id);
      return String((q && q.title) || '') + '|' + String((q && q.expires_at) || '');
    }
    var saved = loadNotifyState('quizzes', null);
    var currentIds = data.filter(Boolean).map(quizKey);
    if (!saved || !Array.isArray(saved.ids)) {
      saveNotifyState('quizzes', { ids: currentIds });
      return;
    }
    var seen = Object.create(null);
    saved.ids.forEach(function (id) { seen[String(id)] = true; });
    var added = [];
    var merged = saved.ids.slice();
    data.forEach(function (q) {
      if (!q) return;
      var key = quizKey(q);
      if (!seen[key]) {
        seen[key] = true;
        merged.push(key);
        added.push(q);
      }
    });
    if (merged.length > 150) merged = merged.slice(-150);
    saveNotifyState('quizzes', { ids: merged });
    added.forEach(function (q) {
      var body = [q.title || 'New quiz', q.subject_name || '', q.class_label || ''].filter(Boolean).join(' - ');
      sendLocalNotification('New quiz available', body, {
        page: currentPortalFile(),
        hash: 'quizzes',
        kind: 'quiz'
      });
    });
  }

  function notifyPaymentResult(data) {
    if (!data || typeof data !== 'object') return;
    var reference = String(data.referenceId || data.reference || '').trim();
    var status = String(data.status || '').toUpperCase();
    if (!reference || !status || status === 'PENDING') return;
    var stateName = 'payment-result:' + reference;
    if (loadNotifyState(stateName, null) === status) return;
    if (status === 'SUCCESSFUL' && data.credited !== true) return;
    saveNotifyState(stateName, status);
    var config = getCurrentPortalConfig();
    var extra = {
      page: currentPortalFile(),
      hash: config && config.paymentTab ? config.paymentTab : '',
      kind: 'payment'
    };
    if (status === 'SUCCESSFUL') {
      var amount = formatMoneyText(data.netAmount !== undefined && data.netAmount !== null ? data.netAmount : data.amount, data.currency || 'UGX');
      sendLocalNotification('Deposit confirmed', 'NardoPay credited ' + amount + ' to your wallet.', extra);
    } else if (status === 'FAILED' || status === 'EXPIRED' || status === 'CANCELLED' || status === 'CANCELED') {
      sendLocalNotification('Payment not completed', 'NardoPay payment ' + reference + ' was ' + status.toLowerCase() + '. Your wallet was not credited.', extra);
    }
  }

  function notifySubscriptionResult(data, context) {
    if (!data || data.active !== true) return;
    var reference = context && context.pendingSubscriptionRef ? context.pendingSubscriptionRef : '';
    if (!reference) {
      try {
        var raw = localStorage.getItem('schoolarPendingSubscription');
        var pending = raw ? JSON.parse(raw) : null;
        reference = pending && pending.referenceId ? String(pending.referenceId) : '';
      } catch (e) {
        reference = '';
      }
    }
    if (!reference) return;
    var stateName = 'subscription-result:' + reference;
    if (loadNotifyState(stateName, null) === 'active') return;
    saveNotifyState(stateName, 'active');
    var config = getCurrentPortalConfig();
    sendLocalNotification('Subscription active', 'NardoPay confirmed your term subscription. Your account and linked students are unlocked.', {
      page: currentPortalFile(),
      hash: config && config.paymentTab ? config.paymentTab : '',
      kind: 'subscription'
    });
  }

  function notifyWithdrawalList(data) {
    if (!Array.isArray(data)) return;
    var role = getCurrentRole();
    var saved = loadNotifyState('withdrawals', null);
    var next = {};
    data.forEach(function (item) {
      if (!item || item.id === undefined || item.id === null) return;
      next[String(item.id)] = {
        status: String(item.status || '').toUpperCase(),
        name: item.student_name || item.username || item.student || ''
      };
    });
    if (!saved || !saved.requests || typeof saved.requests !== 'object') {
      saveNotifyState('withdrawals', { requests: next });
      return;
    }
    var old = saved.requests;
    var merged = {};
    Object.keys(old).forEach(function (id) { merged[id] = old[id]; });
    Object.keys(next).forEach(function (id) { merged[id] = next[id]; });
    saveNotifyState('withdrawals', { requests: merged });
    var config = getCurrentPortalConfig();
    var tab = config && config.withdrawTab ? config.withdrawTab : 'overview';
    data.forEach(function (item) {
      if (!item || item.id === undefined || item.id === null) return;
      var id = String(item.id);
      var status = String(item.status || '').toUpperCase();
      var previous = old[id];
      if (!previous) {
        if (status === 'PENDING' && role !== 'STUDENT') {
          var who = item.student_name || item.username || 'A student';
          sendLocalNotification('New withdrawal request', who + ' requested ' + formatMoneyText(item.amount, 'UGX') + '.', {
            page: currentPortalFile(),
            hash: tab,
            kind: 'withdrawal'
          });
        }
      } else if (String(previous.status || '') !== status) {
        var whoUpdated = item.student_name || item.username || previous.name || 'Student';
        sendLocalNotification('Withdrawal request updated', 'Request #' + id + ' for ' + whoUpdated + ' is now ' + (status || 'UPDATED') + '.', {
          page: currentPortalFile(),
          hash: tab,
          kind: 'withdrawal'
        });
      }
    });
  }

  function notifyPendingUsers(data) {
    if (!Array.isArray(data)) return;
    var role = getCurrentRole();
    if (role !== 'SCHOOL_ADMIN' && role !== 'ADMIN') return;
    var pending = data.filter(function (user) { return user && user.approved === false; });
    var ids = pending.map(function (user) { return String(user.id); });
    var saved = loadNotifyState('pending-users', null);
    if (!saved || !Array.isArray(saved.ids)) {
      saveNotifyState('pending-users', { ids: ids });
      return;
    }
    var seen = Object.create(null);
    saved.ids.forEach(function (id) { seen[String(id)] = true; });
    var added = pending.filter(function (user) { return !seen[String(user.id)]; });
    saveNotifyState('pending-users', { ids: ids });
    added.forEach(function (user) {
      var label = String(user.role || 'account').replace(/_/g, ' ').toLowerCase();
      sendLocalNotification('Pending approval', (user.username || 'New user') + ' (' + label + ') is waiting for approval.', {
        page: currentPortalFile(),
        hash: role === 'SCHOOL_ADMIN' ? 'pending' : 'users',
        kind: 'approval'
      });
    });
  }

  function shouldInspectForNotifications(apiUrl, method) {
    var path = apiUrl.indexOf(API_ORIGIN) === 0 ? apiUrl.slice(API_ORIGIN.length) : apiUrl;
    var cleanPath = path.split('?')[0];
    if (method === 'GET') {
      if (cleanPath.indexOf('/api/chat/messages/') === 0) return true;
      if (cleanPath.indexOf('/api/quiz/quizzes') === 0) return true;
      if (cleanPath === '/api/payments/subscription/status') return true;
      if (cleanPath === '/api/payments/withdraw-requests') return true;
      if (/^\/api\/users\/[^/]+\/withdrawal-requests$/.test(cleanPath)) return true;
      if (cleanPath === '/api/users') return true;
    }
    if (method === 'POST' && cleanPath === '/api/payments/status') return true;
    return false;
  }

  function readPendingSubscriptionReference() {
    try {
      var raw = localStorage.getItem('schoolarPendingSubscription');
      var pending = raw ? JSON.parse(raw) : null;
      return pending && pending.referenceId ? String(pending.referenceId) : '';
    } catch (e) {
      return '';
    }
  }

  function processApiNotificationResponse(apiUrl, method, responseText, context) {
    if (typeof responseText !== 'string' || !responseText) return;
    var data;
    try { data = JSON.parse(responseText); } catch (e) { return; }
    var path = apiUrl.indexOf(API_ORIGIN) === 0 ? apiUrl.slice(API_ORIGIN.length) : apiUrl;
    var cleanPath = path.split('?')[0];
    if (method === 'GET' && cleanPath.indexOf('/api/chat/messages/') === 0) {
      notifyChatMessages(cleanPath, data);
    } else if (method === 'GET' && cleanPath.indexOf('/api/quiz/quizzes') === 0) {
      notifyQuizList(data);
    } else if (method === 'POST' && cleanPath === '/api/payments/status') {
      notifyPaymentResult(data);
    } else if (cleanPath === '/api/payments/subscription/status') {
      notifySubscriptionResult(data, context || {});
    } else if (method === 'GET' && (cleanPath === '/api/payments/withdraw-requests' || /^\/api\/users\/[^/]+\/withdrawal-requests$/.test(cleanPath))) {
      notifyWithdrawalList(data);
    } else if (method === 'GET' && cleanPath === '/api/users') {
      notifyPendingUsers(data);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Same-site links stay inside the app (including sign-in pages)       */
  /* ------------------------------------------------------------------ */

  function mapHostPathToLocal(hostname, pathname) {
    var host = String(hostname || '').toLowerCase();
    var path = String(pathname || '/');
    if (host === 'schoolarhubug.com' || host === 'www.schoolarhubug.com') {
      var clean = path.replace(/^\/+|\/+$/g, '').toLowerCase();
      if (!clean) return 'index.html';
      if (clean.indexOf('/') !== -1) return null;
      if (LOCAL_PAGE_SET[clean]) return clean;
      if (LOCAL_PAGE_SET[clean + '.html']) return clean + '.html';
      return null;
    }
    var defaultPage = null;
    if (host === 'schools.schoolarhubug.com') defaultPage = 'schools.html';
    else if (host === 'payments.schoolarhubug.com') defaultPage = 'payments.html';
    else if (host === 'partnership.schoolarhubug.com') defaultPage = 'partnership.html';
    if (!defaultPage) return null;
    var subPath = path.replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!subPath || subPath === 'index.html' || subPath === defaultPage) return defaultPage;
    return null;
  }

  function resolveSameSiteToLocal(raw) {
    if (!raw) return null;
    var url;
    try { url = new URL(String(raw), window.location.href); } catch (e) { return null; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    var page = mapHostPathToLocal(url.hostname, url.pathname);
    if (!page) return null;
    return page + (url.search || '') + (url.hash || '');
  }

  function rewriteSameSiteLinks(root) {
    var scope = root && root.querySelectorAll ? root : document;
    var links = scope.querySelectorAll('a[href]');
    Array.prototype.forEach.call(links, function (anchor) {
      var href = anchor.getAttribute('href');
      if (!href) return;
      var local = resolveSameSiteToLocal(href);
      if (!local) return;
      anchor.setAttribute('href', local);
      anchor.setAttribute('data-schoolar-local-link', '1');
      if (anchor.getAttribute('target') && anchor.getAttribute('target').toLowerCase() !== '_self') {
        anchor.setAttribute('target', '_self');
      }
    });
  }

  function closestAnchor(node) {
    while (node && node !== document) {
      if (node.nodeType === 1 && node.tagName && node.tagName.toLowerCase() === 'a' && node.hasAttribute('href')) return node;
      node = node.parentNode;
    }
    return null;
  }

  var linkInterceptionBound = false;

  function bindLinkInterception() {
    if (linkInterceptionBound) return;
    linkInterceptionBound = true;
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      var anchor = closestAnchor(event.target);
      if (!anchor) return;
      var local = resolveSameSiteToLocal(anchor.getAttribute('href'));
      if (!local) return;
      event.preventDefault();
      window.location.href = local;
    }, true);
    if (window.MutationObserver && document.body) {
      var scheduled = false;
      var observer = new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        window.setTimeout(function () {
          scheduled = false;
          rewriteSameSiteLinks(document);
        }, 0);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  /* ------------------------------------------------------------------ */
  /* NardoPay checkout: open external checkout in native browser bridge  */
  /* ------------------------------------------------------------------ */

  function openExternalUrl(url) {
    if (!url) return;
    var absolute = String(url);
    if (absolute.indexOf('//') === 0) absolute = 'https:' + absolute;
    if (!/^https?:\/\//i.test(absolute)) return;
    try {
      var task = callPlugin('Browser', 'open', {
        url: absolute,
        toolbarColor: '#0d7f8f',
        presentationStyle: 'fullscreen'
      });
      if (task && typeof task.catch === 'function') {
        task.catch(function () {
          try { window.location.href = absolute; } catch (e) { /* ignore */ }
        });
      }
    } catch (e) {
      try { window.location.href = absolute; } catch (e2) { /* ignore */ }
    }
  }

  function createCheckoutWindow(initialUrl, alreadyOpened) {
    var currentUrl = initialUrl || '';
    var openedUrl = alreadyOpened ? currentUrl : '';
    var tab = {
      closed: false,
      focus: function () {},
      blur: function () {},
      close: function () { tab.closed = true; },
      document: { title: '', body: { innerHTML: '' } }
    };
    function openWhenReady(value) {
      currentUrl = value === undefined || value === null ? '' : String(value);
      if (!currentUrl || currentUrl === 'about:blank') return;
      if (openedUrl === currentUrl) return;
      var local = resolveSameSiteToLocal(currentUrl);
      if (local) {
        openedUrl = currentUrl;
        window.location.href = local;
        return;
      }
      openedUrl = currentUrl;
      openExternalUrl(currentUrl);
    }
    var locationObj = {
      assign: openWhenReady,
      replace: openWhenReady,
      toString: function () { return currentUrl; }
    };
    try {
      Object.defineProperty(locationObj, 'href', {
        enumerable: true,
        get: function () { return currentUrl; },
        set: openWhenReady
      });
    } catch (e) {
      locationObj.href = currentUrl;
    }
    tab.location = locationObj;
    return tab;
  }

  function installNativeWindowOpen() {
    if (window.__schoolarWindowOpenInstalled) return;
    window.__schoolarWindowOpenInstalled = true;
    var originalOpen = window.open;
    window.open = function (url) {
      var raw = url === undefined || url === null ? '' : String(url);
      if (!raw || raw === 'about:blank') return createCheckoutWindow('', false);
      var local = resolveSameSiteToLocal(raw);
      if (local) {
        window.location.href = local;
        return createCheckoutWindow(local, true);
      }
      if (/^https?:\/\//i.test(raw) || raw.indexOf('//') === 0) {
        openExternalUrl(raw);
        return createCheckoutWindow(raw, true);
      }
      if (typeof originalOpen === 'function') {
        try { return originalOpen.apply(window, arguments); } catch (e) { return null; }
      }
      return null;
    };
  }

  /* ------------------------------------------------------------------ */
  /* Per-tab portal pages                                                */
  /* ------------------------------------------------------------------ */

  var portalPagingState = null;

  function injectPagingStyles() {
    if (document.getElementById('schoolar-mobile-paging-style')) return;
    var style = document.createElement('style');
    style.id = 'schoolar-mobile-paging-style';
    style.textContent =
      '.schoolar-page-hidden{display:none !important;}' +
      '.layout-main.schoolar-page-single,.layout-even.schoolar-page-single{grid-template-columns:minmax(0,1fr) !important;}' +
      '#mainContent[data-active-page]{min-height:60vh;}';
    (document.head || document.documentElement).appendChild(style);
  }

  function getHashPageId() {
    var raw = String(window.location.hash || '').replace(/^#/, '');
    try { return decodeURIComponent(raw); } catch (e) { return raw; }
  }

  function parsePortalPageHash(config) {
    var id = getHashPageId();
    return config && config.pages && Object.prototype.hasOwnProperty.call(config.pages, id) ? id : null;
  }

  function closestSideLink(node, root) {
    while (node && node !== root) {
      if (node.nodeType === 1 && node.classList && node.classList.contains('side-link')) return node;
      node = node.parentNode;
    }
    return null;
  }

  function showPortalPage(pageId, shouldScroll) {
    var state = portalPagingState;
    if (!state) return;
    if (!Object.prototype.hasOwnProperty.call(state.config.pages, pageId)) pageId = state.config.defaultTab;
    state.activePage = pageId;
    state.blocks.forEach(function (info) {
      var visible = info.page === pageId;
      info.el.classList.toggle('schoolar-page-hidden', !visible);
      info.el.classList.toggle('is-portal-page-active', visible);
      if ('hidden' in info.el) info.el.hidden = !visible;
      info.el.setAttribute('data-schoolar-page', info.page);
    });
    state.wrappers.forEach(function (wrapper) {
      var hasVisible = false;
      for (var i = 0; i < state.blocks.length; i += 1) {
        if (state.blocks[i].page === pageId && wrapper.contains(state.blocks[i].el)) {
          hasVisible = true;
          break;
        }
      }
      wrapper.classList.toggle('schoolar-page-hidden', !hasVisible);
    });
    state.wrappers.forEach(function (wrapper) {
      if (!wrapper.classList.contains('layout-main') && !wrapper.classList.contains('layout-even')) return;
      var visibleChildren = 0;
      for (var i = 0; i < wrapper.children.length; i += 1) {
        if (!wrapper.children[i].classList.contains('schoolar-page-hidden')) visibleChildren += 1;
      }
      wrapper.classList.toggle('schoolar-page-single', !wrapper.classList.contains('schoolar-page-hidden') && visibleChildren <= 1);
    });
    var links = state.sidebar.querySelectorAll('.side-link');
    Array.prototype.forEach.call(links, function (link) {
      var href = link.getAttribute('href') || '';
      var linkPage = href.charAt(0) === '#' ? href.slice(1) : '';
      var active = linkPage === pageId;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    state.main.setAttribute('data-active-page', pageId);
    if (document.body) document.body.setAttribute('data-active-page', pageId);
    if (shouldScroll) {
      try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
      var scroller = document.scrollingElement || document.documentElement;
      if (scroller && typeof scroller.scrollTop === 'number') scroller.scrollTop = 0;
    }
  }

  function navigateToPortalPage(pageId, shouldScroll) {
    var state = portalPagingState;
    if (!state || !Object.prototype.hasOwnProperty.call(state.config.pages, pageId)) return;
    showPortalPage(pageId, shouldScroll !== false);
    var targetHash = '#' + pageId;
    if (window.location.hash !== targetHash) {
      try {
        if (window.history && typeof window.history.pushState === 'function') {
          window.history.pushState({ schoolarPage: pageId }, '', targetHash);
        } else {
          window.location.hash = pageId;
        }
      } catch (e) {
        window.location.hash = pageId;
      }
    }
  }

  function initPortalPaging() {
    var config = getCurrentPortalConfig();
    if (!config || portalPagingState) return;
    var main = document.getElementById('mainContent');
    var sidebar = document.getElementById('portalSidebar');
    if (!main || !sidebar) return;
    injectPagingStyles();
    var blocks = [];
    var wrappers = [];
    /* The website pages mark each page with data-portal-page; use those
     * attributes as the source of truth so the app and website always show
     * the same page for each sidebar link. Older pages fall back to the
     * selector configuration below. */
    var dataPageNodes = main.querySelectorAll('[data-portal-page]');
    if (dataPageNodes.length) {
      var dataPages = {};
      Array.prototype.forEach.call(dataPageNodes, function (el) {
        var pageId = String(el.getAttribute('data-portal-page') || '').trim();
        if (!pageId) return;
        if (!dataPages[pageId]) dataPages[pageId] = [];
        dataPages[pageId].push(el);
      });
      if (Object.keys(dataPages).length) {
        config = Object.assign({}, config, { pages: dataPages });
      }
    }
    Object.keys(config.pages).forEach(function (pageId) {
      config.pages[pageId].forEach(function (item) {
        var nodes;
        if (typeof item === 'string') {
          try { nodes = document.querySelectorAll(item); } catch (e) { nodes = []; }
        } else {
          nodes = [item];
        }
        Array.prototype.forEach.call(nodes, function (el) {
          if (!el || !main.contains(el)) return;
          for (var i = 0; i < blocks.length; i += 1) {
            if (blocks[i].el === el) return;
          }
          blocks.push({ el: el, page: pageId });
          var node = el.parentNode;
          while (node && node !== main) {
            if (node.nodeType === 1 && wrappers.indexOf(node) === -1) wrappers.push(node);
            node = node.parentNode;
          }
        });
      });
    });
    if (!blocks.length) return;
    portalPagingState = {
      config: config,
      main: main,
      sidebar: sidebar,
      blocks: blocks,
      wrappers: wrappers,
      activePage: null
    };
    sidebar.addEventListener('click', function (event) {
      var link = closestSideLink(event.target, sidebar);
      if (!link) return;
      var href = link.getAttribute('href') || '';
      if (href.charAt(0) !== '#') return;
      var pageId = href.slice(1);
      if (!Object.prototype.hasOwnProperty.call(config.pages, pageId)) return;
      event.preventDefault();
      navigateToPortalPage(pageId, true);
    });
    function syncFromLocation() {
      var pageId = parsePortalPageHash(config);
      if (pageId && portalPagingState && portalPagingState.activePage !== pageId) {
        showPortalPage(pageId, true);
      }
    }
    window.addEventListener('popstate', syncFromLocation);
    window.addEventListener('hashchange', syncFromLocation);
    var initialPage = parsePortalPageHash(config) || config.defaultTab;
    showPortalPage(initialPage, false);
  }

  var browserReturnBound = false;

  /* When the native checkout browser closes, nudge the page's pending
   * payment poll immediately instead of waiting for the next timer tick. */
  function bindBrowserReturn() {
    if (browserReturnBound) return;
    browserReturnBound = true;
    callPluginWithArgs('Browser', 'addListener', [
      'browserFinished',
      function () {
        window.setTimeout(function () {
          try { window.dispatchEvent(new Event('focus')); } catch (e) { /* ignore */ }
          try { document.dispatchEvent(new Event('visibilitychange')); } catch (e2) { /* ignore */ }
        }, 250);
      }
    ]).catch(function () { /* listener is optional */ });
  }

  /* ------------------------------------------------------------------ */
  /* Distinct native app GUI (keeps the original Schoolar Hub UG logo)  */
  /* ------------------------------------------------------------------ */

  function injectNativeStyles() {
    try {
      document.documentElement.classList.add('schoolar-native-app');
      if (document.body) document.body.classList.add('schoolar-native-app');
    } catch (e) { /* ignore */ }
    if (document.getElementById('schoolar-native-theme-style')) return;
    var style = document.createElement('style');
    style.id = 'schoolar-native-theme-style';
    style.textContent =
      'html.schoolar-native-app{' +
        '--color-bg-primary:#f2f7ff;--color-bg-secondary:#e8f1fb;--color-surface-muted:#eef4fb;' +
        '--color-surface-warm:#ffffff;--color-surface-tint:#e3eefc;--color-fg-primary:#0f172a;' +
        '--color-fg-secondary:#334155;--color-fg-muted:#64748b;--color-border-muted:#cbd9ec;' +
        '--color-border-strong:#94a9c9;--color-border-subtle:#dbe7f5;' +
        '--color-accent-primary:#0f766e;--color-accent-hover:#115e59;--color-accent-soft:#ccfbf1;' +
        '--color-accent-border:#99f6e4;--color-accent-ring:rgba(15,118,110,.22);' +
        '--color-forest:#1d4ed8;--color-forest-hover:#1e40af;--color-forest-soft:#dbeafe;' +
        '--color-forest-border:#bfdbfe;--color-gold:#b45309;--color-gold-soft:#fef3c7;' +
        '--color-gold-border:#fde68a;--color-info:#0369a1;--color-info-soft:#e0f2fe;' +
        '--color-info-border:#bae6fd;--radius-sm:8px;--radius-md:12px;--radius-lg:16px;' +
        '--radius-xl:20px;--font-display:"Segoe UI",system-ui,-apple-system,sans-serif;' +
        '--font-sans:"Segoe UI",system-ui,-apple-system,sans-serif;' +
      '}' +
      'body.schoolar-native-app{background:linear-gradient(180deg,#eaf4ff 0%,#f8fbff 45%,#e9fbf5 100%) fixed !important;}' +
      '.schoolar-native-app .portal-sidebar{background:linear-gradient(180deg,#0b2545 0%,#123c69 58%,#0f5c63 100%) !important;border-right:0 !important;}' +
      '.schoolar-native-app .portal-sidebar .brand-name,.schoolar-native-app .portal-sidebar .brand-sub,' +
      '.schoolar-native-app .portal-sidebar .side-profile-copy strong,.schoolar-native-app .portal-sidebar .side-profile-copy span,' +
      '.schoolar-native-app .portal-sidebar .side-nav-label{color:#eaf6ff !important;}' +
      '.schoolar-native-app .portal-sidebar .brand-mark-logo{background:#fff;border-radius:14px;padding:3px;box-shadow:0 6px 18px rgba(0,0,0,.28);}' +
      '.schoolar-native-app .portal-sidebar .side-link{border-radius:999px !important;color:#dbeafe !important;}' +
      '.schoolar-native-app .portal-sidebar .side-link.active{background:linear-gradient(135deg,#14b8a6,#3b82f6) !important;color:#fff !important;box-shadow:0 8px 18px -8px rgba(20,184,166,.85);}' +
      '.schoolar-native-app .portal-topbar{background:rgba(255,255,255,.88) !important;backdrop-filter:blur(12px);border-bottom:1px solid #dbe7f5 !important;}' +
      '.schoolar-native-app .dash-hero{background:linear-gradient(135deg,#0f766e 0%,#1d4ed8 58%,#312e81 100%) !important;border-radius:22px !important;}' +
      '.schoolar-native-app .card,.schoolar-native-app .widget-card{background:#fff !important;border:1px solid #dbe7f5 !important;border-radius:20px !important;box-shadow:0 14px 34px -22px rgba(15,76,129,.5) !important;}' +
      '.schoolar-native-app .btn{border-radius:999px !important;font-weight:700;}' +
      '.schoolar-native-app .btn.forest{background:linear-gradient(135deg,#0f766e,#1d4ed8) !important;border-color:transparent !important;color:#fff !important;}' +
      '.schoolar-native-app .btn.outline{border-color:#93c5fd !important;color:#1e3a8a !important;}' +
      '.schoolar-native-app .stat{background:#fff !important;border:1px solid #dbe7f5 !important;border-radius:18px !important;}' +
      '.schoolar-native-app .stat .stat-value{color:#0f172a !important;}' +
      '.schoolar-native-app .table th{background:#f1f7ff !important;color:#1e3a8a !important;}' +
      '.schoolar-native-app .chip{border-radius:999px !important;}' +
      /* In-app onboarding screen */
      '.schoolar-onboarding{position:fixed;inset:0;z-index:10050;display:flex;align-items:center;justify-content:center;padding:20px;overflow:auto;background:linear-gradient(160deg,#0b2545 0%,#0f5c63 55%,#1d4ed8 100%);font-family:"Segoe UI",system-ui,-apple-system,sans-serif;}' +
      '.schoolar-onboarding-card{width:min(460px,100%);background:rgba(255,255,255,.97);border-radius:26px;padding:26px 22px 22px;box-shadow:0 30px 70px -25px rgba(0,0,0,.6);color:#0f172a;text-align:center;}' +
      '.schoolar-onboarding-logo{width:76px;height:76px;object-fit:contain;border-radius:20px;background:#fff;padding:8px;box-shadow:0 10px 24px -12px rgba(15,76,129,.55);}' +
      '.schoolar-onboarding-kicker{display:block;margin-top:10px;font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:800;color:#0f766e;}' +
      '.schoolar-onboarding-card h1{font-size:1.35rem;line-height:1.25;margin:8px 0 6px;color:#0f172a;font-family:inherit;}' +
      '.schoolar-onboarding-card p{margin:0 0 14px;color:#475569;font-size:.9rem;line-height:1.45;}' +
      '.schoolar-intent-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 16px;text-align:left;}' +
      '.schoolar-intent-option{position:relative;display:flex;align-items:center;gap:8px;padding:11px 10px;border:1.5px solid #dbe7f5;border-radius:14px;background:#f8fbff;cursor:pointer;font-size:.86rem;font-weight:600;color:#1e293b;}' +
      '.schoolar-intent-option input{accent-color:#0f766e;margin:0;}' +
      '.schoolar-intent-option:has(input:checked){border-color:#0f766e;background:#e6fffb;box-shadow:0 6px 16px -10px rgba(15,118,110,.7);}' +
      '.schoolar-onboarding-btn{width:100%;border:0;border-radius:999px;padding:14px 18px;font-size:1rem;font-weight:800;color:#fff;background:linear-gradient(135deg,#0f766e,#1d4ed8);cursor:pointer;box-shadow:0 12px 24px -10px rgba(29,78,216,.65);}' +
      '.schoolar-onboarding-btn:active{transform:scale(.985);}' +
      '.schoolar-onboarding-note{font-size:.76rem;color:#64748b;margin:10px 0 0 !important;}' +
      /* In-app downloads */
      '.schoolar-downloads-fab{position:fixed;right:16px;bottom:18px;z-index:9000;display:flex;align-items:center;gap:7px;border:0;border-radius:999px;padding:11px 15px;font:700 13px "Segoe UI",system-ui,sans-serif;color:#fff;background:linear-gradient(135deg,#0f766e,#1d4ed8);box-shadow:0 14px 30px -10px rgba(15,76,129,.75);cursor:pointer;}' +
      '.schoolar-downloads-count{min-width:22px;height:22px;border-radius:999px;background:#fff;color:#0f766e;display:inline-flex;align-items:center;justify-content:center;padding:0 5px;font-size:12px;font-weight:800;}' +
      '.schoolar-downloads-panel{position:fixed;left:0;right:0;bottom:0;z-index:9500;max-height:70vh;display:flex;flex-direction:column;background:#fff;color:#0f172a;border-radius:22px 22px 0 0;box-shadow:0 -18px 50px -18px rgba(15,23,42,.5);font-family:"Segoe UI",system-ui,sans-serif;}' +
      '.schoolar-downloads-panel[hidden]{display:none !important;}' +
      '.schoolar-downloads-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 18px 10px;border-bottom:1px solid #e2e8f0;}' +
      '.schoolar-downloads-head strong{font-size:1rem;}' +
      '.schoolar-downloads-head span{display:block;font-size:11px;color:#64748b;font-weight:500;}' +
      '.schoolar-downloads-close{border:0;background:#eef4fb;color:#0f172a;border-radius:999px;padding:7px 12px;font-weight:700;cursor:pointer;}' +
      '.schoolar-downloads-list{overflow:auto;padding:10px 14px;display:flex;flex-direction:column;gap:8px;}' +
      '.schoolar-download-item{display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid #dbe7f5;border-radius:14px;background:#f8fbff;}' +
      '.schoolar-download-item-main{flex:1;min-width:0;}' +
      '.schoolar-download-item-name{font-size:.87rem;font-weight:700;color:#0f172a;word-break:break-word;}' +
      '.schoolar-download-item-meta{font-size:.74rem;color:#64748b;margin-top:2px;}' +
      '.schoolar-download-item button{border:0;border-radius:999px;padding:7px 11px;font-size:.78rem;font-weight:700;cursor:pointer;}' +
      '.schoolar-download-open{background:#0f766e;color:#fff;}' +
      '.schoolar-download-remove{background:#fee2e2;color:#b91c1c;}' +
      '.schoolar-downloads-empty{padding:26px 10px;text-align:center;color:#64748b;font-size:.85rem;line-height:1.5;}' +
      '.schoolar-downloads-note{font-size:11px;color:#64748b;padding:8px 18px 14px;margin:0;}' +
      '.schoolar-download-viewer{position:fixed;inset:0;z-index:9700;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;padding:12px;font-family:"Segoe UI",system-ui,sans-serif;}' +
      '.schoolar-download-viewer-card{width:min(860px,100%);height:min(86vh,860px);background:#fff;border-radius:18px;overflow:hidden;display:flex;flex-direction:column;}' +
      '.schoolar-download-viewer-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 14px;border-bottom:1px solid #e2e8f0;color:#0f172a;}' +
      '.schoolar-download-viewer-head strong{display:block;font-size:.86rem;word-break:break-word;}' +
      '.schoolar-download-viewer-head span{font-size:.72rem;color:#64748b;}' +
      '.schoolar-download-viewer-head button{border:0;border-radius:999px;padding:7px 12px;background:#eef4fb;font-weight:700;cursor:pointer;}' +
      '.schoolar-download-viewer-body{flex:1;min-height:0;background:#f1f5f9;display:flex;align-items:center;justify-content:center;overflow:auto;}' +
      '.schoolar-download-viewer-body iframe{width:100%;height:100%;border:0;background:#fff;}' +
      '.schoolar-download-viewer-body img{max-width:100%;max-height:100%;object-fit:contain;}' +
      '.schoolar-download-viewer-body pre{margin:0;padding:14px;width:100%;height:100%;overflow:auto;white-space:pre-wrap;word-break:break-word;font:12px/1.5 Consolas,monospace;color:#0f172a;text-align:left;}';
    (document.head || document.documentElement).appendChild(style);
  }

  /* ------------------------------------------------------------------ */
  /* Start screen: ask what the user wants to use the app for           */
  /* ------------------------------------------------------------------ */

  var NATIVE_INTENT_KEY = 'schoolarNativeIntent:v1';
  var INTENT_TARGETS = {
    student: 'login.html?intent=student',
    parent: 'login.html?intent=parent',
    teacher: 'login.html?intent=teacher',
    admin: 'login.html?intent=admin',
    browse: 'schools.html'
  };

  function getNativeIntent() {
    try { return localStorage.getItem(NATIVE_INTENT_KEY) || ''; } catch (e) { return ''; }
  }

  function initNativeOnboarding(force) {
    try {
      if (!force && getNativeIntent()) return;
      if (!force && hasSignedInSession()) return;
      if (document.getElementById('schoolar-onboarding')) return;
      var options = [
        { value: 'student', label: 'Student', icon: '🎓' },
        { value: 'parent', label: 'Parent', icon: '👨‍👩‍👧' },
        { value: 'teacher', label: 'Teacher', icon: '📚' },
        { value: 'admin', label: 'School / Finance admin', icon: '🏫' },
        { value: 'browse', label: 'Browse schools', icon: '🔎' },
        { value: 'student', label: 'Explore the app', icon: '✨' }
      ];
      var seen = {};
      var unique = [];
      options.forEach(function (opt) {
        if (seen[opt.value + opt.label]) return;
        seen[opt.value + opt.label] = true;
        unique.push(opt);
      });
      var html = '<div class="schoolar-onboarding-card" role="document">' +
        '<img class="schoolar-onboarding-logo" src="logo.png" alt="Schoolar Hub UG logo">' +
        '<span class="schoolar-onboarding-kicker">Schoolar Hub UG app</span>' +
        '<h1 id="schoolarOnboardingTitle">What do you want to use the app for?</h1>' +
        '<p>Pick your main goal and tap Next. We will take you to the right place; you can change this later.</p>' +
        '<div class="schoolar-intent-grid" role="radiogroup" aria-labelledby="schoolarOnboardingTitle">';
      unique.forEach(function (opt, index) {
        html += '<label class="schoolar-intent-option">' +
          '<input type="radio" name="schoolarIntent" value="' + opt.value + '"' + (index === 0 ? ' checked' : '') + '>' +
          '<span aria-hidden="true">' + opt.icon + '</span><span>' + opt.label + '</span></label>';
      });
      html += '</div>' +
        '<button type="button" class="schoolar-onboarding-btn" id="schoolarOnboardingNext">Next</button>' +
        '<p class="schoolar-onboarding-note">Your choice is saved only on this device.</p>' +
      '</div>';
      var overlay = document.createElement('div');
      overlay.id = 'schoolar-onboarding';
      overlay.className = 'schoolar-onboarding';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-labelledby', 'schoolarOnboardingTitle');
      overlay.innerHTML = html;
      document.body.appendChild(overlay);
      var next = overlay.querySelector('#schoolarOnboardingNext');
      if (next) {
        next.addEventListener('click', function () {
          var picked = overlay.querySelector('input[name="schoolarIntent"]:checked');
          var intent = picked ? picked.value : 'student';
          try { localStorage.setItem(NATIVE_INTENT_KEY, intent); } catch (e) { /* ignore */ }
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          var target = INTENT_TARGETS[intent] || 'login.html';
          try { window.location.href = target; } catch (e) { /* ignore */ }
        });
      }
      return overlay;
    } catch (e) { return null; }
  }

  /* ------------------------------------------------------------------ */
  /* In-app downloads (persisted inside the app, not in a browser)      */
  /* ------------------------------------------------------------------ */

  var DOWNLOAD_DB_NAME = 'schoolar_mobile_downloads';
  var DOWNLOAD_STORE_NAME = 'files';
  var DOWNLOAD_FALLBACK_KEY = 'schoolarMobileDownloadsFallback:v1';
  var downloadItemsCache = [];
  var downloadsViewerUrl = null;

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function sanitizeDownloadName(name) {
    var clean = String(name || 'download').replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return clean.slice(0, 180) || 'download';
  }

  function openDownloadDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
      var request;
      try { request = window.indexedDB.open(DOWNLOAD_DB_NAME, 1); }
      catch (e) { reject(e); return; }
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(DOWNLOAD_STORE_NAME)) {
          db.createObjectStore(DOWNLOAD_STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('Could not open downloads store.')); };
    });
  }

  function idbGetAll(db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(DOWNLOAD_STORE_NAME, 'readonly');
      var req = tx.objectStore(DOWNLOAD_STORE_NAME).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error || new Error('Could not read downloads.')); };
    });
  }

  function idbPut(db, item) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(DOWNLOAD_STORE_NAME, 'readwrite');
      tx.objectStore(DOWNLOAD_STORE_NAME).put(item);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error || new Error('Could not save download.')); };
      tx.onabort = function () { reject(tx.error || new Error('Could not save download.')); };
    });
  }

  function idbDelete(db, id) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(DOWNLOAD_STORE_NAME, 'readwrite');
      tx.objectStore(DOWNLOAD_STORE_NAME).delete(id);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error || new Error('Could not remove download.')); };
    });
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read file.')); };
      reader.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(dataUrl) {
    var text = String(dataUrl || '');
    var comma = text.indexOf(',');
    var header = comma >= 0 ? text.slice(0, comma) : '';
    var body = comma >= 0 ? text.slice(comma + 1) : '';
    var match = /data:([^;]+)/.exec(header);
    var mime = match ? match[1] : 'application/octet-stream';
    var binary = atob(body);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function readFallbackDownloads() {
    try {
      var raw = localStorage.getItem(DOWNLOAD_FALLBACK_KEY);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function writeFallbackDownloads(list) {
    try { localStorage.setItem(DOWNLOAD_FALLBACK_KEY, JSON.stringify(list || [])); } catch (e) { /* ignore */ }
  }

  function formatDownloadSize(bytes) {
    var n = Number(bytes || 0);
    if (!isFinite(n) || n <= 0) return '0 KB';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatDownloadDate(value) {
    try {
      var d = value ? new Date(value) : new Date();
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  async function loadDownloadItems() {
    var items = [];
    try {
      var db = await openDownloadDb();
      items = await idbGetAll(db);
      try { db.close(); } catch (e) { /* ignore */ }
    } catch (e) {
      var fallback = readFallbackDownloads();
      items = fallback.map(function (raw) {
        var blob = null;
        try { blob = dataUrlToBlob(raw.dataUrl); } catch (err) { blob = null; }
        return { id: raw.id, name: raw.name, mime: raw.mime, size: raw.size, createdAt: raw.createdAt, blob: blob };
      });
    }
    items = (items || []).filter(function (item) { return item && item.name; });
    items.sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
    downloadItemsCache = items;
    return items;
  }

  function renderDownloadPanel() {
    var countEl = document.getElementById('schoolar-downloads-count');
    if (countEl) countEl.textContent = String(downloadItemsCache.length);
    var listEl = document.getElementById('schoolar-downloads-list');
    if (!listEl) return;
    if (!downloadItemsCache.length) {
      listEl.innerHTML = '<div class="schoolar-downloads-empty">No downloaded files yet.<br>Download a receipt or report and it will stay here inside the app.</div>';
      return;
    }
    listEl.innerHTML = downloadItemsCache.map(function (item) {
      return '<div class="schoolar-download-item">' +
        '<div class="schoolar-download-item-main">' +
          '<div class="schoolar-download-item-name">' + escapeHtml(item.name) + '</div>' +
          '<div class="schoolar-download-item-meta">' + escapeHtml(formatDownloadSize(item.size)) + ' • ' + escapeHtml(formatDownloadDate(item.createdAt)) + '</div>' +
        '</div>' +
        '<button type="button" class="schoolar-download-open" data-download-action="open" data-download-id="' + escapeHtml(item.id) + '">Open</button>' +
        '<button type="button" class="schoolar-download-remove" data-download-action="remove" data-download-id="' + escapeHtml(item.id) + '">Remove</button>' +
      '</div>';
    }).join('');
  }

  async function refreshDownloadList() {
    await loadDownloadItems();
    renderDownloadPanel();
    return getDownloads();
  }

  function getDownloads() {
    return downloadItemsCache.map(function (item) {
      return { id: item.id, name: item.name, mime: item.mime, size: item.size, createdAt: item.createdAt };
    });
  }

  async function saveDownload(blob, filename) {
    var safeName = sanitizeDownloadName(filename);
    var fileBlob = blob;
    if (!(fileBlob instanceof Blob)) fileBlob = new Blob([fileBlob], { type: 'application/octet-stream' });
    var item = {
      id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9),
      name: safeName,
      mime: fileBlob.type || 'application/octet-stream',
      size: fileBlob.size || 0,
      createdAt: new Date().toISOString(),
      blob: fileBlob
    };
    var storedInIdb = false;
    try {
      var db = await openDownloadDb();
      await idbPut(db, item);
      try { db.close(); } catch (e) { /* ignore */ }
      storedInIdb = true;
    } catch (e) {
      var dataUrl = await blobToDataUrl(fileBlob);
      var fallback = readFallbackDownloads();
      fallback.unshift({
        id: item.id, name: item.name, mime: item.mime, size: item.size,
        createdAt: item.createdAt, dataUrl: dataUrl
      });
      writeFallbackDownloads(fallback.slice(0, 20));
    }
    await refreshDownloadList();
    try {
      window.dispatchEvent(new CustomEvent('schoolar-download-saved', {
        detail: { id: item.id, name: item.name, size: item.size, storage: storedInIdb ? 'indexeddb' : 'localstorage' }
      }));
    } catch (e) { /* ignore */ }
    return { saved: true, id: item.id, name: item.name, size: item.size, storage: storedInIdb ? 'indexeddb' : 'localstorage' };
  }

  async function removeDownload(id) {
    var target = String(id || '');
    if (!target) return false;
    try {
      var db = await openDownloadDb();
      await idbDelete(db, target);
      try { db.close(); } catch (e) { /* ignore */ }
    } catch (e) { /* fall through to fallback cleanup */ }
    var fallback = readFallbackDownloads().filter(function (item) { return String(item.id) !== target; });
    writeFallbackDownloads(fallback);
    await refreshDownloadList();
    return true;
  }

  function closeDownloadViewer() {
    var existing = document.getElementById('schoolar-download-viewer');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    if (downloadsViewerUrl) {
      try { URL.revokeObjectURL(downloadsViewerUrl); } catch (e) { /* ignore */ }
      downloadsViewerUrl = null;
    }
  }

  function openDownloadItem(id) {
    var item = downloadItemsCache.find(function (entry) { return String(entry.id) === String(id); });
    if (!item || !item.blob) return false;
    closeDownloadViewer();
    var url = URL.createObjectURL(item.blob);
    downloadsViewerUrl = url;
    var mime = String(item.mime || '');
    var isImage = /^image\//.test(mime);
    var isPdf = /pdf/i.test(mime) || /\.pdf$/i.test(item.name || '');
    var isText = /^(text\/|application\/json|application\/csv)/.test(mime) || /\.(txt|csv|json|md)$/i.test(item.name || '');
    var bodyHtml;
    if (isImage) bodyHtml = '<img src="' + url + '" alt="' + escapeHtml(item.name) + '">';
    else if (isPdf) bodyHtml = '<iframe src="' + url + '" title="' + escapeHtml(item.name) + '"></iframe>';
    else if (isText) bodyHtml = '<pre id="schoolar-download-text">Loading...</pre>';
    else bodyHtml = '<iframe src="' + url + '" title="' + escapeHtml(item.name) + '"></iframe>';
    var overlay = document.createElement('div');
    overlay.id = 'schoolar-download-viewer';
    overlay.className = 'schoolar-download-viewer';
    overlay.innerHTML = '<div class="schoolar-download-viewer-card">' +
      '<div class="schoolar-download-viewer-head">' +
        '<div><strong>' + escapeHtml(item.name) + '</strong><span>' + escapeHtml(formatDownloadSize(item.size)) + '</span></div>' +
        '<button type="button" id="schoolar-download-viewer-close">Close</button>' +
      '</div>' +
      '<div class="schoolar-download-viewer-body">' + bodyHtml + '</div>' +
    '</div>';
    document.body.appendChild(overlay);
    var closeBtn = overlay.querySelector('#schoolar-download-viewer-close');
    if (closeBtn) closeBtn.addEventListener('click', closeDownloadViewer);
    overlay.addEventListener('click', function (event) { if (event.target === overlay) closeDownloadViewer(); });
    if (isText) {
      var pre = overlay.querySelector('#schoolar-download-text');
      if (typeof item.blob.text === 'function') {
        item.blob.text().then(function (text) { if (pre) pre.textContent = text; }).catch(function () { if (pre) pre.textContent = 'Could not preview this file.'; });
      } else if (typeof FileReader !== 'undefined') {
        var reader = new FileReader();
        reader.onload = function () { if (pre) pre.textContent = String(reader.result || ''); };
        reader.onerror = function () { if (pre) pre.textContent = 'Could not preview this file.'; };
        reader.readAsText(item.blob);
      }
    }
    return true;
  }

  function initDownloadsPanel() {
    if (document.getElementById('schoolar-downloads-fab')) return;
    try {
      var fab = document.createElement('button');
      fab.type = 'button';
      fab.id = 'schoolar-downloads-fab';
      fab.className = 'schoolar-downloads-fab';
      fab.setAttribute('aria-label', 'Open in-app downloads');
      fab.innerHTML = '<span aria-hidden="true">⬇</span><span>Downloads</span><span class="schoolar-downloads-count" id="schoolar-downloads-count">0</span>';
      var panel = document.createElement('div');
      panel.id = 'schoolar-downloads-panel';
      panel.className = 'schoolar-downloads-panel';
      panel.hidden = true;
      panel.innerHTML = '<div class="schoolar-downloads-head"><div><strong>In-app downloads</strong><span>Files saved inside this app on your device</span></div><button type="button" class="schoolar-downloads-close" id="schoolar-downloads-close">Close</button></div>' +
        '<div class="schoolar-downloads-list" id="schoolar-downloads-list"></div>' +
        '<p class="schoolar-downloads-note">Receipts, statements and exports you download stay here inside Schoolar Hub UG and are available offline.</p>';
      document.body.appendChild(fab);
      document.body.appendChild(panel);
      fab.addEventListener('click', function () {
        panel.hidden = !panel.hidden;
        if (!panel.hidden) refreshDownloadList();
      });
      var closeBtn = panel.querySelector('#schoolar-downloads-close');
      if (closeBtn) closeBtn.addEventListener('click', function () { panel.hidden = true; });
      var listEl = panel.querySelector('#schoolar-downloads-list');
      if (listEl) {
        listEl.addEventListener('click', function (event) {
          var btn = event.target && event.target.closest ? event.target.closest('[data-download-action]') : null;
          if (!btn) return;
          var id = btn.getAttribute('data-download-id');
          var action = btn.getAttribute('data-download-action');
          if (action === 'open') openDownloadItem(id);
          else if (action === 'remove') {
            removeDownload(id).then(function () {
              var viewer = document.getElementById('schoolar-download-viewer');
              if (viewer) closeDownloadViewer();
            }).catch(function () { /* ignore */ });
          }
        });
      }
      refreshDownloadList().catch(function () { /* ignore */ });
    } catch (e) { /* downloads panel is best-effort UI */ }
  }

  var globalDownloadInterceptBound = false;
  function bindGlobalDownloadInterception() {
    if (globalDownloadInterceptBound) return;
    globalDownloadInterceptBound = true;
    document.addEventListener('click', function (event) {
      var anchor = event.target && event.target.closest ? event.target.closest('a[download]') : null;
      if (!anchor) return;
      var href = anchor.getAttribute('href') || '';
      if (!/^(blob:|data:|https?:)/i.test(href)) return;
      var filename = anchor.getAttribute('download') || 'download';
      event.preventDefault();
      fetch(href).then(function (res) { return res.blob(); }).then(function (blob) {
        return saveDownload(blob, filename);
      }).catch(function () { /* ignore */ });
    }, true);
  }

  function initAppFeatures() {
    injectNativeStyles();
    rewriteSameSiteLinks(document);
    bindLinkInterception();
    installNativeWindowOpen();
    bindBrowserReturn();
    initNotificationSystem();
    initPortalPaging();
    initDownloadsPanel();
    bindGlobalDownloadInterception();
    initNativeOnboarding(false);
  }

  /* ------------------------------------------------------------------ */
  /* Fetch wrapper                                                       */
  /* ------------------------------------------------------------------ */

  function resolveApiUrl(raw) {
    if (!raw) return null;
    var url;
    try { url = new URL(String(raw), window.location.href); } catch (e) { return null; }
    var isLocalApi = url.origin === window.location.origin && /^\/api(?:\/|$)/.test(url.pathname);
    var isProdApi = /^https?:$/.test(url.protocol) && /^([a-z0-9-]+\.)?schoolarhubug\.com$/i.test(url.hostname) && /^\/api(?:\/|$)/.test(url.pathname);
    if (!isLocalApi && !isProdApi) return null;
    return API_ORIGIN + url.pathname + url.search;
  }

  function offlineErrorResponse(status, message) {
    return new Response(JSON.stringify({ error: message }), {
      status: status || 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Schoolar-Offline': '1' }
    });
  }

  function cachedResponse(entry) {
    return new Response(entry.body, {
      status: entry.status || 200,
      headers: {
        'Content-Type': entry.contentType || 'application/json; charset=utf-8',
        'X-Schoolar-Offline-Cache': '1',
        'X-Schoolar-Cache-Time': String(entry.ts || '')
      }
    });
  }

  function isGet(init, input) {
    var method = (init && init.method) || (input && input.method) || 'GET';
    return String(method).toUpperCase() === 'GET';
  }

  /* ------------------------------------------------------------------ */
  /* Raw binary uploads (payment receipts)                               */
  /*                                                                     */
  /* CapacitorHttp's fetch shim in Capacitor 6 does not preserve raw     */
  /* ArrayBuffer/Blob bodies (it JSON-serialises them), which would      */
  /* corrupt receipt images before they reach the server. Both the       */
  /* Android and iOS CapacitorHttp plugins support raw bytes when passed */
  /* as base64 with dataType "file", so binary uploads go through that   */
  /* bridge directly and are wrapped back into a normal Response.        */
  /* ------------------------------------------------------------------ */

  function isBinaryBody(body) {
    if (!body) return false;
    if (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) return true;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
    return false;
  }

  function readBlobBuffer(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read file.')); };
      reader.readAsArrayBuffer(blob);
    });
  }

  async function bodyToBytes(body) {
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return new Uint8Array(await readBlobBuffer(body));
    }
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    throw new TypeError('Unsupported binary request body.');
  }

  function bytesToBase64(bytes) {
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function headersToObject(init) {
    var out = {};
    if (!init || !init.headers) return out;
    try {
      new Headers(init.headers).forEach(function (value, key) { out[key] = value; });
    } catch (e) {
      if (typeof init.headers === 'object') {
        Object.keys(init.headers).forEach(function (key) { out[key] = String(init.headers[key]); });
      }
    }
    return out;
  }

  function callNativeHttp(payload) {
    if (cap && typeof cap.nativePromise === 'function') {
      return cap.nativePromise('CapacitorHttp', 'request', payload);
    }
    if (cap && cap.Plugins && cap.Plugins.CapacitorHttp && typeof cap.Plugins.CapacitorHttp.request === 'function') {
      return cap.Plugins.CapacitorHttp.request(payload);
    }
    return Promise.reject(new Error('Native HTTP bridge is unavailable.'));
  }

  function nativeHttpResponse(result) {
    if (!result) throw new Error('Empty native HTTP response.');
    var status = Number(result.status);
    if (!isFinite(status) || status < 100 || status > 599) throw new Error('Native HTTP request failed.');
    var raw = result.data;
    var text;
    if (typeof raw === 'string') text = raw;
    else if (raw === null || raw === undefined) text = '';
    else if (typeof raw === 'object') {
      try { text = JSON.stringify(raw); } catch (e) { text = String(raw); }
    } else text = String(raw);
    var headers = new Headers();
    var incoming = result.headers || {};
    Object.keys(incoming).forEach(function (key) {
      try { headers.set(key, String(incoming[key])); } catch (e) { /* skip invalid header */ }
    });
    if (!headers.has('Content-Type') && /^\s*[\[{]/.test(text)) {
      headers.set('Content-Type', 'application/json; charset=utf-8');
    }
    var noBody = status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
    var res = new Response(noBody ? null : text, { status: status, headers: headers });
    if (result.url) {
      try { Object.defineProperty(res, 'url', { value: String(result.url) }); } catch (e) { /* ignore */ }
    }
    return res;
  }

  async function binaryNativeFetch(apiUrl, init) {
    var method = String((init && init.method) || 'POST').toUpperCase();
    var bytes = await bodyToBytes(init && init.body);
    var payload = {
      url: apiUrl,
      method: method,
      data: bytesToBase64(bytes),
      dataType: 'file',
      headers: headersToObject(init),
      responseType: 'text'
    };
    var result = await callNativeHttp(payload);
    return nativeHttpResponse(result);
  }

  async function mobileFetch(input, init) {
    var rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : String(input || ''));
    var apiUrl = resolveApiUrl(rawUrl);

    if (!apiUrl) return nativeFetch(input, init);

    var get = isGet(init, input);
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var useBinaryNative = !get && isBinaryBody(init && init.body);
    var inspectNotifications = shouldInspectForNotifications(apiUrl, method);
    var notificationContext = {
      pendingSubscriptionRef: readPendingSubscriptionReference()
    };

    try {
      var res = useBinaryNative ? await binaryNativeFetch(apiUrl, init) : await nativeFetch(apiUrl, init);
      if (res && res.ok && (get || inspectNotifications)) {
        try {
          var bodyPromise = typeof res.clone === 'function'
            ? res.clone().text()
            : null;
          if (bodyPromise) {
            bodyPromise.then(function (body) {
              if (get) cacheSet(apiUrl, res, body);
              if (inspectNotifications) processApiNotificationResponse(apiUrl, method, body, notificationContext);
            }).catch(function () { /* cache and notifications are best-effort */ });
          }
        } catch (e) { /* cache and notifications are best-effort */ }
      }
      if (offlineVisible && res) showBackOnline();
      return res;
    } catch (err) {
      if (get) {
        var cached = cacheGet(apiUrl);
        if (cached) {
          showOfflineBanner(cached.ts);
          return cachedResponse(cached);
        }
        showOfflineBanner(0);
        return offlineErrorResponse(503, 'You are offline and this screen has not been saved on this device yet. Reconnect to the internet and open it once to save it.');
      }
      showOfflineBanner(0);
      return offlineErrorResponse(503, 'You are offline. This change was not saved. Reconnect to the internet and try again.');
    }
  }

  window.fetch = mobileFetch;

  window.addEventListener('offline', function () {
    showOfflineBanner(0);
  });
  window.addEventListener('online', function () {
    if (offlineVisible) showBackOnline();
  });

  window.SchoolarMobile = {
    apiOrigin: API_ORIGIN,
    isNative: true,
    clearCache: clearCache,
    saveDownload: saveDownload,
    getDownloads: getDownloads,
    refreshDownloads: refreshDownloadList,
    removeDownload: removeDownload,
    openDownload: openDownloadItem,
    openDownloadsPanel: function () {
      var panel = document.getElementById('schoolar-downloads-panel');
      if (!panel) { initDownloadsPanel(); panel = document.getElementById('schoolar-downloads-panel'); }
      if (panel) {
        panel.hidden = false;
        refreshDownloadList().catch(function () { /* ignore */ });
      }
    },
    getIntent: getNativeIntent,
    showOnboarding: function () { return initNativeOnboarding(true); }
  };

  function bootMobileFeatures() {
    try { initAppFeatures(); } catch (e) { /* never break the bundled app */ }
    if (navigator.onLine === false) showOfflineBanner(0);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootMobileFeatures, { once: true });
  } else {
    bootMobileFeatures();
  }
})();
