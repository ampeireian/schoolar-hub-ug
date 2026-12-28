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
        wallet: ['#wallet'],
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
        deposit: ['#deposit'],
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
        withdrawals: ['#withdrawals'],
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
        if (hash && config.pages[hash]) navigateToPortalPage(hash, true);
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
    Object.keys(config.pages).forEach(function (pageId) {
      config.pages[pageId].forEach(function (selector) {
        var nodes;
        try { nodes = document.querySelectorAll(selector); } catch (e) { nodes = []; }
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

  function initAppFeatures() {
    rewriteSameSiteLinks(document);
    bindLinkInterception();
    installNativeWindowOpen();
    bindBrowserReturn();
    initNotificationSystem();
    initPortalPaging();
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
    clearCache: clearCache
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
