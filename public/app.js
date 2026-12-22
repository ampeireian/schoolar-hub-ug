/* Schoolar Hub UG — single-file vanilla JS SPA (ES5 style IIFE, no build step). */
(function () {
  'use strict';

  var ROLE_LABELS = { STUDENT: 'Student', PARENT: 'Parent', TEACHER: 'Teacher', SCHOOL_ADMIN: 'School admin', FINANCE_ADMIN: 'Finance admin', ADMIN: 'Super admin' };
  var ROLE_HOME = { STUDENT: 'student.html', PARENT: 'parent.html', TEACHER: 'teacher.html', SCHOOL_ADMIN: 'school-admin.html', FINANCE_ADMIN: 'finance.html', ADMIN: 'admin.html' };
  var ROLE_TONE = { STUDENT: '', PARENT: 'green', TEACHER: 'blue', SCHOOL_ADMIN: 'gold', FINANCE_ADMIN: 'blue', ADMIN: 'gold' };
  var THEMES = ['blue', 'black', 'white'];
  var THEME_LABELS = { blue: 'Day', black: 'Ink', white: 'Paper' };
  /* Module-level modal / quiz timer state */
  var modalTimer = null;
  var modalReturnFocus = null;
  var quizState = null;
  var quizAdvanceLock = false;

  /* ------------------------------------------------------------------ */
  /* Tiny DOM + formatting helpers                                      */
  /* ------------------------------------------------------------------ */

  function $(selector, root) { return (root || document).querySelector(selector); }
  function $$(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }

  function setText(target, text) {
    var el = typeof target === 'string' ? $(target) : target;
    if (!el) return;
    el.textContent = (text === null || text === undefined) ? '' : String(text);
  }

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function money(value) {
    var n = Number(value || 0);
    if (!isFinite(n)) n = 0;
    var formatted;
    try { formatted = n.toLocaleString('en-US', { maximumFractionDigits: 2 }); }
    catch (e) { formatted = String(Math.round(n * 100) / 100); }
    return 'UGX ' + formatted;
  }

  function shortDate(value) {
    if (!value) return '—';
    var date = value instanceof Date ? value : new Date(value);
    if (isNaN(date.getTime())) return '—';
    try {
      return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (e) {
      var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return date.getDate() + ' ' + months[date.getMonth()] + ' ' + date.getFullYear();
    }
  }

  function shortDateTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '—';
    var hh = String(date.getHours()).padStart(2, '0');
    var mm = String(date.getMinutes()).padStart(2, '0');
    return shortDate(date) + ', ' + hh + ':' + mm;
  }

  function titleCase(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/_/g, ' ').toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
  }

  function roleLabel(role) { return ROLE_LABELS[String(role || '').toUpperCase()] || titleCase(role); }

  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  }

  function normalizePhone(input) {
    var digits = String(input === null || input === undefined ? '' : input).trim().replace(/[\s\-()]/g, '');
    if (!digits) return '';
    if (digits.charAt(0) === '+') digits = digits.slice(1);
    if (/^0\d{9}$/.test(digits)) digits = '256' + digits.slice(1);
    else if (/^\d{9}$/.test(digits)) digits = '256' + digits;
    return /^256\d{9}$/.test(digits) ? digits : '';
  }

  function val(id) {
    var el = typeof id === 'string' ? document.getElementById(id) : id;
    return el ? String(el.value || '').trim() : '';
  }

  function show(el) { if (el && el.hidden !== undefined) el.hidden = false; else if (el) el.style.display = ''; }
  function hide(el) { if (el && el.hidden !== undefined) el.hidden = true; else if (el) el.style.display = 'none'; }

  function setBusy(btn, busy, busyText, idleText) {
    if (!btn) return;
    if (busy) {
      btn.setAttribute('data-idle-text', btn.textContent);
      btn.disabled = true;
      btn.textContent = busyText || 'Please wait…';
    } else {
      btn.disabled = false;
      btn.textContent = idleText || btn.getAttribute('data-idle-text') || 'Continue';
    }
  }

  function errorMessage(err) {
    if (!err) return 'Something went wrong. Please try again.';
    if (err.message) return err.message;
    return String(err);
  }

  function options(list, selected, includeBlank, blankLabel) {
    var html = includeBlank ? '<option value="">' + esc(blankLabel || 'Select…') + '</option>' : '';
    (list || []).forEach(function (item) {
      var value = item.value !== undefined ? item.value : item;
      var label = item.label !== undefined ? item.label : item;
      html += '<option value="' + esc(value) + '"' + (String(value) === String(selected === undefined || selected === null ? '' : selected) ? ' selected' : '') + '>' + esc(label) + '</option>';
    });
    return html;
  }

  /* ------------------------------------------------------------------ */
  /* Toast + inline alerts                                              */
  /* ------------------------------------------------------------------ */

  function toast(message, type) {
    var region = $('#toastRegion');
    if (!region) {
      region = document.createElement('div');
      region.id = 'toastRegion';
      region.className = 'toast-region';
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'false');
      document.body.appendChild(region);
    }
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.innerHTML = '<span class="toast-dot" aria-hidden="true"></span><span class="toast-msg"></span><button type="button" class="toast-close" aria-label="Dismiss notification">×</button>';
    $('.toast-msg', el).textContent = message;
    var remove = function () { if (el.parentNode) el.parentNode.removeChild(el); };
    $('.toast-close', el).addEventListener('click', remove);
    region.appendChild(el);
    window.setTimeout(remove, 5200);
  }

  function setAlert(target, message, type) {
    var el = typeof target === 'string' ? $(target) : target;
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'alert';
      return;
    }
    var safeType = type === 'error' ? 'error' : type === 'success' ? 'success' : type === 'warning' ? 'warning' : 'info';
    el.className = 'alert ' + (safeType === 'info' ? 'info' : safeType);
    el.textContent = message;
    el.hidden = false;
  }

  /* ------------------------------------------------------------------ */
  /* Session + role helpers                                             */
  /* ------------------------------------------------------------------ */

  function getUser() {
    try {
      var raw = localStorage.getItem('schoolarUser');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function getToken() {
    try { return localStorage.getItem('schoolarToken') || ''; } catch (e) { return ''; }
  }

  function saveSession(token, user) {
    try {
      localStorage.setItem('schoolarToken', token);
      localStorage.setItem('schoolarUser', JSON.stringify(user));
    } catch (e) { /* storage might be unavailable */ }
  }

  function clearSession() {
    try {
      localStorage.removeItem('schoolarToken');
      localStorage.removeItem('schoolarUser');
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ */
  /* NardoPay pending deposit checkout + return polling                 */
  /* ------------------------------------------------------------------ */

  var PENDING_DEPOSIT_KEY = 'schoolarPendingDeposit';

  function loadPendingDeposit() {
    try {
      var raw = localStorage.getItem(PENDING_DEPOSIT_KEY);
      var data = raw ? JSON.parse(raw) : null;
      if (!data || !data.referenceId) return null;
      if (data.createdAt && Date.now() - Number(data.createdAt) > 24 * 60 * 60 * 1000) {
        localStorage.removeItem(PENDING_DEPOSIT_KEY);
        return null;
      }
      return data;
    } catch (e) { return null; }
  }

  function savePendingDeposit(data) {
    try { localStorage.setItem(PENDING_DEPOSIT_KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
  }

  function clearPendingDeposit() {
    try { localStorage.removeItem(PENDING_DEPOSIT_KEY); } catch (e) { /* ignore */ }
  }

  function cleanPaymentReturnQuery() {
    try {
      if (window.location.search && window.location.search.indexOf('payment=return') !== -1 && window.history && window.history.replaceState) {
        var cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch (e) { /* ignore */ }
  }

  function startNardoPayCheckout(data, userId) {
    var referenceId = (data && (data.referenceId || data.reference)) || '';
    var checkoutUrl = (data && data.checkoutUrl) || '';
    if (!referenceId || !checkoutUrl) return false;
    savePendingDeposit({
      referenceId: referenceId,
      userId: String(userId),
      amount: Number(data.amount || 0),
      createdAt: Date.now()
    });
    window.location.assign(checkoutUrl);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Parent term subscription checkout + return polling                 */
  /* ------------------------------------------------------------------ */

  var PENDING_SUBSCRIPTION_KEY = 'schoolarPendingSubscription';

  function loadPendingSubscription() {
    try {
      var raw = localStorage.getItem(PENDING_SUBSCRIPTION_KEY);
      var data = raw ? JSON.parse(raw) : null;
      if (!data || !data.referenceId) return null;
      if (data.createdAt && Date.now() - Number(data.createdAt) > 24 * 60 * 60 * 1000) {
        localStorage.removeItem(PENDING_SUBSCRIPTION_KEY);
        return null;
      }
      return data;
    } catch (e) { return null; }
  }

  function savePendingSubscription(data) {
    try { localStorage.setItem(PENDING_SUBSCRIPTION_KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
  }

  function clearPendingSubscription() {
    try { localStorage.removeItem(PENDING_SUBSCRIPTION_KEY); } catch (e) { /* ignore */ }
  }

  function startSubscriptionCheckout(data) {
    var referenceId = (data && (data.referenceId || data.reference)) || '';
    var checkoutUrl = (data && data.checkoutUrl) || '';
    if (!referenceId || !checkoutUrl) return false;
    savePendingSubscription({
      referenceId: referenceId,
      amount: Number(data.amount || 0),
      term: data.term || '',
      createdAt: Date.now()
    });
    window.location.assign(checkoutUrl);
    return true;
  }

  function checkPendingSubscription(onActive) {
    var pending = loadPendingSubscription();
    if (!pending) return;
    var tries = 0;
    var settled = false;
    function finish(active, message, type) {
      if (settled) return;
      settled = true;
      if (active) clearPendingSubscription();
      toast(message, type);
      if (typeof onActive === 'function') onActive(active);
    }
    function tick() {
      if (settled) return;
      tries += 1;
      api('/api/payments/subscription/status').then(function (res) {
        if (res && res.active === true) {
          finish(true, 'Subscription confirmed by NardoPay. Your account and linked students are unlocked.', 'success');
          return;
        }
        if (tries < 12) window.setTimeout(tick, 3000);
        else finish(false, 'Still waiting for NardoPay to confirm the subscription. Refresh in a moment.', 'info');
      }).catch(function () {
        if (tries < 12) window.setTimeout(tick, 3000);
      });
    }
    cleanPaymentReturnQuery();
    toast('Checking your NardoPay subscription payment...', 'info');
    tick();
  }

  function checkPendingDeposit(userIds, onUpdate) {
    var pending = loadPendingDeposit();
    if (!pending) return;
    var allowed = (userIds || []).map(function (id) { return String(id); });
    if (allowed.length && allowed.indexOf(String(pending.userId)) === -1) return;

    var tries = 0;
    var settled = false;
    function finish(message, type) {
      if (settled) return;
      settled = true;
      clearPendingDeposit();
      toast(message, type);
      if (typeof onUpdate === 'function') onUpdate();
    }
    function tick() {
      if (settled) return;
      tries += 1;
      api('/api/payments/status', { method: 'POST', body: { referenceId: pending.referenceId } }).then(function (res) {
        var status = String((res && res.status) || '').toUpperCase();
        if (status === 'SUCCESSFUL') {
          finish('Deposit confirmed by NardoPay. ' + money(res.netAmount) + ' credited.', 'success');
          return;
        }
        if (status === 'FAILED' || status === 'EXPIRED') {
          finish('NardoPay payment was not completed (' + status + ').', 'error');
          return;
        }
        if (tries < 10) window.setTimeout(tick, 3000);
      }).catch(function (err) {
        var code = Number(err && err.status);
        if (code === 400) {
          finish(errorMessage(err), 'error');
          return;
        }
        if (code === 401 || code === 403 || code === 404) return;
        if (tries < 10) window.setTimeout(tick, 3000);
      });
    }
    cleanPaymentReturnQuery();
    toast('Checking your NardoPay payment status...', 'info');
    tick();
  }

  function requireUser(roles) {
    var user = getUser();
    if (!user || !getToken()) {
      window.location.replace('index.html');
      return null;
    }
    if (roles && roles.length && roles.indexOf(String(user.role || '').toUpperCase()) === -1) {
      window.location.replace(ROLE_HOME[String(user.role || '').toUpperCase()] || 'index.html');
      return null;
    }
    return user;
  }

  function hydrateChrome(user) {
    $$('.js-user-name').forEach(function (el) { setText(el, user.username || 'Account'); });
    $$('.js-user-role').forEach(function (el) { setText(el, roleLabel(user.role)); });
    $$('.js-user-avatar').forEach(function (el) {
      el.className = 'avatar js-user-avatar ' + (ROLE_TONE[user.role] || '');
      setText(el, initials(user.username));
    });
    $$('.js-school-name').forEach(function (el) { setText(el, user.school_name || '—'); });
    $$('.js-school-code').forEach(function (el) { setText(el, user.school_code || '—'); });
  }

  function bindLogout() {
    $$('.js-logout').forEach(function (btn) {
      btn.addEventListener('click', function (event) {
        event.preventDefault();
        btn.disabled = true;
        api('/api/auth/logout', { method: 'POST' }).catch(function () { return null; }).then(function () {
          clearSession();
          window.location.replace('index.html');
        });
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Phone verification (SMS OTP) for every signed-in portal             */
  /* ------------------------------------------------------------------ */

  function updatePhoneVerifyButton(user) {
    var btn = $('#phoneVerifyTopBtn');
    if (!btn) return;
    var verified = Boolean(user && user.phone_verified === true);
    btn.textContent = verified ? 'Phone verified' : 'Verify phone';
    btn.classList.toggle('verified', verified);
    btn.setAttribute('aria-label', verified ? 'Phone number verified' : 'Verify your phone number');
  }

  function bindPhoneVerification(user) {
    var topRight = $('.portal-topbar-right');
    if (!topRight) return;
    var btn = $('#phoneVerifyTopBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'phoneVerifyTopBtn';
      btn.className = 'btn outline sm phone-verify-top';
      topRight.insertBefore(btn, topRight.firstChild);
      btn.addEventListener('click', function () { openPhoneVerifyModal(); });
    }
    updatePhoneVerifyButton(user);
  }

  function openPhoneVerifyModal() {
    var current = getUser() || {};
    var verified = current.phone_verified === true;
    var bodyHtml =
      (verified
        ? '<div class="alert success" role="status">Your phone number is verified. You can verify a new number below if it changes.</div>'
        : '<div class="alert info" role="status">Verify the phone number on your account to receive password reset codes by SMS.</div>') +
      '<div id="phoneVerifyAlert" class="alert info" role="alert" hidden></div>' +
      '<form id="phoneVerifyForm" class="stack-sm" novalidate>' +
        '<div class="field">' +
          '<label for="phoneVerifyNumber">Phone number</label>' +
          '<input id="phoneVerifyNumber" class="input" type="tel" inputmode="tel" autocomplete="tel" placeholder="e.g. 0700123456 or +256700123456" value="' + esc(current.phone_number || '') + '" data-autofocus>' +
          '<span class="help">We will text a 6-digit code to this number. Standard SMS rates may apply.</span>' +
        '</div>' +
        '<div class="row">' +
          '<button type="submit" class="btn" id="phoneVerifySend">Send code</button>' +
        '</div>' +
      '</form>' +
      '<div id="phoneVerifyStep2" class="stack-sm" hidden>' +
        '<hr class="divider">' +
        '<div class="field">' +
          '<label for="phoneVerifyCode">6-digit SMS code</label>' +
          '<input id="phoneVerifyCode" class="input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="Enter the code from the SMS">' +
        '</div>' +
        '<div class="row">' +
          '<button type="button" class="btn forest" id="phoneVerifyConfirm">Verify phone</button>' +
          '<button type="button" class="btn ghost" id="phoneVerifyResend">Resend code</button>' +
        '</div>' +
      '</div>';

    openModal({
      title: 'Phone verification',
      subtitle: 'SMS one-time code',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
      size: ''
    });

    var pendingPhone = '';

    function sendCode() {
      var raw = val('phoneVerifyNumber');
      var normalized = normalizePhone(raw);
      setAlert('#phoneVerifyAlert', '');
      if (!normalized) {
        setAlert('#phoneVerifyAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error');
        $('#phoneVerifyNumber').focus();
        return;
      }
      pendingPhone = normalized;
      var sendBtn = $('#phoneVerifySend');
      var resendBtn = $('#phoneVerifyResend');
      if (sendBtn) sendBtn.disabled = true;
      if (resendBtn) resendBtn.disabled = true;
      api('/api/auth/phone/send-code', { method: 'POST', body: { phoneNumber: normalized } })
        .then(function (data) {
          if (sendBtn) sendBtn.disabled = false;
          if (resendBtn) resendBtn.disabled = false;
          show($('#phoneVerifyStep2'));
          if (data.code) {
            setAlert('#phoneVerifyAlert', 'Development mode: your code is ' + data.code + ' (valid for 10 minutes). It has been filled in below.', 'success');
            $('#phoneVerifyCode').value = data.code;
            $('#phoneVerifyConfirm').focus();
          } else {
            setAlert('#phoneVerifyAlert', data.message || 'Verification code sent by SMS. Enter it below.', 'success');
            $('#phoneVerifyCode').focus();
          }
        })
        .catch(function (err) {
          if (sendBtn) sendBtn.disabled = false;
          if (resendBtn) resendBtn.disabled = false;
          setAlert('#phoneVerifyAlert', errorMessage(err), 'error');
        });
    }

    $('#phoneVerifyForm').addEventListener('submit', function (event) {
      event.preventDefault();
      sendCode();
    });
    $('#phoneVerifyResend').addEventListener('click', function () { sendCode(); });
    $('#phoneVerifyConfirm').addEventListener('click', function () {
      var code = val('phoneVerifyCode');
      setAlert('#phoneVerifyAlert', '');
      if (!/^\d{6}$/.test(code)) {
        setAlert('#phoneVerifyAlert', 'Enter the 6-digit code from the SMS.', 'error');
        $('#phoneVerifyCode').focus();
        return;
      }
      var btn = $('#phoneVerifyConfirm');
      setBusy(btn, true, 'Verifying…');
      api('/api/auth/phone/verify', { method: 'POST', body: { code: code } })
        .then(function (data) {
          setBusy(btn, false, null, 'Verify phone');
          var updated = data.user || {};
          var nextUser = Object.assign({}, getUser() || {}, {
            phone_number: updated.phone_number || pendingPhone,
            phone_verified: true
          });
          saveSession(getToken(), nextUser);
          updatePhoneVerifyButton(nextUser);
          hide($('#phoneVerifyStep2'));
          setAlert('#phoneVerifyAlert', data.message || 'Phone number verified successfully.', 'success');
          toast('Phone number verified.', 'success');
        })
        .catch(function (err) {
          setBusy(btn, false, null, 'Verify phone');
          setAlert('#phoneVerifyAlert', errorMessage(err), 'error');
        });
    });
  }

  function portalSetup(roles) {
    var user = requireUser(roles);
    if (!user) return null;
    hydrateChrome(user);
    bindLogout();
    bindPhoneVerification(user);
    bindThemeButtons();
    bindPortalNav();
    checkWebappLock();
    return user;
  }

  /* Responsive sidebar navigation for portal shells. */
  function bindPortalNav() {
    var sidebar = $('#portalSidebar');
    var toggle = $('#sidebarToggle');
    var backdrop = $('#sidebarBackdrop');
    var closeBtn = $('#sidebarCloseBtn');
    if (!sidebar || !toggle) return;
    function setOpen(open) {
      sidebar.classList.toggle('open', open);
      document.body.classList.toggle('nav-open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (backdrop) backdrop.hidden = !open;
    }
    if (toggle.getAttribute('data-nav-bound') === '1') return;
    toggle.setAttribute('data-nav-bound', '1');
    toggle.addEventListener('click', function () { setOpen(!sidebar.classList.contains('open')); });
    if (backdrop) backdrop.addEventListener('click', function () { setOpen(false); });
    if (closeBtn) closeBtn.addEventListener('click', function () { setOpen(false); });
    $$('.side-link', sidebar).forEach(function (link) {
      link.addEventListener('click', function () {
        $$('.side-link', sidebar).forEach(function (l) { l.classList.remove('active'); });
        link.classList.add('active');
        setOpen(false);
      });
    });
    document.addEventListener('keydown', function (event) {
      if ((event.key === 'Escape' || event.key === 'Esc') && sidebar.classList.contains('open')) setOpen(false);
    });
    if (window.matchMedia) {
      var mq = window.matchMedia('(min-width: 1024px)');
      var onChange = function (e) { if (e.matches) setOpen(false); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
  }

  /* Donut chart for dashboard overview cards (real wallet / roster data). */
  function renderDonutCard(parts, centerValue, centerLabel) {
    var ring = $('#dashDonutRing');
    var legend = $('#dashDonutLegend');
    var valueEl = $('#dashDonutValue');
    var labelEl = $('#dashDonutLabel');
    if (valueEl) valueEl.textContent = centerValue === null || centerValue === undefined ? '0' : String(centerValue);
    if (labelEl) labelEl.textContent = centerLabel || '';
    var safe = (parts || []).map(function (p) {
      return { label: String(p.label || ''), value: Math.max(0, Number(p.value) || 0), display: p.display, color: p.color || 'var(--chart-purple)' };
    }).filter(function (p) { return p.value > 0; });
    var total = safe.reduce(function (sum, p) { return sum + p.value; }, 0);
    if (!ring) return;
    if (!total) {
      ring.style.background = 'conic-gradient(var(--color-border-subtle) 0deg 360deg)';
      ring.setAttribute('aria-label', 'No chart data yet');
      if (legend) legend.innerHTML = '<div class="legend-empty">No data to chart yet.</div>';
      return;
    }
    var acc = 0;
    var stops = safe.map(function (p) {
      var start = (acc / total) * 360;
      acc += p.value;
      var end = (acc / total) * 360;
      return p.color + ' ' + start.toFixed(1) + 'deg ' + end.toFixed(1) + 'deg';
    });
    ring.style.background = 'conic-gradient(' + stops.join(', ') + ')';
    ring.setAttribute('aria-label', safe.map(function (p) { return p.label + ': ' + (p.display || p.value); }).join(', '));
    if (legend) {
      legend.innerHTML = safe.map(function (p) {
        var share = Math.round((p.value / total) * 100);
        return '<div class="legend-item">' +
          '<span class="legend-dot" style="background:' + p.color + '" aria-hidden="true"></span>' +
          '<span class="legend-label">' + esc(p.label) + '</span>' +
          '<span class="legend-value">' + esc(p.display || String(p.value)) + ' · ' + share + '%</span>' +
        '</div>';
      }).join('');
    }
  }

  /* Compact current-month calendar highlighting real event dates. */
  function renderDashboardCalendar(dates, metaText) {
    var wrap = $('#dashCalendar');
    if (metaText) setText('#dashCalendarMeta', metaText);
    if (!wrap) return;
    var now = new Date();
    var year = now.getFullYear();
    var month = now.getMonth();
    var monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    var first = new Date(year, month, 1);
    var daysInMonth = new Date(year, month + 1, 0).getDate();
    var startOffset = (first.getDay() + 6) % 7;
    var marks = {};
    (dates || []).forEach(function (value) {
      if (!value) return;
      var dt = new Date(value);
      if (isNaN(dt.getTime())) return;
      if (dt.getFullYear() === year && dt.getMonth() === month) {
        marks[year + '-' + (month + 1) + '-' + dt.getDate()] = true;
      }
    });
    var todayKey = year + '-' + (month + 1) + '-' + now.getDate();
    var cells = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (d) {
      return '<span class="cal-dow" aria-hidden="true">' + d + '</span>';
    }).join('');
    for (var i = 0; i < startOffset; i += 1) cells += '<span class="cal-day empty" aria-hidden="true"></span>';
    for (var day = 1; day <= daysInMonth; day += 1) {
      var key = year + '-' + (month + 1) + '-' + day;
      var cls = 'cal-day' + (key === todayKey ? ' today' : '') + (marks[key] ? ' marked' : '');
      cells += '<span class="' + cls + '">' + day + '</span>';
    }
    wrap.innerHTML =
      '<div class="cal-head"><strong>' + monthNames[month] + ' ' + year + '</strong>' +
        '<span class="cal-key"><span class="cal-dot" aria-hidden="true"></span>Event day</span></div>' +
      '<div class="cal-grid">' + cells + '</div>';
  }

  /* ------------------------------------------------------------------ */
  /* Theme switcher (blue -> black -> white)                            */
  /* ------------------------------------------------------------------ */

  function currentTheme() {
    try {
      var t = localStorage.getItem('schoolarTheme');
      return THEMES.indexOf(t) !== -1 ? t : 'blue';
    } catch (e) { return 'blue'; }
  }

  function paintThemeLabels(theme) {
    $$('.js-theme-label').forEach(function (el) { setText(el, 'Theme: ' + THEME_LABELS[theme]); });
  }

  function applyTheme(theme) {
    if (THEMES.indexOf(theme) === -1) theme = 'blue';
    document.documentElement.setAttribute('data-theme', theme);
    paintThemeLabels(theme);
  }

  function cycleTheme() {
    var next = THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length];
    try { localStorage.setItem('schoolarTheme', next); } catch (e) { /* ignore */ }
    applyTheme(next);
    toast('Theme switched to ' + THEME_LABELS[next] + '.', 'info');
  }

  function bindThemeButtons() {
    $$('.js-theme-toggle').forEach(function (btn) {
      if (btn.getAttribute('data-theme-bound') === '1') return;
      btn.setAttribute('data-theme-bound', '1');
      btn.addEventListener('click', cycleTheme);
    });
    paintThemeLabels(currentTheme());
  }

  /* ------------------------------------------------------------------ */
  /* API wrapper                                                        */
  /* ------------------------------------------------------------------ */

  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Accept': 'application/json' };
    var token = getToken();
    if (opts.auth !== false && token) headers['Authorization'] = 'Bearer ' + token;
    var fetchOptions = { method: opts.method || 'GET', headers: headers };
    if (opts.body !== undefined && opts.body !== null) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(opts.body);
    }

    return fetch(path, fetchOptions).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        if (text) {
          try { data = JSON.parse(text); }
          catch (e) { data = { message: text }; }
        }
        if (!res.ok) {
          var err = new Error((data && (data.message || data.error)) || ('Request failed with status ' + res.status));
          err.status = res.status;
          err.data = data;
          if (res.status === 401 && opts.auth !== false) {
            clearSession();
            var page = document.body ? document.body.getAttribute('data-page') : '';
            if (page !== 'login') window.location.replace('index.html');
          }
          if (res.status === 402 && data && data.code === 'SUBSCRIPTION_REQUIRED') {
            window.setTimeout(function () { checkWebappLock(); }, 0);
          }
          throw err;
        }
        return data;
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Modal system (Esc closes, backdrop closes, focus is restored)       */
  /* ------------------------------------------------------------------ */

  function clearModalTimer() {
    if (modalTimer) {
      window.clearInterval(modalTimer);
      modalTimer = null;
    }
  }

  function openModal(opts) {
    opts = opts || {};
    var root = $('#modalRoot');
    if (!root) return null;
    clearModalTimer();

    if (!root.classList.contains('open')) modalReturnFocus = document.activeElement;

    var modal = $('.modal', root);
    if (modal) modal.className = 'modal' + (opts.size ? ' ' + opts.size : '');
    setText($('#modalTitle'), opts.title || '');
    var sub = $('#modalSub');
    if (sub) {
      if (opts.subtitle) { sub.textContent = opts.subtitle; sub.hidden = false; }
      else { sub.textContent = ''; sub.hidden = true; }
    }
    var body = $('#modalBody');
    if (body) {
      body.innerHTML = typeof opts.body === 'string' ? opts.body : '';
      body.scrollTop = 0;
    }
    var foot = $('#modalFoot');
    if (foot) {
      if (opts.footer) {
        foot.innerHTML = opts.footer;
        foot.hidden = false;
      } else {
        foot.innerHTML = '';
        foot.hidden = true;
      }
    }

    root.classList.add('open');
    root.setAttribute('aria-hidden', 'false');
    document.body.classList.add('modal-open');

    window.setTimeout(function () {
      var focusTarget = root.querySelector('[data-autofocus]') ||
        root.querySelector('#modalBody input:not([type="hidden"]):not([disabled]), #modalBody select:not([disabled]), #modalBody textarea:not([disabled])') ||
        root.querySelector('#modalFoot .btn:not([disabled])') ||
        root.querySelector('#modalCloseBtn');
      if (focusTarget) focusTarget.focus();
    }, 35);
    return root;
  }

  function closeModal() {
    clearModalTimer();
    quizState = null;
    quizAdvanceLock = false;
    var root = $('#modalRoot');
    if (!root) return;
    root.classList.remove('open');
    root.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('modal-open');
    if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') {
      try { modalReturnFocus.focus(); } catch (e) { /* ignore */ }
    }
    modalReturnFocus = null;
  }

  function bindModalChrome() {
    var root = $('#modalRoot');
    if (!root) return;
    var closeBtn = $('#modalCloseBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    root.addEventListener('mousedown', function (event) {
      if (event.target === root) closeModal();
    });
    root.addEventListener('click', function (event) {
      var target = event.target;
      while (target && target !== root) {
        if (target.getAttribute && target.getAttribute('data-modal-close') !== null) {
          closeModal();
          return;
        }
        target = target.parentNode;
      }
    });
    document.addEventListener('keydown', function (event) {
      if (!root.classList.contains('open')) return;
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        closeModal();
        return;
      }
      if (event.key === 'Tab') {
        var focusables = $$('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])', root)
          .filter(function (el) { return el.offsetParent !== null; });
        if (!focusables.length) return;
        var first = focusables[0];
        var last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
  }

  function statusBadge(status) {
    var s = String(status || '').toUpperCase();
    var tone = 'neutral';
    if (s === 'GRADED' || s === 'APPROVED' || s === 'SUCCESSFUL' || s === 'ACTIVE' || s === 'PAID') tone = 'green';
    else if (s === 'PENDING') tone = 'gold';
    else if (s === 'PROCESSING') tone = 'blue';
    else if (s === 'REJECTED' || s === 'FAILED' || s === 'EXPIRED') tone = 'red';
    else if (s === 'PENDING_APPROVAL') tone = 'blue';
    return '<span class="badge ' + tone + '">' + esc(titleCase(s)) + '</span>';
  }

  /* ------------------------------------------------------------------ */
  /* Webapp lock (public status; only a stored ADMIN sees Unlock)        */
  /* ------------------------------------------------------------------ */

  function checkWebappLock() {
    return api('/api/payments/subscription/status').then(function (data) {
      if (!data || !data.isLocked) return data;
      var user = getUser();
      var role = String((user && user.role) || data.role || '').toUpperCase();
      var isAdmin = role === 'ADMIN';
      var isParent = role === 'PARENT';
      var isStudent = role === 'STUDENT';
      var fee = { parentTermFeeUgx: 5000, developerFeePercent: 10 };
      var amount = Number(data.amount || fee.parentTermFeeUgx || 5000);
      var feeLine = amount.toLocaleString('en-US') + ' Ugx per parent per term; ' +
        Number(fee.developerFeePercent || 10) + '% developer fee on transactions.';

      /* A subscribed parent (or the student of a subscribed parent) can use the
       * app even while the platform stays locked, so no modal is shown. */
      if ((isParent || isStudent) && data.gateApplies && data.active) {
        return data;
      }

      var alertHtml = '<div id="lockModalAlert" class="alert error" role="alert" hidden></div>';
      var bodyHtml;
      var footerHtml = '';
      var size = 'narrow';

      if (isParent && data.gateApplies) {
        var pending = loadPendingSubscription();
        bodyHtml =
          '<div class="row top">' +
            '<span class="modal-icon warning" aria-hidden="true">!</span>' +
            '<div class="grow">' +
              '<h3>Platform locked</h3>' +
              '<p class="muted small">Schoolar Hub UG is locked' +
                (data.lockedBy ? ' by ' + esc(data.lockedBy) : '') + '.' +
                (data.lockedAt ? ' Locked on ' + esc(shortDateTime(data.lockedAt)) + '.' : '') +
              '</p>' +
            '</div>' +
          '</div>' +
          '<p class="small">' + esc(data.lockMessage || 'Pay the fixed parent term subscription to continue.') + '</p>' +
          '<div class="sub-pay-box">' +
            '<span class="sub-pay-label">Parent term subscription</span>' +
            '<strong class="sub-pay-amount">' + esc(money(amount)) + '</strong>' +
            '<span class="sub-pay-meta">Covers you and every student linked to your parent account for term ' + esc(data.term || '') + '.</span>' +
          '</div>' +
          '<div class="fee-box"><strong>Fee information:</strong> ' + esc(feeLine) + '</div>' +
          alertHtml;
        footerHtml =
          '<button type="button" class="btn" id="lockModalPayBtn"' + (pending ? ' data-pending="1"' : '') + '>' +
            (pending ? 'I have paid — check status' : 'Pay ' + esc(money(amount)) + ' with NardoPay') +
          '</button>' +
          '<button type="button" class="btn outline" data-modal-close>Close</button>';
        size = '';
      } else if (isStudent && data.gateApplies) {
        var msg = data.reason === 'no-parent'
          ? 'This student account is not linked to a parent yet. Ask your school to link a parent. The parent then pays the term subscription before the student can use the app.'
          : 'Your parent (' + esc(data.parentName || 'linked parent') + ') has not paid the ' + esc(money(amount)) + ' term subscription. Ask them to sign in to the parent portal and pay so you can use the app.';
        bodyHtml =
          '<div class="row top">' +
            '<span class="modal-icon warning" aria-hidden="true">!</span>' +
            '<div class="grow">' +
              '<h3>Waiting for your parent</h3>' +
              '<p class="muted small">Only a linked parent can pay the term subscription. Students never pay.</p>' +
            '</div>' +
          '</div>' +
          '<p class="small">' + msg + '</p>' +
          '<div class="fee-box"><strong>Fee information:</strong> ' + esc(feeLine) + '</div>' +
          alertHtml;
        footerHtml =
          '<button type="button" class="btn" id="lockModalCheckBtn">Check again</button>' +
          '<button type="button" class="btn outline" data-modal-close>Close</button>';
        size = '';
      } else {
        bodyHtml =
          '<div class="row top">' +
            '<span class="modal-icon warning" aria-hidden="true">!</span>' +
            '<div class="grow">' +
              '<h3>Platform locked</h3>' +
              '<p class="muted small">Schoolar Hub UG is locked by a super administrator' +
                (data.lockedBy ? ' (' + esc(data.lockedBy) + ')' : '') + '.' +
                (data.lockedAt ? ' Locked on ' + esc(shortDateTime(data.lockedAt)) + '.' : '') +
              '</p>' +
            '</div>' +
          '</div>' +
          '<p class="small">' + esc(data.lockMessage || 'The platform is temporarily unavailable for maintenance. Please check back shortly.') + '</p>' +
          '<div class="fee-box"><strong>Fee information:</strong> ' + esc(feeLine) + '</div>' +
          alertHtml;
        if (isAdmin) footerHtml += '<button type="button" class="btn" id="lockModalUnlockBtn">Unlock platform</button>';
        footerHtml += '<button type="button" class="btn outline" data-modal-close>Close</button>';
        size = isAdmin ? '' : 'narrow';
      }

      openModal({ title: 'Webapp maintenance', body: bodyHtml, footer: footerHtml, size: size });

      var unlockBtn = $('#lockModalUnlockBtn');
      if (unlockBtn) {
        unlockBtn.addEventListener('click', function () {
          var original = unlockBtn.textContent;
          unlockBtn.disabled = true;
          unlockBtn.textContent = 'Unlocking…';
          setAlert('#lockModalAlert', '');
          api('/api/admin/lock/unlock', { method: 'POST' }).then(function () {
            toast('Platform unlocked. Reloading…', 'success');
            window.location.reload();
          }).catch(function (err) {
            unlockBtn.disabled = false;
            unlockBtn.textContent = original;
            setAlert('#lockModalAlert', errorMessage(err), 'error');
          });
        });
      }

      var checkBtn = $('#lockModalCheckBtn');
      if (checkBtn) {
        checkBtn.addEventListener('click', function () {
          window.location.reload();
        });
      }

      var payBtn = $('#lockModalPayBtn');
      if (payBtn) {
        payBtn.addEventListener('click', function () {
          setAlert('#lockModalAlert', '');
          if (payBtn.getAttribute('data-pending') === '1') {
            checkPendingSubscription(function (active) {
              if (active) window.location.reload();
            });
            return;
          }
          var original = payBtn.textContent;
          payBtn.disabled = true;
          payBtn.textContent = 'Opening NardoPay…';
          api('/api/payments/subscription', { method: 'POST', body: {} }).then(function (result) {
            if (startSubscriptionCheckout(result)) return;
            payBtn.disabled = false;
            payBtn.textContent = original;
            setAlert('#lockModalAlert', (result && result.message) || 'NardoPay did not return a checkout link.', 'error');
          }).catch(function (err) {
            payBtn.disabled = false;
            payBtn.textContent = original;
            setAlert('#lockModalAlert', errorMessage(err), 'error');
          });
        });
      }

      if (isParent && data.gateApplies) {
        var pendingSub = loadPendingSubscription();
        if (pendingSub) {
          checkPendingSubscription(function (active) {
            if (active) window.location.reload();
          });
        }
      }

      return data;
    }).catch(function () { return null; });
  }

  /* ------------------------------------------------------------------ */
  /* Login portal                                                        */
  /* ------------------------------------------------------------------ */

  function openForgotModal(prefillEmail) {
    var bodyHtml =
      '<form id="forgotForm" class="stack-sm" novalidate>' +
        '<div>' +
          '<h3>Forgot your password?</h3>' +
          '<p class="muted small mt-2">Enter your account email or phone number and we will text a 6-digit reset code to the phone number on your account. The code is valid for 10 minutes.</p>' +
        '</div>' +
        '<div id="forgotAlert" class="alert info" role="alert" hidden></div>' +
        '<div class="form-grid two">' +
          '<div class="field">' +
            '<label for="forgotEmail">Email or phone number</label>' +
            '<input id="forgotEmail" class="input" type="text" autocomplete="username" placeholder="you@school.ac.ug or 0700123456" value="' + esc(prefillEmail || '') + '" data-autofocus>' +
          '</div>' +
          '<div class="field">' +
            '<label for="forgotSchool">School code <span class="optional">(optional)</span></label>' +
            '<input id="forgotSchool" class="input" type="text" autocomplete="off" placeholder="e.g. your school code" maxlength="20">' +
          '</div>' +
        '</div>' +
        '<div class="row">' +
          '<button type="submit" class="btn" id="forgotSubmit">Send reset code</button>' +
          '<span class="help">Codes expire after 10 minutes.</span>' +
        '</div>' +
      '</form>' +
      '<div id="forgotStep2" class="stack-sm" hidden>' +
        '<hr class="divider">' +
        '<div>' +
          '<h3>Choose a new password</h3>' +
          '<p class="muted small mt-2">Enter the 6-digit code sent by SMS and a new password of at least 8 characters.</p>' +
        '</div>' +
        '<div id="resetAlert" class="alert info" role="alert" hidden></div>' +
        '<div class="form-grid two">' +
          '<div class="field">' +
            '<label for="resetCode">Reset code</label>' +
            '<input id="resetCode" class="input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 digits">' +
          '</div>' +
          '<div class="field">' +
            '<label for="resetNewPassword">New password</label>' +
            '<input id="resetNewPassword" class="input" type="password" autocomplete="new-password" placeholder="At least 8 characters">' +
          '</div>' +
          '<div class="field span-2">' +
            '<label for="resetConfirm">Confirm new password</label>' +
            '<input id="resetConfirm" class="input" type="password" autocomplete="new-password" placeholder="Repeat the new password">' +
          '</div>' +
        '</div>' +
        '<div class="row">' +
          '<button type="button" class="btn forest" id="resetSubmit">Reset password</button>' +
        '</div>' +
      '</div>';

    openModal({
      title: 'Account recovery',
      subtitle: 'Forgot password',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
      size: 'wide'
    });

    var schoolForReset = '';
    var identifierForReset = prefillEmail || '';

    $('#forgotForm').addEventListener('submit', function (event) {
      event.preventDefault();
      var identifier = val('forgotEmail');
      var schoolCode = val('forgotSchool').toUpperCase();
      setAlert('#forgotAlert', '');
      setAlert('#resetAlert', '');
      var looksLikePhone = identifier.indexOf('@') === -1;
      if (!identifier || (looksLikePhone && !normalizePhone(identifier)) || (!looksLikePhone && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(identifier))) {
        setAlert('#forgotAlert', 'Enter a valid email address or Ugandan phone number, e.g. 0700123456.', 'error');
        return;
      }
      var btn = $('#forgotSubmit');
      setBusy(btn, true, 'Sending…');
      api('/api/auth/forgot-password', { method: 'POST', auth: false, body: { identifier: identifier, schoolCode: schoolCode || undefined } })
        .then(function (data) {
          setBusy(btn, false, null, 'Send reset code');
          identifierForReset = identifier;
          schoolForReset = schoolCode;
          show($('#forgotStep2'));
          var resetCode = data.resetCode;
          if (resetCode) {
            setAlert('#forgotAlert', 'Development reset code: ' + resetCode + ' — valid for 10 minutes. It has been filled in below.', 'success');
            $('#resetCode').value = resetCode;
            $('#resetNewPassword').focus();
          } else {
            setAlert('#forgotAlert', data.message || 'If the account exists, a reset code has been sent by SMS to the phone number on file.', 'success');
            $('#resetCode').focus();
          }
        })
        .catch(function (err) {
          setBusy(btn, false, null, 'Send reset code');
          setAlert('#forgotAlert', errorMessage(err), 'error');
        });
    });

    $('#resetSubmit').addEventListener('click', function () {
      var code = val('resetCode');
      var newPassword = val('resetNewPassword');
      var confirm = val('resetConfirm');
      setAlert('#resetAlert', '');
      if (!/^\d{6}$/.test(code)) { setAlert('#resetAlert', 'Enter the 6-digit reset code.', 'error'); return; }
      if (newPassword.length < 8) { setAlert('#resetAlert', 'New password must be at least 8 characters long.', 'error'); return; }
      if (newPassword !== confirm) { setAlert('#resetAlert', 'The two passwords do not match.', 'error'); return; }
      var btn = $('#resetSubmit');
      setBusy(btn, true, 'Resetting…');
      api('/api/auth/reset-password', {
        method: 'POST', auth: false,
        body: { identifier: identifierForReset, schoolCode: schoolForReset || undefined, code: code, newPassword: newPassword }
      }).then(function (data) {
        setBusy(btn, false, null, 'Reset password');
        closeModal();
        if (identifierForReset.indexOf('@') !== -1) $('#loginEmail').value = identifierForReset;
        $('#loginPassword').value = '';
        setAlert('#loginAlert', data.message || 'Password reset successfully. You can now sign in.', 'success');
        toast('Password reset. Sign in with your new password.', 'success');
      }).catch(function (err) {
        setBusy(btn, false, null, 'Reset password');
        setAlert('#resetAlert', errorMessage(err), 'error');
      });
    });
  }

  function initLogin() {
    bindThemeButtons();
    checkWebappLock();
    setText('#loginYear', String(new Date().getFullYear()));

    var selectedRole = 'STUDENT';

    function setRole(role) {
      role = String(role || 'STUDENT').toUpperCase();
      selectedRole = role;
      $$('.role-option').forEach(function (btn) {
        var active = String(btn.getAttribute('data-role') || '').toUpperCase() === role;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    $$('.role-option').forEach(function (btn) {
      btn.addEventListener('click', function () { setRole(btn.getAttribute('data-role')); });
    });
    setRole(selectedRole);

    var form = $('#loginForm');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var email = val('loginEmail').toLowerCase();
        var password = val('loginPassword');
        var schoolCode = val('loginSchoolCode').toUpperCase();
        setAlert('#loginAlert', '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          setAlert('#loginAlert', 'Enter a valid email address.', 'error');
          $('#loginEmail').focus();
          return;
        }
        if (!password) {
          setAlert('#loginAlert', 'Enter your password.', 'error');
          $('#loginPassword').focus();
          return;
        }
        var btn = $('#loginSubmit');
        setBusy(btn, true, 'Signing in…');
        api('/api/auth/login', {
          method: 'POST', auth: false,
          body: { email: email, password: password, role: selectedRole, schoolCode: schoolCode || undefined }
        }).then(function (data) {
          saveSession(data.token, data.user);
          setBusy(btn, false, null, 'Sign in');
          setAlert('#loginAlert', 'Welcome back, ' + (data.user.username || '') + '. Opening your portal…', 'success');
          window.location.href = ROLE_HOME[String(data.user.role || '').toUpperCase()] || 'index.html';
        }).catch(function (err) {
          setBusy(btn, false, null, 'Sign in');
          setAlert('#loginAlert', errorMessage(err), 'error');
        });
      });
    }

    var forgot = $('#forgotLink');
    if (forgot) {
      forgot.addEventListener('click', function (event) {
        event.preventDefault();
        openForgotModal(val('loginEmail'));
      });
    }

    var togglePw = $('#togglePasswordBtn');
    if (togglePw) {
      togglePw.addEventListener('click', function () {
        var input = $('#loginPassword');
        if (!input) return;
        var showPw = input.type === 'password';
        input.type = showPw ? 'text' : 'password';
        togglePw.textContent = showPw ? 'Hide' : 'Show';
        togglePw.setAttribute('aria-label', showPw ? 'Hide password' : 'Show password');
        togglePw.setAttribute('aria-pressed', showPw ? 'true' : 'false');
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Student portal                                                      */
  /* ------------------------------------------------------------------ */

  function initStudent() {
    var user = portalSetup(['STUDENT']);
    if (!user) return;

    var state = { user: user, wallet: null, quizzes: [], attempts: [], requests: [], chatMessages: [], chatQuota: null };
    var firstName = String(user.username || 'Student').split(' ')[0];
    setText('#studentGreeting', 'Karibu, ' + firstName + '.');
    setText('#studentHeroMeta', (user.class_name ? user.class_name + ' · ' : '') + (user.school_name || 'Your school'));

    function sameId(a, b) { return String(a) === String(b); }

    function findAttempt(quizId) {
      return state.attempts.find(function (a) { return sameId(a.quiz_id, quizId) && (a.status === 'PENDING' || a.status === 'GRADED'); });
    }

    function renderStats() {
      var wallet = state.wallet || { play_balance: 0, savings_balance: 0 };
      var active = state.quizzes.filter(function (q) {
        var notExpired = !q.expires_at || new Date(q.expires_at).getTime() > Date.now();
        return notExpired && !findAttempt(q.id);
      }).length;
      setText('#statPlay', money(wallet.play_balance));
      setText('#statSavings', money(wallet.savings_balance));
      setText('#statQuizzes', String(state.quizzes.length));
      setText('#statAttempts', String(state.attempts.length));
      setText('#statPlayMeta', 'Available to stake on quizzes');
      setText('#statSavingsMeta', 'Protected savings from weak attempts');
      setText('#statQuizzesMeta', active + ' open for you to attempt');
      setText('#statAttemptsMeta', state.attempts.filter(function (a) { return a.status === 'GRADED'; }).length + ' graded attempts');
      var play = Number(wallet.play_balance || 0);
      var savings = Number(wallet.savings_balance || 0);
      renderDonutCard([
        { label: 'Play balance', value: play, display: money(play), color: 'var(--chart-purple)' },
        { label: 'Protected savings', value: savings, display: money(savings), color: 'var(--chart-green)' }
      ], money(play + savings), 'Total balance');
      renderDashboardCalendar(state.quizzes.map(function (q) { return q.expires_at; }), 'Quiz closing dates this month.');
    }

    function renderQuizzes() {
      var wrap = $('#quizList');
      if (!wrap) return;
      if (!state.quizzes.length) {
        wrap.innerHTML = '<div class="empty"><strong>No quizzes for ' + esc(user.class_name || 'your class') + ' yet</strong>Your teachers will publish quizzes for your class here.</div>';
        return;
      }
      wrap.innerHTML = state.quizzes.map(function (q) {
        var attempt = findAttempt(q.id);
        var expired = q.expires_at && new Date(q.expires_at).getTime() <= Date.now();
        var completed = attempt && attempt.status === 'GRADED';
        var pending = attempt && attempt.status === 'PENDING';
        var subjectTone = q.subject_name === 'Mathematics' ? 'primary' : q.subject_name === 'Biology' ? 'green' : q.subject_name === 'English Language' ? 'gold' : 'blue';
        var cta = '';
        if (completed) {
          cta = '<span class="badge green">Completed · ' + esc(Number(attempt.score_percentage || 0)) + '%</span>';
        } else if (pending) {
          cta = '<span class="badge gold">In progress</span>';
        } else if (expired) {
          cta = '<span class="badge red">Expired</span>';
        } else {
          cta = '<button type="button" class="btn sm js-stake-quiz" data-quiz-id="' + esc(q.id) + '">View &amp; stake</button>';
        }
        cta += '<button type="button" class="btn outline sm js-quiz-leaderboard" data-quiz-id="' + esc(q.id) + '">Leaderboard</button>';
        var quizSeconds = Number(q.default_time_limit_seconds) > 0 ? Number(q.default_time_limit_seconds) : 30;
        return '<div class="quiz-card' + (completed ? ' done' : '') + '">' +
          '<div class="grow">' +
            '<div class="row"><h4>' + esc(q.title) + '</h4><span class="badge ' + subjectTone + '">' + esc(q.subject_name || 'General') + '</span><span class="badge blue">' + esc(q.class_label || 'All classes') + '</span></div>' +
            '<div class="quiz-meta">' +
              '<span>' + esc(q.question_count || q.questions_count || 0) + ' questions</span><span class="sep" aria-hidden="true"></span>' +
              '<span>' + esc(quizSeconds) + 's default per question</span><span class="sep" aria-hidden="true"></span>' +
              '<span>By ' + esc(q.teacher_name || 'Teacher') + '</span><span class="sep" aria-hidden="true"></span>' +
              '<span>' + (expired ? 'Expired ' : 'Available until ') + esc(shortDate(q.expires_at)) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="quiz-cta">' + cta + '</div>' +
        '</div>';
      }).join('');
      $$('.js-stake-quiz', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () { openStakeModal(btn.getAttribute('data-quiz-id')); });
      });
      $$('.js-quiz-leaderboard', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var quizId = btn.getAttribute('data-quiz-id');
          var quiz = state.quizzes.find(function (q) { return sameId(q.id, quizId); });
          openQuizLeaderboard(quizId, (quiz && quiz.title) || 'Quiz');
        });
      });
    }

    function renderAttempts() {
      var body = $('#attemptsBody');
      if (!body) return;
      if (!state.attempts.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty"><strong>No attempts yet</strong>Stake on your first quiz to see your results here.</div></td></tr>';
        return;
      }
      body.innerHTML = state.attempts.map(function (a) {
        var payoutCell = '—';
        if (a.status === 'GRADED') {
          if (Number(a.savings_redirected || 0) > 0) {
            payoutCell = '<span class="badge gold">→ Savings</span><div class="cell-sub">' + esc(money(a.savings_redirected)) + '</div>';
          } else {
            payoutCell = '<span class="cell-main money">' + esc(money(a.payout)) + '</span>';
          }
        }
        return '<tr>' +
          '<td><div class="cell-main">' + esc(a.quiz_title || ('Quiz #' + a.quiz_id)) + '</div><div class="cell-sub">' + esc(a.subject_name || '') + '</div></td>' +
          '<td class="num">' + esc(money(a.stake_amount)) + '</td>' +
          '<td class="num">' + (a.status === 'GRADED' ? esc(Number(a.score_percentage || 0)) + '%' : '—') + '</td>' +
          '<td>' + payoutCell + '</td>' +
          '<td>' + statusBadge(a.status) + '</td>' +
          '<td class="nowrap">' + esc(shortDate(a.timestamp)) + '</td>' +
        '</tr>';
      }).join('');
    }

    function renderRequests() {
      var wrap = $('#myRequests');
      if (!wrap) return;
      if (!state.requests.length) {
        wrap.innerHTML = '<div class="empty"><strong>No withdrawal requests</strong>Request a withdrawal from your play balance or protected savings, add your teacher\'s phone number and track the review here.</div>';
        return;
      }
      wrap.innerHTML = state.requests.map(function (r) {
        var payoutMeta = r.status === 'PAID' && r.payout_phone
          ? ' · Paid to ' + esc(r.payout_phone) + (r.paid_at ? ' on ' + esc(shortDateTime(r.paid_at)) : '')
          : (r.teacher_phone ? ' · Payout phone ' + esc(r.teacher_phone) : '');
        return '<div class="request-card">' +
          '<div class="request-top">' +
            '<div><div class="request-amount">' + esc(money(r.amount)) + (r.source ? ' <span class="badge neutral">' + (String(r.source).toUpperCase() === 'SAVINGS' ? 'Savings' : 'Play') + '</span>' : '') + '</div>' +
            '<div class="request-meta">Requested ' + esc(shortDateTime(r.created_at)) + payoutMeta + (r.reason ? ' · ' + esc(r.reason) : '') + '</div></div>' +
            statusBadge(r.status) +
          '</div>' +
          (r.reviewer_note ? '<div class="request-meta mt-2"><strong>Reviewer note:</strong> ' + esc(r.reviewer_note) + ' · ' + esc(r.reviewer_name || 'Reviewer') + '</div>' : '') +
        '</div>';
      }).join('');
    }

    function refreshStudent() {
      var hasParent = user.parent_id !== null && user.parent_id !== undefined && user.parent_id !== '';
      var chatCall = hasParent
        ? api('/api/chat/messages/' + encodeURIComponent(user.parent_id)).catch(function () { return []; })
        : Promise.resolve([]);
      return Promise.all([
        api('/api/wallet/' + encodeURIComponent(user.id)),
        api('/api/quiz/quizzes?schoolCode=' + encodeURIComponent(user.school_code || '')),
        api('/api/quiz/attempts/' + encodeURIComponent(user.id)),
        api('/api/users/' + encodeURIComponent(user.id) + '/withdrawal-requests'),
        api('/api/chat/quota').catch(function () { return null; }),
        chatCall
      ]).then(function (results) {
        state.wallet = results[0];
        state.quizzes = Array.isArray(results[1]) ? results[1] : [];
        state.attempts = Array.isArray(results[2]) ? results[2] : [];
        state.requests = Array.isArray(results[3]) ? results[3] : [];
        state.chatQuota = results[4] || null;
        state.chatMessages = Array.isArray(results[5]) ? results[5] : [];
        renderStats();
        renderQuizzes();
        renderAttempts();
        renderRequests();
        renderStudentChat();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    function renderStudentChat() {
      var thread = $('#studentChatThread');
      var meta = $('#studentChatMeta');
      var quotaEl = $('#studentChatQuota');
      var input = $('#studentChatInput');
      var sendBtn = $('#studentChatSendBtn');
      var hasParent = user.parent_id !== null && user.parent_id !== undefined && user.parent_id !== '';
      var quota = state.chatQuota || { limit: 2, sent: 0, remaining: 2 };
      if (quotaEl) quotaEl.textContent = hasParent
        ? String(quota.remaining) + ' of 2 student messages left today'
        : 'Link a parent to start chatting';
      if (!thread) return;
      if (!hasParent) {
        thread.innerHTML = '<div class="chat-empty">No parent is linked to your account yet. Ask your school administrator to link your parent\'s registered email.</div>';
        if (input) input.disabled = true;
        if (sendBtn) sendBtn.disabled = true;
        return;
      }
      if (meta) meta.textContent = 'Chat with your linked parent — students can send up to 2 messages per day.';
      if (input) input.disabled = false;
      if (sendBtn) sendBtn.disabled = !(Number(quota.remaining) > 0);
      if (!state.chatMessages.length) {
        thread.innerHTML = '<div class="chat-empty">No messages yet. Say hello to your parent — only linked parents and students can see this chat.</div>';
        return;
      }
      thread.innerHTML = state.chatMessages.map(function (m) {
        var mine = m.isSender === true;
        return '<div class="bubble' + (mine ? ' me' : '') + '">' + esc(m.message) +
          '<span class="bubble-meta">' + (mine ? 'You' : 'Parent') + ' · ' + esc(shortDateTime(m.timestamp)) + '</span></div>';
      }).join('');
      thread.scrollTop = thread.scrollHeight;
    }

    function sendStudentChat(event) {
      if (event) event.preventDefault();
      if (user.parent_id === null || user.parent_id === undefined || user.parent_id === '') {
        toast('No parent is linked to your account yet.', 'error');
        return;
      }
      var input = $('#studentChatInput');
      var message = String((input && input.value) || '').trim();
      if (!message) { toast('Type a message before sending.', 'error'); return; }
      var sendBtn = $('#studentChatSendBtn');
      setBusy(sendBtn, true, 'Sending…');
      api('/api/chat/messages', { method: 'POST', body: { receiverId: user.parent_id, message: message } })
        .then(function (data) {
          setBusy(sendBtn, false, null, 'Send');
          if (input) input.value = '';
          if (data && data.quota) state.chatQuota = data.quota;
          return api('/api/chat/messages/' + encodeURIComponent(user.parent_id));
        })
        .then(function (messages) {
          state.chatMessages = Array.isArray(messages) ? messages : [];
          renderStudentChat();
        })
        .catch(function (err) {
          setBusy(sendBtn, false, null, 'Send');
          toast(errorMessage(err), 'error');
          api('/api/chat/quota').then(function (q) { state.chatQuota = q; renderStudentChat(); }).catch(function () {});
        });
    }

    var studentChatForm = $('#studentChatForm');
    if (studentChatForm) studentChatForm.addEventListener('submit', sendStudentChat);
    var studentChatRefresh = $('#studentChatRefreshBtn');
    if (studentChatRefresh) {
      studentChatRefresh.addEventListener('click', function () {
        if (user.parent_id === null || user.parent_id === undefined || user.parent_id === '') return;
        api('/api/chat/messages/' + encodeURIComponent(user.parent_id)).then(function (messages) {
          state.chatMessages = Array.isArray(messages) ? messages : [];
          renderStudentChat();
        }).catch(function (err) { toast(errorMessage(err), 'error'); });
      });
    }

    function openStakeModal(quizId) {
      var quiz = state.quizzes.find(function (q) { return sameId(q.id, quizId); });
      if (!quiz) { toast('Quiz not found. Refreshing list…', 'error'); refreshStudent(); return; }
      var balance = Number((state.wallet && state.wallet.play_balance) || 0);
      var attempted = findAttempt(quiz.id);
      if (attempted) { toast('Each student may attempt a quiz only once.', 'error'); refreshStudent(); return; }

      api('/api/quiz/quizzes/' + encodeURIComponent(quiz.id) + '/questions').then(function (data) {
        var questions = data.questions || [];
        var fullQuiz = data.quiz || quiz;
        if (!questions.length) { toast('This quiz has no questions yet.', 'error'); return; }
        var defaultSeconds = Number(fullQuiz.default_time_limit_seconds) > 0 ? Number(fullQuiz.default_time_limit_seconds) : 30;
        setText('#quizListMeta', questions.length + ' questions · teacher-set timing (default ' + defaultSeconds + 's per question)');

        var bodyHtml =
          '<div class="stack-sm">' +
            '<div class="row">' +
              '<span class="badge primary">' + esc(fullQuiz.subject_name || 'General') + '</span>' +
              '<span class="badge neutral">' + questions.length + ' questions</span>' +
              '<span class="badge gold">' + esc(defaultSeconds) + 's default per question</span>' +
              '<span class="badge neutral">Attempts: once only</span>' +
            '</div>' +
            '<div class="wallet-panel">' +
              '<div class="wallet-balance play"><span>Play balance</span><strong>' + esc(money(balance)) + '</strong></div>' +
              '<div class="wallet-balance savings"><span>Savings balance</span><strong>' + esc(money((state.wallet && state.wallet.savings_balance) || 0)) + '</strong></div>' +
            '</div>' +
            '<div class="alert info">Your stake is deducted when you start. Score 41% or more to earn a payout. A score of 40% or below moves 90% of the stake into your savings wallet and 10% goes to the developer as a platform fee (10% developer fee on transactions).</div>' +
            '<div class="field">' +
              '<label for="stakeAmount">Stake amount</label>' +
              '<div class="input-prefix-wrap"><span class="input-prefix">UGX</span><input id="stakeAmount" class="input" type="number" inputmode="numeric" min="100" step="50" value="500" data-autofocus></div>' +
              '<span class="help">Minimum stake UGX 100. You can stake up to your play balance.</span>' +
            '</div>' +
            '<div class="row" aria-label="Quick stake amounts">' +
              '<button type="button" class="chip js-stake-quick" data-amount="100">UGX 100</button>' +
              '<button type="button" class="chip js-stake-quick" data-amount="500">UGX 500</button>' +
              '<button type="button" class="chip js-stake-quick" data-amount="1000">UGX 1,000</button>' +
              '<button type="button" class="chip js-stake-quick" data-amount="2000">UGX 2,000</button>' +
            '</div>' +
            '<div id="stakeAlert" class="alert error" role="alert" hidden></div>' +
          '</div>';

        openModal({
          title: fullQuiz.title,
          subtitle: 'Quiz briefing · ' + esc(fullQuiz.teacher_name || 'Teacher'),
          body: bodyHtml,
          footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="stakeStartBtn">Start quiz</button>',
          size: 'wide'
        });

        $$('.js-stake-quick').forEach(function (chip) {
          chip.addEventListener('click', function () {
            var input = $('#stakeAmount');
            if (input) { input.value = chip.getAttribute('data-amount'); input.focus(); }
          });
        });

        $('#stakeStartBtn').addEventListener('click', function () {
          var amount = Number(val('stakeAmount'));
          setAlert('#stakeAlert', '');
          if (!isFinite(amount) || amount < 100) { setAlert('#stakeAlert', 'Minimum stake is UGX 100.', 'error'); return; }
          if (amount > balance) { setAlert('#stakeAlert', 'Insufficient play balance. You have ' + money(balance) + '.', 'error'); return; }
          var btn = $('#stakeStartBtn');
          setBusy(btn, true, 'Starting quiz…');
          api('/api/quiz/start', { method: 'POST', body: { studentId: user.id, quizId: fullQuiz.id, stakeAmount: amount } })
            .then(function (started) {
              if (state.wallet) state.wallet.play_balance = Number(started.newBalance !== undefined ? started.newBalance : (balance - amount));
              startQuizFlow(fullQuiz, questions, started.attemptId, amount, refreshStudent);
            })
            .catch(function (err) {
              setBusy(btn, false, null, 'Start quiz');
              setAlert('#stakeAlert', errorMessage(err), 'error');
            });
        });
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var withdrawNameInput = $('#withdrawStudentName');
    if (withdrawNameInput && !withdrawNameInput.value) withdrawNameInput.value = user.username || '';

    var withdrawBtn = $('#withdrawRequestBtn');
    if (withdrawBtn) {
      withdrawBtn.addEventListener('click', function () {
        var amount = Number(val('withdrawAmount'));
        var reason = val('withdrawReason');
        var source = String(val('withdrawSource') || 'PLAY').toUpperCase();
        var teacherPhone = normalizePhone(val('withdrawTeacherPhone'));
        var studentName = val('withdrawStudentName') || user.username || '';
        var sourceBalance = state.wallet ? Number(source === 'SAVINGS' ? state.wallet.savings_balance : state.wallet.play_balance) || 0 : 0;
        setAlert('#withdrawAlert', '');
        if (!isFinite(amount) || amount <= 0) { setAlert('#withdrawAlert', 'Enter an amount greater than 0.', 'error'); return; }
        if (amount > sourceBalance) {
          setAlert('#withdrawAlert', 'You cannot request more than your ' + source.toLowerCase() + ' balance of ' + money(sourceBalance) + '.', 'error');
          return;
        }
        if (!teacherPhone) { setAlert('#withdrawAlert', 'Enter a valid Ugandan teacher phone number for the payout, e.g. 0700123456.', 'error'); $('#withdrawTeacherPhone').focus(); return; }
        if (studentName.length < 2) { setAlert('#withdrawAlert', 'Enter your name so the reviewer can identify you.', 'error'); $('#withdrawStudentName').focus(); return; }
        setBusy(withdrawBtn, true, 'Sending request…');
        api('/api/users/' + encodeURIComponent(user.id) + '/withdrawal-request', {
          method: 'POST', body: {
            amount: amount, source: source, reason: reason || 'Personal withdrawal request',
            teacherPhone: teacherPhone, studentName: studentName
          }
        }).then(function (data) {
          setBusy(withdrawBtn, false, null, 'Request withdrawal');
          $('#withdrawAmount').value = '';
          $('#withdrawReason').value = '';
          $('#withdrawTeacherPhone').value = '';
          setAlert('#withdrawAlert', data.message || 'Withdrawal request submitted for review.', 'success');
          toast('Withdrawal request sent for review.', 'success');
          refreshStudent();
        }).catch(function (err) {
          setBusy(withdrawBtn, false, null, 'Request withdrawal');
          setAlert('#withdrawAlert', errorMessage(err), 'error');
        });
      });
    }

    refreshStudent();
  }

  /* ------------------------------------------------------------------ */
  /* Quiz-taking flow: one question at a time, teacher-set countdown   */
  /* ------------------------------------------------------------------ */

  var DEFAULT_QUESTION_SECONDS = 30;

  function questionSeconds(question, quiz) {
    var qTime = Number(question && (question.time_limit_seconds !== null ? question.time_limit_seconds : question.effective_time_limit_seconds));
    if (isFinite(qTime) && qTime > 0) return Math.max(5, Math.round(qTime));
    var quizTime = Number(quiz && quiz.default_time_limit_seconds);
    if (isFinite(quizTime) && quizTime > 0) return Math.max(5, Math.round(quizTime));
    return DEFAULT_QUESTION_SECONDS;
  }

  function paintQuizTimer(remaining, limit) {
    var label = $('#quizCountdown');
    var fill = $('#quizTimerFill');
    var timer = $('#quizTimer');
    var bar = $('#quizTimerBar');
    var max = Number(limit) > 0 ? Number(limit) : DEFAULT_QUESTION_SECONDS;
    var seconds = Math.max(0, Math.min(max, Number(remaining)));
    var urgentAt = Math.min(5, Math.max(2, Math.ceil(max * 0.15)));
    if (label) label.textContent = seconds + 's';
    if (fill) {
      fill.style.width = ((seconds / max) * 100) + '%';
      fill.classList.toggle('urgent', seconds <= urgentAt);
    }
    if (timer) timer.classList.toggle('urgent', seconds <= urgentAt);
    if (bar) bar.setAttribute('aria-valuenow', String(seconds));
  }

  function startQuizFlow(quiz, questions, attemptId, stake, onComplete) {
    var answers = [];
    for (var i = 0; i < questions.length; i += 1) answers.push('');
    quizAdvanceLock = false;
    quizState = {
      quiz: quiz,
      questions: questions,
      attemptId: attemptId,
      stake: stake,
      index: 0,
      answers: answers,
      questionTimes: [],
      questionLimit: questionSeconds(questions[0], quiz),
      remaining: 0,
      questionStartedAt: Date.now(),
      busy: false,
      onComplete: onComplete
    };
    renderQuizQuestion();
  }

  function renderQuizQuestion() {
    var st = quizState;
    if (!st) return;
    clearModalTimer();
    var q = st.questions[st.index];
    var total = st.questions.length;
    var current = st.answers[st.index] || '';
    var limit = questionSeconds(q, st.quiz);
    var totalSeconds = st.questions.reduce(function (sum, item) { return sum + questionSeconds(item, st.quiz); }, 0);

    var bodyHtml =
      '<div class="quiz-progress">' +
        '<span class="quiz-step">Question <strong id="quizStepNow">' + (st.index + 1) + '</strong> of <span id="quizStepTotal">' + total + '</span></span>' +
        '<span class="quiz-timer" id="quizTimer"><span>Time left</span><span class="quiz-timer-value" id="quizCountdown">' + limit + 's</span></span>' +
      '</div>' +
      '<div class="quiz-timer-bar" id="quizTimerBar" role="progressbar" aria-label="Time remaining for this question" aria-valuemin="0" aria-valuemax="' + limit + '" aria-valuenow="' + limit + '">' +
        '<div class="quiz-timer-fill" id="quizTimerFill"></div>' +
      '</div>' +
      '<div class="question">' +
        '<div class="question-text">' + esc(q.text) + '</div>' +
        '<div class="options" role="radiogroup" aria-label="Answer options">' +
          ['A', 'B', 'C', 'D'].map(function (key) {
            var text = q['option_' + key.toLowerCase()] || '';
            var id = 'quizOpt' + key;
            var selected = current === key;
            return '<label class="option' + (selected ? ' selected' : '') + '" for="' + id + '">' +
              '<input type="radio" id="' + id + '" name="quizOption" value="' + key + '"' + (selected ? ' checked' : '') + '>' +
              '<span class="option-key" aria-hidden="true">' + key + '</span>' +
              '<span>' + esc(text) + '</span>' +
            '</label>';
          }).join('') +
        '</div>' +
      '</div>' +
      '<div id="quizAlert" class="alert error" role="alert" hidden></div>';

    var isLast = st.index === total - 1;
    openModal({
      title: st.quiz.title || 'Quiz',
      subtitle: 'Staked ' + money(st.stake) + ' · question ' + (st.index + 1) + ' of ' + total +
        ' · ' + limit + 's for this question (teacher-set; ' + Math.max(1, Math.ceil(totalSeconds / 60)) + ' min total)',
      body: bodyHtml,
      footer: '<span class="foot-note">Unanswered questions time out and move on automatically.</span>' +
        '<button type="button" class="btn" id="quizNextBtn">' + (isLast ? 'Finish &amp; submit' : 'Next question') + '</button>',
      size: 'wide'
    });

    st.questionLimit = limit;
    st.remaining = limit;
    st.questionStartedAt = Date.now();
    paintQuizTimer(limit, limit);

    $$('input[name="quizOption"]').forEach(function (radio) {
      radio.addEventListener('change', function () {
        if (!quizState) return;
        if (radio.checked) {
          quizState.answers[quizState.index] = radio.value;
          $$('.option').forEach(function (opt) { opt.classList.remove('selected'); });
          var label = radio.closest ? radio.closest('.option') : radio.parentNode;
          if (label && label.classList) label.classList.add('selected');
        }
      });
    });

    var nextBtn = $('#quizNextBtn');
    if (nextBtn) nextBtn.addEventListener('click', function () { advanceQuiz(false); });

    clearModalTimer();
    modalTimer = window.setInterval(quizTick, 1000);
  }

  function quizTick() {
    var st = quizState;
    if (!st || st.busy) return;
    if (st.remaining > 0) {
      st.remaining -= 1;
      paintQuizTimer(st.remaining, st.questionLimit);
    }
    if (st.remaining <= 0) {
      /* Timeout: auto-advance (answer may stay blank). */
      advanceQuiz(true);
    }
  }

  function advanceQuiz(auto) {
    var st = quizState;
    if (!st || st.busy) return;
    if (quizAdvanceLock) return;
    quizAdvanceLock = true;
    window.setTimeout(function () { quizAdvanceLock = false; }, 400);

    clearModalTimer();
    var idx = st.index;

    if (auto) {
      st.questionTimes[idx] = (Number(st.questionLimit) || DEFAULT_QUESTION_SECONDS) * 1000;
    } else {
      var checked = document.querySelector('input[name="quizOption"]:checked');
      if (checked) st.answers[idx] = checked.value;
      st.questionTimes[idx] = Math.min((Number(st.questionLimit) || DEFAULT_QUESTION_SECONDS) * 1000, Math.max(0, Date.now() - st.questionStartedAt));
    }

    if (idx >= st.questions.length - 1) {
      submitQuizAttempt();
      return;
    }
    st.index = idx + 1;
    renderQuizQuestion();
  }

  function submitQuizAttempt() {
    var st = quizState;
    if (!st) return;
    st.busy = true;
    clearModalTimer();

    openModal({
      title: 'Grading your attempt',
      subtitle: st.quiz.title || 'Quiz',
      body: '<div class="empty"><strong>Grading your answers…</strong>Checking your responses and settling your stake.</div>',
      footer: ''
    });

    api('/api/quiz/submit', {
      method: 'POST',
      body: { attemptId: st.attemptId, answers: st.answers, questionTimes: st.questionTimes }
    }).then(function (data) {
      if (quizState === st) quizState = null;
      showQuizResult(st.quiz, st.attemptId, data);
      if (typeof st.onComplete === 'function') st.onComplete();
    }).catch(function (err) {
      st.busy = false;
      if (quizState !== st) return;
      openModal({
        title: 'Submission problem',
        subtitle: st.quiz.title || 'Quiz',
        body: '<div id="quizSubmitAlert" class="alert error" role="alert">' + esc(errorMessage(err)) + '</div>' +
          '<p class="small muted">Your answers are still held here. Retry submitting this attempt, or close and contact your teacher if the problem continues.</p>',
        footer: '<button type="button" class="btn outline" data-modal-close>Close</button><button type="button" class="btn" id="quizRetryBtn">Retry submission</button>'
      });
      var retry = $('#quizRetryBtn');
      if (retry) retry.addEventListener('click', function () { submitQuizAttempt(); });
    });
  }

  function showQuizResult(quiz, attemptId, data) {
    var r = (data && data.result) || {};
    var score = Number(data && data.score !== undefined ? data.score : r.score);
    if (!isFinite(score)) score = 0;
    var scoreClass = score >= 60 ? 'green' : score > 40 ? 'gold' : 'red';
    var saved = Number(r.redirectedToSavings || r.savingsRedirected || 0);

    var noteHtml;
    if (saved > 0) {
      noteHtml = '<div class="alert warning"><div><strong>Savings redirect:</strong> This weak attempt moved ' + esc(money(saved)) +
        ' of your ' + esc(money(r.stake)) + ' stake into your savings wallet after a ' + esc(money(r.fee)) +
        ' platform fee. Protected savings now holds ' + esc(money(r.newSavingsBalance)) + '.</div></div>';
    } else if (Number(r.fee || 0) > 0) {
      noteHtml = '<div class="alert success"><div><strong>Payout complete.</strong> ' + esc(money(r.payout)) +
        ' was credited to your play balance after a ' + esc(money(r.fee)) + ' developer fee (10% of profit).</div></div>';
    } else {
      noteHtml = '<div class="alert success"><div><strong>Stake returned.</strong> Your ' + esc(money(r.stake)) + ' stake is back in your play balance.</div></div>';
    }

    var payoutText = saved > 0
      ? 'UGX 0 (redirected to savings)'
      : money(r.payout) + (r.multiplier > 1 ? ' (' + r.multiplier + '× minus fee)' : r.multiplier === 1 ? ' (1× stake returned)' : '');

    var bodyHtml =
      '<div class="result-hero">' +
        '<div class="result-score ' + scoreClass + '">' + esc(score) + '%</div>' +
        '<div class="result-label">Attempt graded</div>' +
        '<p class="small muted mt-2">' + esc(data && data.correctAnswers !== undefined ? data.correctAnswers : (r.multiplier !== undefined ? '' : '')) +
          (data && data.totalQuestions ? ' of ' + esc(data.totalQuestions) + ' answers correct' : '') + '</p>' +
      '</div>' +
      '<div class="result-rows">' +
        '<div class="result-row"><span>Quiz</span><strong>' + esc((quiz && quiz.title) || r.quizTitle || 'Quiz') + '</strong></div>' +
        '<div class="result-row"><span>Stake</span><strong>' + esc(money(r.stake)) + '</strong></div>' +
        '<div class="result-row"><span>Payout</span><strong>' + esc(payoutText) + '</strong></div>' +
        '<div class="result-row"><span>Developer / platform fee</span><strong>' + esc(money(r.fee)) + '</strong></div>' +
        '<div class="result-row"><span>New play balance</span><strong>' + esc(money(r.newPlayBalance)) + '</strong></div>' +
        '<div class="result-row"><span>Savings balance</span><strong>' + esc(money(r.newSavingsBalance)) + '</strong></div>' +
      '</div>' +
      noteHtml;

    openModal({
      title: 'Attempt graded',
      subtitle: (quiz && quiz.title) || r.quizTitle || 'Quiz result',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" id="resultLeaderboardBtn">Class leaderboard</button><button type="button" class="btn" data-modal-close>Close</button>',
      size: ''
    });
    var resultLbBtn = $('#resultLeaderboardBtn');
    if (resultLbBtn) {
      resultLbBtn.addEventListener('click', function () {
        openQuizLeaderboard((quiz && quiz.id) || r.quiz_id, (quiz && quiz.title) || r.quizTitle || 'Quiz');
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Class leaderboard modal (students + staff)                          */
  /* ------------------------------------------------------------------ */

  function openQuizLeaderboard(quizId, quizTitle) {
    if (!quizId) { toast('Leaderboard is unavailable for this quiz.', 'error'); return; }
    openModal({
      title: 'Class leaderboard',
      subtitle: quizTitle || 'Quiz',
      body: '<div class="empty"><strong>Loading leaderboard…</strong>Ranking students in the class who attempted this quiz.</div>',
      footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
      size: 'wide'
    });
    api('/api/quiz/quizzes/' + encodeURIComponent(quizId) + '/leaderboard').then(function (data) {
      var entries = Array.isArray(data.entries) ? data.entries : [];
      var classLabel = data.classLabel || data.className || 'Class';
      var tableHtml;
      if (!entries.length) {
        tableHtml = '<div class="empty"><strong>No attempts yet</strong>No student in ' + esc(classLabel) +
          ' has completed this quiz yet. Be the first to set the pace.</div>';
      } else {
        tableHtml = '<div class="table-wrap"><table class="table">' +
          '<thead><tr><th>Rank</th><th>Student</th><th class="num">Score</th><th class="num">Correct</th><th>Submitted</th></tr></thead>' +
          '<tbody>' + entries.map(function (row) {
            var tone = Number(row.score) >= 60 ? 'green' : Number(row.score) > 40 ? 'gold' : 'red';
            return '<tr' + (row.isCurrentStudent ? ' class="leader-current"' : '') + '>' +
              '<td><span class="cell-main">#' + esc(row.rank) + '</span></td>' +
              '<td><div class="cell-main">' + esc(row.student_name) + (row.isCurrentStudent ? ' <span class="badge primary">You</span>' : '') + '</div>' +
                '<div class="cell-sub">' + esc(row.class_name || classLabel) + '</div></td>' +
              '<td class="num"><span class="badge ' + tone + '">' + esc(Number(row.score || 0)) + '%</span></td>' +
              '<td class="num">' + esc(row.correct_answers) + '/' + esc(row.total_questions) + '</td>' +
              '<td class="nowrap">' + esc(shortDateTime(row.submitted_at)) + '</td>' +
            '</tr>';
          }).join('') + '</tbody>' +
        '</table></div>';
      }
      var rankLine = data.currentStudentRank
        ? '<p class="small muted mt-3">Your rank in ' + esc(classLabel) + ': <strong>#' + esc(data.currentStudentRank) +
          '</strong> of ' + esc(entries.length) + ' attempt' + (entries.length === 1 ? '' : 's') + '.</p>'
        : '';
      openModal({
        title: 'Class leaderboard',
        subtitle: quizTitle || 'Quiz',
        body: '<div class="row"><span class="badge primary">' + esc(classLabel) + '</span>' +
          '<span class="badge neutral">' + esc(entries.length) + ' student attempt' + (entries.length === 1 ? '' : 's') + '</span></div>' +
          '<div class="mt-3">' + tableHtml + '</div>' + rankLine,
        footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
        size: 'wide'
      });
    }).catch(function (err) {
      openModal({
        title: 'Class leaderboard',
        subtitle: quizTitle || 'Quiz',
        body: '<div class="alert error" role="alert">' + esc(errorMessage(err)) + '</div>',
        footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
        size: 'wide'
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Parent portal                                                       */
  /* ------------------------------------------------------------------ */

  function initParent() {
    var user = portalSetup(['PARENT']);
    if (!user) return;

    var state = {
      user: user, children: [], childWallets: {}, selectedChildId: null,
      requests: [], transactions: [], chatMessages: [], loadToken: 0
    };
    var parentName = String(user.username || 'Parent').split(' ')[0];
    setText('#parentGreeting', 'Welcome, ' + parentName + '.');
    setText('#parentHeroMeta', (user.school_name || 'Your school') + ' · Parent account');

    function sameId(a, b) { return String(a) === String(b); }
    function selectedChild() {
      return state.children.find(function (c) { return sameId(c.id, state.selectedChildId); }) || null;
    }

    function renderStats() {
      var wallets = Object.keys(state.childWallets).map(function (k) { return state.childWallets[k]; }).filter(Boolean);
      var totalPlay = wallets.reduce(function (sum, w) { return sum + Number(w.play_balance || 0); }, 0);
      var totalSavings = wallets.reduce(function (sum, w) { return sum + Number(w.savings_balance || 0); }, 0);
      var pending = state.requests.filter(function (r) { return r.status === 'PENDING'; }).length;
      setText('#parentStatChildren', String(state.children.length));
      setText('#parentStatPlay', money(totalPlay));
      setText('#parentStatSavings', money(totalSavings));
      setText('#parentStatPending', String(pending));
      renderDonutCard([
        { label: 'Play balances', value: totalPlay, display: money(totalPlay), color: 'var(--chart-purple)' },
        { label: 'Protected savings', value: totalSavings, display: money(totalSavings), color: 'var(--chart-green)' }
      ], money(totalPlay + totalSavings), 'Family total');
      renderDashboardCalendar(state.requests.map(function (r) { return r.created_at; }), 'Withdrawal requests this month.');
    }

    function renderChildren() {
      var wrap = $('#childrenList');
      if (!wrap) return;
      if (!state.children.length) {
        wrap.innerHTML = '<div class="empty"><strong>No linked children yet</strong>Ask your school administrator to link a student to your parent account.</div>';
        return;
      }
      wrap.innerHTML = state.children.map(function (c) {
        var wallet = state.childWallets[String(c.id)] || {};
        return '<button type="button" class="child-card' + (sameId(c.id, state.selectedChildId) ? ' active' : '') + '" data-child-id="' + esc(c.id) + '" aria-pressed="' + (sameId(c.id, state.selectedChildId) ? 'true' : 'false') + '">' +
          '<span class="avatar green" aria-hidden="true">' + esc(initials(c.username)) + '</span>' +
          '<span class="child-copy">' +
            '<span class="child-name">' + esc(c.username) + '</span>' +
            '<span class="child-meta">' + esc(c.class_name || 'Student') + ' · ' + esc(c.email || '') + '</span>' +
          '</span>' +
          '<span class="child-balance">Play<strong>' + esc(money(wallet.play_balance)) + '</strong></span>' +
        '</button>';
      }).join('');
      $$('.child-card', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () { selectChild(btn.getAttribute('data-child-id')); });
      });
    }

    function renderNoChild() {
      setText('#selectedChildName', 'No child selected');
      setText('#selectedChildMeta', 'Link a child to your account to view wallets, chat and withdrawal requests.');
      setText('#selectedChildAvatar', '?');
      setText('#childPlay', money(0));
      setText('#childSavings', money(0));
      var txBody = $('#childTxBody');
      if (txBody) txBody.innerHTML = '<tr><td colspan="5"><div class="empty">No transactions to show yet.</div></td></tr>';
      var thread = $('#chatThread');
      if (thread) thread.innerHTML = '<div class="chat-empty">No linked child selected.</div>';
      var depositBtn = $('#depositBtn');
      if (depositBtn) depositBtn.disabled = true;
      var chatInput = $('#chatInput');
      if (chatInput) chatInput.disabled = true;
      var chatSend = $('#chatSendBtn');
      if (chatSend) chatSend.disabled = true;
      setText('#chatTitle', 'Family chat');
    }

    function renderChildWallet() {
      var child = selectedChild();
      if (!child) { renderNoChild(); return; }
      var wallet = state.childWallets[String(child.id)] || {};
      setText('#selectedChildName', child.username || 'Student');
      setText('#selectedChildMeta', (child.class_name ? child.class_name + ' · ' : '') + (child.email || ''));
      setText('#selectedChildAvatar', initials(child.username));
      setText('#childPlay', money(wallet.play_balance));
      setText('#childSavings', money(wallet.savings_balance));
      var depositBtn = $('#depositBtn');
      if (depositBtn) depositBtn.disabled = false;
      var chatInput = $('#chatInput');
      if (chatInput) chatInput.disabled = false;
      var chatSend = $('#chatSendBtn');
      if (chatSend) chatSend.disabled = false;
      setText('#chatTitle', 'Chat with ' + String(child.username || 'child').split(' ')[0]);
    }

    function txTone(type) {
      var t = String(type || '').toUpperCase();
      if (t === 'DEPOSIT' || t === 'QUIZ_PAYOUT' || t === 'WIN') return 'green';
      if (t === 'WITHDRAWAL') return 'red';
      if (t === 'DEV_FEE' || t === 'SAVINGS_REDIRECT') return 'gold';
      return 'primary';
    }

    function renderTransactions() {
      var body = $('#childTxBody');
      if (!body) return;
      if (!state.transactions.length) {
        body.innerHTML = '<tr><td colspan="5"><div class="empty">No wallet transactions yet. Deposits, stakes and payouts will appear here.</div></td></tr>';
        return;
      }
      body.innerHTML = state.transactions.map(function (t) {
        return '<tr>' +
          '<td class="nowrap">' + esc(shortDate(t.timestamp)) + '</td>' +
          '<td><span class="badge ' + txTone(t.trans_type) + '">' + esc(titleCase(t.trans_type)) + '</span></td>' +
          '<td><div class="cell-main">' + esc(t.description || '—') + '</div>' + (t.reference_text ? '<div class="cell-sub">Ref: ' + esc(t.reference_text) + '</div>' : '') + '</td>' +
          '<td class="num strong">' + esc(money(t.amount)) + '</td>' +
          '<td class="num">' + esc(money(t.balance_after)) + '</td>' +
        '</tr>';
      }).join('');
    }

    function renderRequests() {
      var wrap = $('#parentRequests');
      if (!wrap) return;
      if (!state.requests.length) {
        wrap.innerHTML = '<div class="empty"><strong>No withdrawal requests</strong>When your child asks to withdraw from their play balance or protected savings, it will appear here for approval.</div>';
        return;
      }
      wrap.innerHTML = state.requests.map(function (r) {
        var pending = r.status === 'PENDING';
        var approved = r.status === 'APPROVED';
        var source = String(r.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'Savings' : 'Play';
        var gross = Number(r.amount || 0);
        var fee = Number(r.fee || 0) || Math.round(gross * 0.1 * 100) / 100;
        var net = r.net_amount !== undefined && r.net_amount !== null ? Number(r.net_amount) : Math.round((gross - fee) * 100) / 100;
        var actions = '';
        if (pending) {
          actions = '<div class="request-actions">' +
            '<button type="button" class="btn forest sm js-review-action" data-request-id="' + esc(r.id) + '" data-action="approve">Approve</button>' +
            '<button type="button" class="btn outline-danger sm js-review-action" data-request-id="' + esc(r.id) + '" data-action="reject">Reject</button>' +
          '</div>';
        } else if (approved) {
          actions = '<div class="request-actions">' +
            '<button type="button" class="btn sm js-payout-action" data-request-id="' + esc(r.id) + '">Record manual payout</button>' +
            '<span class="help">Gross was deducted at approval. Pay the net ' + esc(money(net)) + ' outside the app (mobile money or cash), then record it here as paid; the 10% developer fee ' + esc(money(fee)) + ' is retained.</span>' +
          '</div>';
        }
        return '<div class="request-card">' +
          '<div class="request-top">' +
            '<div>' +
              '<div class="row"><span class="avatar sm green" aria-hidden="true">' + esc(initials(r.student_name)) + '</span><span class="strong">' + esc(r.student_name || 'Student') + '</span><span class="badge neutral">' + source + '</span></div>' +
              '<div class="request-amount mt-2">' + esc(money(gross)) + '</div>' +
              '<div class="request-meta">' + esc(r.reason || 'No reason given') + ' - Requested ' + esc(shortDateTime(r.created_at)) + (r.teacher_phone ? ' - Payout to ' + esc(r.teacher_phone) : '') + '</div>' +
            '</div>' +
            statusBadge(r.status) +
          '</div>' +
          (r.reviewer_note ? '<div class="request-meta mt-2"><strong>Note:</strong> ' + esc(r.reviewer_note) + (r.reviewed_at ? ' - ' + esc(shortDateTime(r.reviewed_at)) : '') + '</div>' : '') +
          actions +
        '</div>';
      }).join('');
      $$('.js-review-action', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-request-id');
          var reqItem = state.requests.find(function (r) { return sameId(r.id, id); });
          if (reqItem) openReviewModal(reqItem, btn.getAttribute('data-action'));
        });
      });
      $$('.js-payout-action', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var id = btn.getAttribute('data-request-id');
          var reqItem = state.requests.find(function (r) { return sameId(r.id, id); });
          if (reqItem) openPayoutModal(reqItem);
        });
      });
    }

    function renderChat() {
      var thread = $('#chatThread');
      if (!thread) return;
      var child = selectedChild();
      if (!child) { thread.innerHTML = '<div class="chat-empty">Select a linked child to start chatting.</div>'; return; }
      if (!state.chatMessages.length) {
        thread.innerHTML = '<div class="chat-empty">No messages yet.<br>Say hello to ' + esc(String(child.username || 'your child').split(' ')[0]) + ' — only linked parents and children can see this chat.</div>';
        return;
      }
      thread.innerHTML = state.chatMessages.map(function (m) {
        var mine = m.isSender === true;
        return '<div class="bubble' + (mine ? ' me' : '') + '">' + esc(m.message) +
          '<span class="bubble-meta">' + (mine ? 'You' : esc(String(child.username || 'Child').split(' ')[0])) + ' · ' + esc(shortDateTime(m.timestamp)) + '</span></div>';
      }).join('');
      thread.scrollTop = thread.scrollHeight;
    }

    function selectChild(childId) {
      var child = state.children.find(function (c) { return sameId(c.id, childId); });
      if (!child) { state.selectedChildId = null; renderChildren(); renderNoChild(); return; }
      state.selectedChildId = child.id;
      state.transactions = [];
      state.chatMessages = [];
      renderChildren();
      renderChildWallet();
      renderTransactions();
      renderChat();

      var token = ++state.loadToken;
      Promise.all([
        api('/api/wallet/' + encodeURIComponent(child.id) + '/transactions'),
        api('/api/chat/messages/' + encodeURIComponent(child.id))
      ]).then(function (results) {
        if (token !== state.loadToken) return;
        state.transactions = Array.isArray(results[0]) ? results[0] : [];
        state.chatMessages = Array.isArray(results[1]) ? results[1] : [];
        renderTransactions();
        renderChat();
      }).catch(function (err) {
        if (token !== state.loadToken) return;
        toast(errorMessage(err), 'error');
      });
    }

    function refreshParent() {
      return api('/api/users/' + encodeURIComponent(user.id) + '/children').then(function (children) {
        state.children = Array.isArray(children) ? children : [];
        var walletRequests = state.children.map(function (c) {
          return api('/api/users/' + encodeURIComponent(c.id) + '/wallet').catch(function () { return null; });
        });
        return Promise.all([Promise.all(walletRequests), api('/api/users/' + encodeURIComponent(user.id) + '/withdrawal-requests')]);
      }).then(function (results) {
        var wallets = results[0] || [];
        state.childWallets = {};
        state.children.forEach(function (c, index) {
          if (wallets[index]) state.childWallets[String(c.id)] = wallets[index];
        });
        state.requests = Array.isArray(results[1]) ? results[1] : [];
        if (!state.selectedChildId || !state.children.some(function (c) { return sameId(c.id, state.selectedChildId); })) {
          state.selectedChildId = state.children.length ? state.children[0].id : null;
        }
        renderStats();
        renderRequests();
        if (state.selectedChildId) selectChild(state.selectedChildId);
        else { renderChildren(); renderNoChild(); }
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    function openDepositModal() {
      var child = selectedChild();
      if (!child) { toast('Select a linked child first.', 'error'); return; }
      var wallet = state.childWallets[String(child.id)] || {};
      var bodyHtml =
        '<div class="stack-sm">' +
          '<div class="row">' +
            '<span class="avatar green" aria-hidden="true">' + esc(initials(child.username)) + '</span>' +
            '<div class="grow"><div class="strong">' + esc(child.username) + '</div><div class="tiny muted">' + esc(child.class_name || 'Student') + ' · Play balance ' + esc(money(wallet.play_balance)) + '</div></div>' +
          '</div>' +
          '<div id="depositAlert" class="alert error" role="alert" hidden></div>' +
          '<div class="field">' +
            '<label for="depositAmount">Amount</label>' +
            '<div class="input-prefix-wrap"><span class="input-prefix">UGX</span><input id="depositAmount" class="input" type="number" inputmode="numeric" min="100" step="100" value="1000" data-autofocus></div>' +
            '<span class="help">Deposits credit the play balance with the net amount after a 10% developer fee. You will be redirected to NardoPay secure checkout to complete payment; the wallet is credited only after NardoPay confirms with a verified webhook.</span>' +
          '</div>' +
          '<div class="row" aria-label="Quick deposit amounts">' +
            '<button type="button" class="chip js-deposit-quick" data-amount="1000">UGX 1,000</button>' +
            '<button type="button" class="chip js-deposit-quick" data-amount="5000">UGX 5,000</button>' +
            '<button type="button" class="chip js-deposit-quick" data-amount="10000">UGX 10,000</button>' +
          '</div>' +
        '</div>';
      openModal({
        title: 'Deposit via NardoPay',
        subtitle: (child.username || 'Child') + ' · NardoPay checkout',
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="depositConfirmBtn">Continue to NardoPay</button>'
      });
      $$('.js-deposit-quick').forEach(function (chip) {
        chip.addEventListener('click', function () { $('#depositAmount').value = chip.getAttribute('data-amount'); });
      });
      $('#depositConfirmBtn').addEventListener('click', function () {
        var amount = Number(val('depositAmount'));
        setAlert('#depositAlert', '');
        if (!isFinite(amount) || amount <= 0) { setAlert('#depositAlert', 'Enter a deposit amount greater than 0.', 'error'); return; }
        if (amount > 10000000) { setAlert('#depositAlert', 'Deposits cannot exceed UGX 10,000,000.', 'error'); return; }
        var btn = $('#depositConfirmBtn');
        setBusy(btn, true, 'Opening NardoPay...');
        api('/api/payments/nardo-deposit', { method: 'POST', body: { userId: child.id, amount: amount, currency: 'UGX' } })
          .then(function (data) {
            setBusy(btn, false, null, 'Continue to NardoPay');
            if (startNardoPayCheckout(data, child.id)) return;
            setAlert('#depositAlert', (data && data.message) || 'NardoPay did not return a checkout link.', 'error');
          })
          .catch(function (err) {
            setBusy(btn, false, null, 'Continue to NardoPay');
            setAlert('#depositAlert', errorMessage(err), 'error');
          });
      });
    }

    function openPayoutModal(reqItem) {
      var gross = Number(reqItem.amount || 0);
      var fee = Math.round(gross * 0.1 * 100) / 100;
      var net = Math.round((gross - fee) * 100) / 100;
      var source = String(reqItem.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'protected savings' : 'play balance';
      var defaultPhone = reqItem.teacher_phone || user.phone_number || '';
      var bodyHtml =
        '<div class="stack-sm">' +
          '<div class="row">' +
            '<span class="avatar green" aria-hidden="true">' + esc(initials(reqItem.student_name)) + '</span>' +
            '<div class="grow"><div class="strong">' + esc(reqItem.student_name || 'Student') + '</div><div class="tiny muted">' + esc(reqItem.student_class || 'Student') + ' - request #' + esc(reqItem.id) + '</div></div>' +
            '<span class="request-amount">' + esc(money(gross)) + '</span>' +
          '</div>' +
          '<div class="fee-box">' +
            '<div><strong>Gross approved:</strong> ' + esc(money(gross)) + ' (deducted from ' + esc(source) + ' at approval)</div>' +
            '<div><strong>Developer fee (10%):</strong> ' + esc(money(fee)) + ' retained by the platform</div>' +
            '<div><strong>Net payout to phone:</strong> ' + esc(money(net)) + '</div>' +
          '</div>' +
          '<p class="small muted">Pay the net amount outside the app (mobile money or cash) to this phone number, then record it here as paid. The 10% developer fee is retained by the platform. An optional transaction reference is saved for audit.</p>' +
          '<div id="payoutAlert" class="alert error" role="alert" hidden></div>' +
          '<div class="field">' +
            '<label for="payoutPhone">Teacher / payout phone number</label>' +
            '<input id="payoutPhone" class="input" type="tel" inputmode="tel" autocomplete="tel" placeholder="e.g. 0700123456" value="' + esc(defaultPhone) + '" data-autofocus>' +
            '<span class="help">Defaults to the teacher phone your child submitted. Ugandan numbers like 0700123456 or +256700123456 are accepted.</span>' +
          '</div>' +
          '<div class="field">' +
            '<label for="payoutReference">Transaction reference <span class="optional">(optional)</span></label>' +
            '<input id="payoutReference" class="input" type="text" maxlength="120" placeholder="e.g. mobile money transaction ID">' +
            '<span class="help">Saved with the payout record for audit. Leave blank to use the request reference.</span>' +
          '</div>' +
        '</div>';
      openModal({
        title: 'Record manual payout',
        subtitle: (reqItem.student_name || 'Student') + ' - withdrawal request #' + reqItem.id,
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn forest" id="payoutConfirmBtn">Record payout</button>',
        size: ''
      });
      $('#payoutConfirmBtn').addEventListener('click', function () {
        var phoneRaw = val('payoutPhone');
        var phone = normalizePhone(phoneRaw);
        var reference = val('payoutReference');
        setAlert('#payoutAlert', '');
        if (!phone) { setAlert('#payoutAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error'); $('#payoutPhone').focus(); return; }
        var btn = $('#payoutConfirmBtn');
        setBusy(btn, true, 'Recording payout...');
        api('/api/payments/withdraw-requests/' + encodeURIComponent(reqItem.id) + '/payout', {
          method: 'POST', body: { phone: phone, reference: reference }
        }).then(function (data) {
          setBusy(btn, false, null, 'Record payout');
          closeModal();
          toast(data.message || 'Withdrawal payout recorded as paid.', 'success');
          refreshParent();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Record payout');
          setAlert('#payoutAlert', errorMessage(err), 'error');
        });
      });
    }

    function openReviewModal(reqItem, action) {
      var isApprove = action === 'approve';
      var source = String(reqItem.source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'protected savings' : 'play balance';
      var gross = Number(reqItem.amount || 0);
      var fee = Math.round(gross * 0.1 * 100) / 100;
      var net = Math.round((gross - fee) * 100) / 100;
      var bodyHtml =
        '<div class="stack-sm">' +
          '<div class="row">' +
            '<span class="avatar green" aria-hidden="true">' + esc(initials(reqItem.student_name)) + '</span>' +
            '<div class="grow"><div class="strong">' + esc(reqItem.student_name || 'Student') + '</div><div class="tiny muted">' + esc(reqItem.student_class || 'Student') + ' - ' + esc(source) + '</div></div>' +
            '<span class="request-amount">' + esc(money(gross)) + '</span>' +
          '</div>' +
          '<div class="fee-box"><strong>Reason given:</strong> ' + esc(reqItem.reason || 'No reason given') + '</div>' +
          '<p class="small muted">' + (isApprove
            ? 'Approving deducts ' + esc(money(gross)) + ' from ' + esc(reqItem.student_name || 'the student') + '\'s ' + esc(source) + ' immediately and holds the request as APPROVED. The 10% developer fee (' + esc(money(fee)) + ') is retained and the net ' + esc(money(net)) + ' is ready to pay out manually to the teacher\'s phone' + (reqItem.teacher_phone ? ' (' + esc(reqItem.teacher_phone) + ')' : '') + ' or a number you choose.'
            : 'Rejecting leaves the student\'s ' + esc(source) + ' unchanged. Add a short reason so they understand your decision.') + '</p>' +
          '<div id="reviewAlert" class="alert error" role="alert" hidden></div>' +
          '<div class="field">' +
            '<label for="reviewReason">' + (isApprove ? 'Note to student <span class="optional">(optional)</span>' : 'Reason for rejection') + '</label>' +
            '<textarea id="reviewReason" class="textarea" rows="3" maxlength="300" placeholder="' + (isApprove ? 'e.g. Approved for school supplies' : 'e.g. Save this amount for next term') + '"></textarea>' +
          '</div>' +
        '</div>';
      openModal({
        title: isApprove ? 'Approve withdrawal' : 'Reject withdrawal',
        subtitle: 'Withdrawal request #' + reqItem.id,
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn ' + (isApprove ? 'forest' : 'danger') + '" id="reviewConfirmBtn">' + (isApprove ? 'Approve request' : 'Reject request') + '</button>',
        size: ''
      });
      $('#reviewConfirmBtn').addEventListener('click', function () {
        var note = val('reviewReason');
        setAlert('#reviewAlert', '');
        if (!isApprove && note.length < 2) {
          setAlert('#reviewAlert', 'Add a short reason for rejecting this request.', 'error');
          $('#reviewReason').focus();
          return;
        }
        var btn = $('#reviewConfirmBtn');
        setBusy(btn, true, isApprove ? 'Approving...' : 'Rejecting...');
        api('/api/payments/withdraw-requests/' + encodeURIComponent(reqItem.id) + (isApprove ? '/approve' : '/reject'), {
          method: 'POST', body: { reason: note }
        }).then(function (data) {
          setBusy(btn, false, null, isApprove ? 'Approve request' : 'Reject request');
          closeModal();
          toast(data.message || (isApprove ? 'Withdrawal approved.' : 'Withdrawal rejected.'), 'success');
          var approvedId = reqItem.id;
          refreshParent().then(function () {
            if (!isApprove) return;
            var updated = state.requests.find(function (r) { return sameId(r.id, approvedId); });
            if (updated && updated.status === 'APPROVED') openPayoutModal(updated);
          });
        }).catch(function (err) {
          setBusy(btn, false, null, isApprove ? 'Approve request' : 'Reject request');
          setAlert('#reviewAlert', errorMessage(err), 'error');
        });
      });
    }

    function sendChat(event) {
      if (event) event.preventDefault();
      var child = selectedChild();
      if (!child) return;
      var input = $('#chatInput');
      var message = String((input && input.value) || '').trim();
      if (!message) { toast('Type a message before sending.', 'error'); return; }
      var btn = $('#chatSendBtn');
      setBusy(btn, true, 'Sending…');
      api('/api/chat/messages', { method: 'POST', body: { receiverId: child.id, message: message } })
        .then(function () {
          setBusy(btn, false, null, 'Send');
          if (input) input.value = '';
          return api('/api/chat/messages/' + encodeURIComponent(child.id));
        })
        .then(function (messages) {
          if (!sameId(state.selectedChildId, child.id)) return;
          state.chatMessages = Array.isArray(messages) ? messages : [];
          renderChat();
        })
        .catch(function (err) {
          setBusy(btn, false, null, 'Send');
          toast(errorMessage(err), 'error');
        });
    }

    var depositBtn = $('#depositBtn');
    if (depositBtn) depositBtn.addEventListener('click', openDepositModal);
    var refreshBtn = $('#refreshRequestsBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { refreshParent(); toast('Refreshing family overview…', 'info'); });
    var chatForm = $('#chatForm');
    if (chatForm) chatForm.addEventListener('submit', sendChat);
    var chatRefresh = $('#chatRefreshBtn');
    if (chatRefresh) {
      chatRefresh.addEventListener('click', function () {
        var child = selectedChild();
        if (!child) return;
        api('/api/chat/messages/' + encodeURIComponent(child.id)).then(function (messages) {
          if (!sameId(state.selectedChildId, child.id)) return;
          state.chatMessages = Array.isArray(messages) ? messages : [];
          renderChat();
        }).catch(function (err) { toast(errorMessage(err), 'error'); });
      });
    }

    refreshParent().then(function () {
      checkPendingDeposit(state.children.map(function (c) { return c.id; }), function () {
        refreshParent();
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Shared: reset-password modal (admin / school admin)                 */
  /* ------------------------------------------------------------------ */

  function openResetPasswordModal(targetUser, onDone) {
    var bodyHtml =
      '<div class="stack-sm">' +
        '<div class="row">' +
          '<span class="avatar" aria-hidden="true">' + esc(initials(targetUser.username)) + '</span>' +
          '<div class="grow"><div class="strong">' + esc(targetUser.username || 'User') + '</div>' +
          '<div class="tiny muted">' + esc(targetUser.email || '') + ' · ' + esc(roleLabel(targetUser.role)) + '</div></div>' +
        '</div>' +
        '<div class="field">' +
          '<label for="adminResetPassword">New password</label>' +
          '<input id="adminResetPassword" class="input" type="password" autocomplete="new-password" minlength="8" placeholder="At least 8 characters" data-autofocus>' +
          '<span class="help">Share the new password with the user privately. They can change it again later.</span>' +
        '</div>' +
        '<div id="resetPwAlert" class="alert error" role="alert" hidden></div>' +
      '</div>';
    openModal({
      title: 'Reset password',
      subtitle: 'Set a new password for this account',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn danger" id="resetPwConfirmBtn">Reset password</button>',
      size: ''
    });
    $('#resetPwConfirmBtn').addEventListener('click', function () {
      var newPassword = val('adminResetPassword');
      setAlert('#resetPwAlert', '');
      if (newPassword.length < 8) {
        setAlert('#resetPwAlert', 'New password must be at least 8 characters long.', 'error');
        $('#adminResetPassword').focus();
        return;
      }
      var btn = $('#resetPwConfirmBtn');
      setBusy(btn, true, 'Resetting…');
      api('/api/auth/users/' + encodeURIComponent(targetUser.id) + '/reset-password', {
        method: 'POST', body: { newPassword: newPassword }
      }).then(function (data) {
        setBusy(btn, false, null, 'Reset password');
        closeModal();
        toast(data.message || 'Password reset successfully.', 'success');
        if (typeof onDone === 'function') onDone();
      }).catch(function (err) {
        setBusy(btn, false, null, 'Reset password');
        setAlert('#resetPwAlert', errorMessage(err), 'error');
      });
    });
  }

  function openPreviewQuizModal(quiz) {
    api('/api/quiz/quizzes/' + encodeURIComponent(quiz.id) + '/questions').then(function (data) {
      var questions = (data && data.questions) || [];
      var bodyHtml = '';
      if (!questions.length) {
        bodyHtml = '<div class="empty"><strong>No questions</strong>This quiz has no questions yet.</div>';
      } else {
        bodyHtml = questions.map(function (q, index) {
          return '<div class="quiz-preview-q">' +
            '<div class="question-text">' + (index + 1) + '. ' + esc(q.text) + '</div>' +
            '<ol type="A">' +
              ['a', 'b', 'c', 'd'].map(function (k) { return '<li>' + esc(q['option_' + k] || '') + '</li>'; }).join('') +
            '</ol>' +
            '<span class="badge green answer-key">Correct answer: ' + esc(q.correct_option || '—') + '</span>' +
          '</div>';
        }).join('');
      }
      openModal({
        title: quiz.title || 'Quiz preview',
        subtitle: questions.length + ' questions - ' + (quiz.subject_name || 'General') + ' - ' + (Number(quiz.default_time_limit_seconds) > 0 ? Number(quiz.default_time_limit_seconds) : 30) + 's default per question',
        body: '<div class="stack-sm">' + bodyHtml + '</div>',
        footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
        size: 'wide'
      });
    }).catch(function (err) {
      toast(errorMessage(err), 'error');
    });
  }

  /* ------------------------------------------------------------------ */
  /* Teacher portal                                                       */
  /* ------------------------------------------------------------------ */

  function initTeacher() {
    var user = portalSetup(['TEACHER']);
    if (!user) return;

    var state = { user: user, subjects: [], quizzes: [], users: [] };
    var schoolCode = String(user.school_code || '');
    var firstName = String(user.username || 'Teacher').split(' ')[0];
    setText('#teacherGreeting', 'Karibu, ' + firstName + '.');
    setText('#teacherHeroMeta', (user.school_name || 'Your school') + ' · Teacher workspace');

    function nextQuestionNumber() {
      return $$('#questionBuilders .question-builder').length + 1;
    }

    function addQuestionBuilder() {
      var wrap = $('#questionBuilders');
      if (!wrap) return;
      var count = $$('.question-builder', wrap).length;
      if (count >= 10) { toast('A quiz can have at most 10 questions.', 'error'); return; }
      var number = nextQuestionNumber();
      var fieldset = document.createElement('fieldset');
      fieldset.className = 'question-builder';
      fieldset.setAttribute('data-qb', String(Date.now()));
      fieldset.innerHTML =
        '<div class="qb-head">' +
          '<legend>Question ' + number + '</legend>' +
          '<button type="button" class="btn ghost xs js-remove-question" aria-label="Remove question ' + number + '">Remove</button>' +
        '</div>' +
        '<div class="field">' +
          '<label>Question text</label>' +
          '<textarea class="textarea qb-text" rows="2" maxlength="500" placeholder="Type the question students will see…" style="min-height:70px"></textarea>' +
        '</div>' +
        '<div class="qb-options">' +
          ['A', 'B', 'C', 'D'].map(function (key) {
            return '<label class="qb-option">' +
              '<span class="option-letter" aria-hidden="true">' + key + '</span>' +
              '<input class="input qb-opt" type="text" maxlength="240" data-key="' + key + '" placeholder="Option ' + key + '" aria-label="Option ' + key + ' for question ' + number + '">' +
            '</label>';
          }).join('') +
        '</div>' +
        '<div class="field qb-correct">' +
          '<label>Correct answer</label>' +
          '<select class="select qb-correct-select">' +
            ['A', 'B', 'C', 'D'].map(function (k) { return '<option value="' + k + '">Option ' + k + '</option>'; }).join('') +
          '</select>' +
        '</div>' +
        '<div class="field qb-time-field">' +
          '<label>Time for this question (seconds) <span class="optional">(optional)</span></label>' +
          '<input class="input qb-time-limit" type="number" inputmode="numeric" min="5" max="600" step="5" placeholder="Use quiz default">' +
          '<span class="help">Leave blank to use the quiz default. Give calculation-heavy questions more time.</span>' +
        '</div>';
      wrap.appendChild(fieldset);
      var removeBtn = $('.js-remove-question', fieldset);
      if (removeBtn) {
        removeBtn.addEventListener('click', function () {
          if ($$('#questionBuilders .question-builder').length <= 1) {
            toast('A quiz needs at least one question.', 'error');
            return;
          }
          fieldset.parentNode.removeChild(fieldset);
          renumberBuilders();
        });
      }
      if (number > 1) {
        var textArea = $('.qb-text', fieldset);
        if (textArea) textArea.focus();
      }
    }

    function renumberBuilders() {
      $$('#questionBuilders .question-builder').forEach(function (fs, index) {
        var legend = $('legend', fs);
        if (legend) legend.textContent = 'Question ' + (index + 1);
        var remove = $('.js-remove-question', fs);
        if (remove) remove.setAttribute('aria-label', 'Remove question ' + (index + 1));
      });
    }

    function resetBuilders() {
      var wrap = $('#questionBuilders');
      if (!wrap) return;
      wrap.innerHTML = '';
      for (var i = 0; i < 5; i += 1) addQuestionBuilder();
      setText('#builderCount', '5 of up to 10 questions');
    }

    function renderStats() {
      var questionCount = state.quizzes.reduce(function (sum, q) { return sum + Number(q.question_count || q.questions_count || 0); }, 0);
      var studentCount = state.users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; }).length;
      setText('#tStatSubjects', String(state.subjects.length));
      setText('#tStatQuizzes', String(state.quizzes.length));
      setText('#tStatQuestions', String(questionCount));
      setText('#tStatStudents', String(studentCount));
      var bySubject = {};
      state.quizzes.forEach(function (q) {
        var key = q.subject_name || 'General';
        bySubject[key] = (bySubject[key] || 0) + 1;
      });
      var subjectColors = ['var(--chart-purple)', 'var(--chart-green)', 'var(--chart-gold)', 'var(--chart-blue)', 'var(--chart-red)'];
      var quizParts = Object.keys(bySubject).map(function (key, i) {
        return { label: key, value: bySubject[key], display: String(bySubject[key]), color: subjectColors[i % subjectColors.length] };
      });
      renderDonutCard(quizParts, String(state.quizzes.length), 'Quizzes');
      renderDashboardCalendar(state.quizzes.map(function (q) { return q.expires_at; }), 'Quiz closing dates this month.');
    }

    function renderSubjects() {
      var wrap = $('#subjectsList');
      if (!wrap) return;
      if (!state.subjects.length) {
        wrap.innerHTML = '<div class="empty">No subjects yet. Add your first subject on the left.</div>';
        return;
      }
      wrap.innerHTML = state.subjects.map(function (s) {
        return '<span class="chip">' + esc(s.name) + (s.time_limit_seconds ? ' · ' + esc(s.time_limit_seconds) + 's' : '') + '</span>';
      }).join(' ');
      var select = $('#quizSubject');
      if (select) {
        var current = select.value;
        select.innerHTML = options(state.subjects.map(function (s) { return { value: s.id, label: s.name }; }), current, true, 'Select a subject…');
      }
    }

    function renderClassOptions() {
      var list = $('#quizClassOptions');
      if (!list) return;
      var seen = {};
      var classes = [];
      state.users.forEach(function (u) {
        if (String(u.role || '').toUpperCase() !== 'STUDENT') return;
        var name = String(u.class_name || '').trim();
        if (!name) return;
        var key = name.toLowerCase();
        if (seen[key]) return;
        seen[key] = true;
        classes.push(name);
      });
      classes.sort(function (a, b) { return a.localeCompare(b); });
      list.innerHTML = classes.map(function (name) {
        return '<option value="' + esc(name) + '"></option>';
      }).join('');
    }

    function openQuizAnalyticsModal(quiz) {
      openModal({
        title: 'Quiz analytics',
        subtitle: quiz.title || 'Quiz',
        body: '<div class="empty"><strong>Loading analytics…</strong>Checking every student attempt and the questions they missed.</div>',
        footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
        size: 'wide'
      });
      api('/api/quiz/quizzes/' + encodeURIComponent(quiz.id) + '/analytics').then(function (data) {
        var summary = data.summary || {};
        var mostFailed = Array.isArray(summary.mostFailedQuestions) ? summary.mostFailedQuestions : [];
        var questionStats = Array.isArray(data.questionStats) ? data.questionStats : [];
        var studentRows = Array.isArray(data.attempts) ? data.attempts : [];

        var summaryHtml =
          '<div class="result-rows">' +
            '<div class="result-row"><span>Class</span><strong>' + esc(data.class_label || quiz.class_label || 'All classes') + '</strong></div>' +
            '<div class="result-row"><span>Graded attempts</span><strong>' + esc(summary.totalAttempts || 0) + '</strong></div>' +
            '<div class="result-row"><span>Average score</span><strong>' + esc(Number(summary.averageScore || 0)) + '%</strong></div>' +
            '<div class="result-row"><span>Students who missed a question</span><strong>' + esc(summary.studentsWithFailures || 0) + '</strong></div>' +
          '</div>';

        var questionTable = '';
        if (questionStats.length) {
          questionTable =
            '<h4 class="mt-4">Question difficulty</h4>' +
            '<div class="table-wrap"><table class="table">' +
              '<thead><tr><th>#</th><th>Question</th><th>Correct</th><th class="num">Missed</th><th class="num">Miss rate</th><th>Wrong answers</th></tr></thead>' +
              '<tbody>' + questionStats.map(function (q) {
                var common = q.most_common_wrong ? 'Mostly picked ' + q.most_common_wrong : '—';
                return '<tr>' +
                  '<td>' + esc(q.index) + '</td>' +
                  '<td><div class="cell-main">' + esc(q.text) + '</div><div class="cell-sub">Correct: ' + esc(q.correct_option) + '</div></td>' +
                  '<td class="num">' + esc(q.correct_count) + '</td>' +
                  '<td class="num">' + esc(q.wrong_count) + '</td>' +
                  '<td class="num">' + esc(Number(q.wrong_rate || 0)) + '%</td>' +
                  '<td><span class="small muted">' + esc(common) + '</span></td>' +
                '</tr>';
              }).join('') + '</tbody>' +
            '</table></div>';
        } else {
          questionTable = '<div class="empty mt-4"><strong>No questions</strong>This quiz has no questions to analyse.</div>';
        }

        var focusHtml = mostFailed.length
          ? '<h4 class="mt-4">Questions to revisit</h4><div class="failure-list">' + mostFailed.map(function (q) {
            return '<div class="failure-item"><strong>Q' + esc(q.index) + ':</strong> ' + esc(q.text) +
              ' <span class="badge red">' + esc(q.wrong_count) + ' missed (' + esc(Number(q.wrong_rate || 0)) + '%)</span>' +
              '<div class="cell-sub">Correct answer: ' + esc(q.correct_option) +
              (q.most_common_wrong ? ' · students often chose ' + esc(q.most_common_wrong) : '') + '</div></div>';
          }).join('') + '</div>'
          : '';

        var studentsHtml;
        if (!studentRows.length) {
          studentsHtml = '<div class="empty mt-4"><strong>No graded attempts yet</strong>Once students in this class submit the quiz, their missed questions appear here.</div>';
        } else {
          studentsHtml =
            '<h4 class="mt-4">What each student missed</h4>' +
            '<div class="analytics-students">' + studentRows.map(function (row) {
              var failed = Array.isArray(row.failures) ? row.failures : [];
              var failureHtml = failed.length
                ? '<ul class="failure-bullets">' + failed.map(function (f) {
                  return '<li><strong>Q' + esc(f.index) + '</strong> — chose ' +
                    (f.student_answer ? esc(f.student_answer) : '<span class="muted">no answer</span>') +
                    ', correct was <strong>' + esc(f.correct_option) + '</strong></li>';
                }).join('') + '</ul>'
                : '<div class="small muted">Answered every question correctly.</div>';
              var tone = Number(row.score) >= 60 ? 'green' : Number(row.score) > 40 ? 'gold' : 'red';
              return '<div class="analytics-student">' +
                '<div class="row between"><strong>' + esc(row.student_name) + '</strong>' +
                  '<span class="badge ' + tone + '">' + esc(Number(row.score || 0)) + '%</span></div>' +
                '<div class="cell-sub">' + esc(row.class_name || 'No class') + ' · ' + esc(row.correct_answers) + '/' + esc(row.total_questions) + ' correct' +
                  (row.submitted_at ? ' · ' + esc(shortDateTime(row.submitted_at)) : '') + '</div>' +
                '<div class="mt-2">' + failureHtml + '</div>' +
              '</div>';
            }).join('') + '</div>';
        }

        openModal({
          title: 'Quiz analytics',
          subtitle: quiz.title || 'Quiz',
          body: summaryHtml + focusHtml + studentsHtml + questionTable,
          footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
          size: 'wide'
        });
      }).catch(function (err) {
        openModal({
          title: 'Quiz analytics',
          subtitle: quiz.title || 'Quiz',
          body: '<div class="alert error" role="alert">' + esc(errorMessage(err)) + '</div>',
          footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
          size: 'wide'
        });
      });
    }

    function renderQuizzes() {
      var wrap = $('#quizzesList');
      if (!wrap) return;
      if (!state.quizzes.length) {
        wrap.innerHTML = '<div class="empty"><strong>No quizzes published yet</strong>Build a quiz on the left and publish it to your students.</div>';
        return;
      }
      wrap.innerHTML = state.quizzes.map(function (q) {
        var expired = q.expires_at && new Date(q.expires_at).getTime() <= Date.now();
        return '<div class="quiz-card">' +
          '<div class="grow">' +
            '<div class="row"><h4>' + esc(q.title) + '</h4>' +
              '<span class="badge primary">' + esc(q.subject_name || 'General') + '</span>' +
              '<span class="badge blue">' + esc(q.class_label || 'All classes') + '</span>' +
              (expired ? '<span class="badge red">Expired</span>' : '<span class="badge green">Live</span>') +
            '</div>' +
            '<div class="quiz-meta">' +
              '<span>' + esc(q.question_count || 0) + ' questions</span><span class="sep" aria-hidden="true"></span>' +
              '<span>' + esc(Number(q.default_time_limit_seconds) > 0 ? Number(q.default_time_limit_seconds) : 30) + 's default per question</span><span class="sep" aria-hidden="true"></span>' +
              '<span>Expires ' + esc(shortDate(q.expires_at)) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="quiz-cta">' +
            '<button type="button" class="btn outline sm js-preview-quiz" data-quiz-id="' + esc(q.id) + '">Preview</button>' +
            '<button type="button" class="btn outline sm js-quiz-results" data-quiz-id="' + esc(q.id) + '">Results</button>' +
          '</div>' +
        '</div>';
      }).join('');
      $$('.js-preview-quiz', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var quiz = state.quizzes.find(function (q) { return String(q.id) === String(btn.getAttribute('data-quiz-id')); });
          if (quiz) openPreviewQuizModal(quiz);
        });
      });
      $$('.js-quiz-results', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var quiz = state.quizzes.find(function (q) { return String(q.id) === String(btn.getAttribute('data-quiz-id')); });
          if (quiz) openQuizAnalyticsModal(quiz);
        });
      });
    }

    function refreshTeacher() {
      return Promise.all([
        api('/api/quiz/subjects?schoolCode=' + encodeURIComponent(schoolCode)),
        api('/api/quiz/quizzes?schoolCode=' + encodeURIComponent(schoolCode)),
        api('/api/users?schoolCode=' + encodeURIComponent(schoolCode))
      ]).then(function (results) {
        state.subjects = Array.isArray(results[0]) ? results[0] : [];
        state.quizzes = Array.isArray(results[1]) ? results[1] : [];
        state.users = Array.isArray(results[2]) ? results[2] : [];
        renderStats();
        renderSubjects();
        renderClassOptions();
        renderQuizzes();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var subjectForm = $('#subjectForm');
    if (subjectForm) {
      subjectForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var name = val('subjectName');
        var timeLimit = val('subjectTimeLimit');
        setAlert('#subjectAlert', '');
        if (name.length < 2) { setAlert('#subjectAlert', 'Subject name must be at least 2 characters.', 'error'); $('#subjectName').focus(); return; }
        var btn = $('#subjectSubmit');
        setBusy(btn, true, 'Adding…');
        var body = { name: name, schoolCode: schoolCode, teacherId: user.id };
        if (timeLimit) body.timeLimitSeconds = Number(timeLimit);
        api('/api/quiz/subjects', { method: 'POST', body: body }).then(function (data) {
          setBusy(btn, false, null, 'Add subject');
          $('#subjectName').value = '';
          $('#subjectTimeLimit').value = '';
          setAlert('#subjectAlert', data.message || 'Subject created successfully.', 'success');
          toast('Subject "' + name + '" added.', 'success');
          refreshTeacher();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Add subject');
          setAlert('#subjectAlert', errorMessage(err), 'error');
        });
      });
    }

    var addBtn = $('#addQuestionBtn');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        addQuestionBuilder();
        setText('#builderCount', $$('#questionBuilders .question-builder').length + ' of up to 10 questions');
      });
    }

    var allClassesToggle = $('#quizAllClasses');
    var quizClassInput = $('#quizClass');
    if (allClassesToggle && quizClassInput) {
      allClassesToggle.addEventListener('change', function () {
        quizClassInput.disabled = allClassesToggle.checked;
        if (allClassesToggle.checked) quizClassInput.value = '';
      });
    }

    var quizForm = $('#quizForm');
    if (quizForm) {
      quizForm.addEventListener('submit', function (event) {
        event.preventDefault();
        setAlert('#quizAlert', '');
        var title = val('quizTitle');
        var subjectId = val('quizSubject');
        var className = val('quizClass');
        var allClasses = Boolean(allClassesToggle && allClassesToggle.checked);
        var expiresOn = val('quizExpires');
        var defaultTimeRaw = val('quizDefaultTime');
        var defaultTime = defaultTimeRaw === '' ? 30 : Number(defaultTimeRaw);
        if (title.length < 3) { setAlert('#quizAlert', 'Quiz title must be at least 3 characters.', 'error'); $('#quizTitle').focus(); return; }
        if (!subjectId) { setAlert('#quizAlert', 'Choose a subject for the quiz.', 'error'); $('#quizSubject').focus(); return; }
        if (!allClasses && !className) { setAlert('#quizAlert', 'Choose the class that should receive this quiz, or tick "Publish to all classes".', 'error'); if (quizClassInput) quizClassInput.focus(); return; }
        if (!isFinite(defaultTime) || defaultTime < 5 || defaultTime > 600) { setAlert('#quizAlert', 'Default time per question must be between 5 and 600 seconds.', 'error'); $('#quizDefaultTime').focus(); return; }

        var questions = [];
        var buildError = '';
        $$('#questionBuilders .question-builder').forEach(function (fs, index) {
          if (buildError) return;
          var text = String(($('.qb-text', fs) && $('.qb-text', fs).value) || '').trim();
          var opts = {};
          $$('.qb-opt', fs).forEach(function (inp) { opts[inp.getAttribute('data-key')] = String(inp.value || '').trim(); });
          var correct = String(($('.qb-correct-select', fs) && $('.qb-correct-select', fs).value) || 'A').toUpperCase();
          if (!text) { buildError = 'Question ' + (index + 1) + ' needs text.'; return; }
          var missing = ['A', 'B', 'C', 'D'].filter(function (k) { return !opts[k]; });
          if (missing.length) { buildError = 'Question ' + (index + 1) + ' needs all four options (missing ' + missing.join(', ') + ').'; return; }
          var qTimeRaw = String(($('.qb-time-limit', fs) && $('.qb-time-limit', fs).value) || '').trim();
          var qItem = {
            text: text,
            option_a: opts.A, option_b: opts.B, option_c: opts.C, option_d: opts.D,
            correct_option: ['A', 'B', 'C', 'D'].indexOf(correct) !== -1 ? correct : 'A'
          };
          if (qTimeRaw !== '') {
            var qTime = Number(qTimeRaw);
            if (!isFinite(qTime) || qTime < 5 || qTime > 600) { buildError = 'Question ' + (index + 1) + ' time must be between 5 and 600 seconds.'; return; }
            qItem.timeLimitSeconds = qTime;
          }
          questions.push(qItem);
        });
        if (buildError) { setAlert('#quizAlert', buildError, 'error'); return; }
        if (!questions.length) { setAlert('#quizAlert', 'Add at least one question.', 'error'); return; }

        var payload = { title: title, subjectId: subjectId, schoolCode: schoolCode, teacherId: user.id, defaultTimeLimitSeconds: defaultTime, questions: questions };
        if (allClasses) payload.allClasses = true;
        else payload.classNames = [className];
        if (expiresOn) {
          var parsed = new Date(expiresOn + 'T23:59:59');
          if (!isNaN(parsed.getTime())) payload.expiresAt = parsed.toISOString();
        }
        var btn = $('#quizSubmit');
        setBusy(btn, true, 'Publishing…');
        api('/api/quiz/quizzes', { method: 'POST', body: payload }).then(function (data) {
          setBusy(btn, false, null, 'Publish quiz');
          setAlert('#quizAlert', data.message || 'Quiz published successfully.', 'success');
          toast('Quiz "' + title + '" published' + (allClasses ? ' to all classes.' : ' to ' + className + '.'), 'success');
          $('#quizTitle').value = '';
          $('#quizExpires').value = '';
          if (quizClassInput) { quizClassInput.value = ''; quizClassInput.disabled = false; }
          if (allClassesToggle) allClassesToggle.checked = false;
          resetBuilders();
          refreshTeacher();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Publish quiz');
          setAlert('#quizAlert', errorMessage(err), 'error');
        });
      });
    }

    resetBuilders();
    refreshTeacher();
  }

  /* ------------------------------------------------------------------ */
  /* Shared: add-user modal (ADMIN / SCHOOL_ADMIN)                       */
  /* ------------------------------------------------------------------ */

  function openAddUserModal(opts) {
    var callerRole = opts.callerRole;
    var isSuper = callerRole === 'ADMIN';
    var roleChoices = isSuper
      ? [{ value: 'STUDENT', label: 'Student' }, { value: 'PARENT', label: 'Parent' }, { value: 'TEACHER', label: 'Teacher' }, { value: 'SCHOOL_ADMIN', label: 'School admin' }, { value: 'FINANCE_ADMIN', label: 'Finance admin' }, { value: 'ADMIN', label: 'Super admin' }]
      : [{ value: 'STUDENT', label: 'Student' }, { value: 'PARENT', label: 'Parent' }, { value: 'TEACHER', label: 'Teacher' }];

    var bodyHtml =
      '<div class="stack-sm">' +
        '<div id="addUserAlert" class="alert error" role="alert" hidden></div>' +
        '<div class="form-grid two">' +
          '<div class="field">' +
            '<label for="newUserName">Full name</label>' +
            '<input id="newUserName" class="input" type="text" autocomplete="off" placeholder="e.g. Sarah Namukasa" data-autofocus>' +
          '</div>' +
          '<div class="field">' +
            '<label for="newUserEmail">Email address</label>' +
            '<input id="newUserEmail" class="input" type="email" autocomplete="off" placeholder="name@school.ac.ug">' +
          '</div>' +
          '<div class="field">' +
            '<label for="newUserRole">Role</label>' +
            '<select id="newUserRole" class="select">' + options(roleChoices, 'STUDENT') + '</select>' +
          '</div>' +
          (isSuper
            ? '<div class="field">' +
                '<label for="newUserSchool">School</label>' +
                '<select id="newUserSchool" class="select">' + options((opts.schools || []).map(function (s) { return { value: s.code, label: s.name + ' (' + s.code + ')' }; }), opts.defaultSchool || '') + '</select>' +
              '</div>'
            : '') +
          '<div class="field">' +
            '<label for="newUserClass">Class <span class="optional">(students)</span></label>' +
            '<input id="newUserClass" class="input" type="text" autocomplete="off" placeholder="e.g. S.2 West">' +
          '</div>' +
          '<div class="field">' +
            '<label for="newUserParentEmail">Link parent email <span class="optional">(students, optional)</span></label>' +
            '<input id="newUserParentEmail" class="input" type="email" autocomplete="off" placeholder="parent@school.ac.ug">' +
            '<span class="help">Enter the parent\'s registered platform email. Leave blank to link later.</span>' +
          '</div>' +
          '<div class="field span-2">' +
            '<label for="newUserPassword">Password <span class="optional">(optional - a temporary password is generated if blank)</span></label>' +
            '<input id="newUserPassword" class="input" type="text" autocomplete="off" placeholder="Minimum 8 characters">' +
          '</div>' +
        '</div>' +
      '</div>';

    openModal({
      title: 'Add a user',
      subtitle: isSuper ? 'Create a student, parent, teacher, school admin, finance admin or super admin' : 'Create a student, parent or teacher account',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="addUserConfirmBtn">Create account</button>',
      size: 'wide'
    });

    function currentSchool() {
      if (isSuper) return val('newUserSchool');
      return String(opts.schoolCode || '');
    }

    function syncRoleFields() {
      var role = val('newUserRole');
      var cls = $('#newUserClass');
      var par = $('#newUserParentEmail');
      if (cls) cls.disabled = role !== 'STUDENT';
      if (par) par.disabled = role !== 'STUDENT';
    }

    syncRoleFields();
    var roleSel = $('#newUserRole');
    if (roleSel) roleSel.addEventListener('change', syncRoleFields);

    $('#addUserConfirmBtn').addEventListener('click', function () {
      var username = val('newUserName');
      var email = val('newUserEmail').toLowerCase();
      var role = val('newUserRole');
      var code = currentSchool();
      var className = val('newUserClass');
      var parentEmail = val('newUserParentEmail').trim().toLowerCase();
      var password = val('newUserPassword');
      setAlert('#addUserAlert', '');
      if (username.length < 2) { setAlert('#addUserAlert', 'Full name must be at least 2 characters.', 'error'); $('#newUserName').focus(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { setAlert('#addUserAlert', 'Enter a valid email address.', 'error'); $('#newUserEmail').focus(); return; }
      if (!code) { setAlert('#addUserAlert', 'Choose a school for this account.', 'error'); return; }
      if (password && password.length < 8) { setAlert('#addUserAlert', 'Password must be at least 8 characters long.', 'error'); $('#newUserPassword').focus(); return; }
      if (role === 'STUDENT' && parentEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(parentEmail)) { setAlert('#addUserAlert', 'Enter a valid registered parent email address or leave it blank.', 'error'); $('#newUserParentEmail').focus(); return; }

      var payload = { username: username, email: email, role: role, schoolCode: code };
      if (role === 'STUDENT') {
        if (className) payload.className = className;
        if (parentEmail) payload.parentEmail = parentEmail;
      }
      if (password) payload.password = password;

      var btn = $('#addUserConfirmBtn');
      setBusy(btn, true, 'Creating...');
      api('/api/users/register', { method: 'POST', body: payload }).then(function (data) {
        setBusy(btn, false, null, 'Create account');
        closeModal();
        if (data && data.temporaryPassword) {
          openModal({
            title: 'Account created',
            subtitle: username + ' - share these sign-in details privately',
            body: '<div class="stack-sm"><div class="fee-box"><div><strong>Email:</strong> ' + esc(email) + '</div><div><strong>Temporary password:</strong> <code>' + esc(data.temporaryPassword) + '</code></div></div><p class="small muted">The user can change this password after signing in. It will not be shown again.</p></div>',
            footer: '<button type="button" class="btn" data-modal-close>Done</button>',
            size: ''
          });
        } else {
          toast('Account created for ' + username + '.', 'success');
        }
        if (typeof opts.onDone === 'function') opts.onDone(data);
      }).catch(function (err) {
        setBusy(btn, false, null, 'Create account');
        setAlert('#addUserAlert', errorMessage(err), 'error');
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* School admin portal                                                  */
  /* ------------------------------------------------------------------ */

  function initSchoolAdmin() {
    var user = portalSetup(['SCHOOL_ADMIN']);
    if (!user) return;

    var state = { user: user, users: [], school: null, search: '', roleFilter: '' };
    var schoolCode = String(user.school_code || '');
    var firstName = String(user.username || 'Administrator').split(' ')[0];
    setText('#saGreeting', 'Welcome, ' + firstName + '.');
    setText('#saHeroMeta', (user.school_name || 'Your school') + ' · School administration');

    function userName(id) {
      if (id === null || id === undefined || id === '') return null;
      var found = state.users.find(function (u) { return String(u.id) === String(id); });
      return found ? found.username : null;
    }

    function renderProfile() {
      var school = state.school || {};
      setText('#profileName', school.name || user.school_name || '—');
      setText('#profileCode', school.code || schoolCode || '—');
      setText('#profileOwner', school.owner_name || user.username || '—');
      setText('#profileEmail', school.owner_email || user.email || '—');
      var approved = school.approved === true || (school.approved === undefined && user.approved !== false);
      setText('#profileStatus', approved ? 'Approved' : 'Pending approval');
      var badge = $('#profileStatusBadge');
      if (badge) {
        badge.className = 'badge ' + (approved ? 'green' : 'gold');
        badge.textContent = approved ? 'Approved' : 'Pending';
      }
    }

    function renderStats() {
      var count = function (role) {
        return state.users.filter(function (u) { return String(u.role || '').toUpperCase() === role; }).length;
      };
      var pending = state.users.filter(function (u) { return u.approved === false; }).length;
      setText('#saStatStudents', String(count('STUDENT')));
      setText('#saStatTeachers', String(count('TEACHER')));
      setText('#saStatParents', String(count('PARENT')));
      setText('#saStatPending', String(pending));
      var statsWrap = $('#saStatsGrid');
      if (statsWrap) statsWrap.setAttribute('aria-label', 'School roster summary');
      var students = count('STUDENT');
      var parents = count('PARENT');
      var teachers = count('TEACHER');
      var admins = count('SCHOOL_ADMIN');
      renderDonutCard([
        { label: 'Students', value: students, display: String(students), color: 'var(--chart-purple)' },
        { label: 'Parents', value: parents, display: String(parents), color: 'var(--chart-green)' },
        { label: 'Teachers', value: teachers, display: String(teachers), color: 'var(--chart-blue)' },
        { label: 'School admins', value: admins, display: String(admins), color: 'var(--chart-gold)' }
      ], String(state.users.length), 'Accounts');
      renderDashboardCalendar(state.users.map(function (u) { return u.created_at; }), 'Account registration dates this month.');
    }

    function filteredUsers() {
      var q = state.search.trim().toLowerCase();
      return state.users.filter(function (u) {
        if (state.roleFilter && String(u.role || '').toUpperCase() !== state.roleFilter) return false;
        if (!q) return true;
        return [u.username, u.email, u.class_name, u.phone_number, roleLabel(u.role)].some(function (v) {
          return String(v || '').toLowerCase().indexOf(q) !== -1;
        });
      });
    }

    function renderUsers() {
      var body = $('#saUsersBody');
      if (!body) return;
      var rows = filteredUsers();
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty">No users match your filters. Try clearing the search or role filter.</div></td></tr>';
        return;
      }
      body.innerHTML = rows.map(function (u) {
        var role = String(u.role || '').toUpperCase();
        var parentName = userName(u.parent_id);
        var meta = role === 'STUDENT'
          ? (esc(u.class_name || 'No class') + (parentName ? ' · Parent: ' + esc(parentName) : ' · No parent linked'))
          : esc(u.phone_number || 'No phone on file');
        var actions = '';
        if (role === 'STUDENT') {
          actions += '<button type="button" class="btn outline sm js-link-parent" data-user-id="' + esc(u.id) + '">' + (parentName ? 'Change parent' : 'Link parent') + '</button>';
        }
        if (role !== 'SCHOOL_ADMIN') {
          actions += '<button type="button" class="btn outline sm js-reset-pw" data-user-id="' + esc(u.id) + '">Reset password</button>';
        }
        return '<tr>' +
          '<td><div class="row"><span class="avatar sm ' + (ROLE_TONE[role] || '') + '" aria-hidden="true">' + esc(initials(u.username)) + '</span>' +
            '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + '</div></div></div></td>' +
          '<td><span class="badge ' + (role === 'STUDENT' ? 'primary' : role === 'PARENT' ? 'green' : role === 'TEACHER' ? 'blue' : 'gold') + '">' + esc(roleLabel(role)) + '</span></td>' +
          '<td><div class="small">' + meta + '</div></td>' +
          '<td><div class="small">' + esc(u.phone_number || '—') + '</div></td>' +
          '<td>' + (u.approved === false ? '<span class="badge gold">Pending</span>' : '<span class="badge green">Active</span>') + '</td>' +
          '<td><div class="btn-row">' + (actions || '<span class="tiny muted">—</span>') + '</div></td>' +
        '</tr>';
      }).join('');

      $$('.js-reset-pw', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openResetPasswordModal(target, refreshSchoolAdmin);
        });
      });
      $$('.js-link-parent', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openLinkParentModal(target);
        });
      });
    }

    function renderPending() {
      var wrap = $('#pendingList');
      if (!wrap) return;
      var pending = state.users.filter(function (u) { return u.approved === false; });
      if (!pending.length) {
        wrap.innerHTML = '<div class="empty">All accounts at your school are approved.</div>';
        return;
      }
      wrap.innerHTML = pending.map(function (u) {
        return '<div class="request-card"><div class="request-top">' +
          '<div class="row"><span class="avatar sm ' + (ROLE_TONE[String(u.role || '').toUpperCase()] || '') + '" aria-hidden="true">' + esc(initials(u.username)) + '</span>' +
          '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + ' · ' + esc(roleLabel(u.role)) + '</div></div></div>' +
          '<button type="button" class="btn forest sm js-approve-user" data-user-id="' + esc(u.id) + '">Approve account</button>' +
        '</div></div>';
      }).join('');
      $$('.js-approve-user', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          setBusy(btn, true, 'Approving…');
          api('/api/users/' + encodeURIComponent(btn.getAttribute('data-user-id')), { method: 'PUT', body: { approved: true } })
            .then(function (data) {
              toast(data.message || 'Account approved.', 'success');
              refreshSchoolAdmin();
            })
            .catch(function (err) {
              setBusy(btn, false, null, 'Approve account');
              toast(errorMessage(err), 'error');
            });
        });
      });
    }

    function openLinkParentModal(student) {
      var hasParent = student.parent_id !== null && student.parent_id !== undefined && student.parent_id !== '';
      var bodyHtml =
        '<div class="stack-sm">' +
          '<div class="row">' +
            '<span class="avatar green" aria-hidden="true">' + esc(initials(student.username)) + '</span>' +
            '<div class="grow"><div class="strong">' + esc(student.username) + '</div>' +
            '<div class="tiny muted">' + esc(student.class_name || 'Student') + ' - ' + esc(student.email || '') + '</div></div>' +
          '</div>' +
          '<div id="linkParentAlert" class="alert error" role="alert" hidden></div>' +
          '<div class="field">' +
            '<label for="linkParentEmail">Parent\'s registered email address</label>' +
            '<input id="linkParentEmail" class="input" type="email" autocomplete="off" placeholder="parent@school.ac.ug" data-autofocus>' +
            '<span class="help">Enter the email the parent registered with on Schoolar Hub UG. The parent must be approved and belong to the same school. Leave blank and save to unlink the current parent.</span>' +
          '</div>' +
          (hasParent ? '' : '<div class="alert info">No parent is linked to this student yet.</div>') +
        '</div>';
      openModal({
        title: hasParent ? 'Change linked parent' : 'Link parent to student',
        subtitle: 'Family linking - ' + (student.username || 'Student'),
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="linkParentConfirmBtn">Save link</button>',
        size: ''
      });
      var emailInput = $('#linkParentEmail');
      if (emailInput) emailInput.focus();
      $('#linkParentConfirmBtn').addEventListener('click', function () {
        var parentEmail = val('linkParentEmail').trim().toLowerCase();
        setAlert('#linkParentAlert', '');
        if (!parentEmail && !hasParent) { setAlert('#linkParentAlert', 'Enter the parent\'s registered email address.', 'error'); $('#linkParentEmail').focus(); return; }
        if (parentEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(parentEmail)) { setAlert('#linkParentAlert', 'Enter a valid registered parent email address.', 'error'); $('#linkParentEmail').focus(); return; }
        var btn = $('#linkParentConfirmBtn');
        setBusy(btn, true, 'Saving...');
        api('/api/users/' + encodeURIComponent(student.id) + '/link-parent', {
          method: 'PUT', body: { parentEmail: parentEmail || null }
        }).then(function (data) {
          setBusy(btn, false, null, 'Save link');
          closeModal();
          toast(data.message || 'Parent link updated.', 'success');
          refreshSchoolAdmin();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Save link');
          setAlert('#linkParentAlert', errorMessage(err), 'error');
        });
      });
    }

    function refreshSchoolAdmin() {
      return Promise.all([
        api('/api/schools/' + encodeURIComponent(schoolCode)).catch(function () { return null; }),
        api('/api/users?schoolCode=' + encodeURIComponent(schoolCode))
      ]).then(function (results) {
        state.school = results[0] || { name: user.school_name, code: schoolCode, approved: user.approved !== false, owner_name: user.username, owner_email: user.email };
        state.users = Array.isArray(results[1]) ? results[1] : [];
        renderProfile();
        renderStats();
        renderPending();
        renderUsers();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var search = $('#saSearch');
    if (search) search.addEventListener('input', function () { state.search = String(search.value || ''); renderUsers(); });
    var roleFilter = $('#saRoleFilter');
    if (roleFilter) roleFilter.addEventListener('change', function () { state.roleFilter = String(roleFilter.value || ''); renderUsers(); });

    var addBtn = $('#addUserBtn');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        openAddUserModal({
          callerRole: 'SCHOOL_ADMIN',
          schoolCode: schoolCode,
          users: state.users,
          onDone: refreshSchoolAdmin
        });
      });
    }

    refreshSchoolAdmin();
  }

  /* ------------------------------------------------------------------ */
  /* Shared: withdrawal request management (ADMIN / FINANCE_ADMIN)       */
  /* ------------------------------------------------------------------ */

  function withdrawalSourceLabel(source) {
    return String(source || 'PLAY').toUpperCase() === 'SAVINGS' ? 'Protected savings' : 'Play balance';
  }

  function filterWithdrawalRequests(list, search, status) {
    var q = String(search || '').trim().toLowerCase();
    var wanted = String(status || '').toUpperCase();
    return (list || []).filter(function (r) {
      if (wanted && String(r.status || '').toUpperCase() !== wanted) return false;
      if (!q) return true;
      return [
        r.id, r.student_name, r.student_account_name, r.student_class, r.student_email,
        r.teacher_phone, r.payout_phone, r.school_code, r.school_name, r.reason,
        r.status, r.reviewer_note, r.reviewer_name
      ].some(function (v) { return String(v === null || v === undefined ? '' : v).toLowerCase().indexOf(q) !== -1; });
    }).slice().sort(function (a, b) {
      var ta = new Date(a.created_at || 0).getTime() || 0;
      var tb = new Date(b.created_at || 0).getTime() || 0;
      if (tb !== ta) return tb - ta;
      return Number(b.id || 0) - Number(a.id || 0);
    });
  }

  function withdrawalNetEstimate(request) {
    var gross = Number(request.amount || 0);
    var stored = Number(request.net_amount || 0);
    if (stored > 0) return stored;
    var fee = Math.round(gross * 0.1 * 100) / 100;
    return Math.round((gross - fee) * 100) / 100;
  }

  function renderWithdrawalsTable(body, requests, handlers) {
    if (!body) return;
    if (!requests.length) {
      body.innerHTML = '<tr><td colspan="7"><div class="empty"><strong>No withdrawal requests found</strong>Requests submitted by students will appear here for central review and payout.</div></td></tr>';
      return;
    }
    body.innerHTML = requests.map(function (r) {
      var status = String(r.status || '').toUpperCase();
      var gross = Number(r.amount || 0);
      var fee = r.fee !== undefined && r.fee !== null && Number(r.fee) > 0 ? Number(r.fee) : Math.round(gross * 0.1 * 100) / 100;
      var net = r.net_amount !== undefined && r.net_amount !== null && Number(r.net_amount) > 0 ? Number(r.net_amount) : Math.round((gross - fee) * 100) / 100;
      var hasFinalAmounts = status === 'APPROVED' || status === 'PAID' || status === 'PROCESSING';
      var studentMeta = r.student_account_name || r.student_email || '';
      if (r.student_class) studentMeta += (studentMeta ? ' - ' : '') + r.student_class;
      var phoneHtml = status === 'PAID' && r.payout_phone
        ? '<div class="cell-main">' + esc(r.payout_phone) + '</div><div class="cell-sub">Paid' + (r.paid_at ? ' ' + esc(shortDateTime(r.paid_at)) : '') + '</div>'
        : '<div class="cell-main">' + esc(r.teacher_phone || r.payout_phone || 'Not submitted') + '</div><div class="cell-sub">Teacher payout phone</div>';
      var actions = '';
      if (status === 'PENDING') {
        actions =
          '<button type="button" class="btn forest sm js-withdraw-review" data-id="' + esc(r.id) + '" data-action="approve">Approve</button>' +
          '<button type="button" class="btn outline sm js-withdraw-review" data-id="' + esc(r.id) + '" data-action="reject">Reject</button>';
      } else if (status === 'APPROVED') {
        actions = '<button type="button" class="btn forest sm js-withdraw-payout" data-id="' + esc(r.id) + '">Record payout</button>';
      } else {
        actions = '<span class="tiny muted">' + (status === 'PAID' ? 'Paid out' : status === 'REJECTED' ? 'Closed' : 'Awaiting payout') + '</span>';
      }
      return '<tr>' +
        '<td><div class="cell-main">Request #' + esc(r.id) + '</div><div class="cell-sub">' + esc(shortDateTime(r.submitted_at || r.created_at)) + '</div>' +
          (r.reason ? '<div class="cell-sub">' + esc(r.reason) + '</div>' : '') + '</td>' +
        '<td><div class="row"><span class="avatar sm green" aria-hidden="true">' + esc(initials(r.student_name)) + '</span>' +
          '<div><div class="cell-main">' + esc(r.student_name || 'Student') + '</div><div class="cell-sub">' + esc(studentMeta) + '</div></div></div></td>' +
        '<td>' + phoneHtml + '</td>' +
        '<td class="num"><div class="cell-main money">' + esc(money(gross)) + '</div>' +
          '<div class="cell-sub">' + esc(withdrawalSourceLabel(r.source)) + '</div>' +
          (hasFinalAmounts
            ? '<div class="cell-sub">Fee ' + esc(money(fee)) + ' - Net ' + esc(money(net)) + '</div>'
            : '<div class="cell-sub">10% fee on approval</div>') + '</td>' +
        '<td><div class="cell-main">' + esc(r.school_code || 'No school') + '</div><div class="cell-sub">' + esc(r.school_name || '') + '</div></td>' +
        '<td>' + statusBadge(r.status) +
          (r.reviewer_name ? '<div class="cell-sub">By ' + esc(r.reviewer_name) + '</div>' : '') +
          (r.reviewer_note ? '<div class="cell-sub">' + esc(r.reviewer_note) + '</div>' : '') + '</td>' +
        '<td><div class="btn-row">' + actions + '</div></td>' +
      '</tr>';
    }).join('');

    var findRequest = function (id) {
      return requests.find(function (r) { return String(r.id) === String(id); });
    };
    $$('.js-withdraw-review', body).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var request = findRequest(btn.getAttribute('data-id'));
        if (request && handlers && typeof handlers.onReview === 'function') {
          handlers.onReview(request, btn.getAttribute('data-action'));
        }
      });
    });
    $$('.js-withdraw-payout', body).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var request = findRequest(btn.getAttribute('data-id'));
        if (request && handlers && typeof handlers.onPayout === 'function') handlers.onPayout(request);
      });
    });
  }

  function openWithdrawalReviewModal(reqItem, action, onDone) {
    var isApprove = action === 'approve';
    var source = withdrawalSourceLabel(reqItem.source);
    var gross = Number(reqItem.amount || 0);
    var fee = Math.round(gross * 0.1 * 100) / 100;
    var net = Math.round((gross - fee) * 100) / 100;
    var bodyHtml =
      '<div class="stack-sm">' +
        '<div class="row">' +
          '<span class="avatar green" aria-hidden="true">' + esc(initials(reqItem.student_name)) + '</span>' +
          '<div class="grow"><div class="strong">' + esc(reqItem.student_name || 'Student') + '</div>' +
            '<div class="tiny muted">' + esc(reqItem.student_class || 'Student') + ' - request #' + esc(reqItem.id) + (reqItem.school_code ? ' - ' + esc(reqItem.school_code) : '') + '</div></div>' +
          '<span class="request-amount">' + esc(money(gross)) + '</span>' +
        '</div>' +
        '<div class="fee-box">' +
          '<div><strong>Withdraw from:</strong> ' + esc(source) + '</div>' +
          '<div><strong>Teacher payout phone:</strong> ' + esc(reqItem.teacher_phone || 'Not submitted') + '</div>' +
          (isApprove ? '<div><strong>Developer fee (10%):</strong> ' + esc(money(fee)) + ' retained by the platform</div><div><strong>Net payout to teacher phone:</strong> ' + esc(money(net)) + '</div>' : '') +
        '</div>' +
        '<div class="fee-box"><strong>Reason given:</strong> ' + esc(reqItem.reason || 'No reason given') + '</div>' +
        '<p class="small muted">' + (isApprove
          ? 'Approving deducts ' + esc(money(gross)) + ' from ' + esc(reqItem.student_name || 'the student') + '\'s ' + esc(source.toLowerCase()) + ' immediately and holds the request as APPROVED, ready for manual payout to the teacher phone or another number you choose.'
          : 'Rejecting leaves the student\'s ' + esc(source.toLowerCase()) + ' unchanged. Add a short reason so they understand the decision.') + '</p>' +
        '<div id="withdrawReviewAlert" class="alert error" role="alert" hidden></div>' +
        '<div class="field">' +
          '<label for="withdrawReviewReason">' + (isApprove ? 'Note to student <span class="optional">(optional)</span>' : 'Reason for rejection') + '</label>' +
          '<textarea id="withdrawReviewReason" class="textarea" rows="3" maxlength="300" placeholder="' + (isApprove ? 'e.g. Approved for school supplies' : 'e.g. Save this amount for next term') + '"></textarea>' +
        '</div>' +
      '</div>';
    openModal({
      title: isApprove ? 'Approve withdrawal request' : 'Reject withdrawal request',
      subtitle: 'Withdrawal request #' + reqItem.id,
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn ' + (isApprove ? 'forest' : 'danger') + '" id="withdrawReviewConfirmBtn">' + (isApprove ? 'Approve request' : 'Reject request') + '</button>',
      size: ''
    });
    var confirmBtn = $('#withdrawReviewConfirmBtn');
    if (!confirmBtn) return;
    confirmBtn.addEventListener('click', function () {
      var note = val('withdrawReviewReason');
      setAlert('#withdrawReviewAlert', '');
      if (!isApprove && note.length < 2) {
        setAlert('#withdrawReviewAlert', 'Add a short reason for rejecting this request.', 'error');
        var field = $('#withdrawReviewReason');
        if (field) field.focus();
        return;
      }
      setBusy(confirmBtn, true, isApprove ? 'Approving...' : 'Rejecting...');
      api('/api/payments/withdraw-requests/' + encodeURIComponent(reqItem.id) + (isApprove ? '/approve' : '/reject'), {
        method: 'POST', body: { reason: note }
      }).then(function (data) {
        setBusy(confirmBtn, false, null, isApprove ? 'Approve request' : 'Reject request');
        closeModal();
        toast(data.message || (isApprove ? 'Withdrawal approved.' : 'Withdrawal rejected.'), 'success');
        if (isApprove) {
          var approved = Object.assign({}, reqItem, {
            status: 'APPROVED',
            fee: fee,
            net_amount: net
          });
          openWithdrawalPayoutModal(approved, onDone);
        } else if (typeof onDone === 'function') {
          onDone();
        }
      }).catch(function (err) {
        setBusy(confirmBtn, false, null, isApprove ? 'Approve request' : 'Reject request');
        setAlert('#withdrawReviewAlert', errorMessage(err), 'error');
      });
    });
  }

  function openWithdrawalPayoutModal(reqItem, onDone) {
    var gross = Number(reqItem.amount || 0);
    var fee = Math.round(gross * 0.1 * 100) / 100;
    var net = Math.round((gross - fee) * 100) / 100;
    var source = withdrawalSourceLabel(reqItem.source);
    var defaultPhone = reqItem.teacher_phone || reqItem.payout_phone || '';
    var bodyHtml =
      '<div class="stack-sm">' +
        '<div class="row">' +
          '<span class="avatar green" aria-hidden="true">' + esc(initials(reqItem.student_name)) + '</span>' +
          '<div class="grow"><div class="strong">' + esc(reqItem.student_name || 'Student') + '</div>' +
            '<div class="tiny muted">' + esc(reqItem.student_class || 'Student') + ' - request #' + esc(reqItem.id) + '</div></div>' +
          '<span class="request-amount">' + esc(money(gross)) + '</span>' +
        '</div>' +
        '<div class="fee-box">' +
          '<div><strong>Gross approved:</strong> ' + esc(money(gross)) + ' (deducted from ' + esc(source.toLowerCase()) + ' at approval)</div>' +
          '<div><strong>Developer fee (10%):</strong> ' + esc(money(fee)) + ' retained by the platform</div>' +
          '<div><strong>Net payout to phone:</strong> ' + esc(money(net)) + '</div>' +
        '</div>' +
        '<p class="small muted">Pay the net amount outside the app (mobile money or cash) to this phone number, then record it here as paid. The 10% developer fee is retained by the platform. An optional transaction reference is saved for audit.</p>' +
        '<div id="withdrawPayoutAlert" class="alert error" role="alert" hidden></div>' +
        '<div class="field">' +
          '<label for="withdrawPayoutPhone">Teacher / payout phone number</label>' +
          '<input id="withdrawPayoutPhone" class="input" type="tel" inputmode="tel" autocomplete="tel" placeholder="e.g. 0700123456" value="' + esc(defaultPhone) + '" data-autofocus>' +
          '<span class="help">Defaults to the teacher phone the student submitted. Ugandan numbers like 0700123456 or +256700123456 are accepted.</span>' +
        '</div>' +
        '<div class="field">' +
          '<label for="withdrawPayoutReference">Transaction reference <span class="optional">(optional)</span></label>' +
          '<input id="withdrawPayoutReference" class="input" type="text" maxlength="120" placeholder="e.g. mobile money transaction ID">' +
          '<span class="help">Saved with the payout record for audit. Leave blank to use the request reference.</span>' +
        '</div>' +
      '</div>';
    openModal({
      title: 'Record manual payout',
      subtitle: (reqItem.student_name || 'Student') + ' - withdrawal request #' + reqItem.id,
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn forest" id="withdrawPayoutConfirmBtn">Record payout</button>',
      size: ''
    });
    var confirmBtn = $('#withdrawPayoutConfirmBtn');
    if (!confirmBtn) return;
    confirmBtn.addEventListener('click', function () {
      var phone = normalizePhone(val('withdrawPayoutPhone'));
      var reference = val('withdrawPayoutReference');
      setAlert('#withdrawPayoutAlert', '');
      if (!phone) {
        setAlert('#withdrawPayoutAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error');
        var field = $('#withdrawPayoutPhone');
        if (field) field.focus();
        return;
      }
      setBusy(confirmBtn, true, 'Recording payout...');
      api('/api/payments/withdraw-requests/' + encodeURIComponent(reqItem.id) + '/payout', {
        method: 'POST', body: { phone: phone, reference: reference }
      }).then(function (data) {
        setBusy(confirmBtn, false, null, 'Record payout');
        closeModal();
        toast(data.message || 'Withdrawal payout recorded as paid.', 'success');
        if (typeof onDone === 'function') onDone();
      }).catch(function (err) {
        setBusy(confirmBtn, false, null, 'Record payout');
        setAlert('#withdrawPayoutAlert', errorMessage(err), 'error');
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Super admin portal                                                   */
  /* ------------------------------------------------------------------ */

  function initAdmin() {
    var user = portalSetup(['ADMIN']);
    if (!user) return;

    var state = {
      user: user, summary: null, schools: [], users: [], withdrawals: [], devSummary: null, devLogs: [],
      locked: false, lockState: null, schoolFilter: '', roleFilter: '', search: '',
      withdrawStatusFilter: '', withdrawSearch: ''
    };
    var firstName = String(user.username || 'Administrator').split(' ')[0];
    setText('#adminGreeting', 'Welcome back, ' + firstName + '.');
    setText('#adminHeroMeta', 'Super administrator · Schoolar Hub UG platform overview');

    function renderStats() {
      var s = state.summary || {};
      var counts = s.counts || {};
      setText('#adminStatStaked', money(s.totalStaked));
      setText('#adminStatSavings', money(s.totalSavings));
      setText('#adminStatDevFees', money(s.totalDevFees));
      setText('#adminStatAvgScore', (Number(s.avgScores || 0)) + '%');
      setText('#adminStakedMeta', Number(counts.attempts || 0) + ' quiz attempts recorded');
      setText('#adminSavingsMeta', 'Protected across ' + Number(counts.students || 0) + ' student wallets');
      setText('#adminDevMeta', Number(counts.gradedAttempts || 0) + ' graded attempts · payouts ' + money(s.totalPayouts));
      setText('#adminScoreMeta', Number(counts.teachers || 0) + ' teachers · ' + Number(counts.parents || 0) + ' parents');
      setText('#rosterStudents', String(counts.students || 0));
      setText('#rosterTeachers', String(counts.teachers || 0));
      setText('#rosterParents', String(counts.parents || 0));
      setText('#rosterSchoolAdmins', String(counts.schoolAdmins || 0));
      setText('#rosterFinanceAdmins', String(counts.financeAdmins || 0));
      setText('#rosterAdmins', String(counts.admins || 0));
      setText('#rosterSchools', String(counts.schools || 0));
      setText('#rosterPending', String(counts.pendingSchools || 0));
      setText('#rosterSummary', (counts.users || 0) + ' total accounts across ' + (counts.schools || 0) + ' school(s), ' + (counts.pendingSchools || 0) + ' awaiting approval.');
      renderDonutCard([
        { label: 'Students', value: Number(counts.students || 0), display: String(Number(counts.students || 0)), color: 'var(--chart-purple)' },
        { label: 'Parents', value: Number(counts.parents || 0), display: String(Number(counts.parents || 0)), color: 'var(--chart-green)' },
        { label: 'Teachers', value: Number(counts.teachers || 0), display: String(Number(counts.teachers || 0)), color: 'var(--chart-blue)' },
        { label: 'School admins', value: Number(counts.schoolAdmins || 0), display: String(Number(counts.schoolAdmins || 0)), color: 'var(--chart-gold)' },
        { label: 'Finance admins', value: Number(counts.financeAdmins || 0), display: String(Number(counts.financeAdmins || 0)), color: 'var(--chart-blue)' },
        { label: 'Super admins', value: Number(counts.admins || 0), display: String(Number(counts.admins || 0)), color: 'var(--chart-red)' }
      ], String(Number(counts.users || 0)), 'Accounts');
      renderDashboardCalendar(state.schools.map(function (s) { return s.created_at; }), 'School registration dates this month.');
    }

    function renderLock() {
      var ls = state.lockState || {};
      var locked = ls.isLocked === true;
      state.locked = locked;
      var badge = $('#lockStateBadge');
      if (badge) {
        badge.className = 'badge ' + (locked ? 'red' : 'green');
        badge.textContent = locked ? 'Locked' : 'Unlocked';
      }
      var card = $('#lockCard') || $('#lock');
      if (card) card.classList.toggle('locked', locked);
      var msg = $('#lockMessage');
      if (msg) {
        msg.textContent = locked
          ? ('Maintenance message: "' + (ls.message || 'Platform temporarily unavailable.') + '" · Locked by ' + (ls.lockedBy || 'Admin') + (ls.lockedAt ? ' at ' + shortDateTime(ls.lockedAt) : ''))
          : 'The platform is open to all portals. Locking it shows a maintenance notice with fee information on every portal, including sign-in. Only a super admin can unlock.';
      }
      var fee = ls.feeConfig || { parentTermFeeUgx: 5000, developerFeePercent: 10 };
      setText('#lockFeeInfo', 'Fees: ' + Number(fee.parentTermFeeUgx || 5000).toLocaleString('en-US') + ' Ugx per parent per term; ' + Number(fee.developerFeePercent || 10) + '% developer fee on transactions.');
      var btn = $('#lockToggleBtn');
      if (btn) {
        btn.textContent = locked ? 'Unlock platform' : 'Lock platform';
        btn.className = 'btn ' + (locked ? 'forest' : 'danger');
        btn.setAttribute('aria-pressed', locked ? 'true' : 'false');
      }
      var input = $('#lockMessageInput');
      if (input) input.disabled = locked;
    }

    function onLockToggle() {
      var btn = $('#lockToggleBtn');
      if (!btn) return;
      setBusy(btn, true, state.locked ? 'Unlocking…' : 'Locking…');
      var request = state.locked
        ? api('/api/admin/lock/unlock', { method: 'POST' })
        : api('/api/admin/lock/lock', { method: 'POST', body: { message: val('lockMessageInput') || undefined } });
      request.then(function (data) {
        toast(data.message || (state.locked ? 'Platform unlocked.' : 'Platform locked.') + ' Reloading…', 'success');
        window.setTimeout(function () { window.location.reload(); }, 500);
      }).catch(function (err) {
        setBusy(btn, false, null, state.locked ? 'Unlock platform' : 'Lock platform');
        toast(errorMessage(err), 'error');
      });
    }

    function renderSchools() {
      var body = $('#schoolsBody');
      if (!body) return;
      if (!state.schools.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty"><strong>No schools yet</strong>Register the first school using the form in this card.</div></td></tr>';
        return;
      }
      body.innerHTML = state.schools.map(function (s) {
        var approved = s.approved === true;
        return '<tr>' +
          '<td><div class="cell-main">' + esc(s.name) + '</div><div class="cell-sub">' + esc(shortDate(s.created_at)) + '</div></td>' +
          '<td><span class="badge neutral num">' + esc(s.code) + '</span></td>' +
          '<td><div class="small">' + esc(s.owner_name || '—') + '</div><div class="cell-sub">' + esc(s.owner_email || '') + '</div></td>' +
          '<td class="num">' + esc(Number(s.student_count || 0)) + '</td>' +
          '<td>' + (approved ? '<span class="badge green">Approved</span>' : '<span class="badge gold">Pending approval</span>') + '</td>' +
          '<td><div class="btn-row">' +
            (approved
              ? '<button type="button" class="btn ghost sm js-school-approval" data-code="' + esc(s.code) + '" data-approve="false">Revoke</button>'
              : '<button type="button" class="btn forest sm js-school-approval" data-code="' + esc(s.code) + '" data-approve="true">Approve school</button>') +
          '</div></td>' +
        '</tr>';
      }).join('');
      $$('.js-school-approval', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var code = btn.getAttribute('data-code');
          var approve = btn.getAttribute('data-approve') === 'true';
          setBusy(btn, true, approve ? 'Approving…' : 'Revoking…');
          api('/api/schools/' + encodeURIComponent(code) + '/approve', { method: 'POST', body: { approved: approve } })
            .then(function (data) {
              toast(data.message || 'School updated.', 'success');
              refreshAll();
            })
            .catch(function (err) {
              setBusy(btn, false, null, approve ? 'Approve school' : 'Revoke');
              toast(errorMessage(err), 'error');
            });
        });
      });
      /* Refresh school selector while keeping the current filter if still valid */
      var schoolFilter = $('#adminSchoolFilter');
      if (schoolFilter) {
        var current = state.schoolFilter || schoolFilter.value;
        var stillThere = !current || state.schools.some(function (s) { return s.code === current; });
        schoolFilter.innerHTML = options(state.schools.map(function (s) { return { value: s.code, label: s.name + ' (' + s.code + ')' }; }), stillThere ? current : '', true, 'All schools');
        if (!stillThere) { state.schoolFilter = ''; schoolFilter.value = ''; }
      }
    }

    function adminFilteredUsers() {
      var q = state.search.trim().toLowerCase();
      return state.users.filter(function (u) {
        if (state.schoolFilter && String(u.school_code || '') !== state.schoolFilter) return false;
        if (state.roleFilter && String(u.role || '').toUpperCase() !== state.roleFilter) return false;
        if (!q) return true;
        return [u.username, u.email, u.class_name, u.phone_number, u.school_name, u.school_code, roleLabel(u.role)].some(function (v) {
          return String(v || '').toLowerCase().indexOf(q) !== -1;
        });
      });
    }

    function renderUsers() {
      var body = $('#adminUsersBody');
      if (!body) return;
      var rows = adminFilteredUsers();
      setText('#adminUsersCount', rows.length + ' of ' + state.users.length + ' accounts shown');
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty">No accounts match these filters.</div></td></tr>';
        return;
      }
      body.innerHTML = rows.map(function (u) {
        var role = String(u.role || '').toUpperCase();
        var parent = u.parent_id !== null && u.parent_id !== undefined
          ? state.users.find(function (p) { return String(p.id) === String(u.parent_id); })
          : null;
        return '<tr>' +
          '<td><div class="row"><span class="avatar sm ' + (ROLE_TONE[role] || '') + '" aria-hidden="true">' + esc(initials(u.username)) + '</span>' +
            '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + '</div></div></div></td>' +
          '<td><span class="badge ' + (role === 'STUDENT' ? 'primary' : role === 'PARENT' ? 'green' : role === 'TEACHER' ? 'blue' : 'gold') + '">' + esc(roleLabel(role)) + '</span></td>' +
          '<td><div class="small">' + esc(u.school_name || '—') + '</div><div class="cell-sub">' + esc(u.school_code || '') + '</div></td>' +
          '<td><div class="small">' + (role === 'STUDENT' ? esc(u.class_name || 'No class') + (parent ? ' · Parent: ' + esc(parent.username) : '') : esc(u.phone_number || '—')) + '</div></td>' +
          '<td>' + (u.approved === false ? '<span class="badge gold">Pending</span>' : '<span class="badge green">Active</span>') + '</td>' +
          '<td><div class="btn-row"><button type="button" class="btn outline sm js-admin-reset-pw" data-user-id="' + esc(u.id) + '">Reset password</button></div></td>' +
        '</tr>';
      }).join('');
      $$('.js-admin-reset-pw', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openResetPasswordModal(target, refreshAll);
        });
      });
    }

    function renderWithdrawals() {
      var body = $('#adminWithdrawalsBody');
      if (!body) return;
      var all = state.withdrawals || [];
      var rows = filterWithdrawalRequests(all, state.withdrawSearch, state.withdrawStatusFilter);
      setText('#adminWithdrawCount', rows.length + ' of ' + all.length + ' withdrawal requests shown');
      var pending = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'PENDING'; }).length;
      var awaitingNet = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'APPROVED'; })
        .reduce(function (sum, r) { return sum + withdrawalNetEstimate(r); }, 0);
      var paidNet = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'PAID' || String(r.status || '').toUpperCase() === 'PROCESSING'; })
        .reduce(function (sum, r) { return sum + withdrawalNetEstimate(r); }, 0);
      setText('#adminWithdrawPending', String(pending));
      setText('#adminWithdrawApprovedNet', money(awaitingNet));
      setText('#adminWithdrawPaidTotal', money(paidNet));
      renderWithdrawalsTable(body, rows, {
        onReview: function (request, action) { openWithdrawalReviewModal(request, action, refreshAll); },
        onPayout: function (request) { openWithdrawalPayoutModal(request, refreshAll); }
      });
    }

    function renderTopStudents() {
      var body = $('#topStudentsBody');
      if (!body) return;
      var list = (state.summary && state.summary.topStudents) || [];
      if (!list.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty">No graded attempts yet. Rankings will appear after students take quizzes.</div></td></tr>';
        return;
      }
      body.innerHTML = list.map(function (s, index) {
        var rankClass = index === 0 ? 'solid-gold' : index === 1 ? 'neutral' : index === 2 ? 'primary' : 'neutral';
        return '<tr>' +
          '<td><span class="badge ' + rankClass + '">#' + (index + 1) + '</span></td>' +
          '<td><div class="row"><span class="avatar sm green" aria-hidden="true">' + esc(initials(s.name)) + '</span>' +
            '<div><div class="cell-main">' + esc(s.name) + '</div><div class="cell-sub">' + esc(s.class_name || 'Student') + '</div></div></div></td>' +
          '<td class="num">' + esc(Number(s.attempts || 0)) + '</td>' +
          '<td class="num"><span class="badge green">' + esc(Number(s.avgScore || 0)) + '%</span></td>' +
          '<td class="num strong">' + esc(money(s.totalPayout)) + '</td>' +
          '<td class="num">' + esc(money(s.play_balance)) + '</td>' +
        '</tr>';
      }).join('');
    }

    function renderDeveloper() {
      var ds = state.devSummary || {};
      setText('#devTotalFees', money(ds.totalDevFees));
      setText('#devFeeCount', String(Number(ds.feeCount || 0)));
      setText('#devPlatformBalance', money(ds.platformWalletBalance));
        setText('#devFeeConfigText', 'Developer fee: 10% on deposits, withdrawals, quiz profits on winning tiers (2x+) and weak stakes. Parent term fee: UGX ' + Number((ds.feeConfig && ds.feeConfig.parentTermFeeUgx) || 5000).toLocaleString('en-US') + '.');
      var body = $('#devLogsBody');
      if (!body) return;
      if (!state.devLogs.length) {
        body.innerHTML = '<tr><td colspan="5"><div class="empty">No developer fees have been collected yet.</div></td></tr>';
        return;
      }
      body.innerHTML = state.devLogs.slice().reverse().map(function (t) {
        return '<tr>' +
          '<td class="nowrap">' + esc(shortDate(t.timestamp)) + '</td>' +
          '<td><div class="cell-main">' + esc(t.description || 'Developer fee') + '</div><div class="cell-sub">Ref: ' + esc(t.reference_text || '—') + '</div></td>' +
          '<td>' + esc(t.user_name || 'Platform wallet') + '</td>' +
          '<td class="num strong">' + esc(money(t.amount)) + '</td>' +
          '<td class="num">' + esc(money(t.balance_after)) + '</td>' +
        '</tr>';
      }).join('');
    }

    function refreshAll() {
      return Promise.all([
        api('/api/dashboard/summary'),
        api('/api/schools'),
        api('/api/users'),
        api('/api/payments/withdraw-requests'),
        api('/api/dashboard/developer'),
        api('/api/dashboard/developer/logs'),
        api('/api/admin/lock/status', { auth: false })
      ]).then(function (results) {
        state.summary = results[0] || {};
        state.schools = Array.isArray(results[1]) ? results[1] : [];
        state.users = Array.isArray(results[2]) ? results[2] : [];
        state.withdrawals = Array.isArray(results[3]) ? results[3] : [];
        state.devSummary = results[4] || {};
        state.devLogs = Array.isArray(results[5]) ? results[5] : [];
        state.lockState = results[6] || {};
        renderStats();
        renderLock();
        renderSchools();
        renderUsers();
        renderWithdrawals();
        renderTopStudents();
        renderDeveloper();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var lockBtn = $('#lockToggleBtn');
    if (lockBtn) lockBtn.addEventListener('click', onLockToggle);

    var regForm = $('#schoolRegisterForm');
    if (regForm) {
      regForm.addEventListener('submit', function (event) {
        event.preventDefault();
        setAlert('#schoolRegAlert', '');
        var name = val('schoolRegName');
        var ownerName = val('schoolRegOwner');
        var ownerEmail = val('schoolRegEmail').toLowerCase();
        var phone = val('schoolRegPhone');
        var ownerPassword = val('schoolRegPassword');
        if (name.length < 2) { setAlert('#schoolRegAlert', 'School name must be at least 2 characters.', 'error'); $('#schoolRegName').focus(); return; }
        if (ownerName.length < 2) { setAlert('#schoolRegAlert', 'Owner name must be at least 2 characters.', 'error'); $('#schoolRegOwner').focus(); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(ownerEmail)) { setAlert('#schoolRegAlert', 'Enter a valid owner email address.', 'error'); $('#schoolRegEmail').focus(); return; }
        if (phone && !normalizePhone(phone)) { setAlert('#schoolRegAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error'); $('#schoolRegPhone').focus(); return; }
        if (ownerPassword.length < 8) { setAlert('#schoolRegAlert', 'Choose an owner password of at least 8 characters.', 'error'); $('#schoolRegPassword').focus(); return; }
        var btn = $('#schoolRegSubmit');
        setBusy(btn, true, 'Registering…');
        var payload = { name: name, ownerName: ownerName, ownerEmail: ownerEmail, ownerPassword: ownerPassword };
        if (phone) payload.phoneNumber = normalizePhone(phone);
        api('/api/schools/register', { method: 'POST', body: payload }).then(function (data) {
          setBusy(btn, false, null, 'Register school');
          regForm.reset();
                    setAlert('#schoolRegAlert',
            'School registered: ' + (data.name || name) + ' - Code ' + (data.code || '-') +
            '. Owner sign-in ' + (data.ownerEmail || ownerEmail) + ' with the password you chose. Approve the school in the table below to activate the owner account.', 'success');
          toast('School "' + (data.name || name) + '" registered as ' + (data.code || '') + '.', 'success');
          refreshAll();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Register school');
          setAlert('#schoolRegAlert', errorMessage(err), 'error');
        });
      });
    }

    var addBtn = $('#adminAddUserBtn');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        openAddUserModal({
          callerRole: 'ADMIN',
          schools: state.schools,
          users: state.users,
          defaultSchool: state.schoolFilter || (state.schools[0] && state.schools[0].code) || '',
          onDone: refreshAll
        });
      });
    }

    var schoolFilter = $('#adminSchoolFilter');
    if (schoolFilter) {
      schoolFilter.innerHTML = options([], '', true, 'All schools');
      schoolFilter.addEventListener('change', function () { state.schoolFilter = String(schoolFilter.value || ''); renderUsers(); });
    }
    var roleFilter = $('#adminRoleFilter');
    if (roleFilter) roleFilter.addEventListener('change', function () { state.roleFilter = String(roleFilter.value || ''); renderUsers(); });
    var search = $('#adminSearch');
    if (search) search.addEventListener('input', function () { state.search = String(search.value || ''); renderUsers(); });

    var withdrawStatusFilter = $('#adminWithdrawStatusFilter');
    if (withdrawStatusFilter) {
      withdrawStatusFilter.addEventListener('change', function () {
        state.withdrawStatusFilter = String(withdrawStatusFilter.value || '');
        renderWithdrawals();
      });
    }
    var withdrawSearch = $('#adminWithdrawSearch');
    if (withdrawSearch) {
      withdrawSearch.addEventListener('input', function () {
        state.withdrawSearch = String(withdrawSearch.value || '');
        renderWithdrawals();
      });
    }
    var withdrawRefreshBtn = $('#adminWithdrawRefreshBtn');
    if (withdrawRefreshBtn) {
      withdrawRefreshBtn.addEventListener('click', function () {
        setBusy(withdrawRefreshBtn, true, 'Refreshing...');
        refreshAll().then(function () {
          setBusy(withdrawRefreshBtn, false, null, 'Refresh requests');
        });
      });
    }

    refreshAll();
  }

  /* ------------------------------------------------------------------ */
  /* Finance super admin portal (school-scoped)                           */
  /* ------------------------------------------------------------------ */

  function initFinance() {
    var user = portalSetup(['FINANCE_ADMIN']);
    if (!user) return;

    var state = {
      user: user, school: null, users: [], wallets: {}, withdrawals: [],
      studentSearch: '', withdrawStatusFilter: '', withdrawSearch: ''
    };
    var schoolCode = String(user.school_code || '');
    var firstName = String(user.username || 'Finance Admin').split(' ')[0];
    setText('#financeGreeting', 'Welcome, ' + firstName + '.');
    setText('#financeSchoolName', user.school_name || 'Your selected school');
    setText('#financeSchoolCode', schoolCode || '-');
    setText('#financeHeroMeta', (user.school_name || 'Your selected school') + ' - Finance management');
    setText('#financeStudentsMeta', 'Enrolled in ' + (user.school_name || 'your school'));

    function students() {
      return state.users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
    }

    function studentWallet(id) {
      return state.wallets[String(id)] || { play_balance: 0, savings_balance: 0 };
    }

    function populateStudentSelect() {
      var sel = $('#financeDepositStudent');
      if (!sel) return;
      var current = sel.value;
      var list = students();
      sel.innerHTML = options(list.map(function (s) {
        return { value: s.id, label: s.username + (s.class_name ? ' (' + s.class_name + ')' : '') };
      }), current, true, list.length ? 'Choose a student...' : 'No students in your school yet');
    }

    function renderStats() {
      var list = students();
      var totals = list.reduce(function (acc, s) {
        var w = studentWallet(s.id);
        acc.play += Number(w.play_balance || 0);
        acc.savings += Number(w.savings_balance || 0);
        return acc;
      }, { play: 0, savings: 0 });
      setText('#financeStatStudents', String(list.length));
      setText('#financeStatPlay', money(totals.play));
      setText('#financeStatSavings', money(totals.savings));
      var all = state.withdrawals || [];
      var pending = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'PENDING'; }).length;
      setText('#financeStatPending', String(pending));
      setText('#financePendingMeta', all.length + ' request' + (all.length === 1 ? '' : 's') + ' in total for your school');
    }

    function renderStudents() {
      var body = $('#financeStudentsBody');
      if (!body) return;
      var q = state.studentSearch.trim().toLowerCase();
      var allStudents = students();
      var list = allStudents.filter(function (s) {
        if (!q) return true;
        return [s.username, s.email, s.class_name, s.phone_number].some(function (v) {
          return String(v || '').toLowerCase().indexOf(q) !== -1;
        });
      });
      setText('#financeStudentsCount', list.length + ' of ' + allStudents.length + ' student(s) shown');
      if (!list.length) {
        body.innerHTML = '<tr><td colspan="5"><div class="empty"><strong>No students found</strong>' +
          (q ? 'Try clearing your search.' : 'Students registered at your school will appear here.') + '</div></td></tr>';
        return;
      }
      body.innerHTML = list.map(function (s) {
        var w = studentWallet(s.id);
        return '<tr>' +
          '<td><div class="row"><span class="avatar sm green" aria-hidden="true">' + esc(initials(s.username)) + '</span>' +
            '<div><div class="cell-main">' + esc(s.username) + '</div><div class="cell-sub">' + esc(s.email || '') + '</div></div></div></td>' +
          '<td>' + esc(s.class_name || '-') + '</td>' +
          '<td class="num strong">' + esc(money(w.play_balance)) + '</td>' +
          '<td class="num">' + esc(money(w.savings_balance)) + '</td>' +
          '<td><button type="button" class="btn outline sm js-finance-topup" data-user-id="' + esc(s.id) + '">Top up</button></td>' +
        '</tr>';
      }).join('');
      $$('.js-finance-topup', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var sel = $('#financeDepositStudent');
          if (sel) sel.value = btn.getAttribute('data-user-id');
          var card = $('#deposit');
          if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
          var amountInput = $('#financeDepositAmount');
          if (amountInput) amountInput.focus();
        });
      });
    }

    function renderWithdrawals() {
      var body = $('#financeWithdrawalsBody');
      if (!body) return;
      var all = state.withdrawals || [];
      var rows = filterWithdrawalRequests(all, state.withdrawSearch, state.withdrawStatusFilter);
      setText('#financeWithdrawCount', rows.length + ' of ' + all.length + ' withdrawal requests shown for your school');
      var pending = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'PENDING'; }).length;
      var awaitingNet = all.filter(function (r) { return String(r.status || '').toUpperCase() === 'APPROVED'; })
        .reduce(function (sum, r) { return sum + withdrawalNetEstimate(r); }, 0);
      var paidNet = all.filter(function (r) {
        var status = String(r.status || '').toUpperCase();
        return status === 'PAID' || status === 'PROCESSING';
      }).reduce(function (sum, r) { return sum + withdrawalNetEstimate(r); }, 0);
      setText('#financeWithdrawPending', String(pending));
      setText('#financeWithdrawApprovedNet', money(awaitingNet));
      setText('#financeWithdrawPaidTotal', money(paidNet));
      renderWithdrawalsTable(body, rows, {
        onReview: function (request, action) { openWithdrawalReviewModal(request, action, refreshFinance); },
        onPayout: function (request) { openWithdrawalPayoutModal(request, refreshFinance); }
      });
    }

    function loadWallets(list) {
      return Promise.all(list.map(function (s) {
        return api('/api/users/' + encodeURIComponent(s.id) + '/wallet').then(function (data) {
          state.wallets[String(s.id)] = (data && data.wallet) || data || {};
        }).catch(function () {
          if (!state.wallets[String(s.id)]) state.wallets[String(s.id)] = { play_balance: 0, savings_balance: 0 };
        });
      }));
    }

    function refreshFinance() {
      var schoolCall = schoolCode
        ? api('/api/schools/' + encodeURIComponent(schoolCode))
        : Promise.resolve(null);
      return Promise.all([
        schoolCall,
        api('/api/users'),
        api('/api/payments/withdraw-requests')
      ]).then(function (results) {
        state.school = results[0] || null;
        if (state.school && state.school.name) {
          setText('#financeSchoolName', state.school.name);
          setText('#financeHeroMeta', state.school.name + ' - Finance management');
          setText('#financeStudentsMeta', 'Enrolled in ' + state.school.name);
        }
        state.users = Array.isArray(results[1]) ? results[1] : [];
        state.withdrawals = Array.isArray(results[2]) ? results[2] : [];
        return loadWallets(students());
      }).then(function () {
        populateStudentSelect();
        renderStats();
        renderStudents();
        renderWithdrawals();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var depositForm = $('#financeDepositForm');
    if (depositForm) {
      depositForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var btn = $('#financeDepositBtn');
        var userId = val('financeDepositStudent');
        var amount = Number(val('financeDepositAmount'));
        setAlert('#financeDepositAlert', '');
        if (!userId) {
          setAlert('#financeDepositAlert', 'Choose a student wallet to top up.', 'error');
          $('#financeDepositStudent').focus();
          return;
        }
        if (!isFinite(amount) || amount <= 0) {
          setAlert('#financeDepositAlert', 'Enter a deposit amount greater than 0.', 'error');
          $('#financeDepositAmount').focus();
          return;
        }
        if (amount > 10000000) {
          setAlert('#financeDepositAlert', 'Deposit amount cannot exceed UGX 10,000,000.', 'error');
          $('#financeDepositAmount').focus();
          return;
        }
        setBusy(btn, true, 'Opening NardoPay...');
        api('/api/payments/nardo-deposit', { method: 'POST', body: { userId: userId, amount: amount, currency: 'UGX' } })
          .then(function (data) {
            setBusy(btn, false, null, 'Create NardoPay checkout');
            if (startNardoPayCheckout(data, userId)) return;
            setAlert('#financeDepositAlert', (data && data.message) || 'NardoPay did not return a checkout link.', 'error');
          }).catch(function (err) {
            setBusy(btn, false, null, 'Create NardoPay checkout');
            setAlert('#financeDepositAlert', errorMessage(err), 'error');
          });
      });
    }

    var studentSearch = $('#financeStudentSearch');
    if (studentSearch) {
      studentSearch.addEventListener('input', function () {
        state.studentSearch = String(studentSearch.value || '');
        renderStudents();
      });
    }
    var studentsRefreshBtn = $('#financeStudentsRefreshBtn');
    if (studentsRefreshBtn) {
      studentsRefreshBtn.addEventListener('click', function () {
        setBusy(studentsRefreshBtn, true, 'Refreshing...');
        refreshFinance().then(function () {
          setBusy(studentsRefreshBtn, false, null, 'Refresh');
        });
      });
    }
    var withdrawStatusFilter = $('#financeWithdrawStatusFilter');
    if (withdrawStatusFilter) {
      withdrawStatusFilter.addEventListener('change', function () {
        state.withdrawStatusFilter = String(withdrawStatusFilter.value || '');
        renderWithdrawals();
      });
    }
    var withdrawSearch = $('#financeWithdrawSearch');
    if (withdrawSearch) {
      withdrawSearch.addEventListener('input', function () {
        state.withdrawSearch = String(withdrawSearch.value || '');
        renderWithdrawals();
      });
    }
    var withdrawRefreshBtn = $('#financeWithdrawRefreshBtn');
    if (withdrawRefreshBtn) {
      withdrawRefreshBtn.addEventListener('click', function () {
        setBusy(withdrawRefreshBtn, true, 'Refreshing...');
        refreshFinance().then(function () {
          setBusy(withdrawRefreshBtn, false, null, 'Refresh requests');
        });
      });
    }

    refreshFinance().then(function () {
      checkPendingDeposit(students().map(function (s) { return s.id; }), function () {
        refreshFinance();
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Page bootstrap                                                       */
  /* ------------------------------------------------------------------ */

  function boot() {
    bindModalChrome();
    var page = (document.body && document.body.getAttribute('data-page')) || '';
    if (page === 'login') initLogin();
    else if (page === 'student') initStudent();
    else if (page === 'parent') initParent();
    else if (page === 'teacher') initTeacher();
    else if (page === 'school-admin') initSchoolAdmin();
    else if (page === 'finance') initFinance();
    else if (page === 'admin') initAdmin();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
