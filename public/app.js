/* Schoolar Hub UG — single-file vanilla JS SPA (ES5 style IIFE, no build step). */
(function () {
  'use strict';

  var ROLE_LABELS = { STUDENT: 'Student', PARENT: 'Parent', TEACHER: 'Teacher', SCHOOL_ADMIN: 'School admin', FINANCE_ADMIN: 'Finance admin', ADMIN: 'Super admin' };
  var ROLE_HOME = { STUDENT: 'student.html', PARENT: 'parent.html', TEACHER: 'teacher.html', SCHOOL_ADMIN: 'school-admin.html', FINANCE_ADMIN: 'finance.html', ADMIN: 'admin.html' };
  var ROLE_TONE = { STUDENT: '', PARENT: 'green', TEACHER: 'blue', SCHOOL_ADMIN: 'gold', FINANCE_ADMIN: 'blue', ADMIN: 'gold' };
  var THEMES = ['blue', 'black', 'white'];
  var THEME_LABELS = { blue: 'Day', black: 'Ink', white: 'Paper' };
  /* Shared developer fee rate (matches FEE_CONFIG.developerFeePercent server-side). */
  var DEVELOPER_FEE_PERCENT = 8;
  var DEVELOPER_FEE_RATE = DEVELOPER_FEE_PERCENT / 100;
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

  /* ------------------------------------------------------------------ */
  /* Responsive tables: on small screens each row becomes a labelled card */
  /* ------------------------------------------------------------------ */

  var responsiveTableTimer = null;

  function enhanceResponsiveTables(scope) {
    var root = scope || document;
    var tables = root.querySelectorAll ? root.querySelectorAll('table.table') : [];
    Array.prototype.forEach.call(tables, function (table) {
      table.setAttribute('data-responsive', '1');
      var headers = table.querySelectorAll('thead tr:first-child th');
      var labels = [];
      for (var h = 0; h < headers.length; h++) {
        var label = String(headers[h].textContent || '').replace(/\s+/g, ' ').trim();
        if (!label && headers[h].querySelector('input[type="checkbox"]')) label = 'Select';
        labels.push(label);
      }
      var rows = table.querySelectorAll('tbody tr');
      for (var r = 0; r < rows.length; r++) {
        var cells = rows[r].children;
        var isMessageRow = cells.length === 1 && cells[0].hasAttribute('colspan');
        for (var c = 0; c < cells.length; c++) {
          var cell = cells[c];
          if (cell.getAttribute('data-cell-ready') === '1') continue;
          if (isMessageRow) {
            cell.setAttribute('data-label', '');
            cell.classList.add('cell-empty');
          } else {
            cell.setAttribute('data-label', labels[c] || '');
          }
          var value = document.createElement('div');
          value.className = 'table-cell-value';
          while (cell.firstChild) value.appendChild(cell.firstChild);
          cell.appendChild(value);
          cell.setAttribute('data-cell-ready', '1');
        }
      }
    });
  }

  function scheduleResponsiveTables() {
    if (responsiveTableTimer) return;
    responsiveTableTimer = window.setTimeout(function () {
      responsiveTableTimer = null;
      enhanceResponsiveTables(document);
    }, 30);
  }

  function initResponsiveTables() {
    enhanceResponsiveTables(document);
    if (window.MutationObserver && document.body) {
      var observer = new MutationObserver(function () { scheduleResponsiveTables(); });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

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
  /* Searchable select (accessible combobox on top of a native select)  */
  /* ------------------------------------------------------------------ */
  /* The native select stays in the form (so existing code can keep using
   * .value and change events). A search box and filtered option list are
   * added alongside it. Calling enhanceSearchableSelect twice is safe. */

  var comboSeq = 0;

  function enhanceSearchableSelect(select, opts) {
    if (!select || select.tagName !== 'SELECT') return null;
    if (select.__comboApi) return select.__comboApi;
    opts = opts || {};

    var seq = ++comboSeq;
    var baseId = select.id || ('combo' + seq);
    var listId = baseId + 'List';
    var inputId = baseId + 'Search';

    var wrap = document.createElement('div');
    wrap.className = 'combo' + (opts.className ? ' ' + opts.className : '');
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);

    select.classList.add('combo-native');
    select.setAttribute('tabindex', '-1');
    select.setAttribute('aria-hidden', 'true');
    select.setAttribute('data-searchable', '1');

    if (select.id) {
      try {
        Array.prototype.slice.call(document.querySelectorAll('label[for="' + select.id + '"]')).forEach(function (label) {
          label.setAttribute('for', inputId);
        });
      } catch (e) { /* ignore selector issues */ }
    }

    var input = document.createElement('input');
    input.type = 'text';
    input.id = inputId;
    input.className = opts.inputClass || 'input combo-input';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', listId);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    if (select.getAttribute('aria-describedby')) input.setAttribute('aria-describedby', select.getAttribute('aria-describedby'));
    if (select.getAttribute('aria-label')) input.setAttribute('aria-label', select.getAttribute('aria-label'));

    var caret = document.createElement('span');
    caret.className = 'combo-caret';
    caret.setAttribute('aria-hidden', 'true');

    var list = document.createElement('ul');
    list.className = 'combo-list' + (opts.darkList ? ' combo-list-dark' : '');
    list.id = listId;
    list.setAttribute('role', 'listbox');
    list.hidden = true;

    wrap.appendChild(input);
    wrap.appendChild(caret);
    var staleList = document.getElementById(listId);
    if (staleList && staleList.parentNode) staleList.parentNode.removeChild(staleList);
    document.body.appendChild(list);

    var nativeDesc = null;
    try { nativeDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value'); }
    catch (e) { nativeDesc = null; }
    function nativeGet() { return nativeDesc ? nativeDesc.get.call(select) : select.value; }
    function nativeSet(value) { if (nativeDesc) nativeDesc.set.call(select, value); else select.value = value; }

    var state = { open: false, query: '', active: -1, visible: [] };
    var selectOnMouseUp = false;
    var pointerFocus = false;

    function readOptions() {
      return Array.prototype.slice.call(select.options || []).map(function (opt) {
        return {
          value: String(opt.value),
          label: String(opt.textContent || opt.label || '').replace(/\s+/g, ' ').trim(),
          disabled: Boolean(opt.disabled)
        };
      });
    }

    function selectedOption() {
      var current = String(nativeGet() || '');
      var all = readOptions();
      for (var i = 0; i < all.length; i += 1) {
        if (all[i].value === current) return all[i];
      }
      return null;
    }

    function placeholderText() {
      var all = readOptions();
      for (var i = 0; i < all.length; i += 1) {
        if (all[i].value === '') return all[i].label || opts.placeholder || 'Select…';
      }
      return opts.placeholder || 'Select…';
    }

    function syncDisabled() {
      input.disabled = Boolean(select.disabled);
    }

    function syncFromSelect() {
      var selected = selectedOption();
      var empty = !selected || selected.value === '';
      input.value = empty ? '' : selected.label;
      input.placeholder = placeholderText();
      syncDisabled();
      if (state.open) renderList(true);
    }

    function paintActive() {
      var items = Array.prototype.slice.call(list.querySelectorAll('.combo-option'));
      var activeItem = null;
      items.forEach(function (li, index) {
        var active = index === state.active;
        li.classList.toggle('is-active', active);
        if (active) {
          activeItem = li;
          input.setAttribute('aria-activedescendant', li.id);
        }
      });
      if (state.active < 0) input.removeAttribute('aria-activedescendant');
      if (activeItem && list.clientHeight) {
        try {
          var itemRect = activeItem.getBoundingClientRect();
          var listRect = list.getBoundingClientRect();
          if (itemRect.bottom > listRect.bottom) {
            list.scrollTop += itemRect.bottom - listRect.bottom + 4;
          } else if (itemRect.top < listRect.top) {
            list.scrollTop -= listRect.top - itemRect.top + 4;
          }
        } catch (e) { /* ignore layout issues */ }
      }
    }

    function renderList(preferSelected) {
      var tokens = String(state.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      var all = readOptions();
      var matched = all.filter(function (opt) {
        if (!tokens.length) return true;
        var haystack = (opt.label + ' ' + opt.value).toLowerCase();
        for (var i = 0; i < tokens.length; i += 1) {
          if (haystack.indexOf(tokens[i]) === -1) return false;
        }
        return true;
      });

      var capped = matched.slice(0, 200);
      state.visible = capped;
      var currentValue = String(nativeGet() || '');

      list.innerHTML = '';
      if (!capped.length) {
        state.active = -1;
        var emptyItem = document.createElement('li');
        emptyItem.className = 'combo-empty';
        emptyItem.setAttribute('role', 'presentation');
        emptyItem.textContent = all.length ? 'No matches found. Try a different search.' : 'No options available yet.';
        list.appendChild(emptyItem);
        input.removeAttribute('aria-activedescendant');
        return;
      }

      capped.forEach(function (opt, index) {
        var li = document.createElement('li');
        li.className = 'combo-option' +
          (opt.value === currentValue && opt.value !== '' ? ' is-selected' : '') +
          (opt.disabled ? ' is-disabled' : '');
        li.id = listId + '-opt-' + index;
        li.setAttribute('role', 'option');
        li.setAttribute('data-value', opt.value);
        li.setAttribute('aria-selected', opt.value === currentValue ? 'true' : 'false');
        if (opt.disabled) li.setAttribute('aria-disabled', 'true');
        li.textContent = opt.label || opt.value || '—';
        list.appendChild(li);
      });

      if (matched.length > capped.length) {
        var note = document.createElement('li');
        note.className = 'combo-note';
        note.setAttribute('role', 'presentation');
        note.textContent = 'Showing the first ' + capped.length + ' of ' + matched.length + ' matches. Keep typing to narrow the list.';
        list.appendChild(note);
      }

      var activeIndex = -1;
      if (preferSelected) {
        for (var i = 0; i < state.visible.length; i += 1) {
          if (state.visible[i].value === currentValue && !state.visible[i].disabled) { activeIndex = i; break; }
        }
      }
      if (activeIndex === -1) {
        for (var j = 0; j < state.visible.length; j += 1) {
          if (!state.visible[j].disabled) { activeIndex = j; break; }
        }
      }
      state.active = activeIndex;
      paintActive();
    }

    function positionList() {
      var rect = input.getBoundingClientRect();
      var viewportW = window.innerWidth || document.documentElement.clientWidth || 0;
      var viewportH = window.innerHeight || document.documentElement.clientHeight || 0;
      var minWidth = opts.minWidth || 220;
      var width = Math.max(rect.width, minWidth);
      if (width > viewportW - 16) width = Math.max(160, viewportW - 16);
      var left = rect.left;
      if (left + width > viewportW - 8) left = Math.max(8, viewportW - width - 8);
      if (left < 8) left = 8;

      list.style.width = Math.round(width) + 'px';
      list.style.left = Math.round(left) + 'px';

      var below = viewportH - rect.bottom - 12;
      var above = rect.top - 12;
      var placeAbove = below < 200 && above > below;
      var maxHeight = Math.min(280, Math.max(140, placeAbove ? above : below));
      list.style.maxHeight = Math.round(maxHeight) + 'px';

      if (placeAbove) {
        list.style.top = 'auto';
        list.style.bottom = Math.round(viewportH - rect.top + 6) + 'px';
      } else {
        list.style.bottom = 'auto';
        list.style.top = Math.round(rect.bottom + 6) + 'px';
      }
    }

    function closeList(restore) {
      if (state.open) {
        state.open = false;
        state.query = '';
        state.active = -1;
        list.hidden = true;
        wrap.classList.remove('open');
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      }
      if (restore) syncFromSelect();
    }

    function openList() {
      if (input.disabled) return;
      if (state.open) { positionList(); return; }
      state.open = true;
      state.query = '';
      state.active = -1;
      list.hidden = false;
      wrap.classList.add('open');
      input.setAttribute('aria-expanded', 'true');
      renderList(true);
      positionList();
    }

    function choose(value) {
      var changed = String(nativeGet() || '') !== String(value === null || value === undefined ? '' : value);
      closeList(false);
      nativeSet(String(value === null || value === undefined ? '' : value));
      syncFromSelect();
      if (changed) {
        try { select.dispatchEvent(new Event('change', { bubbles: true })); }
        catch (e) { /* ignore */ }
      }
    }

    function moveActive(step) {
      var count = state.visible.length;
      if (!count) return;
      var index = state.active < 0 ? (step > 0 ? -1 : 0) : state.active;
      for (var tries = 0; tries < count; tries += 1) {
        index = (index + step + count) % count;
        if (!state.visible[index].disabled) { state.active = index; break; }
      }
      paintActive();
    }

    function findOptionTarget(node) {
      var target = node;
      while (target && target !== list) {
        if (target.classList && target.classList.contains('combo-option')) return target;
        target = target.parentNode;
      }
      return null;
    }

    input.addEventListener('mousedown', function () { pointerFocus = true; });
    input.addEventListener('focus', function () {
      openList();
      if (pointerFocus) selectOnMouseUp = true;
      pointerFocus = false;
      try { input.select(); } catch (e) { /* ignore */ }
    });
    input.addEventListener('mouseup', function (event) {
      if (selectOnMouseUp) {
        event.preventDefault();
        selectOnMouseUp = false;
      }
    });
    input.addEventListener('input', function () {
      if (!state.open) openList();
      state.query = input.value;
      renderList(false);
      positionList();
    });
    input.addEventListener('blur', function () {
      selectOnMouseUp = false;
      pointerFocus = false;
      closeList(true);
    });
    input.addEventListener('keydown', function (event) {
      var key = event.key || '';
      if (key === 'ArrowDown' || key === 'Down') {
        event.preventDefault();
        if (!state.open) openList();
        else moveActive(1);
      } else if (key === 'ArrowUp' || key === 'Up') {
        event.preventDefault();
        if (!state.open) openList();
        else moveActive(-1);
      } else if (key === 'Enter') {
        if (state.open) {
          if (state.active >= 0 && state.visible[state.active] && !state.visible[state.active].disabled) {
            event.preventDefault();
            choose(state.visible[state.active].value);
          } else {
            event.preventDefault();
          }
        }
      } else if (key === 'Escape' || key === 'Esc') {
        if (state.open) {
          event.preventDefault();
          event.stopPropagation();
          closeList(true);
        }
      } else if (key === 'Tab') {
        if (state.open) closeList(true);
      }
    });

    caret.addEventListener('mousedown', function (event) { event.preventDefault(); });
    caret.addEventListener('click', function (event) {
      event.preventDefault();
      if (input.disabled) return;
      if (state.open) { closeList(true); return; }
      if (document.activeElement !== input) input.focus();
      openList();
    });

    list.addEventListener('mousedown', function (event) {
      if (findOptionTarget(event.target)) event.preventDefault();
    });
    list.addEventListener('click', function (event) {
      var target = findOptionTarget(event.target);
      if (!target || (target.classList && target.classList.contains('is-disabled'))) return;
      choose(target.getAttribute('data-value'));
    });

    function onDocumentMouseDown(event) {
      if (!state.open) return;
      if (wrap.contains(event.target) || list.contains(event.target)) return;
      closeList(true);
    }
    document.addEventListener('mousedown', onDocumentMouseDown, true);

    function onViewportChange(event) {
      if (!state.open) return;
      if (event && event.type === 'scroll') {
        var target = event.target;
        if (target === list || (target && list.contains && list.contains(target))) return;
      }
      positionList();
    }
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);

    var form = select.form || (select.closest ? select.closest('form') : null);
    if (form) {
      form.addEventListener('reset', function () {
        window.setTimeout(function () {
          if (state.open) closeList(false);
          syncFromSelect();
        }, 0);
      });
    }

    try {
      Object.defineProperty(select, 'value', {
        configurable: true,
        enumerable: true,
        get: function () { return nativeGet(); },
        set: function (value) { nativeSet(value); syncFromSelect(); }
      });
    } catch (e) { /* fallback to native value property */ }

    select.focus = function () { input.focus(); };
    select.blur = function () { input.blur(); };
    select.addEventListener('change', function () { syncFromSelect(); });

    if (window.MutationObserver) {
      try {
        var observer = new MutationObserver(function () { syncFromSelect(); });
        observer.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
      } catch (e) { /* ignore */ }
    }

    syncFromSelect();
    select.__comboApi = {
      input: input,
      list: list,
      refresh: function () { syncFromSelect(); },
      open: openList,
      close: function () { closeList(true); }
    };
    return select.__comboApi;
  }

  function enhancePortalSearchableSelects() {
    var ids = [
      'financeDepositStudent', 'manualStudent', 'financeChatTarget',
      'parentChatTarget', 'revokeStudent', 'adminExportSchoolSelect',
      'adminSchoolFilter', 'parentClassFilter', 'saClassFilter', 'quizSubject'
    ];
    ids.forEach(function (id) {
      var select = document.getElementById(id);
      if (select && select.tagName === 'SELECT') enhanceSearchableSelect(select);
    });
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
      if (window.location.search && (window.location.search.indexOf('payment=return') !== -1 || window.location.search.indexOf('payment=cancel') !== -1) && window.history && window.history.replaceState) {
        var cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch (e) { /* ignore */ }
  }

  /* Handle a hosted-checkout return when there is no tracked pending
   * deposit in localStorage (e.g. storage was cleared or the tab was closed
   * and reopened). Uses ?reference= to query the stored payment status so the
   * wallet is never credited by the browser return alone — only a verified
   * webhook or callback credits. Shows success/failed/pending state clearly. */
  function handlePaymentReturn() {
    try {
      var search = window.location.search || '';
      if (search.indexOf('payment=return') === -1 && search.indexOf('payment=cancel') === -1) return;
      if (loadPendingDeposit()) return; /* checkPendingDeposit owns this case */

      var match = /[?&]reference=([^&#]+)/.exec(search);
      if (!match) {
        cleanPaymentReturnQuery();
        return;
      }
      var reference = decodeURIComponent(match[1].replace(/\+/g, ' '));
      api('/api/payments/status', { method: 'POST', body: { referenceId: reference } }).then(function (res) {
        var status = String((res && res.status) || '').toUpperCase();
        var credited = !!(res && res.credited);
        var providerName = (res && res.provider) || 'NardoPay';
        showDepositGuidance(res || { referenceId: reference, status: 'PENDING', credited: false });
        if (search.indexOf('payment=cancel') !== -1 && status !== 'SUCCESSFUL') {
          toast('Payment was cancelled. Your wallet is unchanged.', 'error');
        } else if (status === 'SUCCESSFUL' && credited) {
          toast((res && res.message) || ('Deposit confirmed by ' + providerName + '. ' + money(res.netAmount) + ' credited.'), 'success');
        } else if (status === 'FAILED' || status === 'EXPIRED') {
          toast(((res && res.message) || (providerName + ' payment was not completed (' + status + '). Wallet unchanged.')) + ((res && res.nextStep) ? ' ' + res.nextStep : ''), 'error');
        } else {
          toast(((res && res.message) || ('Payment return received (' + (status || 'pending') + ').')) + ((res && res.nextStep) ? ' ' + res.nextStep : ''), 'info');
        }
      }).catch(function () {
        /* Best effort only; do not block the dashboard. */
      }).then(function () {
        cleanPaymentReturnQuery();
      });
    } catch (e) { /* ignore */ }
  }

  /* Open a blank tab synchronously from the user's click so pop-up
   * blockers allow NardoPay checkout to open in another tab while this
   * dashboard stays open. */
  function openNardoPayTab() {
    try {
      var tab = window.open('about:blank', '_blank');
      if (tab) {
        try {
          tab.document.title = 'Opening NardoPay...';
          tab.document.body.innerHTML = '<p style="font-family:Segoe UI,system-ui,sans-serif;padding:32px;color:#2f3a36">Opening NardoPay secure checkout...</p>';
        } catch (e) { /* ignore */ }
      }
      return tab || null;
    } catch (e) { return null; }
  }

  function closeNardoPayTab(tab) {
    try { if (tab && !tab.closed) tab.close(); } catch (e) { /* ignore */ }
  }

  function directNardoPayTab(tab, checkoutUrl) {
    if (tab && !tab.closed) {
      try { tab.location.href = checkoutUrl; return true; } catch (e) { /* try a fresh tab below */ }
    }
    var opened = null;
    try { opened = window.open(checkoutUrl, '_blank'); } catch (e2) { opened = null; }
    return Boolean(opened);
  }

  var pendingDepositPoll = null;

  function nudgePendingDepositPoll() {
    if (document.hidden) return;
    try {
      if (pendingDepositPoll && typeof pendingDepositPoll.nudge === 'function') pendingDepositPoll.nudge();
    } catch (e) { /* ignore */ }
    try {
      if (pendingSubscriptionPoll && typeof pendingSubscriptionPoll.nudge === 'function') pendingSubscriptionPoll.nudge();
    } catch (e2) { /* ignore */ }
  }
  window.addEventListener('focus', nudgePendingDepositPoll);
  document.addEventListener('visibilitychange', nudgePendingDepositPoll);

  function startNardoPayCheckout(data, userId, checkoutTab, onUpdate) {
    var referenceId = (data && (data.referenceId || data.reference)) || '';
    var checkoutUrl = (data && data.checkoutUrl) || '';
    if (!referenceId || !checkoutUrl) {
      closeNardoPayTab(checkoutTab);
      return false;
    }
    savePendingDeposit({
      referenceId: referenceId,
      userId: String(userId),
      amount: Number(data.amount || 0),
      provider: 'NardoPay',
      createdAt: Date.now()
    });
    /* Hosted NardoPay checkout opens in another tab. This dashboard stays
     * open and polls /api/payments/status until NardoPay's verified webhook
     * credits the wallet; the browser return alone never credits it. */
    if (!directNardoPayTab(checkoutTab, checkoutUrl)) {
      clearPendingDeposit();
      toast('Allow pop-ups for this site to open NardoPay checkout in a new tab.', 'error');
      return false;
    }
    var smsInfo = (data && data.smsConfirmation) || null;
    var smsNote = '';
    if (smsInfo && smsInfo.sent) {
      smsNote = ' An SMS with your deposit reference and a 6-digit confirmation code was sent to ' + (smsInfo.phone || 'your registered phone') + '.';
    } else if (smsInfo && smsInfo.code === 'PHONE_REQUIRED') {
      smsNote = ' Add your own phone number in your profile to receive an SMS confirmation code.';
    } else if (smsInfo && smsInfo.message) {
      smsNote = ' ' + smsInfo.message;
    }
    showDepositGuidance({
      referenceId: referenceId,
      status: 'PENDING',
      credited: false,
      smsConfirmed: false,
      message: 'NardoPay checkout opened for ' + money(data.amount) + '. Your reference is ' + referenceId + '.',
      nextStep: 'Complete payment on NardoPay.' + smsNote + ' If NardoPay does not confirm within a minute, check the Deposits list below, enter your SMS code to confirm, or upload your NardoPay receipt. Do not pay twice.'
    });
    checkPendingDeposit([userId], onUpdate, { maxTries: 400, silentStart: true });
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

  function startSubscriptionCheckout(data, checkoutTab, onActive) {
    var referenceId = (data && (data.referenceId || data.reference)) || '';
    var checkoutUrl = (data && data.checkoutUrl) || '';
    if (!referenceId || !checkoutUrl) {
      closeNardoPayTab(checkoutTab);
      return false;
    }
    savePendingSubscription({
      referenceId: referenceId,
      amount: Number(data.amount || 0),
      term: data.term || '',
      createdAt: Date.now()
    });
    /* Hosted NardoPay checkout opens in another tab. This dashboard stays
     * open and checkPendingSubscription polls the stored subscription until
     * NardoPay's verified webhook confirms it. */
    if (!directNardoPayTab(checkoutTab, checkoutUrl)) {
      clearPendingSubscription();
      toast('Allow pop-ups for this site to open NardoPay checkout in a new tab.', 'error');
      return false;
    }
    checkPendingSubscription(onActive, { maxTries: 400, silentStart: true });
    return true;
  }

  var pendingSubscriptionPoll = null;

  function checkPendingSubscription(onActive, options) {
    var pending = loadPendingSubscription();
    if (!pending) return;
    if (pendingSubscriptionPoll) {
      try { pendingSubscriptionPoll.cancel(); } catch (e) { /* ignore */ }
    }
    var opts = options || {};
    var maxTries = Number(opts.maxTries || 12);
    var tries = 0;
    var settled = false;
    var timer = null;
    var pollToken = { cancel: null, nudge: null };
    pendingSubscriptionPoll = pollToken;

    function finish(active, message, type) {
      if (settled) return;
      settled = true;
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (pendingSubscriptionPoll === pollToken) pendingSubscriptionPoll = null;
      if (active) clearPendingSubscription();
      toast(message, type);
      if (typeof onActive === 'function') onActive(active);
    }
    function schedule() {
      if (settled || tries >= maxTries) {
        if (pendingSubscriptionPoll === pollToken) pendingSubscriptionPoll = null;
        return;
      }
      timer = window.setTimeout(tick, 3000);
    }
    function tick() {
      if (settled) return;
      timer = null;
      tries += 1;
      api('/api/payments/subscription/status').then(function (res) {
        if (settled) return;
        if (res && res.active === true) {
          finish(true, 'Subscription confirmed by NardoPay. Your account and linked students are unlocked.', 'success');
          return;
        }
        schedule();
      }).catch(function () {
        schedule();
      });
    }
    pollToken.cancel = function () {
      settled = true;
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (pendingSubscriptionPoll === pollToken) pendingSubscriptionPoll = null;
    };
    pollToken.nudge = function () {
      if (settled || !timer) return;
      window.clearTimeout(timer);
      timer = null;
      tick();
    };
    cleanPaymentReturnQuery();
    if (!opts.silentStart) toast('Checking your NardoPay subscription payment...', 'info');
    tick();
  }

  function checkPendingDeposit(userIds, onUpdate, options) {
    var pending = loadPendingDeposit();
    if (!pending) return;
    var allowed = (userIds || []).map(function (id) { return String(id); });
    if (allowed.length && allowed.indexOf(String(pending.userId)) === -1) return;
    if (pendingDepositPoll && pendingDepositPoll.referenceId === pending.referenceId) return;
    if (pendingDepositPoll) {
      try { pendingDepositPoll.cancel(); } catch (e) { /* ignore */ }
    }

    var opts = options || {};
    var maxTries = Number(opts.maxTries || 10);
    var intervalMs = Number(opts.intervalMs || 3000);
    var pendingProvider = String(pending.provider || 'NardoPay');
    var tries = 0;
    var settled = false;
    var timer = null;
    var lastStatus = null;
    var gaveUpNotified = false;
    var pollToken = { referenceId: pending.referenceId, cancel: null, nudge: null };
    pendingDepositPoll = pollToken;

    function finish(message, type, source) {
      if (settled) return;
      settled = true;
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (pendingDepositPoll === pollToken) pendingDepositPoll = null;
      if (source) showDepositGuidance(source);
      clearPendingDeposit();
      toast(message, type);
      if (typeof onUpdate === 'function') onUpdate();
    }
    function schedule() {
      if (settled) return;
      if (tries >= maxTries) {
        if (pendingDepositPoll === pollToken) pendingDepositPoll = null;
        if (!gaveUpNotified) {
          gaveUpNotified = true;
          var pendingInfo = lastStatus || {
            referenceId: pending.referenceId,
            status: 'PENDING',
            credited: false,
            provider: pendingProvider,
            message: pendingProvider + ' has not confirmed this payment yet. Your wallet is unchanged.',
            nextStep: 'If you completed payment, wait a minute and check the Deposits list below. If you were debited, upload your ' + pendingProvider + ' receipt with reference ' + pending.referenceId + ' or email schoolarhubug@gmail.com. Do not pay twice.'
          };
          showDepositGuidance(pendingInfo);
          toast(pendingInfo.message + ' ' + (pendingInfo.nextStep || ''), 'info');
        }
        return;
      }
      timer = window.setTimeout(tick, intervalMs);
    }
    function tick() {
      if (settled) return;
      timer = null;
      tries += 1;
      api('/api/payments/status', { method: 'POST', body: { referenceId: pending.referenceId } }).then(function (res) {
        if (settled) return;
        if (!res || !res.status) res = { referenceId: pending.referenceId, status: 'PENDING', credited: false };
        lastStatus = res;
        showDepositGuidance(res);
        var status = String((res && res.status) || '').toUpperCase();
        var credited = !!(res && res.credited);
        var providerName = String((res && res.provider) || pendingProvider || 'NardoPay');
        if (status === 'SUCCESSFUL' && credited) {
          finish((res && res.message) || ('Deposit confirmed by ' + providerName + '. ' + money(res.netAmount) + ' credited.'), 'success', res);
          return;
        }
        if (status === 'SUCCESSFUL' && !credited) {
          finish(((res && res.message) || (providerName + ' reported this payment, but the wallet credit has not been recorded yet.')) + ((res && res.nextStep) ? ' ' + res.nextStep : ''), 'error', res);
          return;
        }
        if (status === 'FAILED' || status === 'EXPIRED') {
          finish(((res && res.message) || (providerName + ' payment was not completed (' + status + ').')) + ((res && res.nextStep) ? ' ' + res.nextStep : ''), 'error', res);
          return;
        }
        schedule();
      }).catch(function (err) {
        if (settled) return;
        var code = Number(err && err.status);
        if (code === 400) {
          finish(errorMessage(err), 'error');
          return;
        }
        if (code === 401 || code === 403 || code === 404) {
          if (pendingDepositPoll === pollToken) pendingDepositPoll = null;
          return;
        }
        schedule();
      });
    }
    pollToken.cancel = function () {
      settled = true;
      if (timer) { window.clearTimeout(timer); timer = null; }
      if (pendingDepositPoll === pollToken) pendingDepositPoll = null;
    };
    pollToken.nudge = function () {
      if (settled || !timer) return;
      window.clearTimeout(timer);
      timer = null;
      tick();
    };
    cleanPaymentReturnQuery();
    if (!opts.silentStart) toast('Checking your payment status...', 'info');
    tick();
  }

  function requireUser(roles) {
    var user = getUser();
    if (!user || !getToken()) {
      window.location.replace('login.html');
      return null;
    }
    if (roles && roles.length && roles.indexOf(String(user.role || '').toUpperCase()) === -1) {
      window.location.replace(ROLE_HOME[String(user.role || '').toUpperCase()] || 'login.html');
      return null;
    }
    return user;
  }

  function hydrateChrome(user) {
    $$('.js-user-name').forEach(function (el) { setText(el, user.username || 'Account'); });
    $$('.js-user-role').forEach(function (el) { setText(el, roleLabel(user.role)); });
    $$('.js-user-avatar').forEach(function (el) {
      var size = el.classList.contains('lg') ? ' lg' : (el.classList.contains('sm') ? ' sm' : '');
      el.className = 'avatar js-user-avatar ' + (ROLE_TONE[user.role] || '') + size + (user.avatar_url ? ' has-photo' : '');
      if (user.avatar_url) el.innerHTML = '<img src="' + esc(user.avatar_url) + '" alt="">';
      else setText(el, initials(user.username));
    });
    $$('.js-school-name').forEach(function (el) { setText(el, user.school_name || '—'); });
    $$('.js-school-code').forEach(function (el) { setText(el, user.school_code || '—'); });
  }

  /* Return an avatar span for inline templates: uses the profile picture when
   * present, otherwise falls back to the user's initials. */
  function avatarHtml(user, tone, size, fallbackName) {
    var cls = 'avatar ' + (tone || '') + (size ? ' ' + size : '') + (user && user.avatar_url ? ' has-photo' : '');
    if (user && user.avatar_url) {
      return '<span class="' + cls + '" aria-hidden="true"><img src="' + esc(user.avatar_url) + '" alt=""></span>';
    }
    return '<span class="' + cls + '" aria-hidden="true">' + esc(initials(user && user.username ? user.username : fallbackName)) + '</span>';
  }

  function avatarPhotoHtml(avatarUrl) {
    if (avatarUrl) return '<span class="avatar has-photo sm" aria-hidden="true"><img src="' + esc(avatarUrl) + '" alt=""></span>';
    return '<span class="avatar sm" aria-hidden="true">?</span>';
  }

  function bindLogout() {
    $$('.js-logout').forEach(function (btn) {
      btn.addEventListener('click', function (event) {
        event.preventDefault();
        btn.disabled = true;
        api('/api/auth/logout', { method: 'POST' }).catch(function () { return null; }).then(function () {
          clearSession();
          window.location.replace('login.html');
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

  /* ------------------------------------------------------------------ */
  /* Profile settings (all signed-in portals): profile picture, name,     */
  /* phone number and email. Password/role changes stay separate.         */
  /* ------------------------------------------------------------------ */

  function bindProfileButton() {
    var topRight = $('.portal-topbar-right');
    if (!topRight) return;
    var btn = $('#profileTopBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'profileTopBtn';
      btn.className = 'btn outline sm';
      btn.textContent = 'Profile';
      btn.setAttribute('aria-label', 'Open profile settings');
      topRight.insertBefore(btn, topRight.firstChild);
      btn.addEventListener('click', function () { openProfileModal(); });
    }
  }

  function openProfileModal() {
    var current = getUser() || {};
    var pendingAvatar = current.avatar_url || null;

    function previewHtml(avatarUrl, name) {
      if (avatarUrl) return '<img src="' + esc(avatarUrl) + '" alt="Profile picture preview">';
      return esc(initials(name || current.username));
    }

    var bodyHtml =
      '<div id="profileAlert" class="alert info" role="alert" hidden></div>' +
      '<div class="stack-sm">' +
        '<div class="profile-avatar-row">' +
          '<span class="profile-avatar-preview" id="profileAvatarPreview">' + previewHtml(pendingAvatar, current.username) + '</span>' +
          '<div class="grow stack-sm">' +
            '<label class="small strong" for="profileAvatarFile">Profile picture</label>' +
            '<input id="profileAvatarFile" class="input" type="file" accept="image/png,image/jpeg,image/webp,image/gif">' +
            '<div class="row"><button type="button" class="btn ghost sm" id="profileAvatarRemoveBtn">Remove picture</button>' +
            '<span class="tiny muted">PNG, JPG, WEBP or GIF. Images are resized automatically for fast loading.</span></div>' +
          '</div>' +
        '</div>' +
        '<div class="field">' +
          '<label for="profileName">Full name</label>' +
          '<input id="profileName" class="input" type="text" maxlength="100" autocomplete="name" value="' + esc(current.username || '') + '">' +
        '</div>' +
        '<div class="field">' +
          '<label for="profileEmail">Email address</label>' +
          '<input id="profileEmail" class="input" type="email" autocomplete="email" value="' + esc(current.email || '') + '">' +
        '</div>' +
        '<div class="field">' +
          '<label for="profilePhone">Phone number</label>' +
          '<input id="profilePhone" class="input" type="tel" inputmode="tel" autocomplete="tel" placeholder="e.g. 0700123456" value="' + esc(current.phone_number || '') + '">' +
          '<span class="help">Used for SMS codes (password reset, approval status and wallet verification). Changing it marks the number unverified until you verify it again.</span>' +
        '</div>' +
        '<p class="tiny muted">Role, school and password cannot be changed from profile settings. Use "Reset password" or "Forgot password" to change your password.</p>' +
      '</div>';

    openModal({
      title: 'Profile settings',
      subtitle: roleLabel(current.role) + (current.school_code ? ' · ' + current.school_code : ''),
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="profileSaveBtn">Save profile</button>',
      size: ''
    });

    function paintPreview() {
      var el = $('#profileAvatarPreview');
      if (el) el.innerHTML = previewHtml(pendingAvatar, val('profileName') || current.username);
    }

    var nameInput = $('#profileName');
    if (nameInput) nameInput.addEventListener('input', paintPreview);

    var fileInput = $('#profileAvatarFile');
    if (fileInput) {
      fileInput.addEventListener('change', function () {
        var file = fileInput.files && fileInput.files[0];
        if (!file) return;
        if (!/^image\//i.test(file.type || '')) {
          setAlert('#profileAlert', 'Choose an image file (PNG, JPG, WEBP or GIF).', 'error');
          fileInput.value = '';
          return;
        }
        if (file.size > 8 * 1024 * 1024) {
          setAlert('#profileAlert', 'That image is larger than 8 MB. Choose a smaller picture.', 'error');
          fileInput.value = '';
          return;
        }
        var reader = new FileReader();
        reader.onload = function () {
          var img = new Image();
          img.onload = function () {
            var maxSide = 192;
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            var scale = Math.min(1, maxSide / Math.max(w, h));
            var cw = Math.max(1, Math.round(w * scale));
            var ch = Math.max(1, Math.round(h * scale));
            var canvas = document.createElement('canvas');
            canvas.width = cw;
            canvas.height = ch;
            var ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, cw, ch);
            try {
              pendingAvatar = canvas.toDataURL('image/jpeg', 0.82);
            } catch (e) {
              pendingAvatar = String(reader.result || '');
            }
            setAlert('#profileAlert', 'Picture ready. Save your profile to apply it.', 'info');
            paintPreview();
          };
          img.onerror = function () {
            setAlert('#profileAlert', 'That image could not be opened. Choose a different picture.', 'error');
            fileInput.value = '';
          };
          img.src = String(reader.result || '');
        };
        reader.onerror = function () {
          setAlert('#profileAlert', 'Could not read that image. Please choose it again.', 'error');
        };
        reader.readAsDataURL(file);
      });
    }

    var removeBtn = $('#profileAvatarRemoveBtn');
    if (removeBtn) {
      removeBtn.addEventListener('click', function () {
        pendingAvatar = null;
        if (fileInput) fileInput.value = '';
        setAlert('#profileAlert', 'Picture removed. Save your profile to apply the change.', 'info');
        paintPreview();
      });
    }

    var saveBtn = $('#profileSaveBtn');
    if (saveBtn) {
      saveBtn.addEventListener('click', function () {
        var username = val('profileName');
        var email = val('profileEmail').toLowerCase();
        var phoneRaw = val('profilePhone');
        var phone = phoneRaw ? normalizePhone(phoneRaw) : '';
        setAlert('#profileAlert', '');
        if (username.length < 2) { setAlert('#profileAlert', 'Enter your full name.', 'error'); $('#profileName').focus(); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { setAlert('#profileAlert', 'Enter a valid email address.', 'error'); $('#profileEmail').focus(); return; }
        if (phoneRaw && !phone) { setAlert('#profileAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error'); $('#profilePhone').focus(); return; }
        setBusy(saveBtn, true, 'Saving...');
        api('/api/auth/profile', {
          method: 'PUT',
          body: { username: username, email: email, phone_number: phone || null, avatar_url: pendingAvatar }
        }).then(function (data) {
          setBusy(saveBtn, false, null, 'Save profile');
          var updated = (data && data.user) || {};
          var nextUser = Object.assign({}, getUser() || current, updated);
          saveSession(getToken(), nextUser);
          hydrateChrome(nextUser);
          updatePhoneVerifyButton(nextUser);
          closeModal();
          toast((data && data.message) || 'Profile updated successfully.', 'success');
        }).catch(function (err) {
          setBusy(saveBtn, false, null, 'Save profile');
          setAlert('#profileAlert', errorMessage(err), 'error');
        });
      });
    }
  }

  function portalSetup(roles) {
    var user = requireUser(roles);
    if (!user) return null;
    hydrateChrome(user);
    bindLogout();
    bindProfileButton();
    bindPhoneVerification(user);
    bindThemeButtons();
    bindPortalNav();
    initPortalPages();
    checkWebappLock();
    return user;
  }

  /* Each portal sidebar destination is its own page: only the selected
   * data page is shown, so users never scroll past unrelated sections.
   * The URL hash keeps the current page addressable and back/forward works. */
  var portalPageActivator = null;

  function initPortalPages() {
    var main = document.querySelector('main.portal-content[data-portal-paged]');
    if (!main) return;
    var pages = {};
    $$('[data-portal-page]', main).forEach(function (el) {
      var key = String(el.getAttribute('data-portal-page') || '').trim();
      if (!key) return;
      if (!pages[key]) pages[key] = [];
      pages[key].push(el);
    });
    var keys = Object.keys(pages);
    if (!keys.length) return;
    var defaultKey = keys.indexOf('overview') !== -1 ? 'overview' : keys[0];
    var sidebar = $('#portalSidebar');
    var links = sidebar ? $$('.side-link', sidebar) : [];
    var titleEl = document.querySelector('.topbar-page-title');
    var defaultTitle = titleEl ? String(titleEl.textContent || '') : '';

    function keyFromHash() {
      var raw = String(window.location.hash || '').replace(/^#\/?/, '').split('?')[0];
      try { raw = decodeURIComponent(raw); } catch (e) { /* ignore */ }
      return pages[raw] ? raw : defaultKey;
    }
    function labelFor(key) {
      var found = '';
      links.forEach(function (link) {
        if (!found && String(link.getAttribute('href') || '') === '#' + key) {
          var clone = link.cloneNode(true);
          $$('.side-ico', clone).forEach(function (ico) {
            if (ico.parentNode) ico.parentNode.removeChild(ico);
          });
          found = String(clone.textContent || '').replace(/\s+/g, ' ').trim();
        }
      });
      return found;
    }
    function activate(key, opts) {
      if (!pages[key]) key = defaultKey;
      keys.forEach(function (k) {
        pages[k].forEach(function (el) {
          var active = k === key;
          el.hidden = !active;
          el.classList.toggle('is-portal-page-active', active);
        });
      });
      links.forEach(function (link) {
        var target = String(link.getAttribute('href') || '').replace(/^#/, '');
        var active = target === key;
        link.classList.toggle('active', active);
        if (active) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      });
      if (titleEl) {
        var label = labelFor(key);
        titleEl.textContent = key === defaultKey ? defaultTitle : (label || defaultTitle);
      }
      if (!opts || opts.scroll !== false) {
        try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
      }
    }
    portalPageActivator = activate;
    links.forEach(function (link) {
      var target = String(link.getAttribute('href') || '').replace(/^#/, '');
      if (!pages[target]) return;
      link.addEventListener('click', function (event) {
        event.preventDefault();
        if (window.location.hash !== '#' + target) {
          try { window.history.pushState(null, '', '#' + target); }
          catch (e) { window.location.hash = target; }
        }
        activate(target);
      });
    });
    window.addEventListener('hashchange', function () { activate(keyFromHash()); });
    activate(keyFromHash(), { scroll: false });
  }

  function revealPortalPageFor(el) {
    if (!el || !el.closest || !portalPageActivator) return;
    var pageEl = el.closest('[data-portal-page]');
    if (!pageEl) return;
    if (pageEl.classList.contains('is-portal-page-active')) return;
    var key = String(pageEl.getAttribute('data-portal-page') || '');
    if (key) portalPageActivator(key, { scroll: false });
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

  var NETWORK_ERROR_MESSAGE = 'Unable to reach Schoolar Hub UG. Check your internet connection and try again.';

  function apiErrorMessage(res, data, fallback) {
    var message = data && (data.message || data.error);
    if (typeof message === 'string' && message && message.charAt(0) !== '<') return message;
    if (res.status >= 500) {
      return 'The Schoolar Hub service is temporarily unavailable (HTTP ' + res.status + '). Please try again in a moment.';
    }
    return fallback + ' status ' + res.status;
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Accept': 'application/json' };
    if (opts.headers && typeof opts.headers === 'object') {
      Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });
    }
    var token = getToken();
    if (opts.auth !== false && token) headers['Authorization'] = 'Bearer ' + token;
    var fetchOptions = { method: opts.method || 'GET', headers: headers };
    if (opts.rawBody !== undefined && opts.rawBody !== null) {
      headers['Content-Type'] = opts.contentType || 'application/octet-stream';
      fetchOptions.body = opts.rawBody;
    } else if (opts.body !== undefined && opts.body !== null) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(opts.body);
    }

    return fetch(path, fetchOptions).catch(function () {
      throw new Error(NETWORK_ERROR_MESSAGE);
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = {};
        if (text) {
          try { data = JSON.parse(text); }
          catch (e) { data = { message: text }; }
        }
        if (!res.ok) {
          var err = new Error(apiErrorMessage(res, data, 'Request failed with'));
          err.status = res.status;
          err.data = data;
          if (res.status === 401 && opts.auth !== false) {
            clearSession();
            var page = document.body ? document.body.getAttribute('data-page') : '';
            if (page !== 'login') window.location.replace('login.html');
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
  /* File download helpers (CSV / JSON exports + one-time credentials)   */
  /* ------------------------------------------------------------------ */

  function fileStamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function triggerDownload(blob, filename) {
    var safeName = filename || 'download';
    /* In the Android/iOS APK every downloaded file must stay inside the app
     * as a downloaded file. SchoolarMobile.saveDownload persists it on the
     * device (Capacitor Filesystem when available, otherwise IndexedDB) and
     * exposes it in the in-app Downloads panel. */
    if (window.SchoolarMobile && typeof window.SchoolarMobile.saveDownload === 'function') {
      try {
        return Promise.resolve(window.SchoolarMobile.saveDownload(blob, safeName));
      } catch (e) { /* fall through to browser download */ }
    }
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = safeName;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    window.setTimeout(function () {
      if (link.parentNode) link.parentNode.removeChild(link);
      URL.revokeObjectURL(url);
    }, 1000);
    return Promise.resolve();
  }

  function csvRowsToText(rows) {
    return (rows || []).map(function (row) {
      return row.map(function (cell) {
        var text = cell === null || cell === undefined ? '' : String(cell);
        if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
        if (/[",\r\n]/.test(text)) text = '"' + text.replace(/"/g, '""') + '"';
        return text;
      }).join(',');
    }).join('\r\n') + '\r\n';
  }

  function readTextFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('Could not read that file. Please choose it again.')); };
      reader.readAsText(file);
    });
  }

  function downloadApi(path, fallbackName) {
    var headers = {};
    var token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return fetch(path, { method: 'GET', headers: headers }).catch(function () {
      throw new Error(NETWORK_ERROR_MESSAGE);
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (text) {
          var data = {};
          if (text) {
            try { data = JSON.parse(text); }
            catch (e) { data = { message: text }; }
          }
          var downloadMsg = apiErrorMessage(res, data, 'Download failed with');
          var nextStep = data && typeof data === 'string' ? '' : (data.nextStep || (data.guidance && data.guidance.nextStep) || '');
          if (nextStep) downloadMsg += ' ' + nextStep;
          var err = new Error(downloadMsg);
          err.status = res.status;
          err.code = data && data.code;
          err.data = data;
          if (res.status === 401) {
            clearSession();
            window.location.replace('login.html');
          }
          throw err;
        });
      }
      var disposition = res.headers.get('Content-Disposition') || '';
      var match = /filename="?([^";]+)"?/i.exec(disposition);
      var filename = match && match[1] ? match[1] : (fallbackName || 'download');
      return res.blob().then(function (blob) {
        return Promise.resolve(triggerDownload(blob, filename)).then(function () {
          return filename;
        });
      });
    });
  }

  function safeDownloadFilename(name) {
    return String(name || 'receipt').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'receipt';
  }

  function downloadReceipt(reference, btn) {
    var ref = String(reference || '').trim();
    if (!ref) {
      toast('No receipt reference is available for this payment.', 'error');
      return Promise.resolve(null);
    }
    var fallback = 'SchoolarHub-Receipt-' + safeDownloadFilename(ref) + '.pdf';
    var oldLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Preparing receipt...'; }
    return downloadApi('/api/payments/receipt/' + encodeURIComponent(ref), fallback)
      .then(function (filename) {
        toast('Receipt saved: ' + filename, 'success');
        return filename;
      })
      .catch(function (err) {
        toast(errorMessage(err), 'error');
        return null;
      })
      .then(function (result) {
        if (btn) { btn.disabled = false; btn.textContent = oldLabel || 'Download receipt (PDF)'; }
        return result;
      });
  }

  function depositGuidanceInfo(source) {
    var info = source || {};
    var guidance = info.guidance && typeof info.guidance === 'object' ? info.guidance : {};
    return {
      referenceId: info.referenceId || info.reference || info.paymentReference || '',
      status: String(info.status || '').toUpperCase(),
      credited: info.credited === true,
      smsConfirmed: info.smsConfirmed === true || Boolean(info.smsConfirmedAt),
      code: info.code || guidance.code || '',
      message: info.message || guidance.message || '',
      nextStep: info.nextStep || guidance.nextStep || '',
      netAmount: info.netAmount
    };
  }

  function renderDepositGuidanceBox(el, source) {
    if (!el) return;
    if (!source) {
      el.hidden = true;
      el.innerHTML = '';
      el.className = 'alert';
      return;
    }
    var info = depositGuidanceInfo(source);
    if (!info.message && !info.nextStep && !info.referenceId) {
      el.hidden = true;
      el.innerHTML = '';
      el.className = 'alert';
      return;
    }
    var credited = info.credited && info.status === 'SUCCESSFUL';
    var pending = !credited && info.status !== 'FAILED' && Boolean(info.referenceId);
    var tone = credited ? 'success' : (info.status === 'FAILED' ? 'error' : 'warning');
    var html = '';
    if (info.message) html += '<div><strong>' + esc(info.message) + '</strong></div>';
    if (info.nextStep) html += '<div class="small mt-1">' + esc(info.nextStep) + '</div>';
    if (info.referenceId) html += '<div class="small mt-1">Reference: <strong>' + esc(info.referenceId) + '</strong></div>';
    if (pending && !info.smsConfirmed) {
      html += '<div class="mt-2"><button type="button" class="btn outline sm js-open-deposit-confirm" data-reference="' + esc(info.referenceId) + '">Confirm deposit by SMS</button></div>';
    }
    if (pending && info.smsConfirmed) {
      html += '<div class="small mt-1"><strong>SMS confirmation verified.</strong> Refresh the deposit list or contact support if the credit has not appeared; do not pay twice.</div>';
    }
    if (credited && info.referenceId) {
      html += '<div class="mt-2"><button type="button" class="btn outline sm js-download-receipt" data-reference="' + esc(info.referenceId) + '">Download receipt (PDF)</button></div>';
    }
    el.className = 'alert ' + tone;
    el.innerHTML = html;
    el.hidden = false;
    var btn = el.querySelector('.js-download-receipt');
    if (btn) {
      btn.addEventListener('click', function () { downloadReceipt(btn.getAttribute('data-reference'), btn); });
    }
    var confirmBtn = el.querySelector('.js-open-deposit-confirm');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', function () {
        openDepositConfirmModal(confirmBtn.getAttribute('data-reference'));
      });
    }
  }

  function showDepositGuidance(source) {
    var targets = ['#parentDepositGuidance', '#financeDepositGuidance', '#adminDepositGuidance'];
    if (source) {
      for (var i = 0; i < targets.length; i += 1) {
        var targetEl = $(targets[i]);
        if (targetEl) { revealPortalPageFor(targetEl); break; }
      }
    }
    targets.forEach(function (sel) {
      var el = $(sel);
      if (el) renderDepositGuidanceBox(el, source);
    });
  }

  function depositStatusTone(item) {
    var status = String((item && item.status) || '').toUpperCase();
    if (item && item.credited === true && status === 'SUCCESSFUL') return 'green';
    if (status === 'FAILED' || status === 'EXPIRED') return 'red';
    if (status === 'SUCCESSFUL') return 'gold';
    return 'gold';
  }

  function depositActionHtml(item) {
    if (item && item.credited === true && String(item.status || '').toUpperCase() === 'SUCCESSFUL') {
      return '<button type="button" class="btn outline sm js-download-receipt" data-reference="' + esc(item.referenceId) + '">Download receipt (PDF)</button>';
    }
    var guidance = (item && item.guidance) || {};
    var text = (item && (item.nextStep || item.message)) || guidance.nextStep || guidance.message || 'Waiting for payment confirmation.';
    var html = '<div class="cell-sub" style="white-space:normal;max-width:340px;">' + esc(text) + '</div>';
    var ref = item && item.referenceId ? String(item.referenceId) : '';
    var failed = String((item && item.status) || '').toUpperCase() === 'FAILED';
    var creditedNow = item && item.credited === true && String(item.status || '').toUpperCase() === 'SUCCESSFUL';
    if (ref) {
      var buttons = '';
      if (item.canConfirm && !item.smsConfirmed && !failed && !creditedNow) {
        buttons += '<button type="button" class="btn outline sm js-open-deposit-confirm" data-reference="' + esc(ref) + '">Confirm by SMS</button>';
      }
      if (item.canReconcile && item.smsConfirmed && !failed && !creditedNow) {
        buttons += (buttons ? ' ' : '') + '<button type="button" class="btn forest sm js-reconcile-deposit" data-reference="' + esc(ref) + '">Reconcile &amp; credit</button>';
      }
      if (buttons) html += '<div class="mt-1 btn-row">' + buttons + '</div>';
    }
    return html;
  }

  function triggerDepositRefresh() {
    ['#parentDepositsRefreshBtn', '#financeDepositsRefreshBtn', '#adminDepositsRefreshBtn'].forEach(function (sel) {
      var btn = $(sel);
      if (btn) {
        try { btn.click(); } catch (e) { /* ignore */ }
      }
    });
  }

  function openDepositConfirmModal(initialReference) {
    var refValue = String(initialReference || '').trim();
    var bodyHtml =
      '<div class="stack-sm">' +
        '<div id="depositConfirmAlert" class="alert info" role="alert" hidden></div>' +
        '<div class="field">' +
          '<label for="depositConfirmReference">Deposit reference</label>' +
          '<input id="depositConfirmReference" class="input" type="text" maxlength="80" autocomplete="off" placeholder="e.g. NP-XXXXXXXX-XXXXXXXXXX" value="' + esc(refValue) + '" data-autofocus>' +
          '<span class="help">Use the NP-... reference sent in your SMS or shown in the deposit list.</span>' +
        '</div>' +
        '<div class="field">' +
          '<label for="depositConfirmCode">6-digit SMS confirmation code</label>' +
          '<input id="depositConfirmCode" class="input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="Enter the 6-digit code from the SMS">' +
          '<span class="help">We send the reference and code to your registered phone. If you did not receive it, tap Send SMS code.</span>' +
        '</div>' +
        '<div class="alert info">Confirming the 6-digit SMS code checks the stored deposit status: a pending NardoPay deposit is credited once and marked complete; an already credited deposit stays unchanged; a failed deposit needs no SMS confirmation.</div>' +
      '</div>';
    openModal({
      title: 'Confirm deposit by SMS',
      subtitle: 'Reference + 6-digit code',
      body: bodyHtml,
      footer: '<button type="button" class="btn outline" data-modal-close>Close</button>' +
        '<button type="button" class="btn outline" id="depositConfirmSendBtn">Send SMS code</button>' +
        '<button type="button" class="btn forest" id="depositConfirmSubmitBtn">Confirm deposit</button>',
      size: ''
    });
    var sendBtn = $('#depositConfirmSendBtn');
    var submitBtn = $('#depositConfirmSubmitBtn');
    function currentRef() { return String(val('depositConfirmReference') || '').trim(); }
    if (sendBtn) {
      sendBtn.addEventListener('click', function () {
        var ref = currentRef();
        setAlert('#depositConfirmAlert', '');
        if (!ref) {
          setAlert('#depositConfirmAlert', 'Enter the NP-... deposit reference.', 'error');
          var refInput = $('#depositConfirmReference');
          if (refInput) refInput.focus();
          return;
        }
        setBusy(sendBtn, true, 'Sending SMS...');
        api('/api/payments/deposit-confirmation/send', { method: 'POST', body: { referenceId: ref } })
          .then(function (data) {
            setBusy(sendBtn, false, null, 'Send SMS code');
            var msg = (data && data.message) || 'Confirmation code sent by SMS.';
            setAlert('#depositConfirmAlert', msg, 'info');
            toast(msg, 'success');
          })
          .catch(function (err) {
            setBusy(sendBtn, false, null, 'Send SMS code');
            setAlert('#depositConfirmAlert', errorMessage(err), 'error');
          });
      });
    }
    if (submitBtn) {
      submitBtn.addEventListener('click', function () {
        var ref = currentRef();
        var code = String(val('depositConfirmCode') || '').trim();
        setAlert('#depositConfirmAlert', '');
        if (!ref) {
          setAlert('#depositConfirmAlert', 'Enter the NP-... deposit reference.', 'error');
          return;
        }
        if (!/^\d{6}$/.test(code)) {
          setAlert('#depositConfirmAlert', 'Enter the 6-digit confirmation code sent by SMS.', 'error');
          var codeInput = $('#depositConfirmCode');
          if (codeInput) codeInput.focus();
          return;
        }
        setBusy(submitBtn, true, 'Confirming...');
        api('/api/payments/deposit-confirmation/verify', { method: 'POST', body: { referenceId: ref, code: code } })
          .then(function (data) {
            setBusy(submitBtn, false, null, 'Confirm deposit');
            var combined = ((data && data.message) || 'Deposit confirmed by SMS.') + ((data && data.nextStep) ? ' ' + data.nextStep : '');
            var kind = data && data.credited ? 'success' : 'info';
            setAlert('#depositConfirmAlert', combined, kind);
            toast((data && data.message) || 'Deposit confirmed by SMS.', kind);
            showDepositGuidance(data || { referenceId: ref, status: 'PENDING', message: combined });
            triggerDepositRefresh();
          })
          .catch(function (err) {
            setBusy(submitBtn, false, null, 'Confirm deposit');
            setAlert('#depositConfirmAlert', errorMessage(err), 'error');
          });
      });
    }
  }

  function reconcileDepositBySms(reference, btn) {
    var ref = String(reference || '').trim();
    if (!ref) return;
    if (!window.confirm('Confirm that NardoPay approved deposit ' + ref + '? This will credit the net amount to the wallet once and cannot be undone.')) return;
    if (btn) setBusy(btn, true, 'Reconciling...');
    api('/api/payments/deposit-confirmation/reconcile', { method: 'POST', body: { referenceId: ref } })
      .then(function (data) {
        if (btn) setBusy(btn, false, null, 'Reconcile & credit');
        toast((data && data.message) || ('Deposit ' + ref + ' reconciled.'), 'success');
        triggerDepositRefresh();
      })
      .catch(function (err) {
        if (btn) setBusy(btn, false, null, 'Reconcile & credit');
        toast(errorMessage(err), 'error');
      });
  }

  function bindReceiptButtons(container) {
    if (!container) return;
    $$('.js-download-receipt', container).forEach(function (btn) {
      btn.addEventListener('click', function () {
        downloadReceipt(btn.getAttribute('data-reference'), btn);
      });
    });
    $$('.js-open-deposit-confirm', container).forEach(function (btn) {
      btn.addEventListener('click', function () {
        openDepositConfirmModal(btn.getAttribute('data-reference'));
      });
    });
    $$('.js-reconcile-deposit', container).forEach(function (btn) {
      btn.addEventListener('click', function () {
        reconcileDepositBySms(btn.getAttribute('data-reference'), btn);
      });
    });
  }

  function renderDepositTable(body, rows, opts) {
    if (!body) return;
    var options = opts || {};
    var columns = options.showAccount ? 7 : 6;
    var list = Array.isArray(rows) ? rows : [];
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="' + columns + '"><div class="empty">No deposits yet. Start a deposit to see its status and receipt here.</div></td></tr>';
      return;
    }
    body.innerHTML = list.map(function (item) {
      var status = String(item.status || 'PENDING').toUpperCase();
      var tone = depositStatusTone(item);
      var credited = item.credited === true && status === 'SUCCESSFUL';
      return '<tr>' +
        '<td class="nowrap">' + esc(shortDateTime(item.completedAt || item.createdAt)) + '</td>' +
        '<td><div class="cell-main">' + esc(item.referenceId || '-') + '</div>' + (item.provider ? '<div class="cell-sub">' + esc(item.provider) + '</div>' : '') + '</td>' +
        (options.showAccount ? '<td><div class="cell-main">' + esc(item.targetName || 'Account') + '</div>' + (item.schoolCode ? '<div class="cell-sub">' + esc(item.schoolCode) + '</div>' : '') + '</td>' : '') +
        '<td class="num">' + esc(money(item.amount)) + '</td>' +
        '<td class="num strong">' + esc(money(item.netAmount)) + '</td>' +
        '<td><span class="badge ' + tone + '">' + esc(status === 'SUCCESSFUL' && !credited ? 'CREDIT PENDING' : (status || 'PENDING')) + '</span></td>' +
        '<td>' + depositActionHtml(item) + '</td>' +
      '</tr>';
    }).join('');
    bindReceiptButtons(body);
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
      var fee = { parentTermFeeUgx: 5000, developerFeePercent: DEVELOPER_FEE_PERCENT };
      var amount = Number(data.amount || fee.parentTermFeeUgx || 5000);
      var feeLine = amount.toLocaleString('en-US') + ' Ugx per parent per term; ' +
        Number(fee.developerFeePercent || DEVELOPER_FEE_PERCENT) + '% developer fee on transactions.';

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
          var checkoutTab = openNardoPayTab();
          payBtn.disabled = true;
          payBtn.textContent = 'Opening NardoPay…';
          api('/api/payments/subscription', { method: 'POST', body: {} }).then(function (result) {
            if (startSubscriptionCheckout(result, checkoutTab, function (active) {
              if (active) window.location.reload();
            })) {
              payBtn.textContent = 'Waiting for payment…';
              return;
            }
            closeNardoPayTab(checkoutTab);
            payBtn.disabled = false;
            payBtn.textContent = original;
            setAlert('#lockModalAlert', (result && result.message) || 'NardoPay did not return a checkout link.', 'error');
          }).catch(function (err) {
            closeNardoPayTab(checkoutTab);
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
          }, { maxTries: 400 });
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

  /* ------------------------------------------------------------------ */
  /* Public legal pages + careers sign-up forms                         */
  /* ------------------------------------------------------------------ */

  function initSupportPage() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#supportYear', String(new Date().getFullYear()));
  }

  function initPaymentsPage() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#paymentsYear', String(new Date().getFullYear()));
  }

  function initSchoolsPage() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#schoolsYear', String(new Date().getFullYear()));

    var form = $('#schoolSearchForm');
    var input = $('#schoolSearch');
    var clearBtn = $('#schoolSearchClear');
    var statusEl = $('#schoolDirectoryStatus');
    var listEl = $('#schoolDirectoryList');
    var allSchools = [];
    var loaded = false;
    var failed = false;

    function setDirectoryStatus(message, isError) {
      if (!statusEl) return;
      statusEl.textContent = message || '';
      statusEl.classList.toggle('is-error', Boolean(isError));
    }

    function copyText(text, btn) {
      function done() {
        if (btn) {
          var original = btn.getAttribute('data-copy-label') || 'Copy code';
          btn.textContent = 'Copied';
          window.setTimeout(function () { btn.textContent = original; }, 1600);
        }
        toast('School code copied: ' + text, 'success');
      }
      function fallback() {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', 'readonly');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        var copied = false;
        try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
        if (area.parentNode) area.parentNode.removeChild(area);
        if (copied) done();
        else toast('Could not copy automatically. Select the code and copy it manually.', 'error');
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(done).catch(fallback);
      } else {
        fallback();
      }
    }

    function renderDirectory() {
      if (!listEl || failed) return;
      var query = input ? String(input.value || '').trim().toLowerCase() : '';
      var filtered = allSchools.filter(function (school) {
        if (!query) return true;
        return String(school.name || '').toLowerCase().indexOf(query) !== -1 ||
          String(school.code || '').toLowerCase().indexOf(query) !== -1;
      });
      if (!allSchools.length) {
        listEl.innerHTML = '<div class="school-empty"><strong>No approved schools are listed yet.</strong><p>When a school registers and is approved by the platform administrator, it will appear here with its school code. If your school has already registered, wait for approval or email <a href="mailto:schoolarhubug@gmail.com">schoolarhubug@gmail.com</a>.</p></div>';
        setDirectoryStatus('No approved schools are listed yet.');
        return;
      }
      if (!filtered.length) {
        listEl.innerHTML = '<div class="school-empty"><strong>No approved school matches that search.</strong><p>Check the spelling of the school name or code. Only approved schools are listed. Clear the search to see all ' + allSchools.length + ' approved school' + (allSchools.length === 1 ? '' : 's') + '.</p></div>';
        setDirectoryStatus('No approved school matches "' + String(input ? input.value : '').trim() + '".');
        return;
      }
      var html = '';
      filtered.forEach(function (school) {
        var code = String(school.code || '').toUpperCase();
        var name = String(school.name || 'Unnamed school');
        html += '<article class="school-card" data-school-code="' + esc(code) + '">' +
          '<div class="school-card-head"><span class="badge green">Approved school</span></div>' +
          '<h3 class="school-card-name">' + esc(name) + '</h3>' +
          '<p class="school-card-meta">School code: <code class="school-code">' + esc(code) + '</code></p>' +
          '<p class="school-card-meta">Registered ' + esc(shortDate(school.created_at)) + '</p>' +
          '<div class="school-card-actions">' +
            '<button type="button" class="btn school-copy-btn" data-copy-code="' + esc(code) + '" data-copy-label="Copy code">Copy code</button>' +
            '<a class="landing-text-link" href="https://schoolarhubug.com/login.html?school=' + encodeURIComponent(code) + '">Sign in with this code</a>' +
          '</div>' +
        '</article>';
      });
      listEl.innerHTML = html;
      if (query) setDirectoryStatus('Showing ' + filtered.length + ' of ' + allSchools.length + ' approved school' + (allSchools.length === 1 ? '' : 's') + '.');
      else setDirectoryStatus('Showing ' + filtered.length + ' approved school' + (filtered.length === 1 ? '' : 's') + '.');
    }

    function loadDirectory() {
      if (!listEl) return;
      api('/api/public/schools', { auth: false }).then(function (data) {
        loaded = true;
        failed = false;
        allSchools = Array.isArray(data) ? data : [];
        renderDirectory();
      }).catch(function (err) {
        loaded = true;
        failed = true;
        allSchools = [];
        listEl.innerHTML = '<div class="school-empty school-error"><strong>We could not load the school directory right now.</strong><p>' + esc(errorMessage(err)) + ' Refresh the page and try again, or email <a href="mailto:schoolarhubug@gmail.com">schoolarhubug@gmail.com</a>.</p></div>';
        setDirectoryStatus('The school directory could not be loaded.', true);
      });
    }

    if (input) {
      input.addEventListener('input', function () { if (loaded) renderDirectory(); });
    }
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (loaded) renderDirectory();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        if (input) {
          input.value = '';
          if (loaded) renderDirectory();
          input.focus();
        }
      });
    }
    if (listEl) {
      listEl.addEventListener('click', function (event) {
        var target = event.target;
        while (target && target !== listEl && (typeof target.getAttribute !== 'function' || !target.getAttribute('data-copy-code'))) {
          target = target.parentNode;
        }
        if (target && target !== listEl && typeof target.getAttribute === 'function') {
          copyText(target.getAttribute('data-copy-code') || '', target);
        }
      });
    }
    loadDirectory();
  }

  function initLegalPages() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#legalYear', String(new Date().getFullYear()));
    $$('.js-print-legal').forEach(function (btn) {
      if (btn.getAttribute('data-print-bound') === '1') return;
      btn.setAttribute('data-print-bound', '1');
      btn.addEventListener('click', function () { window.print(); });
    });
    var dpForm = $('#dataProtectionForm');
    if (dpForm) bindDataProtectionForm(dpForm);
  }

  function formField(form, name) {
    var el = form ? form.querySelector('[name="' + name + '"]') : null;
    if (!el || el.type === 'checkbox') return '';
    return String(el.value || '').trim();
  }

  function formChecked(form, name) {
    return $$('input[name="' + name + '"]', form).some(function (el) { return el.checked; });
  }

  function formSelected(form, name) {
    return $$('input[name="' + name + '"]:checked', form).map(function (el) { return el.value; });
  }

  function focusFormField(form, name) {
    if (!name) return;
    var el = form.querySelector('[name="' + name + '"]');
    if (el && typeof el.focus === 'function') el.focus();
  }

  function initCareerSignup() {
    var tabs = $$('[data-career-tab]');
    var panels = $$('[data-career-panel]');
    if (!tabs.length) return;

    function selectTab(role, shouldFocus) {
      tabs.forEach(function (tab) {
        var active = tab.getAttribute('data-career-tab') === role;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.setAttribute('tabindex', active ? '0' : '-1');
        if (active && shouldFocus) tab.focus();
      });
      panels.forEach(function (panel) {
        var active = panel.getAttribute('data-career-panel') === role;
        if (active) panel.removeAttribute('hidden');
        else panel.setAttribute('hidden', '');
      });
    }

    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () {
        selectTab(tab.getAttribute('data-career-tab'), false);
      });
      tab.addEventListener('keydown', function (event) {
        var key = event.key;
        var nextIndex = -1;
        if (key === 'ArrowRight' || key === 'ArrowDown') nextIndex = (index + 1) % tabs.length;
        else if (key === 'ArrowLeft' || key === 'ArrowUp') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (key === 'Home') nextIndex = 0;
        else if (key === 'End') nextIndex = tabs.length - 1;
        if (nextIndex === -1) return;
        event.preventDefault();
        selectTab(tabs[nextIndex].getAttribute('data-career-tab'), true);
      });
    });

    var activeTab = tabs.filter(function (tab) { return tab.getAttribute('aria-selected') === 'true'; })[0] || tabs[0];
    selectTab(activeTab.getAttribute('data-career-tab'), false);

    $$('[data-career-form]').forEach(function (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submitCareerForm(form);
      });
    });
  }

  function submitCareerForm(form) {
    var alertEl = $('.alert', form);
    var btn = form.querySelector('button[type="submit"]');
    if (alertEl) setAlert(alertEl, '');

    function invalid(message, fieldName) {
      if (alertEl) setAlert(alertEl, message, 'error');
      focusFormField(form, fieldName);
    }

    var role = form.getAttribute('data-career-form') || '';
    var fullName = formField(form, 'fullName');
    var email = formField(form, 'email').toLowerCase();
    var phoneRaw = formField(form, 'phone');
    var location = formField(form, 'location');
    var portfolioUrl = formField(form, 'portfolioUrl');
    var services = formSelected(form, 'services');
    var startDate = formField(form, 'startDate');
    var engagement = formField(form, 'engagement');
    var workArrangement = formField(form, 'workArrangement');
    var interviewMode = formField(form, 'interviewMode');
    var interviewDate = formField(form, 'interviewDate');
    var expectedRaw = formField(form, 'expectedPayUgx');

    if (fullName.length < 2) return invalid('Enter your full name.', 'fullName');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return invalid('Enter a valid email address.', 'email');
    if (!normalizePhone(phoneRaw)) return invalid('Enter a valid Ugandan phone number, e.g. 0700 123 456.', 'phone');
    if (location.length < 2) return invalid('Enter your district or city.', 'location');
    if (portfolioUrl && !/^https?:\/\/\S+$/i.test(portfolioUrl)) return invalid('Enter a valid link starting with http:// or https://, or leave it blank.', 'portfolioUrl');
    if (!services.length) return invalid('Select at least one service you can provide.', 'services');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return invalid('Select a valid available-from date.', 'startDate');
    if (!engagement) return invalid('Select an engagement type.', 'engagement');
    if (!workArrangement) return invalid('Select a work arrangement.', 'workArrangement');
    if (!interviewMode) return invalid('Select an interview mode.', 'interviewMode');
    if (interviewDate && !/^\d{4}-\d{2}-\d{2}$/.test(interviewDate)) return invalid('Select a valid preferred interview date, or leave it blank.', 'interviewDate');

    var expectedPay = null;
    if (expectedRaw !== '') {
      var payNumber = Number(expectedRaw);
      if (!isFinite(payNumber) || payNumber < 0 || payNumber > 100000000) {
        return invalid('Enter expected monthly pay in UGX between 0 and 100,000,000, or leave it blank.', 'expectedPayUgx');
      }
      expectedPay = Math.round(payNumber);
    }

    if (!formChecked(form, 'consentAccurate')) return invalid('Confirm that the information you provided is accurate.', 'consentAccurate');
    if (!formChecked(form, 'consentLegal')) return invalid('Agree to the Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement.', 'consentLegal');

    var payload = {
      role: role,
      fullName: fullName,
      email: email,
      phone: phoneRaw,
      location: location,
      currentRole: formField(form, 'currentRole'),
      portfolioUrl: portfolioUrl,
      services: services,
      otherServices: formField(form, 'otherServices'),
      startDate: startDate,
      engagement: engagement,
      workArrangement: workArrangement,
      interviewMode: interviewMode,
      interviewDate: interviewDate,
      commissionExpectation: formField(form, 'commissionExpectation'),
      notes: formField(form, 'notes'),
      consentAccurate: true,
      consentLegal: true,
      agreementVersion: formField(form, 'agreementVersion'),
      _honey: formField(form, '_honey')
    };
    if (expectedPay !== null) payload.expectedPayUgx = expectedPay;

    setBusy(btn, true, 'Submitting…');
    api('/api/public/careers/application', { method: 'POST', auth: false, body: payload })
      .then(function (data) {
        setBusy(btn, false);
        if (alertEl) setAlert(alertEl, data.message || 'Your interview sign-up has been submitted.', 'success');
        form.reset();
        toast('Interview sign-up submitted. Reference: ' + (data.reference || ''), 'success');
      })
      .catch(function (err) {
        setBusy(btn, false);
        if (alertEl) setAlert(alertEl, errorMessage(err), 'error');
        focusFormField(form, err && err.data && err.data.field);
        toast(errorMessage(err), 'error');
      });
  }

  function bindDataProtectionForm(form) {
    var alertEl = $('#dpAlert', form) || $('#dpAlert');
    var btn = form.querySelector('button[type="submit"]');

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (alertEl) setAlert(alertEl, '');

      function invalid(message, fieldName) {
        if (alertEl) setAlert(alertEl, message, 'error');
        focusFormField(form, fieldName);
      }

      var fullName = formField(form, 'fullName');
      var email = formField(form, 'email').toLowerCase();
      var phoneRaw = formField(form, 'phone');
      var organisation = formField(form, 'organisation');
      var relationship = formField(form, 'relationship');
      var infoTypes = formSelected(form, 'infoTypes');
      var signature = formField(form, 'signature');

      if (fullName.length < 2) return invalid('Enter your full legal name.', 'fullName');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return invalid('Enter a valid email address.', 'email');
      if (phoneRaw && !normalizePhone(phoneRaw)) return invalid('Enter a valid Ugandan phone number, or leave it blank.', 'phone');
      if (!relationship) return invalid('Select your relationship with Schoolar Hub UG.', 'relationship');
      if (!formChecked(form, 'acceptAgreement')) return invalid('Confirm that you have read and agree to the Data & Idea Protection Agreement.', 'acceptAgreement');
      if (!formChecked(form, 'acceptConfidentiality')) return invalid('Confirm that you will keep the data and ideas confidential and will not leak or misuse them.', 'acceptConfidentiality');
      if (!formChecked(form, 'acceptBreachNotice')) return invalid('Confirm that you will report a suspected data leak or unauthorised access within 24 hours.', 'acceptBreachNotice');
      if (!formChecked(form, 'acceptEvidence')) return invalid('Confirm that you understand this electronic record may be relied on as evidence and is not a guarantee of a court outcome.', 'acceptEvidence');
      if (signature.length < 2) return invalid('Type your full legal name as your electronic signature.', 'signature');
      if (signature.replace(/\s+/g, ' ').toLowerCase() !== fullName.replace(/\s+/g, ' ').toLowerCase()) {
        return invalid('Your typed signature must match your full legal name exactly.', 'signature');
      }

      var payload = {
        fullName: fullName,
        email: email,
        phone: phoneRaw,
        organisation: organisation,
        relationship: relationship,
        infoTypes: infoTypes,
        acceptAgreement: true,
        acceptConfidentiality: true,
        acceptBreachNotice: true,
        acceptEvidence: true,
        signature: signature,
        agreementVersion: formField(form, 'agreementVersion'),
        _honey: formField(form, '_honey')
      };

      setBusy(btn, true, 'Signing…');
      api('/api/public/data-protection/accept', { method: 'POST', auth: false, body: payload })
        .then(function (data) {
          setBusy(btn, false);
          if (alertEl) setAlert(alertEl, data.message || 'Your Data & Idea Protection Agreement has been signed and submitted.', 'success');
          var dateDisplay = $('#dpDateDisplay', form);
          if (dateDisplay) setText(dateDisplay, data.acceptedAt ? shortDateTime(data.acceptedAt) : shortDateTime(new Date()));
          form.reset();
          toast('Agreement signed. Reference: ' + (data.reference || ''), 'success');
        })
        .catch(function (err) {
          setBusy(btn, false);
          if (alertEl) setAlert(alertEl, errorMessage(err), 'error');
          focusFormField(form, err && err.data && err.data.field);
          toast(errorMessage(err), 'error');
        });
    });
  }

  function initCareersPage() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#careersYear', String(new Date().getFullYear()));
    initCareerSignup();
  }

  function initPartnershipPage() {
    applyTheme(currentTheme());
    bindThemeButtons();
    setText('#partnershipYear', String(new Date().getFullYear()));
    var form = $('#partnershipForm');
    if (form) bindPartnershipForm(form);
  }

  function bindPartnershipForm(form) {
    var alertEl = $('#partnershipAlert', form) || $('#partnershipAlert');
    var btn = form.querySelector('button[type="submit"]');

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (alertEl) setAlert(alertEl, '');

      function invalid(message, fieldName) {
        if (alertEl) setAlert(alertEl, message, 'error');
        focusFormField(form, fieldName);
      }

      var organisationName = formField(form, 'organisationName');
      var organisationType = formField(form, 'organisationType');
      var district = formField(form, 'district');
      var website = formField(form, 'website');
      var learnerCountRaw = formField(form, 'learnerCount');
      var contactName = formField(form, 'contactName');
      var roleTitle = formField(form, 'roleTitle');
      var email = formField(form, 'email').toLowerCase();
      var phoneRaw = formField(form, 'phone');
      var partnershipTypes = formSelected(form, 'partnershipTypes');
      var message = formField(form, 'message');

      if (organisationName.length < 2) return invalid('Enter the name of your school, organisation or group.', 'organisationName');
      if (!organisationType) return invalid('Select the type of organisation you represent.', 'organisationType');
      if (district.length < 2) return invalid('Enter your district or city in Uganda.', 'district');
      if (website && !/^https?:\/\/\S+$/i.test(website)) return invalid('Enter a valid website or social page link starting with http:// or https://, or leave it blank.', 'website');

      var learnerCount = null;
      if (learnerCountRaw !== '') {
        var countNumber = Number(learnerCountRaw);
        if (!isFinite(countNumber) || countNumber < 0 || countNumber > 1000000 || Math.floor(countNumber) !== countNumber) {
          return invalid('Enter the number of learners as a whole number between 0 and 1,000,000, or leave it blank.', 'learnerCount');
        }
        learnerCount = countNumber;
      }

      if (contactName.length < 2) return invalid('Enter the name of the contact person.', 'contactName');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return invalid('Enter a valid email address.', 'email');
      if (!normalizePhone(phoneRaw)) return invalid('Enter a valid Ugandan phone number, e.g. 0700 123 456.', 'phone');
      if (!partnershipTypes.length) return invalid('Select at least one partnership option.', 'partnershipTypes');
      if (message.length < 10) return invalid('Tell us briefly about the partnership you have in mind (at least 10 characters).', 'message');
      if (!formChecked(form, 'consentContact')) return invalid('Confirm that Schoolar Hub UG may contact you about this partnership enquiry.', 'consentContact');
      if (!formChecked(form, 'consentLegal')) return invalid('Agree to the Terms and Conditions, Privacy Policy and Data & Idea Protection Agreement.', 'consentLegal');

      var payload = {
        organisationName: organisationName,
        organisationType: organisationType,
        district: district,
        website: website,
        contactName: contactName,
        roleTitle: roleTitle,
        email: email,
        phone: phoneRaw,
        partnershipTypes: partnershipTypes,
        message: message,
        consentContact: true,
        consentLegal: true,
        agreementVersion: formField(form, 'agreementVersion'),
        _honey: formField(form, '_honey')
      };
      if (learnerCount !== null) payload.learnerCount = learnerCount;

      setBusy(btn, true, 'Submitting...');
      api('/api/public/partnerships/application', { method: 'POST', auth: false, body: payload })
        .then(function (data) {
          setBusy(btn, false);
          if (alertEl) setAlert(alertEl, data.message || 'Your partnership application has been submitted.', 'success');
          form.reset();
          toast('Partnership application submitted. Reference: ' + (data.reference || ''), 'success');
        })
        .catch(function (err) {
          setBusy(btn, false);
          if (alertEl) setAlert(alertEl, errorMessage(err), 'error');
          focusFormField(form, err && err.data && err.data.field);
          toast(errorMessage(err), 'error');
        });
    });
  }

  function initLogin() {
    applyTheme(currentTheme());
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

    var schoolCodeInput = $('#loginSchoolCode');
    if (schoolCodeInput) {
      var schoolMatch = /[?&]school=([^&#]+)/.exec(window.location.search || '');
      if (schoolMatch) {
        var requestedCode = '';
        try { requestedCode = decodeURIComponent(schoolMatch[1].replace(/\+/g, ' ')); }
        catch (e) { requestedCode = schoolMatch[1]; }
        requestedCode = String(requestedCode || '').trim().toUpperCase();
        if (/^SCH-\d{3,}$/.test(requestedCode)) schoolCodeInput.value = requestedCode;
      }
    }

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
          window.location.href = ROLE_HOME[String(data.user.role || '').toUpperCase()] || 'login.html';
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

    /* ---------------------------------------------------------------- */
    /* Portal self-registration (requires an approved school; approval)  */
    /* ---------------------------------------------------------------- */
    var loginFormEl = $('#loginForm');
    var registerFormEl = $('#registerForm');
    var switchRow = $('#authSwitchRow');
    var showRegisterBtn = $('#showRegisterBtn');
    var backToLoginBtn = $('#backToLoginBtn');
    var regRole = $('#regRole');
    var regClassField = $('#regClassField');
    var regStudentFields = $('#regStudentFields');
    var regSchoolSelect = $('#regSchoolCode');
    var regSchoolAlert = $('#regSchoolAlert');
    var regSchoolHelp = $('#regSchoolHelp');
    var regSchoolRetry = $('#regSchoolRetryBtn');
    var rolePicker = $('.role-picker');
    var loginTitleEl = $('#loginTitle');
    var authSubEl = $('.auth-sub');
    var approvedSchools = [];
    var schoolListState = 'idle';
    var schoolRequestSeq = 0;
    var regSchoolCombo = null;

    if (regSchoolSelect) {
      regSchoolCombo = enhanceSearchableSelect(regSchoolSelect, {
        inputClass: 'auth-input combo-input',
        className: 'combo-auth',
        darkList: true,
        minWidth: 300,
        placeholder: 'Search approved schools…'
      });
    }

    function wantedSchoolCode() {
      var code = '';
      if (schoolCodeInput) code = String(schoolCodeInput.value || '').trim().toUpperCase();
      if (!code) {
        var match = /[?&]school=([^&#]+)/.exec(window.location.search || '');
        if (match) {
          try { code = decodeURIComponent(match[1].replace(/\+/g, ' ')).trim().toUpperCase(); }
          catch (e) { code = ''; }
        }
      }
      return code;
    }

    function paintSchoolNotice() {
      if (regSchoolAlert) {
        if (schoolListState === 'loading') {
          regSchoolAlert.className = 'alert info';
          regSchoolAlert.textContent = 'Loading the list of approved schools…';
          regSchoolAlert.hidden = false;
        } else if (schoolListState === 'error') {
          regSchoolAlert.className = 'alert warning';
          regSchoolAlert.textContent = 'We could not load the approved school list. Check your connection and then reload the list.';
          regSchoolAlert.hidden = false;
        } else if (schoolListState === 'ready' && !approvedSchools.length) {
          regSchoolAlert.className = 'alert warning';
          regSchoolAlert.innerHTML = 'No approved schools are available yet. A school must be registered and approved by the platform super admin before accounts can be created. <a href="schools.html#register-school">Register your school</a>.';
          regSchoolAlert.hidden = false;
        } else {
          regSchoolAlert.hidden = true;
          regSchoolAlert.textContent = '';
        }
      }
      if (regSchoolRetry) regSchoolRetry.hidden = schoolListState !== 'error';
      if (regSchoolHelp) regSchoolHelp.hidden = schoolListState === 'loading' || schoolListState === 'idle' || (schoolListState === 'ready' && !approvedSchools.length);
    }

    function paintSchoolOptions(preferredCode) {
      if (!regSchoolSelect) return;
      if (schoolListState === 'loading' || schoolListState === 'idle') {
        regSchoolSelect.disabled = true;
        regSchoolSelect.innerHTML = '<option value="">Loading approved schools…</option>';
        regSchoolSelect.value = '';
        if (regSchoolCombo) regSchoolCombo.refresh();
        return;
      }
      if (schoolListState === 'error') {
        regSchoolSelect.disabled = true;
        regSchoolSelect.innerHTML = '<option value="">Could not load approved schools</option>';
        regSchoolSelect.value = '';
        if (regSchoolCombo) regSchoolCombo.refresh();
        return;
      }
      var current = String(regSchoolSelect.value || '').trim().toUpperCase();
      var wanted = String(preferredCode || current || '').trim().toUpperCase();
      var items = approvedSchools.map(function (s) {
        return { value: s.code, label: s.name + ' (' + s.code + ')' };
      });
      var keep = '';
      if (wanted && approvedSchools.some(function (s) { return s.code === wanted; })) keep = wanted;
      regSchoolSelect.disabled = false;
      regSchoolSelect.innerHTML = options(items, keep, true, items.length ? 'Search and choose your school…' : 'No approved schools yet');
      regSchoolSelect.value = keep;
      if (regSchoolCombo) regSchoolCombo.refresh();
    }

    function loadApprovedSchools(preferredCode) {
      var requestId = ++schoolRequestSeq;
      schoolListState = 'loading';
      paintSchoolNotice();
      paintSchoolOptions();

      function normalizeSchools(data) {
        var rows = Array.isArray(data) ? data : [];
        var seen = {};
        var list = [];
        rows.forEach(function (school) {
          if (!school) return;
          var code = String(school.code || '').trim().toUpperCase();
          var name = String(school.name || '').trim();
          if (!code || !name || seen[code]) return;
          seen[code] = true;
          list.push({ name: name, code: code });
        });
        list.sort(function (a, b) { return a.name.localeCompare(b.name) || a.code.localeCompare(b.code); });
        return list;
      }

      api('/api/auth/schools', { auth: false }).catch(function () {
        return api('/api/public/schools', { auth: false });
      }).then(function (data) {
        if (requestId !== schoolRequestSeq) return;
        approvedSchools = normalizeSchools(data);
        schoolListState = 'ready';
        paintSchoolNotice();
        paintSchoolOptions(preferredCode);
      }).catch(function () {
        if (requestId !== schoolRequestSeq) return;
        approvedSchools = [];
        schoolListState = 'error';
        paintSchoolNotice();
        paintSchoolOptions();
      });
    }

    function syncRegisterFields() {
      var role = String((regRole && regRole.value) || 'STUDENT').toUpperCase();
      if (regClassField) regClassField.hidden = role !== 'STUDENT';
      if (regStudentFields) regStudentFields.hidden = role !== 'PARENT';
    }

    function setRegisterMode(on) {
      if (!loginFormEl || !registerFormEl) return;
      loginFormEl.hidden = on;
      registerFormEl.hidden = !on;
      if (switchRow) switchRow.hidden = on;
      if (rolePicker) rolePicker.hidden = on;
      if (loginTitleEl) loginTitleEl.textContent = on ? 'Create your account' : 'Welcome back';
      if (authSubEl) authSubEl.textContent = on
        ? 'Register for your approved school. Your school administrator approves new accounts.'
        : 'Sign in to your school portal to continue.';
      document.title = on ? 'Create account — Schoolar Hub UG' : 'Sign in — Schoolar Hub UG';
      setAlert('#loginAlert', '');
      if (on) {
        if (schoolListState === 'idle') loadApprovedSchools(wantedSchoolCode());
        else if (regSchoolCombo) regSchoolCombo.refresh();
        syncRegisterFields();
        var first = $('#regUsername');
        if (first) first.focus();
      } else {
        var loginEmailInput = $('#loginEmail');
        if (loginEmailInput) loginEmailInput.focus();
      }
    }

    if (showRegisterBtn) showRegisterBtn.addEventListener('click', function () { setRegisterMode(true); });
    if (backToLoginBtn) backToLoginBtn.addEventListener('click', function () { setRegisterMode(false); });
    if (regRole) regRole.addEventListener('change', syncRegisterFields);
    if (regSchoolRetry) {
      regSchoolRetry.addEventListener('click', function () {
        if (schoolListState === 'loading') return;
        loadApprovedSchools(wantedSchoolCode());
      });
    }
    paintSchoolNotice();
    paintSchoolOptions();
    syncRegisterFields();

    if (registerFormEl) {
      registerFormEl.addEventListener('submit', function (event) {
        event.preventDefault();
        var role = String((regRole && regRole.value) || 'STUDENT').toUpperCase();
        var username = val('regUsername');
        var email = val('regEmail').toLowerCase();
        var phoneRaw = val('regPhone');
        var phone = normalizePhone(phoneRaw);
        var password = $('#regPassword') ? String($('#regPassword').value || '') : '';
        var schoolCode = val('regSchoolCode').toUpperCase();
        var className = val('regClassName');
        setAlert('#loginAlert', '');
        if (username.length < 2) { setAlert('#loginAlert', 'Enter your full name.', 'error'); $('#regUsername').focus(); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { setAlert('#loginAlert', 'Enter a valid email address using letters, numbers, dots and a domain like .com or .ug.', 'error'); $('#regEmail').focus(); return; }
        if (!phone) { setAlert('#loginAlert', 'Enter a valid Ugandan phone number, e.g. 0700123456.', 'error'); $('#regPhone').focus(); return; }
        if (password.length < 8) { setAlert('#loginAlert', 'Choose a password of at least 8 characters.', 'error'); $('#regPassword').focus(); return; }
        if (!schoolCode) {
          var schoolMessage = 'Choose your school from the approved list.';
          if (schoolListState === 'loading') schoolMessage = 'The approved school list is still loading. Please wait a moment and try again.';
          else if (schoolListState === 'error') schoolMessage = 'The approved school list could not be loaded. Use "Reload approved schools" and try again.';
          else if (!approvedSchools.length) schoolMessage = 'No approved schools are available yet. Ask your school administrator to register and approve your school first.';
          setAlert('#loginAlert', schoolMessage, 'error');
          if (schoolListState === 'error' && regSchoolRetry) regSchoolRetry.focus();
          else if (regSchoolSelect) regSchoolSelect.focus();
          return;
        }
        if (schoolListState === 'ready' && !approvedSchools.some(function (s) { return s.code === schoolCode; })) {
          setAlert('#loginAlert', 'Choose one of the approved schools from the list.', 'error');
          if (regSchoolSelect) regSchoolSelect.focus();
          return;
        }

        var payload = {
          username: username, email: email, password: password, role: role,
          phoneNumber: phone, schoolCode: schoolCode
        };
        if (role === 'STUDENT' && className) payload.className = className;
        if (role === 'PARENT') {
          var studentPhoneRaw = val('regStudentPhone');
          var studentPhone = normalizePhone(studentPhoneRaw);
          var studentEmail = val('regStudentEmail').toLowerCase();
          if (!studentPhone) { setAlert('#loginAlert', 'Enter the student\'s registered Ugandan phone number, e.g. 0700123456.', 'error'); $('#regStudentPhone').focus(); return; }
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(studentEmail)) { setAlert('#loginAlert', 'Enter the student\'s registered email address.', 'error'); $('#regStudentEmail').focus(); return; }
          payload.studentPhone = studentPhone;
          payload.studentEmail = studentEmail;
        }

        var btn = $('#registerSubmit');
        setBusy(btn, true, 'Creating account...');
        api('/api/auth/register', { method: 'POST', auth: false, body: payload }).then(function (data) {
          setBusy(btn, false, null, 'Create account');
          registerFormEl.reset();
          syncRegisterFields();
          var user = (data && data.user) || {};
          var linkMessage = data && data.linkRequest && data.linkRequest.student_name
            ? '<p>We have asked your school administrator to approve the link to <strong>' + esc(data.linkRequest.student_name) + '</strong>. Once approved, the student appears in your parent portal.</p>'
            : '';
          openModal({
            title: 'Registration submitted',
            subtitle: 'Waiting for school administrator approval',
            body:
              '<div class="stack-sm">' +
                '<div class="alert success" role="status"><strong>Thank you, ' + esc(user.username || username) + '.</strong> Your registration was received and is waiting for school administrator approval.</div>' +
                '<p>Approval normally takes <strong>within 24 hours</strong>. Your account cannot sign in until the school administrator approves it.</p>' +
                linkMessage +
                '<div class="alert info"><strong>Check your SMS for the approval status.</strong> We will text the approval decision to ' + esc(user.phone_number || phone) + '. After approval you can sign in with your email and password.</div>' +
              '</div>',
            footer: '<button type="button" class="btn" data-modal-close>OK, I will wait for approval</button>',
            size: ''
          });
          toast('Registration submitted. Wait for school administrator approval within 24 hours.', 'success');
          setRole(role);
          var loginEmailInput = $('#loginEmail');
          if (loginEmailInput) loginEmailInput.value = email;
          if (schoolCodeInput) schoolCodeInput.value = schoolCode;
          setRegisterMode(false);
        }).catch(function (err) {
          setBusy(btn, false, null, 'Create account');
          setAlert('#loginAlert', errorMessage(err), 'error');
        });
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
            '<div class="alert info">Your stake is deducted when you start. Score 41% or more to earn a payout. A score of 40% or below moves ' + (100 - DEVELOPER_FEE_PERCENT) + '% of the stake into your savings wallet and ' + DEVELOPER_FEE_PERCENT + '% goes to the developer as a platform fee (' + DEVELOPER_FEE_PERCENT + '% developer fee on transactions).</div>' +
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
        ' was credited to your play balance after a ' + esc(money(r.fee)) + ' developer fee (' + DEVELOPER_FEE_PERCENT + '% of profit).</div></div>';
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
              '<td><div class="row">' + avatarHtml({ username: row.student_name, avatar_url: row.student_avatar_url }, 'green', 'sm') +
                '<div><div class="cell-main">' + esc(row.student_name) + (row.isCurrentStudent ? ' <span class="badge primary">You</span>' : '') + '</div>' +
                '<div class="cell-sub">' + esc(row.class_name || classLabel) + '</div></div></div></td>' +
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
      requests: [], transactions: [], deposits: [], chatMessages: [], loadToken: 0, txToken: 0,
      chatContacts: [], chatTargetId: null, performance: null, classFilter: '',
      refreshing: false, chatLoading: false
    };
    var parentName = String(user.username || 'Parent').split(' ')[0];
    setText('#parentGreeting', 'Welcome, ' + parentName + '.');
    setText('#parentHeroMeta', (user.school_name || 'Your school') + ' · Parent account');

    /* Request queue keeps bursts from a parent browser gentle on the server:
     * at most 3 API requests in flight, the rest wait their turn. This works
     * together with the server-side parent rate limiter. */
    var parentQueue = [];
    var parentActive = 0;
    function pumpParentQueue() {
      while (parentActive < 3 && parentQueue.length) {
        (function (job) {
          parentActive += 1;
          api(job.path, job.opts).then(function (data) {
            parentActive -= 1;
            job.resolve(data);
            pumpParentQueue();
          }, function (err) {
            parentActive -= 1;
            job.reject(err);
            pumpParentQueue();
          });
        })(parentQueue.shift());
      }
    }
    function parentApi(path, opts) {
      return new Promise(function (resolve, reject) {
        parentQueue.push({ path: path, opts: opts, resolve: resolve, reject: reject });
        pumpParentQueue();
      });
    }
    function parentToastError(err) {
      var msg = errorMessage(err);
      if (err && err.status === 429) msg = 'Please slow down a little — too many requests. Wait a few seconds and try again.';
      toast(msg, 'error');
    }

    function sameId(a, b) { return String(a) === String(b); }
    function selectedChild() {
      return state.children.find(function (c) { return sameId(c.id, state.selectedChildId); }) || null;
    }
    function financeContacts() {
      return state.chatContacts.filter(function (c) {
        return String(c.role || '').toUpperCase() === 'FINANCE_ADMIN';
      });
    }
    function chatPartner() {
      if (state.chatTargetId) {
        var fromContacts = state.chatContacts.find(function (c) { return sameId(c.id, state.chatTargetId); });
        if (fromContacts) return fromContacts;
        var child = state.children.find(function (c) { return sameId(c.id, state.chatTargetId); });
        if (child) return { id: child.id, username: child.username, role: 'STUDENT', avatar_url: child.avatar_url || null };
      }
      return null;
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
          avatarHtml(c, 'green', '', c.username) +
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
      var avatarEl = $('#selectedChildAvatar');
      if (avatarEl) { avatarEl.className = 'avatar lg green'; setText(avatarEl, '?'); }
      setText('#childPlay', money(0));
      setText('#childSavings', money(0));
      var txBody = $('#childTxBody');
      if (txBody) txBody.innerHTML = '<tr><td colspan="5"><div class="empty">No transactions to show yet.</div></td></tr>';
      var depositBtn = $('#depositBtn');
      if (depositBtn) depositBtn.disabled = true;
      var uploadReceiptBtn = $('#uploadReceiptBtn');
      if (uploadReceiptBtn) uploadReceiptBtn.disabled = true;
      var quizBtn = $('#parentQuizReportBtn');
      if (quizBtn) quizBtn.disabled = true;
      var stmtBtn = $('#parentStatementBtn');
      if (stmtBtn) stmtBtn.disabled = true;
      updateChatEnableState();
    }

    function renderChildWallet() {
      var child = selectedChild();
      if (!child) { renderNoChild(); return; }
      var wallet = state.childWallets[String(child.id)] || {};
      setText('#selectedChildName', child.username || 'Student');
      setText('#selectedChildMeta', (child.class_name ? child.class_name + ' · ' : '') + (child.email || ''));
      var avatarEl = $('#selectedChildAvatar');
      if (avatarEl) {
        avatarEl.className = 'avatar lg green' + (child.avatar_url ? ' has-photo' : '');
        if (child.avatar_url) avatarEl.innerHTML = '<img src="' + esc(child.avatar_url) + '" alt="">';
        else setText(avatarEl, initials(child.username));
      }
      setText('#childPlay', money(wallet.play_balance));
      setText('#childSavings', money(wallet.savings_balance));
      var depositBtn = $('#depositBtn');
      if (depositBtn) depositBtn.disabled = false;
      var uploadReceiptBtn = $('#uploadReceiptBtn');
      if (uploadReceiptBtn) uploadReceiptBtn.disabled = false;
      var quizBtn = $('#parentQuizReportBtn');
      if (quizBtn) quizBtn.disabled = false;
      var stmtBtn = $('#parentStatementBtn');
      if (stmtBtn) stmtBtn.disabled = false;
      updateChatEnableState();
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
        var fee = Number(r.fee || 0) || Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
            '<span class="help">Gross was deducted at approval. Pay the net ' + esc(money(net)) + ' outside the app (mobile money or cash), then record it here as paid; the ' + DEVELOPER_FEE_PERCENT + '% developer fee ' + esc(money(fee)) + ' is retained.</span>' +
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

    function updateChatEnableState() {
      var partner = chatPartner();
      var ready = Boolean(partner) && !state.chatLoading;
      var chatInput = $('#chatInput');
      if (chatInput) chatInput.disabled = !ready;
      var chatSend = $('#chatSendBtn');
      if (chatSend) chatSend.disabled = !ready;
      var title = partner
        ? ('Chat with ' + String(partner.username || (String(partner.role || '').toUpperCase() === 'FINANCE_ADMIN' ? 'finance admin' : 'child')).split(' ')[0])
        : 'Family chat';
      setText('#chatTitle', title);
    }

    function renderChat() {
      var thread = $('#chatThread');
      if (!thread) return;
      var partner = chatPartner();
      if (!partner) {
        thread.innerHTML = '<div class="chat-empty">Select a linked child or your school finance admin to start chatting.</div>';
        updateChatEnableState();
        return;
      }
      if (!state.chatMessages.length) {
        var isFinance = String(partner.role || '').toUpperCase() === 'FINANCE_ADMIN';
        thread.innerHTML = '<div class="chat-empty">No messages yet.<br>Say hello to ' + esc(String(partner.username || (isFinance ? 'the finance admin' : 'your child')).split(' ')[0]) +
          (isFinance ? ' — ask about deposits, payments or statements.' : ' — only linked parents and children can see this chat.') + '</div>';
        updateChatEnableState();
        return;
      }
      thread.innerHTML = state.chatMessages.map(function (m) {
        var mine = m.isSender === true;
        return '<div class="bubble' + (mine ? ' me' : '') + '">' + esc(m.message) +
          '<span class="bubble-meta">' + (mine ? 'You' : esc(String(partner.username || 'Contact').split(' ')[0])) + ' · ' + esc(shortDateTime(m.timestamp)) + '</span></div>';
      }).join('');
      thread.scrollTop = thread.scrollHeight;
      updateChatEnableState();
    }

    function populateChatTargets() {
      var sel = $('#parentChatTarget');
      if (!sel) return;
      var items = [];
      state.children.forEach(function (c) {
        items.push({ value: 'user:' + c.id, label: 'Child: ' + c.username });
      });
      financeContacts().forEach(function (f) {
        items.push({ value: 'user:' + f.id, label: 'Finance admin: ' + f.username });
      });
      var currentValue = state.chatTargetId ? ('user:' + state.chatTargetId) : '';
      sel.innerHTML = options(items, currentValue, true, items.length ? 'Choose a child or finance admin...' : 'No child or finance admin linked yet');
    }

    function loadChatMessages(partnerId) {
      if (!partnerId) { state.chatMessages = []; renderChat(); return Promise.resolve(); }
      var token = ++state.loadToken;
      state.chatLoading = true;
      updateChatEnableState();
      return parentApi('/api/chat/messages/' + encodeURIComponent(partnerId)).then(function (messages) {
        if (token !== state.loadToken) return;
        state.chatLoading = false;
        state.chatMessages = Array.isArray(messages) ? messages : [];
        renderChat();
      }).catch(function (err) {
        if (token !== state.loadToken) return;
        state.chatLoading = false;
        updateChatEnableState();
        parentToastError(err);
      });
    }

    function setChatTarget(targetId) {
      state.chatTargetId = targetId || null;
      var sel = $('#parentChatTarget');
      if (sel) sel.value = state.chatTargetId ? ('user:' + state.chatTargetId) : '';
      state.chatMessages = [];
      renderChat();
      return loadChatMessages(state.chatTargetId);
    }

    function selectChild(childId) {
      var child = state.children.find(function (c) { return sameId(c.id, childId); });
      if (!child) { state.selectedChildId = null; renderChildren(); renderNoChild(); return; }
      state.selectedChildId = child.id;
      state.transactions = [];
      renderChildren();
      renderChildWallet();
      renderTransactions();

      /* Default the chat to this child when the parent has not picked the
       * finance admin; a finance admin selection is kept. */
      var selectedContact = state.chatContacts.find(function (c) { return sameId(c.id, state.chatTargetId); });
      if (!state.chatTargetId || !selectedContact || String(selectedContact.role || '').toUpperCase() !== 'FINANCE_ADMIN') {
        state.chatTargetId = child.id;
      }
      var sel = $('#parentChatTarget');
      if (sel) sel.value = state.chatTargetId ? ('user:' + state.chatTargetId) : '';
      renderChat();

      /* Transactions use an independent token: loadChatMessages() increments
       * state.loadToken right below, which used to invalidate this response
       * and left the Recent transactions table empty. */
      var txToken = ++state.txToken;
      parentApi('/api/wallet/' + encodeURIComponent(child.id) + '/transactions').then(function (transactions) {
        if (txToken !== state.txToken || !sameId(state.selectedChildId, child.id)) return;
        state.transactions = Array.isArray(transactions) ? transactions : [];
        renderTransactions();
      }).catch(function (err) {
        if (txToken !== state.txToken || !sameId(state.selectedChildId, child.id)) return;
        parentToastError(err);
      });
      loadChatMessages(state.chatTargetId);
    }

    function subjectPerformanceHtml(list) {
      var rows = Array.isArray(list) ? list : [];
      if (!rows.length) return '<div class="empty">No subjects have been created for this school yet.</div>';
      return '<div class="table-wrap"><table class="table"><thead><tr>' +
        '<th scope="col">Subject</th><th scope="col" class="num">Quizzes</th><th scope="col" class="num">Attempts</th><th scope="col" class="num">Average score</th>' +
        '</tr></thead><tbody>' + rows.map(function (s) {
          return '<tr><td>' + esc(s.subject_name || 'Subject') + '</td>' +
            '<td class="num">' + esc(Number(s.quizzes || 0)) + '</td>' +
            '<td class="num">' + esc(Number(s.attempts || 0)) + '</td>' +
            '<td class="num"><span class="badge ' + (Number(s.avgScore || 0) >= 60 ? 'green' : Number(s.avgScore || 0) > 40 ? 'gold' : 'neutral') + '">' + esc(Number(s.avgScore || 0)) + '%</span></td></tr>';
        }).join('') + '</tbody></table></div>';
    }

    function rankingsHtml(list, options) {
      var rows = Array.isArray(list) ? list : [];
      var opts = options || {};
      if (!rows.length) return '<div class="empty">No students to rank yet.</div>';
      return '<div class="rank-list">' + rows.map(function (r, index) {
        var rank = opts.useClassRank && r.class_rank ? r.class_rank : (r.rank || index + 1);
        var isMine = state.children.some(function (c) { return sameId(c.id, r.student_id); });
        return '<div class="rank-row">' +
          '<span class="rank-num">#' + esc(rank) + '</span>' +
          avatarHtml({ username: r.name || r.username, avatar_url: r.avatar_url }, 'green', 'sm') +
          '<span class="grow"><span class="strong">' + esc(r.name || r.username) + '</span>' + (isMine ? ' <span class="badge green">Your child</span>' : '') +
            '<span class="cell-sub">' + esc(r.class_name || 'Unassigned') + ' · ' + esc(Number(r.attempts || 0)) + ' attempts</span></span>' +
          '<span class="badge ' + (Number(r.avgScore || 0) >= 60 ? 'green' : Number(r.avgScore || 0) > 40 ? 'gold' : 'neutral') + '">' + esc(Number(r.avgScore || 0)) + '%</span>' +
        '</div>';
      }).join('') + '</div>';
    }

    function renderPerformance() {
      var wrap = $('#parentPerformance');
      var classSelect = $('#parentClassFilter');
      if (!wrap) return;
      var data = state.performance;
      if (!data) { wrap.innerHTML = '<div class="empty">School performance is not available right now.</div>'; return; }
      var classes = Array.isArray(data.classPerformance) ? data.classPerformance : [];
      if (classSelect) {
        var classNames = classes.map(function (c) { return c.class_name; });
        if (state.classFilter && classNames.indexOf(state.classFilter) === -1) state.classFilter = '';
        var previous = state.classFilter;
        classSelect.innerHTML = options(classNames.map(function (n) { return { value: n, label: n }; }), previous, true, 'All classes');
        classSelect.value = previous;
      }
      var selectedClass = state.classFilter
        ? classes.find(function (c) { return String(c.class_name) === String(state.classFilter); })
        : null;
      var html = '';
      if (selectedClass) {
        html += '<div class="report-class-block">' +
          '<h3>' + esc(selectedClass.class_name) + ' stream performance</h3>' +
          '<p class="small muted">' + esc(Number(selectedClass.students || 0)) + ' students · ' + esc(Number(selectedClass.gradedAttempts || 0)) + ' graded attempts · average ' + esc(Number(selectedClass.avgScore || 0)) + '%</p>' +
          '<h4 class="mt-3">Subjects</h4>' + subjectPerformanceHtml(selectedClass.subjectPerformance) +
          '<h4 class="mt-4">Ranked students in ' + esc(selectedClass.class_name) + '</h4>' + rankingsHtml(selectedClass.rankings, { useClassRank: true }) +
        '</div>';
      } else {
        html += '<div class="report-class-block"><h3>School subjects</h3>' + subjectPerformanceHtml(data.subjectPerformance) + '</div>';
        html += '<div class="report-class-block"><h3>Ranked students</h3>' + rankingsHtml(data.rankings || []) + '</div>';
        if (classes.length) {
          html += '<div class="report-class-block"><h3>Class streams</h3><div class="report-grid">' + classes.map(function (cls) {
            return '<div class="card"><div class="card-head"><div><h4>' + esc(cls.class_name) + '</h4>' +
              '<p class="small muted">' + esc(Number(cls.students || 0)) + ' students · average ' + esc(Number(cls.avgScore || 0)) + '%</p></div>' +
              '<span class="badge blue">' + esc(Number(cls.gradedAttempts || 0)) + ' graded</span></div>' +
              subjectPerformanceHtml(cls.subjectPerformance) + '<div class="mt-3">' + rankingsHtml(cls.rankings, { useClassRank: true }) + '</div></div>';
          }).join('') + '</div></div>';
        }
      }
      wrap.innerHTML = html;
    }

    function refreshPerformance() {
      if (!user.school_code) return Promise.resolve();
      return parentApi('/api/reports/' + encodeURIComponent(user.school_code)).then(function (data) {
        state.performance = data || null;
        renderPerformance();
      }).catch(function (err) {
        var wrap = $('#parentPerformance');
        if (wrap) wrap.innerHTML = '<div class="empty">' + esc(errorMessage(err)) + '</div>';
        parentToastError(err);
      });
    }

    function refreshParent() {
      if (state.refreshing) return Promise.resolve();
      state.refreshing = true;
      return parentApi('/api/users/' + encodeURIComponent(user.id) + '/children').then(function (children) {
        state.children = Array.isArray(children) ? children : [];
        var walletRequests = state.children.map(function (c) {
          return parentApi('/api/users/' + encodeURIComponent(c.id) + '/wallet').catch(function () { return null; });
        });
        var contactsCall = parentApi('/api/chat/contacts').catch(function () { return []; });
        var depositsCall = parentApi('/api/payments/deposits').catch(function () { return { deposits: [] }; });
        return Promise.all([Promise.all(walletRequests), parentApi('/api/users/' + encodeURIComponent(user.id) + '/withdrawal-requests'), contactsCall, depositsCall]);
      }).then(function (results) {
        var wallets = results[0] || [];
        state.childWallets = {};
        state.children.forEach(function (c, index) {
          if (wallets[index]) state.childWallets[String(c.id)] = wallets[index];
        });
        state.requests = Array.isArray(results[1]) ? results[1] : [];
        var contacts = Array.isArray(results[2]) ? results[2] : [];
        var depositData = results[3] || {};
        state.deposits = Array.isArray(depositData) ? depositData : (Array.isArray(depositData.deposits) ? depositData.deposits : []);
        contacts = contacts.slice();
        state.children.forEach(function (c) {
          if (!contacts.some(function (x) { return sameId(x.id, c.id); })) {
            contacts.unshift({ id: c.id, username: c.username, role: 'STUDENT', avatar_url: c.avatar_url || null, relationship: 'child' });
          }
        });
        state.chatContacts = contacts;
        if (!state.selectedChildId || !state.children.some(function (c) { return sameId(c.id, state.selectedChildId); })) {
          state.selectedChildId = state.children.length ? state.children[0].id : null;
        }
        if (state.chatTargetId && !contacts.some(function (x) { return sameId(x.id, state.chatTargetId); }) && state.chatTargetId !== state.selectedChildId) {
          state.chatTargetId = null;
        }
        populateChatTargets();
        renderStats();
        renderRequests();
        renderParentDeposits();
        if (state.selectedChildId) selectChild(state.selectedChildId);
        else { renderChildren(); renderNoChild(); renderChat(); }
        state.refreshing = false;
      }).catch(function (err) {
        state.refreshing = false;
        parentToastError(err);
      });
    }

    function renderParentDeposits() {
      var list = state.deposits || [];
      renderDepositTable($('#parentDepositsBody'), list, { showAccount: false });
      var box = $('#parentDepositGuidance');
      if (!box) return;
      var active = list.find(function (d) { return !(d.credited === true && String(d.status || '').toUpperCase() === 'SUCCESSFUL'); });
      renderDepositGuidanceBox(box, active || list[0] || null);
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
            '<span class="help">Deposits credit the play balance with the net amount after an ' + DEVELOPER_FEE_PERCENT + '% developer fee. The wallet is credited once when the payer confirms the SMS code for a pending deposit or when NardoPay confirms with a verified webhook.</span>' +
          '</div>' +
          '<div class="row" aria-label="Quick deposit amounts">' +
            '<button type="button" class="chip js-deposit-quick" data-amount="1000">UGX 1,000</button>' +
            '<button type="button" class="chip js-deposit-quick" data-amount="5000">UGX 5,000</button>' +
            '<button type="button" class="chip js-deposit-quick" data-amount="10000">UGX 10,000</button>' +
          '</div>' +
          '<div class="field">' +
            '<label>Payment method</label>' +
            '<div class="strong">NardoPay secure checkout</div>' +
            '<span class="help">NardoPay checkout opens in a new tab so this dashboard stays open. After paying, confirm the 6-digit SMS code to credit a pending deposit; a verified NardoPay webhook also credits it once.</span>' +
          '</div>' +
        '</div>';
      openModal({
        title: 'Deposit to wallet',
        subtitle: (child.username || 'Child') + ' · NardoPay secure checkout',
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="depositConfirmBtn">Continue to NardoPay</button>'
      });
      $$('.js-deposit-quick').forEach(function (chip) {
        chip.addEventListener('click', function () { $('#depositAmount').value = chip.getAttribute('data-amount'); });
      });
      var confirmBtn = $('#depositConfirmBtn');
      confirmBtn.addEventListener('click', function () {
        var amount = Number(val('depositAmount'));
        setAlert('#depositAlert', '');
        if (!isFinite(amount) || amount <= 0) { setAlert('#depositAlert', 'Enter a deposit amount greater than 0.', 'error'); return; }
        if (amount > 10000000) { setAlert('#depositAlert', 'Deposits cannot exceed UGX 10,000,000.', 'error'); return; }
        var checkoutTab = openNardoPayTab();
        setBusy(confirmBtn, true, 'Opening NardoPay...');
        api('/api/payments/nardo-deposit', { method: 'POST', body: { userId: child.id, amount: amount, currency: 'UGX' } })
          .then(function (data) {
            setBusy(confirmBtn, false, null, 'Continue to NardoPay');
            if (startNardoPayCheckout(data, child.id, checkoutTab, function () {
              refreshParent();
            })) {
              closeModal();
              return;
            }
            closeNardoPayTab(checkoutTab);
            setAlert('#depositAlert', (data && data.message) || 'NardoPay did not return a checkout link.', 'error');
          })
          .catch(function (err) {
            closeNardoPayTab(checkoutTab);
            setBusy(confirmBtn, false, null, 'Continue to NardoPay');
            setAlert('#depositAlert', errorMessage(err), 'error');
          });
      });
    }

    function receiptFileType(file) {
      var type = String((file && file.type) || '').toLowerCase().split(';')[0].trim();
      if (type && type !== 'application/octet-stream') return type;
      var name = String((file && file.name) || '').toLowerCase();
      if (/\.png$/.test(name)) return 'image/png';
      if (/\.jpe?g$/.test(name)) return 'image/jpeg';
      if (/\.webp$/.test(name)) return 'image/webp';
      if (/\.pdf$/.test(name)) return 'application/pdf';
      if (/\.x?html?$/.test(name)) return 'text/html';
      if (/\.txt$/.test(name)) return 'text/plain';
      return 'application/octet-stream';
    }

    function readFileAsArrayBuffer(file) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(reader.result); };
        reader.onerror = function () { reject(new Error('Could not read the selected receipt file.')); };
        reader.readAsArrayBuffer(file);
      });
    }

    function openReceiptModal() {
      var child = selectedChild();
      if (!child) { toast('Select a linked child first.', 'error'); return; }
      var wallet = state.childWallets[String(child.id)] || {};
      var bodyHtml =
        '<div class="stack-sm">' +
          '<div class="row">' +
            '<span class="avatar green" aria-hidden="true">' + esc(initials(child.username)) + '</span>' +
            '<div class="grow"><div class="strong">' + esc(child.username) + '</div><div class="tiny muted">' + esc(child.class_name || 'Student') + ' · Play balance ' + esc(money(wallet.play_balance)) + '</div></div>' +
          '</div>' +
          '<div id="receiptAlert" class="alert error" role="alert" hidden></div>' +
          '<div class="field">' +
            '<label for="receiptFile">Payment receipt</label>' +
            '<input id="receiptFile" class="input" type="file" accept="image/png,image/jpeg,image/webp,application/pdf,text/plain,text/html,application/xhtml+xml,.png,.jpg,.jpeg,.webp,.pdf,.txt,.html,.htm">' +
            '<span class="help">PNG, JPG, WEBP, PDF, HTML or TXT, up to 6 MB. NardoPay receipts (including downloaded HTML receipts) are supported. We scan the receipt for the payment reference (the NP-... reference or the NardoPay Reference UUID), match it to this child\'s deposit record, and add the net funds once after the ' + DEVELOPER_FEE_PERCENT + '% developer fee.</span>' +
          '</div>' +
          '<div class="field">' +
            '<label for="receiptReference">Reference on receipt (optional)</label>' +
            '<input id="receiptReference" class="input" type="text" maxlength="80" autocomplete="off" placeholder="e.g. NP-XXXXXXXX-XXXXXXXXXX or NardoPay UUID">' +
            '<span class="help">Use the NP-... reference from your deposit list, or the NardoPay UUID shown as Reference on the receipt or dashboard. It only helps pick the right reference when the scan sees more than one; it cannot replace the reference printed on the receipt.</span>' +
          '</div>' +
          '<div class="alert info">A receipt that has already been uploaded, or a payment whose funds were already added, is rejected. Only receipts whose reference matches a pending deposit for your child are accepted.</div>' +
        '</div>';
      openModal({
        title: 'Upload payment receipt',
        subtitle: (child.username || 'Child') + ' · scan & match receipt',
        body: bodyHtml,
        footer: '<button type="button" class="btn outline" data-modal-close>Cancel</button><button type="button" class="btn" id="receiptUploadBtn">Scan receipt &amp; add funds</button>'
      });
      var uploadBtn = $('#receiptUploadBtn');
      if (!uploadBtn) return;
      uploadBtn.addEventListener('click', function () {
        setAlert('#receiptAlert', '');
        var fileInput = $('#receiptFile');
        var file = fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
        if (!file) { setAlert('#receiptAlert', 'Choose a receipt image, PDF, HTML or text file first.', 'error'); if (fileInput) fileInput.focus(); return; }
        if (file.size > 6 * 1024 * 1024) { setAlert('#receiptAlert', 'Receipt files must be 6 MB or smaller.', 'error'); return; }
        var contentType = receiptFileType(file);
        if (['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/pdf', 'text/plain', 'text/html', 'application/xhtml+xml'].indexOf(contentType) === -1) {
          setAlert('#receiptAlert', 'Upload a PNG, JPG, WEBP, PDF, HTML or TXT receipt.', 'error');
          return;
        }
        var reference = val('receiptReference');
        setBusy(uploadBtn, true, 'Scanning receipt…');
        readFileAsArrayBuffer(file).then(function (buffer) {
          var headers = { 'X-File-Name': encodeURIComponent(String(file.name || 'receipt')) };
          if (reference) headers['X-Receipt-Reference'] = reference;
          return api('/api/payments/receipt', {
            method: 'POST',
            rawBody: buffer,
            contentType: contentType,
            headers: headers
          });
        }).then(function (data) {
          setBusy(uploadBtn, false, null, 'Scan receipt & add funds');
          closeModal();
          toast((data && data.message) || 'Receipt matched and funds added.', 'success');
          refreshParent();
        }).catch(function (err) {
          setBusy(uploadBtn, false, null, 'Scan receipt & add funds');
          setAlert('#receiptAlert', errorMessage(err), 'error');
          var refInput = $('#receiptReference');
          if (err && err.data && (err.data.code === 'RECEIPT_UNREADABLE' || err.data.code === 'RECEIPT_NOT_MATCHED') && refInput) {
            try { refInput.focus(); } catch (e) { /* ignore */ }
          }
        });
      });
    }

    function openPayoutModal(reqItem) {
      var gross = Number(reqItem.amount || 0);
      var fee = Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
            '<div><strong>Developer fee (' + DEVELOPER_FEE_PERCENT + '%):</strong> ' + esc(money(fee)) + ' retained by the platform</div>' +
            '<div><strong>Net payout to phone:</strong> ' + esc(money(net)) + '</div>' +
          '</div>' +
          '<p class="small muted">Pay the net amount outside the app (mobile money or cash) to this phone number, then record it here as paid. The ' + DEVELOPER_FEE_PERCENT + '% developer fee is retained by the platform. An optional transaction reference is saved for audit.</p>' +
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
      var fee = Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
            ? 'Approving deducts ' + esc(money(gross)) + ' from ' + esc(reqItem.student_name || 'the student') + '\'s ' + esc(source) + ' immediately and holds the request as APPROVED. The ' + DEVELOPER_FEE_PERCENT + '% developer fee (' + esc(money(fee)) + ') is retained and the net ' + esc(money(net)) + ' is ready to pay out manually to the teacher\'s phone' + (reqItem.teacher_phone ? ' (' + esc(reqItem.teacher_phone) + ')' : '') + ' or a number you choose.'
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
      var partner = chatPartner();
      if (!partner) { toast('Choose a child or finance admin to chat with.', 'error'); return; }
      var input = $('#chatInput');
      var message = String((input && input.value) || '').trim();
      if (!message) { toast('Type a message before sending.', 'error'); return; }
      var btn = $('#chatSendBtn');
      setBusy(btn, true, 'Sending…');
      var partnerId = partner.id;
      api('/api/chat/messages', { method: 'POST', body: { receiverId: partnerId, message: message } })
        .then(function () {
          setBusy(btn, false, null, 'Send');
          if (input) input.value = '';
          if (!sameId(state.chatTargetId, partnerId)) return;
          return parentApi('/api/chat/messages/' + encodeURIComponent(partnerId)).then(function (messages) {
            if (!sameId(state.chatTargetId, partnerId)) return;
            state.chatMessages = Array.isArray(messages) ? messages : [];
            renderChat();
          });
        })
        .catch(function (err) {
          setBusy(btn, false, null, 'Send');
          parentToastError(err);
        });
    }

    function downloadChildReport(path, fallbackName) {
      var child = selectedChild();
      if (!child) { toast('Select a linked child first.', 'error'); return; }
      downloadApi(path.replace(':studentId', encodeURIComponent(child.id)), fallbackName)
        .then(function (filename) { toast('Downloaded ' + filename + '.', 'success'); })
        .catch(function (err) { parentToastError(err); });
    }

    var depositBtn = $('#depositBtn');
    if (depositBtn) depositBtn.addEventListener('click', openDepositModal);
    var uploadReceiptBtn = $('#uploadReceiptBtn');
    if (uploadReceiptBtn) uploadReceiptBtn.addEventListener('click', openReceiptModal);
    var parentDepositsRefreshBtn = $('#parentDepositsRefreshBtn');
    if (parentDepositsRefreshBtn) parentDepositsRefreshBtn.addEventListener('click', function () { refreshParent(); });
    var parentQuizReportBtn = $('#parentQuizReportBtn');
    if (parentQuizReportBtn) {
      parentQuizReportBtn.addEventListener('click', function () {
        downloadChildReport('/api/reports/student/:studentId/quiz-report.csv', 'quiz-report.csv');
      });
    }
    var parentStatementBtn = $('#parentStatementBtn');
    if (parentStatementBtn) {
      parentStatementBtn.addEventListener('click', function () {
        downloadChildReport('/api/reports/student/:studentId/financial-statement.csv', 'financial-statement.csv');
      });
    }
    var refreshBtn = $('#refreshRequestsBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { refreshParent(); toast('Refreshing family overview…', 'info'); });
    var chatForm = $('#chatForm');
    if (chatForm) chatForm.addEventListener('submit', sendChat);
    var chatTargetSelect = $('#parentChatTarget');
    if (chatTargetSelect) {
      chatTargetSelect.addEventListener('change', function () {
        var raw = String(chatTargetSelect.value || '');
        var targetId = raw.indexOf('user:') === 0 ? raw.slice(5) : '';
        if (!targetId) { setChatTarget(null); return; }
        setChatTarget(targetId);
      });
    }
    var chatRefresh = $('#chatRefreshBtn');
    if (chatRefresh) {
      chatRefresh.addEventListener('click', function () {
        var partner = chatPartner();
        if (!partner) { toast('Select a child or finance admin first.', 'error'); return; }
        loadChatMessages(partner.id).then(function () { toast('Chat refreshed.', 'info'); });
      });
    }
    var performanceRefreshBtn = $('#parentPerformanceRefreshBtn');
    if (performanceRefreshBtn) {
      performanceRefreshBtn.addEventListener('click', function () {
        setBusy(performanceRefreshBtn, true, 'Refreshing...');
        refreshPerformance().then(function () {
          setBusy(performanceRefreshBtn, false, null, 'Refresh');
        });
      });
    }
    var classFilter = $('#parentClassFilter');
    if (classFilter) {
      classFilter.addEventListener('change', function () {
        state.classFilter = String(classFilter.value || '');
        renderPerformance();
      });
    }

    refreshParent().then(function () {
      refreshPerformance();
      checkPendingDeposit(state.children.map(function (c) { return c.id; }), function () {
        refreshParent();
      });
      /* Returning from NardoPay checkout without a tracked pending deposit:
       * query the stored payment by ?reference= so the return is acknowledged
       * without ever crediting from the browser return alone. */
      handlePaymentReturn();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Shared: reset-password modal (admin / school admin)                 */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* Shared: school / class / stream performance rendering               */
  /* ------------------------------------------------------------------ */

  function perfSubjectTableHtml(list) {
    var rows = Array.isArray(list) ? list : [];
    if (!rows.length) return '<div class="empty">No subjects have been created for this school yet.</div>';
    return '<div class="table-wrap"><table class="table"><thead><tr>' +
      '<th scope="col">Subject</th><th scope="col" class="num">Quizzes</th><th scope="col" class="num">Attempts</th><th scope="col" class="num">Average score</th>' +
      '</tr></thead><tbody>' + rows.map(function (s) {
        return '<tr><td>' + esc(s.subject_name || 'Subject') + '</td>' +
          '<td class="num">' + esc(Number(s.quizzes || 0)) + '</td>' +
          '<td class="num">' + esc(Number(s.attempts || 0)) + '</td>' +
          '<td class="num"><span class="badge ' + (Number(s.avgScore || 0) >= 60 ? 'green' : Number(s.avgScore || 0) > 40 ? 'gold' : 'neutral') + '">' + esc(Number(s.avgScore || 0)) + '%</span></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function perfRankingsHtml(list, useClassRank) {
    var rows = Array.isArray(list) ? list : [];
    if (!rows.length) return '<div class="empty">No students to rank yet.</div>';
    return '<div class="rank-list">' + rows.map(function (r, index) {
      var rank = useClassRank && r.class_rank ? r.class_rank : (r.rank || index + 1);
      return '<div class="rank-row">' +
        '<span class="rank-num">#' + esc(rank) + '</span>' +
        avatarHtml({ username: r.name || r.username, avatar_url: r.avatar_url }, 'green', 'sm') +
        '<span class="grow"><span class="strong">' + esc(r.name || r.username) + '</span>' +
          '<span class="cell-sub">' + esc(r.class_name || 'Unassigned') + ' · ' + esc(Number(r.attempts || 0)) + ' attempts · ' + esc(money(r.play_balance)) + ' play</span></span>' +
        '<span class="badge ' + (Number(r.avgScore || 0) >= 60 ? 'green' : Number(r.avgScore || 0) > 40 ? 'gold' : 'neutral') + '">' + esc(Number(r.avgScore || 0)) + '%</span>' +
      '</div>';
    }).join('') + '</div>';
  }

  function paintSchoolPerformance(wrapId, selectId, data, classFilter) {
    var wrap = typeof wrapId === 'string' ? $(wrapId) : wrapId;
    var select = typeof selectId === 'string' ? $(selectId) : selectId;
    if (!wrap) return;
    if (!data) { wrap.innerHTML = '<div class="empty">School performance is not available right now.</div>'; return; }
    var classes = Array.isArray(data.classPerformance) ? data.classPerformance : [];
    var names = classes.map(function (c) { return c.class_name; });
    var chosen = classFilter && names.indexOf(classFilter) !== -1 ? classFilter : '';
    if (select) {
      select.innerHTML = options(names.map(function (n) { return { value: n, label: n }; }), chosen, true, 'All classes');
      select.value = chosen;
    }
    var html = '';
    if (chosen) {
      var cls = classes.find(function (c) { return String(c.class_name) === String(chosen); });
      if (cls) {
        html += '<div class="report-class-block">' +
          '<h3>' + esc(cls.class_name) + ' stream performance</h3>' +
          '<p class="small muted">' + esc(Number(cls.students || 0)) + ' students · ' + esc(Number(cls.gradedAttempts || 0)) + ' graded attempts · average ' + esc(Number(cls.avgScore || 0)) + '%</p>' +
          '<h4 class="mt-3">Subjects</h4>' + perfSubjectTableHtml(cls.subjectPerformance) +
          '<h4 class="mt-4">Ranked students in ' + esc(cls.class_name) + '</h4>' + perfRankingsHtml(cls.rankings, true) +
        '</div>';
      }
    } else {
      html += '<div class="report-class-block"><h3>School subjects</h3>' + perfSubjectTableHtml(data.subjectPerformance) + '</div>';
      html += '<div class="report-class-block"><h3>Ranked students</h3>' + perfRankingsHtml(data.rankings || [], false) + '</div>';
      if (classes.length) {
        html += '<div class="report-class-block"><h3>Class streams</h3><div class="report-grid">' + classes.map(function (cls) {
          return '<div class="card"><div class="card-head"><div><h4>' + esc(cls.class_name) + '</h4>' +
            '<p class="small muted">' + esc(Number(cls.students || 0)) + ' students · average ' + esc(Number(cls.avgScore || 0)) + '%</p></div>' +
            '<span class="badge blue">' + esc(Number(cls.gradedAttempts || 0)) + ' graded</span></div>' +
            perfSubjectTableHtml(cls.subjectPerformance) + '<div class="mt-3">' + perfRankingsHtml(cls.rankings, true) + '</div></div>';
        }).join('') + '</div></div>';
      }
    }
    wrap.innerHTML = html;
  }

  /* ------------------------------------------------------------------ */
  /* Shared: SMS-verified admin / school-admin user profile edit modal   */
  /* Admin edits every profile field EXCEPT passwords.                   */
  /* ------------------------------------------------------------------ */

  function openAdminEditUserModal(target, onDone) {
    if (!target) return;
    var caller = getUser() || {};
    var callerRole = String(caller.role || '').toUpperCase();
    var callerPhone = caller.phone_number || '';
    var editToken = null;
    var editState = { target: target };

    function alertHtml() { return '<div id="adminEditAlert" class="alert info" role="alert" hidden></div>'; }
    function setEditAlert(msg, type) {
      var el = $('#adminEditAlert');
      if (!el) return;
      if (!msg) { el.hidden = true; el.textContent = ''; return; }
      el.hidden = false;
      el.className = 'alert ' + (type || 'info');
      el.textContent = msg;
    }

    function renderVerifyStep() {
      var body = $('#adminEditBody');
      if (!body) return;
      var phoneNote = callerPhone
        ? 'A 6-digit code will be sent by SMS to your registered phone number (' + esc(callerPhone) + ').'
        : 'You have no phone number on your account yet. Close this window, open <strong>Profile</strong> in the top bar and add your phone number first. The code is sent to your own registered phone.';
      body.innerHTML =
        alertHtml() +
        '<div class="stack-sm">' +
          '<div class="row">' + avatarHtml(target, ROLE_TONE[String(target.role || '').toUpperCase()] || '', '', target.username) +
            '<div class="grow"><div class="strong">' + esc(target.username) + '</div><div class="tiny muted">' + esc(roleLabel(target.role)) + ' · ' + esc(target.email || '') + '</div></div>' +
          '</div>' +
          '<div class="alert info">Editing a user profile requires SMS verification to your own registered phone. You can edit name, email, phone number, role and class — <strong>passwords can never be changed here</strong>. Use Reset password instead.</div>' +
          '<p class="small">' + phoneNote + '</p>' +
          '<div class="row"><button type="button" class="btn" id="adminEditSendBtn"' + (callerPhone ? '' : ' disabled') + '>Send code to my phone</button></div>' +
          '<div id="adminEditVerifyBox" class="stack-sm" hidden>' +
            '<hr class="divider">' +
            '<div class="field"><label for="adminEditCode">6-digit SMS code</label>' +
              '<input id="adminEditCode" class="input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="Enter the code from the SMS"></div>' +
            '<div class="row">' +
              '<button type="button" class="btn forest" id="adminEditVerifyBtn">Verify code</button>' +
              '<button type="button" class="btn ghost" id="adminEditResendBtn">Resend code</button>' +
            '</div>' +
          '</div>' +
        '</div>';

      $('#adminEditSendBtn').addEventListener('click', sendCode);
      $('#adminEditVerifyBtn').addEventListener('click', verifyCode);
      $('#adminEditResendBtn').addEventListener('click', sendCode);
    }

    function sendCode() {
      setEditAlert('');
      var btn = $('#adminEditSendBtn');
      if (btn) btn.disabled = true;
      api('/api/users/' + encodeURIComponent(target.id) + '/edit/send-code', { method: 'POST', body: {} })
        .then(function (data) {
          if (btn) btn.disabled = false;
          show($('#adminEditVerifyBox'));
          if (data && data.code) {
            $('#adminEditCode').value = data.code;
            setEditAlert('Development mode: your code is ' + data.code + '. It has been filled in below.', 'success');
            $('#adminEditVerifyBtn').focus();
          } else {
            setEditAlert((data && data.message) || 'Verification code sent by SMS to your registered phone.', 'success');
            $('#adminEditCode').focus();
          }
        })
        .catch(function (err) {
          if (btn) btn.disabled = false;
          setEditAlert(errorMessage(err), 'error');
        });
    }

    function verifyCode() {
      var code = val('adminEditCode');
      setEditAlert('');
      if (!/^\d{6}$/.test(code)) { setEditAlert('Enter the 6-digit code from the SMS.', 'error'); $('#adminEditCode').focus(); return; }
      var btn = $('#adminEditVerifyBtn');
      setBusy(btn, true, 'Verifying...');
      api('/api/users/' + encodeURIComponent(target.id) + '/edit/verify-code', { method: 'POST', body: { code: code } })
        .then(function (data) {
          setBusy(btn, false, null, 'Verify code');
          editToken = data && data.editToken;
          if (!editToken) { setEditAlert('Verification did not return an edit token. Request a new code and try again.', 'error'); return; }
          editState.expiresAt = data.expiresAt || null;
          renderEditStep();
        })
        .catch(function (err) {
          setBusy(btn, false, null, 'Verify code');
          setEditAlert(errorMessage(err), 'error');
        });
    }

    function renderEditStep() {
      var body = $('#adminEditBody');
      if (!body) return;
      var role = String(editState.role || target.role || '').toUpperCase();
      var isSuper = callerRole === 'ADMIN';
      var roleOptions = isSuper
        ? ['STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'FINANCE_ADMIN', 'ADMIN']
        : ['STUDENT', 'PARENT', 'TEACHER'];
      var targetRole = String(target.role || '').toUpperCase();
      if (roleOptions.indexOf(targetRole) === -1) roleOptions.push(targetRole);
      var expiryNote = editState.expiresAt ? ' · Verified until ' + esc(shortDateTime(editState.expiresAt)) : '';
      body.innerHTML =
        alertHtml() +
        '<div class="stack-sm">' +
          '<div class="alert success" role="status">SMS verified. You can edit this profile for the next 24 hours' + expiryNote + '.</div>' +
          '<div class="field"><label for="adminEditName">Full name</label>' +
            '<input id="adminEditName" class="input" type="text" maxlength="100" value="' + esc(target.username || '') + '"></div>' +
          '<div class="field"><label for="adminEditEmail">Email address</label>' +
            '<input id="adminEditEmail" class="input" type="email" value="' + esc(target.email || '') + '"></div>' +
          '<div class="field"><label for="adminEditPhone">Phone number</label>' +
            '<input id="adminEditPhone" class="input" type="tel" inputmode="tel" placeholder="e.g. 0700123456" value="' + esc(target.phone_number || '') + '"></div>' +
          '<div class="field"><label for="adminEditRole">Role</label>' +
            '<select id="adminEditRole" class="select"' + (isSuper || callerRole === 'SCHOOL_ADMIN' ? '' : ' disabled') + '>' +
              roleOptions.map(function (r) { return '<option value="' + esc(r) + '"' + (r === role ? ' selected' : '') + '>' + esc(roleLabel(r)) + '</option>'; }).join('') +
            '</select></div>' +
          '<div class="field"><label for="adminEditClass">Class / stream (students)</label>' +
            '<input id="adminEditClass" class="input" type="text" maxlength="60" placeholder="e.g. S.1 East" value="' + esc(target.class_name || '') + '"></div>' +
          (isSuper
            ? '<div class="field"><label for="adminEditSchool">School code</label>' +
              '<input id="adminEditSchool" class="input" type="text" maxlength="20" placeholder="e.g. SCH-001" value="' + esc(target.school_code || '') + '"></div>'
            : '') +
          (role === 'STUDENT'
            ? '<div class="field"><label for="adminEditParentEmail">Parent email <span class="optional">(optional)</span></label>' +
              '<input id="adminEditParentEmail" class="input" type="email" placeholder="Leave blank to keep the current parent link">' +
              '<span class="help">Enter a registered parent email at the same school to link or change the parent.</span></div>'
            : '') +
          '<p class="tiny muted">Passwords cannot be changed through profile editing. Use "Reset password" in the actions column.</p>' +
          '<div class="row">' +
            '<button type="button" class="btn" id="adminEditSaveBtn">Save profile</button>' +
            (targetRole === 'STUDENT'
              ? '<button type="button" class="btn outline sm" id="adminEditQuizCsvBtn">Download quiz CSV</button>' +
                '<button type="button" class="btn outline sm" id="adminEditStatementCsvBtn">Download statement CSV</button>'
              : '') +
          '</div>' +
        '</div>';

      $('#adminEditSaveBtn').addEventListener('click', saveEdit);
      var quizBtn = $('#adminEditQuizCsvBtn');
      if (quizBtn) {
        quizBtn.addEventListener('click', function () {
          downloadApi('/api/reports/student/' + encodeURIComponent(target.id) + '/quiz-report.csv', 'quiz-report.csv')
            .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
            .catch(function (err) { setEditAlert(errorMessage(err), 'error'); });
        });
      }
      var stmtBtn = $('#adminEditStatementCsvBtn');
      if (stmtBtn) {
        stmtBtn.addEventListener('click', function () {
          downloadApi('/api/reports/student/' + encodeURIComponent(target.id) + '/financial-statement.csv', 'financial-statement.csv')
            .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
            .catch(function (err) { setEditAlert(errorMessage(err), 'error'); });
        });
      }
      var roleSelect = $('#adminEditRole');
      if (roleSelect) {
        roleSelect.addEventListener('change', function () {
          editState.role = roleSelect.value;
          var nameVal = val('adminEditName'), emailVal = val('adminEditEmail'), phoneVal = val('adminEditPhone');
          var classVal = val('adminEditClass'), schoolVal = val('adminEditSchool');
          renderEditStep();
          if ($('#adminEditName')) $('#adminEditName').value = nameVal;
          if ($('#adminEditEmail')) $('#adminEditEmail').value = emailVal;
          if ($('#adminEditPhone')) $('#adminEditPhone').value = phoneVal;
          if ($('#adminEditClass')) $('#adminEditClass').value = classVal;
          if ($('#adminEditSchool')) $('#adminEditSchool').value = schoolVal;
        });
      }
    }

    function saveEdit() {
      var username = val('adminEditName');
      var email = val('adminEditEmail').toLowerCase();
      var phoneRaw = val('adminEditPhone');
      var phone = phoneRaw ? normalizePhone(phoneRaw) : '';
      setEditAlert('');
      if (username.length < 2) { setEditAlert("Enter the user's full name.", 'error'); $('#adminEditName').focus(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { setEditAlert('Enter a valid email address.', 'error'); $('#adminEditEmail').focus(); return; }
      if (phoneRaw && !phone) { setEditAlert('Enter a valid Ugandan phone number, e.g. 0700123456.', 'error'); $('#adminEditPhone').focus(); return; }
      var payload = {
        username: username,
        email: email,
        phone_number: phone || null,
        class_name: val('adminEditClass') || null
      };
      var roleSel = $('#adminEditRole');
      if (roleSel && !roleSel.disabled) payload.role = roleSel.value;
      var schoolInput = $('#adminEditSchool');
      if (schoolInput && schoolInput.value.trim()) payload.school_code = schoolInput.value.trim().toUpperCase();
      var parentEmailInput = $('#adminEditParentEmail');
      if (parentEmailInput && parentEmailInput.value.trim()) payload.parentEmail = parentEmailInput.value.trim().toLowerCase();

      var btn = $('#adminEditSaveBtn');
      setBusy(btn, true, 'Saving...');
      api('/api/users/' + encodeURIComponent(target.id), {
        method: 'PUT',
        headers: { 'x-edit-token': editToken || '' },
        body: payload
      }).then(function (data) {
        setBusy(btn, false, null, 'Save profile');
        closeModal();
        toast((data && data.message) || 'User updated successfully.', 'success');
        if (typeof onDone === 'function') onDone();
      }).catch(function (err) {
        setBusy(btn, false, null, 'Save profile');
        setEditAlert(errorMessage(err), 'error');
      });
    }

    openModal({
      title: 'Edit user profile',
      subtitle: 'SMS-verified profile editing · ' + (target.username || ''),
      body: '<div id="adminEditBody"><div class="empty">Loading verification...</div></div>',
      footer: '<button type="button" class="btn outline" data-modal-close>Close</button>',
      size: ''
    });
    renderVerifyStep();
  }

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
                '<div class="row between"><div class="row">' + avatarHtml({ username: row.student_name, avatar_url: row.student_avatar_url }, 'green', 'sm') +
                  '<strong>' + esc(row.student_name) + '</strong></div>' +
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
        if (!expiresOn) { setAlert('#quizAlert', 'Choose the date when this quiz expires (Available until). Expiry is required.', 'error'); var expiryInput = $('#quizExpires'); if (expiryInput) expiryInput.focus(); return; }
        var parsedExpiry = new Date(expiresOn + 'T23:59:59');
        if (isNaN(parsedExpiry.getTime())) { setAlert('#quizAlert', 'Enter a valid quiz expiry date.', 'error'); var expiryInputBad = $('#quizExpires'); if (expiryInputBad) expiryInputBad.focus(); return; }
        if (parsedExpiry.getTime() <= Date.now()) { setAlert('#quizAlert', 'Quiz expiry date must be in the future.', 'error'); var expiryInputPast = $('#quizExpires'); if (expiryInputPast) expiryInputPast.focus(); return; }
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
        payload.expiresAt = parsedExpiry.toISOString();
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
                '<select id="newUserSchool" class="select">' + options((opts.schools || []).map(function (s) { return { value: s.code, label: s.name + ' (' + s.code + ')' }; }), opts.defaultSchool || '', true, (opts.schools || []).length ? 'Search and choose a school…' : 'No schools available yet') + '</select>' +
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

    var newUserSchoolSelect = $('#newUserSchool');
    if (newUserSchoolSelect) enhanceSearchableSelect(newUserSchoolSelect);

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

    var state = {
      user: user, users: [], school: null, search: '', roleFilter: '',
      pendingUsers: [], parentRequests: [], performance: null, classFilter: ''
    };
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
      setText('#schoolProfileName', school.name || user.school_name || '—');
      setText('#schoolProfileCode', school.code || schoolCode || '—');
      setText('#schoolProfileOwner', school.owner_name || user.username || '—');
      setText('#schoolProfileEmail', school.owner_email || user.email || '—');
      var approved = school.approved === true || (school.approved === undefined && user.approved !== false);
      setText('#schoolProfileStatus', approved ? 'Approved' : 'Pending approval');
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
          actions += '<button type="button" class="btn outline sm js-edit-user" data-user-id="' + esc(u.id) + '">Edit profile</button>';
          actions += '<button type="button" class="btn outline sm js-reset-pw" data-user-id="' + esc(u.id) + '">Reset password</button>';
        }
        return '<tr>' +
          '<td><div class="row">' + avatarHtml(u, ROLE_TONE[role] || '', 'sm') +
            '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + '</div></div></div></td>' +
          '<td><span class="badge ' + (role === 'STUDENT' ? 'primary' : role === 'PARENT' ? 'green' : role === 'TEACHER' ? 'blue' : 'gold') + '">' + esc(roleLabel(role)) + '</span></td>' +
          '<td><div class="small">' + meta + '</div></td>' +
          '<td><div class="small">' + esc(u.phone_number || '—') + '</div></td>' +
          '<td>' + (u.approved === false ? '<span class="badge gold">Pending</span>' : '<span class="badge green">Active</span>') + '</td>' +
          '<td><div class="btn-row">' + (actions || '<span class="tiny muted">—</span>') + '</div></td>' +
        '</tr>';
      }).join('');

      $$('.js-edit-user', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openAdminEditUserModal(target, refreshSchoolAdmin);
        });
      });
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
      var pending = state.pendingUsers.length ? state.pendingUsers : state.users.filter(function (u) { return u.approved === false; });
      var requests = state.parentRequests || [];
      if (!pending.length && !requests.length) {
        wrap.innerHTML = '<div class="empty">All accounts at your school are approved and there are no pending parent link requests.</div>';
        return;
      }
      var html = '';
      if (requests.length) {
        html += '<h4 class="mb-2">Parent registration / link requests</h4>' + requests.map(function (r) {
          return '<div class="request-card"><div class="request-top">' +
            '<div class="row"><span class="avatar sm green" aria-hidden="true">' + esc(initials(r.parent_name || 'P')) + '</span>' +
            '<div><div class="cell-main">' + esc(r.parent_name || 'Parent') + ' → ' + esc(r.student_name || 'Student') + '</div>' +
            '<div class="cell-sub">' + esc(r.parent_email || '') + ' · ' + esc(r.parent_phone || '') + ' · Student: ' + esc(r.student_class || 'class not set') + '</div></div></div>' +
            '<div class="btn-row">' +
              '<button type="button" class="btn forest sm js-approve-parent-req" data-request-id="' + esc(r.id) + '">Approve &amp; link</button>' +
              '<button type="button" class="btn outline-danger sm js-reject-parent-req" data-request-id="' + esc(r.id) + '">Reject</button>' +
            '</div>' +
          '</div></div>';
        }).join('');
      }
      if (pending.length) {
        html += '<h4 class="mb-2' + (requests.length ? ' mt-4' : '') + '">Pending accounts</h4>' + pending.map(function (u) {
          return '<div class="request-card"><div class="request-top">' +
            '<div class="row">' + avatarHtml(u, ROLE_TONE[String(u.role || '').toUpperCase()] || '', 'sm') +
            '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + ' · ' + esc(roleLabel(u.role)) + (u.phone_number ? ' · ' + esc(u.phone_number) : '') + '</div></div></div>' +
            '<div class="btn-row">' +
              '<button type="button" class="btn forest sm js-approve-user" data-user-id="' + esc(u.id) + '">Approve account</button>' +
              '<button type="button" class="btn outline-danger sm js-reject-user" data-user-id="' + esc(u.id) + '">Reject</button>' +
            '</div>' +
          '</div></div>';
        }).join('');
      }
      wrap.innerHTML = html;

      $$('.js-approve-user', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          setBusy(btn, true, 'Approving…');
          api('/api/users/' + encodeURIComponent(btn.getAttribute('data-user-id')) + '/approve', { method: 'PUT', body: { approved: true } })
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
      $$('.js-reject-user', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (!window.confirm('Reject this registration? The applicant will be told by SMS that the school did not approve the account.')) return;
          setBusy(btn, true, 'Rejecting…');
          api('/api/users/' + encodeURIComponent(btn.getAttribute('data-user-id')) + '/approve', { method: 'PUT', body: { approved: false } })
            .then(function (data) {
              toast(data.message || 'Registration approval withdrawn.', 'success');
              refreshSchoolAdmin();
            })
            .catch(function (err) {
              setBusy(btn, false, null, 'Reject');
              toast(errorMessage(err), 'error');
            });
        });
      });
      $$('.js-approve-parent-req', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          setBusy(btn, true, 'Approving...');
          api('/api/users/parent-requests/' + encodeURIComponent(btn.getAttribute('data-request-id')) + '/approve', { method: 'POST', body: {} })
            .then(function (data) {
              toast(data.message || 'Parent request approved.', 'success');
              refreshSchoolAdmin();
            })
            .catch(function (err) {
              setBusy(btn, false, null, 'Approve & link');
              toast(errorMessage(err), 'error');
            });
        });
      });
      $$('.js-reject-parent-req', wrap).forEach(function (btn) {
        btn.addEventListener('click', function () {
          setBusy(btn, true, 'Rejecting...');
          api('/api/users/parent-requests/' + encodeURIComponent(btn.getAttribute('data-request-id')) + '/reject', { method: 'POST', body: {} })
            .then(function (data) {
              toast(data.message || 'Parent request rejected.', 'success');
              refreshSchoolAdmin();
            })
            .catch(function (err) {
              setBusy(btn, false, null, 'Reject');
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
        api('/api/users?schoolCode=' + encodeURIComponent(schoolCode)),
        api('/api/users/pending?schoolCode=' + encodeURIComponent(schoolCode)).catch(function () { return null; }),
        api('/api/reports/' + encodeURIComponent(schoolCode)).catch(function () { return null; })
      ]).then(function (results) {
        state.school = results[0] || { name: user.school_name, code: schoolCode, approved: user.approved !== false, owner_name: user.username, owner_email: user.email };
        state.users = Array.isArray(results[1]) ? results[1] : [];
        var pendingData = results[2] || {};
        state.pendingUsers = Array.isArray(pendingData.users) ? pendingData.users : [];
        state.parentRequests = Array.isArray(pendingData.parentLinkRequests) ? pendingData.parentLinkRequests : [];
        state.performance = results[3] || null;
        renderProfile();
        renderStats();
        renderPending();
        renderUsers();
        paintSchoolPerformance('#saPerformance', '#saClassFilter', state.performance, state.classFilter);
        /* Track any pending NardoPay deposit started from this portal so the
         * dashboard return can poll and credit/show the result. */
        checkPendingDeposit(state.users.filter(function (u) {
          return String(u.role || '').toUpperCase() === 'STUDENT';
        }).map(function (u) { return u.id; }), function () {
          refreshSchoolAdmin();
        });
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var saClassFilter = $('#saClassFilter');
    if (saClassFilter) {
      saClassFilter.addEventListener('change', function () {
        state.classFilter = String(saClassFilter.value || '');
        paintSchoolPerformance('#saPerformance', '#saClassFilter', state.performance, state.classFilter);
      });
    }
    var saPerformanceRefreshBtn = $('#saPerformanceRefreshBtn');
    if (saPerformanceRefreshBtn) {
      saPerformanceRefreshBtn.addEventListener('click', function () {
        setBusy(saPerformanceRefreshBtn, true, 'Refreshing...');
        api('/api/reports/' + encodeURIComponent(schoolCode)).then(function (data) {
          state.performance = data || null;
          paintSchoolPerformance('#saPerformance', '#saClassFilter', state.performance, state.classFilter);
          setBusy(saPerformanceRefreshBtn, false, null, 'Refresh');
        }).catch(function (err) {
          setBusy(saPerformanceRefreshBtn, false, null, 'Refresh');
          toast(errorMessage(err), 'error');
        });
      });
    }
    var saDownloadQuizCsvBtn = $('#saDownloadQuizCsvBtn');
    if (saDownloadQuizCsvBtn) {
      saDownloadQuizCsvBtn.addEventListener('click', function () {
        downloadApi('/api/reports/school/' + encodeURIComponent(schoolCode) + '/quiz-report.csv', 'school-quiz-report.csv')
          .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
          .catch(function (err) { toast(errorMessage(err), 'error'); });
      });
    }
    var saDownloadStatementCsvBtn = $('#saDownloadStatementCsvBtn');
    if (saDownloadStatementCsvBtn) {
      saDownloadStatementCsvBtn.addEventListener('click', function () {
        downloadApi('/api/reports/school/' + encodeURIComponent(schoolCode) + '/financial-statement.csv', 'school-financial-statement.csv')
          .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
          .catch(function (err) { toast(errorMessage(err), 'error'); });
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
    /* Returning from NardoPay checkout without a tracked pending deposit:
     * query the stored payment by ?reference= so the return is acknowledged
     * without ever crediting from the browser return alone. */
    handlePaymentReturn();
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
    var fee = Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
      var fee = r.fee !== undefined && r.fee !== null && Number(r.fee) > 0 ? Number(r.fee) : Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
            : '<div class="cell-sub">' + DEVELOPER_FEE_PERCENT + '% fee on approval</div>') + '</td>' +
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
    var fee = Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
          (isApprove ? '<div><strong>Developer fee (' + DEVELOPER_FEE_PERCENT + '%):</strong> ' + esc(money(fee)) + ' retained by the platform</div><div><strong>Net payout to teacher phone:</strong> ' + esc(money(net)) + '</div>' : '') +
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
    var fee = Math.round(gross * DEVELOPER_FEE_RATE * 100) / 100;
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
          '<div><strong>Developer fee (' + DEVELOPER_FEE_PERCENT + '%):</strong> ' + esc(money(fee)) + ' retained by the platform</div>' +
          '<div><strong>Net payout to phone:</strong> ' + esc(money(net)) + '</div>' +
        '</div>' +
        '<p class="small muted">Pay the net amount outside the app (mobile money or cash) to this phone number, then record it here as paid. The ' + DEVELOPER_FEE_PERCENT + '% developer fee is retained by the platform. An optional transaction reference is saved for audit.</p>' +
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
      user: user, summary: null, schools: [], users: [], withdrawals: [], deposits: [], devSummary: null, devLogs: [],
      locked: false, lockState: null, schoolFilter: '', roleFilter: '', search: '',
      withdrawStatusFilter: '', withdrawSearch: '', selectedUserIds: {}, revocations: []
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
      var fee = ls.feeConfig || { parentTermFeeUgx: 5000, developerFeePercent: DEVELOPER_FEE_PERCENT };
      setText('#lockFeeInfo', 'Fees: ' + Number(fee.parentTermFeeUgx || 5000).toLocaleString('en-US') + ' Ugx per parent per term; ' + Number(fee.developerFeePercent || DEVELOPER_FEE_PERCENT) + '% developer fee on transactions.');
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
      /* Refresh the school backup export selector while keeping the current choice if still valid. */
      var exportSchoolSelect = $('#adminExportSchoolSelect');
      if (exportSchoolSelect) {
        var currentExport = exportSchoolSelect.value;
        var exportStillThere = !currentExport || state.schools.some(function (s) { return s.code === currentExport; });
        exportSchoolSelect.innerHTML = options(state.schools.map(function (s) { return { value: s.code, label: s.name + ' (' + s.code + ')' }; }), exportStillThere ? currentExport : '', true, 'Choose a school…');
      }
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

    function selectedUserIdList() {
      return Object.keys(state.selectedUserIds).filter(function (id) { return state.selectedUserIds[id]; });
    }

    function updateSelectionUi(rows) {
      var ids = selectedUserIdList();
      setText('#adminSelectedUsersCount', ids.length + ' selected');
      var exportBtn = $('#adminExportSelectedBtn');
      if (exportBtn) exportBtn.disabled = ids.length === 0;
      var selectAll = $('#adminSelectAllUsers');
      if (selectAll) {
        var visible = rows || adminFilteredUsers();
        var checkedVisible = visible.filter(function (u) { return state.selectedUserIds[String(u.id)]; }).length;
        selectAll.disabled = visible.length === 0;
        selectAll.checked = visible.length > 0 && checkedVisible === visible.length;
        selectAll.indeterminate = checkedVisible > 0 && checkedVisible < visible.length;
      }
    }

    function renderUsers() {
      var body = $('#adminUsersBody');
      if (!body) return;
      var existingIds = {};
      state.users.forEach(function (u) { existingIds[String(u.id)] = true; });
      Object.keys(state.selectedUserIds).forEach(function (id) {
        if (!existingIds[id]) delete state.selectedUserIds[id];
      });
      var rows = adminFilteredUsers();
      setText('#adminUsersCount', rows.length + ' of ' + state.users.length + ' accounts shown');
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="7"><div class="empty">No accounts match these filters.</div></td></tr>';
        updateSelectionUi(rows);
        return;
      }
      body.innerHTML = rows.map(function (u) {
        var role = String(u.role || '').toUpperCase();
        var id = String(u.id);
        var parent = u.parent_id !== null && u.parent_id !== undefined
          ? state.users.find(function (p) { return String(p.id) === String(u.parent_id); })
          : null;
        return '<tr>' +
          '<td class="check-col"><input type="checkbox" class="js-admin-user-check" data-user-id="' + esc(id) + '"' + (state.selectedUserIds[id] ? ' checked' : '') + ' aria-label="Select ' + esc(u.username) + '"></td>' +
          '<td><div class="row">' + avatarHtml(u, ROLE_TONE[role] || '', 'sm') +
            '<div><div class="cell-main">' + esc(u.username) + '</div><div class="cell-sub">' + esc(u.email) + '</div></div></div></td>' +
          '<td><span class="badge ' + (role === 'STUDENT' ? 'primary' : role === 'PARENT' ? 'green' : role === 'TEACHER' ? 'blue' : 'gold') + '">' + esc(roleLabel(role)) + '</span></td>' +
          '<td><div class="small">' + esc(u.school_name || '—') + '</div><div class="cell-sub">' + esc(u.school_code || '') + '</div></td>' +
          '<td><div class="small">' + (role === 'STUDENT' ? esc(u.class_name || 'No class') + (parent ? ' · Parent: ' + esc(parent.username) : '') : esc(u.phone_number || '—')) + '</div></td>' +
          '<td>' + (u.approved === false ? '<span class="badge gold">Pending</span>' : '<span class="badge green">Active</span>') + '</td>' +
          '<td><div class="btn-row">' +
            '<button type="button" class="btn outline sm js-admin-edit-user" data-user-id="' + esc(id) + '">Edit profile</button>' +
            '<button type="button" class="btn outline sm js-admin-reset-pw" data-user-id="' + esc(id) + '">Reset password</button>' +
          '</div></td>' +
        '</tr>';
      }).join('');
      $$('.js-admin-user-check', body).forEach(function (box) {
        box.addEventListener('change', function () {
          var id = String(box.getAttribute('data-user-id') || '');
          if (!id) return;
          if (box.checked) state.selectedUserIds[id] = true;
          else delete state.selectedUserIds[id];
          updateSelectionUi(rows);
        });
      });
      $$('.js-admin-edit-user', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openAdminEditUserModal(target, refreshAll);
        });
      });
      $$('.js-admin-reset-pw', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var target = state.users.find(function (u) { return String(u.id) === String(btn.getAttribute('data-user-id')); });
          if (target) openResetPasswordModal(target, refreshAll);
        });
      });
      updateSelectionUi(rows);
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
          '<td><div class="row">' + avatarHtml({ username: s.name, avatar_url: s.student_avatar_url || s.avatar_url }, 'green', 'sm') +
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
      setText('#devFeeConfigText', 'Developer fee: ' + Number(ds.developerFeePercent || (ds.feeConfig && ds.feeConfig.developerFeePercent) || DEVELOPER_FEE_PERCENT) + '% on deposits, withdrawals, quiz profits on winning tiers (2x+) and weak stakes. Parent term fee: UGX ' + Number((ds.feeConfig && ds.feeConfig.parentTermFeeUgx) || 5000).toLocaleString('en-US') + '.');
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

    function populateRevokeStudents() {
      var sel = $('#revokeStudent');
      if (!sel) return;
      var list = state.users.filter(function (u) { return String(u.role || '').toUpperCase() === 'STUDENT'; });
      var current = sel.value;
      sel.innerHTML = options(list.map(function (s) {
        return { value: s.id, label: s.username + (s.school_code ? ' · ' + s.school_code : '') + (s.phone_number ? ' · ' + s.phone_number : '') };
      }), current, true, list.length ? 'Choose a student...' : 'No students yet');
      if (current) sel.value = current;
    }

    function renderRevocations() {
      var body = $('#revocationsBody');
      if (!body) return;
      var rows = state.revocations || [];
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="6"><div class="empty">No wallet fund revocations have been recorded yet.</div></td></tr>';
        return;
      }
      body.innerHTML = rows.slice(0, 100).map(function (r) {
        return '<tr>' +
          '<td class="nowrap">' + esc(shortDateTime(r.created_at)) + '</td>' +
          '<td><div class="cell-main">' + esc(r.student_name || 'Student') + '</div><div class="cell-sub">' + esc(r.student_phone || '') + '</div></td>' +
          '<td><span class="badge ' + (String(r.source || '').toUpperCase() === 'SAVINGS' ? 'green' : 'primary') + '">' + esc(titleCase(r.source || 'PLAY')) + '</span></td>' +
          '<td class="num strong">' + esc(money(r.amount)) + '</td>' +
          '<td><div class="small">' + esc(r.reason || '') + '</div></td>' +
          '<td>' + esc(r.revoked_by_name || '—') + '</td>' +
        '</tr>';
      }).join('');
    }

    var revokeForm = $('#revokeForm');
    if (revokeForm) {
      revokeForm.addEventListener('submit', function (event) {
        event.preventDefault();
        setAlert('#revokeAlert', '');
        var studentId = val('revokeStudent');
        var amount = Number(val('revokeAmount'));
        var source = val('revokeSource') || 'PLAY';
        var reason = val('revokeReason');
        if (!studentId) { setAlert('#revokeAlert', 'Choose the student whose funds should be revoked.', 'error'); $('#revokeStudent').focus(); return; }
        if (!isFinite(amount) || amount <= 0 || amount > 10000000) { setAlert('#revokeAlert', 'Enter an amount greater than 0 and not more than UGX 10,000,000.', 'error'); $('#revokeAmount').focus(); return; }
        if (reason.length < 3) { setAlert('#revokeAlert', 'Give a reason (at least 3 characters) for revoking these funds.', 'error'); $('#revokeReason').focus(); return; }
        var btn = $('#revokeSubmitBtn');
        setBusy(btn, true, 'Revoking...');
        api('/api/payments/revoke', { method: 'POST', body: { studentId: studentId, amount: amount, source: source, reason: reason } })
          .then(function (data) {
            setBusy(btn, false, null, 'Revoke funds');
            toast((data && data.message) || 'Funds revoked.', 'success');
            revokeForm.reset();
            refreshAll();
          })
          .catch(function (err) {
            setBusy(btn, false, null, 'Revoke funds');
            setAlert('#revokeAlert', errorMessage(err), 'error');
          });
      });
    }

    function renderAdminDeposits() {
      var list = state.deposits || [];
      renderDepositTable($('#adminDepositsBody'), list, { showAccount: true });
      var box = $('#adminDepositGuidance');
      if (!box) return;
      var active = list.find(function (d) { return !(d.credited === true && String(d.status || '').toUpperCase() === 'SUCCESSFUL'); });
      renderDepositGuidanceBox(box, active || list[0] || null);
    }

    function refreshAll() {
      return Promise.all([
        api('/api/dashboard/summary'),
        api('/api/schools'),
        api('/api/users'),
        api('/api/payments/withdraw-requests'),
        api('/api/dashboard/developer'),
        api('/api/dashboard/developer/logs'),
        api('/api/admin/lock/status', { auth: false }),
        api('/api/payments/revocations').catch(function () { return []; }),
        api('/api/payments/deposits').catch(function () { return { deposits: [] }; })
      ]).then(function (results) {
        state.summary = results[0] || {};
        state.schools = Array.isArray(results[1]) ? results[1] : [];
        state.users = Array.isArray(results[2]) ? results[2] : [];
        state.withdrawals = Array.isArray(results[3]) ? results[3] : [];
        /* Track any pending NardoPay deposit started from this portal so the
         * dashboard return can poll and credit/show the result. */
        checkPendingDeposit(state.users.map(function (u) { return u.id; }), function () {
          refreshAll();
        });
        state.devSummary = results[4] || {};
        state.devLogs = Array.isArray(results[5]) ? results[5] : [];
        state.lockState = results[6] || {};
        state.revocations = Array.isArray(results[7]) ? results[7] : [];
        var depositData = results[8] || {};
        state.deposits = Array.isArray(depositData) ? depositData : (Array.isArray(depositData.deposits) ? depositData.deposits : []);
        renderStats();
        renderLock();
        renderSchools();
        renderUsers();
        renderWithdrawals();
        renderTopStudents();
        renderDeveloper();
        populateRevokeStudents();
        renderRevocations();
        renderAdminDeposits();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var adminDepositsRefreshBtn = $('#adminDepositsRefreshBtn');
    if (adminDepositsRefreshBtn) adminDepositsRefreshBtn.addEventListener('click', function () { refreshAll(); });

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

    /* ------------------------------------------------------------------ */
    /* Super-admin import / export data tools                             */
    /* ------------------------------------------------------------------ */

    function safeSegment(value) {
      return String(value || 'school').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'school';
    }

    function resultStat(label, value) {
      return '<div class="result-stat"><span class="result-stat-value">' +
        esc(value === undefined || value === null ? '—' : String(value)) +
        '</span><span class="result-stat-label">' + esc(label) + '</span></div>';
    }

    function credentialsHtml(credentials) {
      if (!credentials || !credentials.length) return '';
      return '<h4 class="mt-3">Temporary credentials (shown once)</h4>' +
        '<p class="tiny muted">Share these securely with the account owners. Download and save the credentials file now; the passwords cannot be viewed again.</p>' +
        '<div class="table-wrap mt-2"><table class="table">' +
        '<caption class="sr-only">Temporary credentials</caption>' +
        '<thead><tr><th scope="col">User</th><th scope="col">Role</th><th scope="col">School</th><th scope="col">Temporary password</th></tr></thead><tbody>' +
        credentials.map(function (c) {
          return '<tr>' +
            '<td><div class="cell-main">' + esc(c.username) + '</div><div class="cell-sub">' + esc(c.email) + '</div></td>' +
            '<td>' + esc(roleLabel(c.role)) + '</td>' +
            '<td>' + esc(c.school_code || '—') + '</td>' +
            '<td><code>' + esc(c.temporaryPassword) + '</code></td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>' +
        '<div class="row mt-2"><button type="button" class="btn outline sm" data-role="download-credentials">Download credentials (.csv)</button></div>';
    }

    function bindCredentialsButton(container, credentials, filenamePrefix) {
      if (!container || !credentials || !credentials.length) return;
      var btn = container.querySelector('[data-role="download-credentials"]');
      if (!btn) return;
      btn.addEventListener('click', function () {
        var rows = [['username', 'email', 'role', 'school_code', 'temporary_password']];
        credentials.forEach(function (c) {
          rows.push([c.username, c.email, c.role, c.school_code || '', c.temporaryPassword || '']);
        });
        triggerDownload(new Blob([csvRowsToText(rows)], { type: 'text/csv;charset=utf-8' }), filenamePrefix + '-' + fileStamp() + '.csv');
        toast('Credentials CSV downloaded.', 'success');
      });
    }

    function renderCsvImportResult(data) {
      var resultEl = $('#adminCsvImportResult');
      if (!resultEl) return;
      var created = Array.isArray(data.created) ? data.created : [];
      var skipped = Array.isArray(data.skipped) ? data.skipped : [];
      var warnings = Array.isArray(data.warnings) ? data.warnings : [];
      var summary = data.summary || {};
      var credentials = created.filter(function (c) { return Boolean(c.temporaryPassword); });
      var html = '<h4>Import summary</h4>' +
        '<p class="small">' + esc(data.message || '') + '</p>' +
        '<div class="result-grid">' +
          resultStat('Rows in file', summary.totalRows) +
          resultStat('Accounts created', summary.created) +
          resultStat('Rows skipped', summary.skipped) +
          resultStat('Temporary passwords', summary.temporaryPasswords || credentials.length) +
          resultStat('Parent links', summary.linkedParents || 0) +
        '</div>';
      html += credentialsHtml(credentials);
      if (skipped.length) {
        html += '<h4 class="mt-3">Skipped rows</h4>' +
          '<div class="table-wrap mt-2"><table class="table">' +
          '<caption class="sr-only">Skipped CSV rows</caption>' +
          '<thead><tr><th scope="col">Row</th><th scope="col">Email / name</th><th scope="col">Reason</th></tr></thead><tbody>' +
          skipped.map(function (s) {
            return '<tr><td class="num">' + esc(s.row) + '</td>' +
              '<td><div class="cell-main">' + esc(s.email || '—') + '</div><div class="cell-sub">' + esc(s.username || '') + '</div></td>' +
              '<td>' + esc(s.message || 'Skipped') + '</td></tr>';
          }).join('') +
          '</tbody></table></div>';
      }
      if (warnings.length) {
        html += '<h4 class="mt-3">Warnings</h4><ul class="import-warnings">' +
          warnings.map(function (w) {
            return '<li>Row ' + esc(w.row) + ' (' + esc(w.email || '') + '): ' + esc(w.message || 'Warning') + '</li>';
          }).join('') + '</ul>';
      }
      resultEl.innerHTML = html;
      resultEl.hidden = false;
      bindCredentialsButton(resultEl, credentials, 'schoolarhub-imported-credentials');
    }

    function renderSchoolImportResult(data) {
      var resultEl = $('#adminSchoolImportResult');
      if (!resultEl) return;
      var school = data.school || {};
      var summary = data.summary || {};
      var credentials = Array.isArray(data.credentials) ? data.credentials : [];
      var html = '<h4>New school created</h4>' +
        '<p class="small">' + esc(data.message || '') + '</p>' +
        '<div class="result-grid">' +
          resultStat('School code', school.code || '—') +
          resultStat('Users', summary.users || 0) +
          resultStat('Linked parents', summary.linkedParents || 0) +
          resultStat('Subjects', summary.subjects || 0) +
          resultStat('Quizzes', summary.quizzes || 0) +
          resultStat('Questions', summary.questions || 0) +
          resultStat('Attempts', summary.attempts || 0) +
          resultStat('Transactions', summary.transactions || 0) +
          resultStat('Withdrawal requests', summary.withdrawal_requests || 0) +
        '</div>' +
        credentialsHtml(credentials);
      resultEl.innerHTML = html;
      resultEl.hidden = false;
      bindCredentialsButton(resultEl, credentials, 'schoolarhub-school-' + safeSegment(school.code) + '-credentials');
    }

    function formatFileSize(bytes) {
      var n = Number(bytes || 0);
      if (n < 1024) return n + ' bytes';
      if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
      return (Math.round((n / (1024 * 1024)) * 10) / 10) + ' MB';
    }

    var selectAllUsers = $('#adminSelectAllUsers');
    if (selectAllUsers) {
      selectAllUsers.addEventListener('change', function () {
        var rows = adminFilteredUsers();
        rows.forEach(function (u) {
          var id = String(u.id);
          if (selectAllUsers.checked) state.selectedUserIds[id] = true;
          else delete state.selectedUserIds[id];
        });
        renderUsers();
      });
    }

    var exportSelectedBtn = $('#adminExportSelectedBtn');
    if (exportSelectedBtn) {
      exportSelectedBtn.addEventListener('click', function () {
        var ids = selectedUserIdList();
        if (!ids.length) {
          toast('Select at least one user to export.', 'error');
          return;
        }
        setBusy(exportSelectedBtn, true, 'Exporting…');
        downloadApi('/api/admin/data/users/export?ids=' + encodeURIComponent(ids.join(',')), 'schoolarhub-selected-users.csv')
          .then(function (filename) {
            setBusy(exportSelectedBtn, false, null, 'Export selected (.csv)');
            toast('Exported ' + ids.length + ' user(s) to ' + filename + '.', 'success');
          })
          .catch(function (err) {
            setBusy(exportSelectedBtn, false, null, 'Export selected (.csv)');
            toast(errorMessage(err), 'error');
          });
      });
    }

    var csvTemplateBtn = $('#adminCsvTemplateBtn');
    if (csvTemplateBtn) {
      csvTemplateBtn.addEventListener('click', function () {
        var code = (state.schools[0] && state.schools[0].code) || 'SCH-001';
        var rows = [
          ['username', 'email', 'role', 'school_code', 'phone_number', 'class_name', 'parent_email', 'password', 'approved'],
          ['Aisha Nakato', 'aisha.nakato@example.com', 'STUDENT', code, '0700123456', 'Senior 2', 'grace.auma@example.com', '', 'true'],
          ['James Okello', 'james.okello@example.com', 'TEACHER', code, '0770123456', '', '', '', 'true'],
          ['Grace Auma', 'grace.auma@example.com', 'PARENT', code, '0750123456', '', '', '', 'true']
        ];
        triggerDownload(new Blob([csvRowsToText(rows)], { type: 'text/csv;charset=utf-8' }), 'schoolarhub-users-template.csv');
        toast('CSV template downloaded. Replace the sample rows with your own data.', 'success');
      });
    }

    var csvForm = $('#adminCsvImportForm');
    if (csvForm) {
      var csvFileInput = $('#adminCsvFile');
      if (csvFileInput) {
        csvFileInput.addEventListener('change', function () {
          var file = csvFileInput.files && csvFileInput.files[0];
          setText('#adminCsvFileName', file ? file.name + ' (' + formatFileSize(file.size) + ')' : 'No file selected.');
        });
      }
      csvForm.addEventListener('submit', function (event) {
        event.preventDefault();
        setAlert('#adminCsvImportAlert', '');
        var resultEl = $('#adminCsvImportResult');
        if (resultEl) { resultEl.hidden = true; resultEl.innerHTML = ''; }
        var file = csvFileInput && csvFileInput.files && csvFileInput.files[0];
        if (!file) {
          setAlert('#adminCsvImportAlert', 'Choose a CSV file first.', 'error');
          if (csvFileInput) csvFileInput.focus();
          return;
        }
        if (!/\.csv$/i.test(file.name || '')) {
          setAlert('#adminCsvImportAlert', 'Choose a .csv file.', 'error');
          return;
        }
        if (file.size > 350 * 1024) {
          setAlert('#adminCsvImportAlert', 'CSV file is too large. Keep it under 350 KB.', 'error');
          return;
        }
        var btn = $('#adminCsvImportBtn');
        setBusy(btn, true, 'Importing…');
        readTextFile(file).then(function (text) {
          return api('/api/admin/data/users/import', { method: 'POST', body: { csv: text } });
        }).then(function (data) {
          setBusy(btn, false, null, 'Import users');
          renderCsvImportResult(data);
          var skippedCount = (data.skipped || []).length;
          setAlert('#adminCsvImportAlert', data.message || 'CSV import processed.', skippedCount ? 'warning' : 'success');
          toast(data.message || 'CSV import processed.', skippedCount ? 'info' : 'success');
          csvForm.reset();
          setText('#adminCsvFileName', 'No file selected.');
          refreshAll();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Import users');
          setAlert('#adminCsvImportAlert', errorMessage(err), 'error');
        });
      });
    }

    var exportSchoolBtn = $('#adminExportSchoolBtn');
    if (exportSchoolBtn) {
      exportSchoolBtn.addEventListener('click', function () {
        var sel = $('#adminExportSchoolSelect');
        var code = sel ? String(sel.value || '') : '';
        if (!code) {
          toast('Choose a school to export.', 'error');
          if (sel) sel.focus();
          return;
        }
        setBusy(exportSchoolBtn, true, 'Exporting…');
        downloadApi('/api/admin/data/schools/' + encodeURIComponent(code) + '/export', 'schoolarhub-' + code + '-backup.json')
          .then(function (filename) {
            setBusy(exportSchoolBtn, false, null, 'Export school data');
            toast('School backup downloaded: ' + filename, 'success');
          })
          .catch(function (err) {
            setBusy(exportSchoolBtn, false, null, 'Export school data');
            toast(errorMessage(err), 'error');
          });
      });
    }

    var schoolImportForm = $('#adminSchoolImportForm');
    if (schoolImportForm) {
      var schoolFileInput = $('#adminSchoolImportFile');
      if (schoolFileInput) {
        schoolFileInput.addEventListener('change', function () {
          var file = schoolFileInput.files && schoolFileInput.files[0];
          setText('#adminSchoolImportFileName', file ? file.name + ' (' + formatFileSize(file.size) + ')' : 'No file selected.');
        });
      }
      schoolImportForm.addEventListener('submit', function (event) {
        event.preventDefault();
        setAlert('#adminSchoolImportAlert', '');
        var resultEl = $('#adminSchoolImportResult');
        if (resultEl) { resultEl.hidden = true; resultEl.innerHTML = ''; }
        var file = schoolFileInput && schoolFileInput.files && schoolFileInput.files[0];
        if (!file) {
          setAlert('#adminSchoolImportAlert', 'Choose a school backup (.json) file first.', 'error');
          if (schoolFileInput) schoolFileInput.focus();
          return;
        }
        if (!/\.json$/i.test(file.name || '')) {
          setAlert('#adminSchoolImportAlert', 'Choose a .json school backup file.', 'error');
          return;
        }
        if (file.size > 3.5 * 1024 * 1024) {
          setAlert('#adminSchoolImportAlert', 'Backup file is too large. Keep it under 3.5 MB.', 'error');
          return;
        }
        var btn = $('#adminSchoolImportBtn');
        setBusy(btn, true, 'Importing…');
        readTextFile(file).then(function (text) {
          var parsed;
          try { parsed = JSON.parse(text); }
          catch (e) { throw new Error('That file is not valid JSON. Choose a Schoolar Hub school backup file.'); }
          return api('/api/admin/data/schools/import', { method: 'POST', body: { data: parsed } });
        }).then(function (data) {
          setBusy(btn, false, null, 'Import as new school');
          renderSchoolImportResult(data);
          setAlert('#adminSchoolImportAlert', data.message || 'School backup imported.', 'success');
          toast(data.message || 'School backup imported.', 'success');
          schoolImportForm.reset();
          setText('#adminSchoolImportFileName', 'No file selected.');
          refreshAll();
        }).catch(function (err) {
          setBusy(btn, false, null, 'Import as new school');
          setAlert('#adminSchoolImportAlert', errorMessage(err), 'error');
        });
      });
    }

    refreshAll();
    /* Returning from NardoPay checkout without a tracked pending deposit:
     * query the stored payment by ?reference= so the return is acknowledged
     * without ever crediting from the browser return alone. */
    handlePaymentReturn();
  }

  /* ------------------------------------------------------------------ */
  /* Finance super admin portal (school-scoped)                           */
  /* ------------------------------------------------------------------ */

  function initFinance() {
    var user = portalSetup(['FINANCE_ADMIN']);
    if (!user) return;

    var state = {
      user: user, school: null, users: [], wallets: {}, withdrawals: [], deposits: [],
      studentSearch: '', withdrawStatusFilter: '', withdrawSearch: '',
      manualGrant: { studentId: null, expiresAt: null },
      chatContacts: [], chatTargetId: null, chatMessages: [], chatLoading: false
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
      var list = students();
      var items = list.map(function (s) {
        return { value: s.id, label: s.username + (s.class_name ? ' (' + s.class_name + ')' : '') + (s.phone_number ? ' · ' + s.phone_number : ' · no phone') };
      });
      var sel = $('#financeDepositStudent');
      if (sel) {
        var current = sel.value;
        sel.innerHTML = options(items, current, true, list.length ? 'Choose a student...' : 'No students in your school yet');
      }
      var manualSel = $('#manualStudent');
      if (manualSel) {
        var currentManual = manualSel.value || state.manualGrant.studentId || '';
        manualSel.innerHTML = options(items, currentManual, true, list.length ? 'Choose a student...' : 'No students in your school yet');
        if (currentManual) manualSel.value = currentManual;
      }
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
          '<td><div class="row">' + avatarHtml(s, 'green', 'sm') +
            '<div><div class="cell-main">' + esc(s.username) + '</div><div class="cell-sub">' + esc(s.email || '') + '</div></div></div></td>' +
          '<td>' + esc(s.class_name || '-') + '</td>' +
          '<td class="num strong">' + esc(money(w.play_balance)) + '</td>' +
          '<td class="num">' + esc(money(w.savings_balance)) + '</td>' +
          '<td><div class="btn-row">' +
            '<button type="button" class="btn outline sm js-finance-topup" data-user-id="' + esc(s.id) + '">Top up</button>' +
            '<button type="button" class="btn outline sm js-finance-manual" data-user-id="' + esc(s.id) + '">Manual deposit</button>' +
            '<button type="button" class="btn outline sm js-finance-quiz-csv" data-user-id="' + esc(s.id) + '">Quiz CSV</button>' +
            '<button type="button" class="btn outline sm js-finance-stmt-csv" data-user-id="' + esc(s.id) + '">Statement CSV</button>' +
          '</div></td>' +
        '</tr>';
      }).join('');
      $$('.js-finance-manual', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          var sel = $('#manualStudent');
          if (sel) { sel.value = btn.getAttribute('data-user-id'); sel.dispatchEvent(new Event('change')); }
          var box = $('#manualDepositBox');
          if (box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      });
      $$('.js-finance-quiz-csv', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          downloadApi('/api/reports/student/' + encodeURIComponent(btn.getAttribute('data-user-id')) + '/quiz-report.csv', 'quiz-report.csv')
            .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
            .catch(function (err) { toast(errorMessage(err), 'error'); });
        });
      });
      $$('.js-finance-stmt-csv', body).forEach(function (btn) {
        btn.addEventListener('click', function () {
          downloadApi('/api/reports/student/' + encodeURIComponent(btn.getAttribute('data-user-id')) + '/financial-statement.csv', 'financial-statement.csv')
            .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
            .catch(function (err) { toast(errorMessage(err), 'error'); });
        });
      });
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

    function renderFinanceDeposits() {
      var list = state.deposits || [];
      renderDepositTable($('#financeDepositsBody'), list, { showAccount: true });
      var box = $('#financeDepositGuidance');
      if (!box) return;
      var active = list.find(function (d) { return !(d.credited === true && String(d.status || '').toUpperCase() === 'SUCCESSFUL'); });
      renderDepositGuidanceBox(box, active || list[0] || null);
    }

    function refreshFinance() {
      var schoolCall = schoolCode
        ? api('/api/schools/' + encodeURIComponent(schoolCode))
        : Promise.resolve(null);
      return Promise.all([
        schoolCall,
        api('/api/users'),
        api('/api/payments/withdraw-requests'),
        api('/api/payments/deposits').catch(function () { return { deposits: [] }; })
      ]).then(function (results) {
        state.school = results[0] || null;
        if (state.school && state.school.name) {
          setText('#financeSchoolName', state.school.name);
          setText('#financeHeroMeta', state.school.name + ' - Finance management');
          setText('#financeStudentsMeta', 'Enrolled in ' + state.school.name);
        }
        state.users = Array.isArray(results[1]) ? results[1] : [];
        state.withdrawals = Array.isArray(results[2]) ? results[2] : [];
        var depositData = results[3] || {};
        state.deposits = Array.isArray(depositData) ? depositData : (Array.isArray(depositData.deposits) ? depositData.deposits : []);
        return loadWallets(students());
      }).then(function () {
        populateStudentSelect();
        renderStats();
        renderStudents();
        renderWithdrawals();
        renderFinanceDeposits();
      }).catch(function (err) {
        toast(errorMessage(err), 'error');
      });
    }

    var financeDepositsRefreshBtn = $('#financeDepositsRefreshBtn');
    if (financeDepositsRefreshBtn) financeDepositsRefreshBtn.addEventListener('click', function () { refreshFinance(); });

    var depositForm = $('#financeDepositForm');
    if (depositForm) {
      var financeDepositBtn = $('#financeDepositBtn');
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
        var checkoutTab = openNardoPayTab();
        setBusy(btn, true, 'Opening NardoPay...');
        api('/api/payments/nardo-deposit', { method: 'POST', body: { userId: userId, amount: amount, currency: 'UGX' } })
          .then(function (data) {
            setBusy(btn, false, null, 'Create NardoPay checkout');
            if (startNardoPayCheckout(data, userId, checkoutTab, function () {
              refreshFinance();
            })) return;
            closeNardoPayTab(checkoutTab);
            setAlert('#financeDepositAlert', (data && data.message) || 'NardoPay did not return a checkout link.', 'error');
          }).catch(function (err) {
            closeNardoPayTab(checkoutTab);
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

    /* ---------------------------------------------------------------- */
    /* Manual deposit with student SMS verification (24h grant)          */
    /* ---------------------------------------------------------------- */
    var manualSendBtn = $('#manualSendCodeBtn');
    var manualVerifyBtn = $('#manualVerifyBtn');
    var manualResendBtn = $('#manualResendBtn');
    var manualAddBtn = $('#manualAddFundsBtn');
    var manualStudentSel = $('#manualStudent');

    function selectedManualStudent() {
      var id = val('manualStudent');
      return students().find(function (s) { return String(s.id) === String(id); }) || null;
    }

    function paintManualGrant() {
      var statusEl = $('#manualGrantStatus');
      var student = selectedManualStudent();
      var grantActive = Boolean(student && state.manualGrant.studentId &&
        String(state.manualGrant.studentId) === String(student.id) &&
        state.manualGrant.expiresAt && new Date(state.manualGrant.expiresAt).getTime() > Date.now());
      if (manualAddBtn) manualAddBtn.disabled = !grantActive;
      if (statusEl) {
        if (grantActive) {
          statusEl.hidden = false;
          statusEl.className = 'alert success';
          statusEl.textContent = 'SMS verified for ' + student.username + '. You can add funds to this wallet until ' +
            shortDateTime(state.manualGrant.expiresAt) + ' (24-hour access).';
        } else {
          statusEl.hidden = true;
          statusEl.textContent = '';
        }
      }
    }

    function resetManualGrantForStudent(studentId) {
      state.manualGrant = { studentId: null, expiresAt: null };
      var step2 = $('#manualStep2');
      if (step2) step2.hidden = true;
      if (studentId) {
        api('/api/payments/manual-deposit/status?studentId=' + encodeURIComponent(studentId))
          .then(function (data) {
            if (String(val('manualStudent')) !== String(studentId)) return;
            if (data && data.active && data.expiresAt) {
              state.manualGrant = { studentId: studentId, expiresAt: data.expiresAt };
            }
            paintManualGrant();
          })
          .catch(function () { paintManualGrant(); });
      }
      paintManualGrant();
    }

    if (manualStudentSel) {
      manualStudentSel.addEventListener('change', function () {
        setAlert('#manualAlert', '');
        resetManualGrantForStudent(val('manualStudent'));
      });
    }

    function sendManualCode(event) {
      var student = selectedManualStudent();
      setAlert('#manualAlert', '');
      if (!student) {
        setAlert('#manualAlert', 'Choose the student whose wallet should receive the funds.', 'error');
        if (manualStudentSel) manualStudentSel.focus();
        return;
      }
      var btn = (event && event.currentTarget) || manualSendBtn;
      var idleLabel = btn === manualResendBtn ? 'Resend code' : 'Send SMS code to my phone';
      setBusy(btn, true, 'Sending SMS to your phone...');
      api('/api/payments/manual-deposit/send-code', { method: 'POST', body: { studentId: student.id } })
        .then(function (data) {
          setBusy(btn, false, null, idleLabel);
          var step2 = $('#manualStep2');
          if (step2) step2.hidden = false;
          var codeInput = $('#manualCode');
          if (data && data.code && codeInput) {
            codeInput.value = data.code;
            setAlert('#manualAlert', 'Development mode: the code sent to your registered phone for ' + student.username + ' is ' + data.code + '. It has been filled in below.', 'success');
          } else {
            setAlert('#manualAlert', (data && data.message) || 'Verification code sent by SMS to your registered phone.', 'success');
          }
          if (codeInput) codeInput.focus();
        })
        .catch(function (err) {
          setBusy(btn, false, null, idleLabel);
          setAlert('#manualAlert', errorMessage(err), 'error');
        });
    }

    if (manualSendBtn) manualSendBtn.addEventListener('click', sendManualCode);
    if (manualResendBtn) manualResendBtn.addEventListener('click', sendManualCode);

    if (manualVerifyBtn) {
      manualVerifyBtn.addEventListener('click', function () {
        var student = selectedManualStudent();
        var code = val('manualCode');
        setAlert('#manualAlert', '');
        if (!student) { setAlert('#manualAlert', 'Choose a student first.', 'error'); return; }
        if (!/^\d{6}$/.test(code)) { setAlert('#manualAlert', 'Enter the 6-digit code sent to your phone.', 'error'); $('#manualCode').focus(); return; }
        setBusy(manualVerifyBtn, true, 'Verifying...');
        api('/api/payments/manual-deposit/verify', { method: 'POST', body: { studentId: student.id, code: code } })
          .then(function (data) {
            setBusy(manualVerifyBtn, false, null, 'Verify code (24h access)');
            state.manualGrant = { studentId: student.id, expiresAt: (data && data.expiresAt) || null };
            var step2 = $('#manualStep2');
            if (step2) step2.hidden = true;
            paintManualGrant();
            toast((data && data.message) || 'SMS verified for 24 hours.', 'success');
          })
          .catch(function (err) {
            setBusy(manualVerifyBtn, false, null, 'Verify code (24h access)');
            setAlert('#manualAlert', errorMessage(err), 'error');
          });
      });
    }

    if (manualAddBtn) {
      manualAddBtn.addEventListener('click', function () {
        var student = selectedManualStudent();
        var amount = Number(val('manualAmount'));
        var note = val('manualNote');
        setAlert('#manualAlert', '');
        if (!student) { setAlert('#manualAlert', 'Choose a student first.', 'error'); return; }
        if (!isFinite(amount) || amount <= 0) { setAlert('#manualAlert', 'Enter an amount greater than 0.', 'error'); $('#manualAmount').focus(); return; }
        if (amount > 10000000) { setAlert('#manualAlert', 'Manual deposit amount cannot exceed UGX 10,000,000.', 'error'); $('#manualAmount').focus(); return; }
        setBusy(manualAddBtn, true, 'Adding funds...');
        api('/api/payments/manual-deposit', { method: 'POST', body: { studentId: student.id, amount: amount, note: note || null } })
          .then(function (data) {
            setBusy(manualAddBtn, false, null, 'Add funds to wallet');
            toast((data && data.message) || 'Manual deposit added.', 'success');
            var amtEl = $('#manualAmount'); if (amtEl) amtEl.value = '';
            var noteEl = $('#manualNote'); if (noteEl) noteEl.value = '';
            setAlert('#manualAlert', '', 'info');
            refreshFinance();
          })
          .catch(function (err) {
            setBusy(manualAddBtn, false, null, 'Add funds to wallet');
            setAlert('#manualAlert', errorMessage(err), 'error');
          });
      });
    }

    /* ---------------------------------------------------------------- */
    /* Transaction search (ID / reference / phone number)                */
    /* ---------------------------------------------------------------- */
    function renderSearchResults(data) {
      var body = $('#financeSearchBody');
      if (!body) return;
      var rows = (data && Array.isArray(data.results)) ? data.results : [];
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="8"><div class="empty">No transactions matched that search.</div></td></tr>';
        return;
      }
      body.innerHTML = rows.map(function (r) {
        var user = r.user || {};
        var status = String(r.status || '').toUpperCase();
        var tone = status === 'COMPLETED' || status === 'POSTED' || status === 'SUCCESS' || status === 'SUCCESSFUL' ? 'green' : (status === 'FAILED' || status === 'REVERSED' ? 'gold' : 'blue');
        var receiptCell = (r.kind === 'NARDO_DEPOSIT' && r.credited === true && r.receipt_path)
          ? '<button type="button" class="btn outline sm js-download-receipt" data-reference="' + esc(r.reference) + '">Download receipt (PDF)</button>'
          : '<div class="cell-sub" style="white-space:normal;max-width:240px;">' + esc((r.guidance && (r.guidance.nextStep || r.guidance.message)) || '—') + '</div>';
        return '<tr>' +
          '<td><div class="small">' + esc(shortDateTime(r.created_at)) + '</div></td>' +
          '<td><span class="badge blue">' + esc(r.record_type || r.kind || 'Transaction') + '</span></td>' +
          '<td><div class="cell-main">' + esc(r.reference || ('#' + r.id)) + '</div><div class="cell-sub">' + esc(r.description || '') + '</div></td>' +
          '<td><div class="row">' + (user.username ? avatarHtml(user, 'green', 'sm') : '') + '<div><div class="cell-main">' + esc(user.username || '—') + '</div><div class="cell-sub">' + esc(user.school_code || '') + '</div></div></div></td>' +
          '<td>' + esc(r.phone || '—') + '</td>' +
          '<td class="num"><div class="cell-main">' + esc(money(r.amount)) + '</div><div class="cell-sub">fee ' + esc(money(r.fee || 0)) + '</div></td>' +
          '<td><span class="badge ' + tone + '">' + esc(status || '—') + '</span></td>' +
          '<td>' + receiptCell + '</td>' +
        '</tr>';
      }).join('');
      bindReceiptButtons(body);
    }

    var searchForm = $('#financeSearchForm');
    if (searchForm) {
      searchForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var q = val('financeTxSearch');
        var btn = $('#financeTxSearchBtn');
        setAlert('#financeSearchAlert', '');
        if (!q) { setAlert('#financeSearchAlert', 'Enter a transaction ID, NP-... reference, NardoPay UUID or phone number.', 'error'); $('#financeTxSearch').focus(); return; }
        setBusy(btn, true, 'Searching...');
        api('/api/payments/search?q=' + encodeURIComponent(q))
          .then(function (data) {
            setBusy(btn, false, null, 'Search');
            renderSearchResults(data);
            if (data && Number(data.count || 0) > Number(data.returned || 0)) {
              setAlert('#financeSearchAlert', 'Showing the latest ' + data.returned + ' of ' + data.count + ' matches. Refine your search to narrow the results.', 'info');
            }
          })
          .catch(function (err) {
            setBusy(btn, false, null, 'Search');
            setAlert('#financeSearchAlert', errorMessage(err), 'error');
            var body = $('#financeSearchBody');
            if (body) body.innerHTML = '<tr><td colspan="7"><div class="empty">' + esc(errorMessage(err)) + '</div></td></tr>';
          });
      });
    }

    /* ---------------------------------------------------------------- */
    /* Parent chat                                                       */
    /* ---------------------------------------------------------------- */
    function financeChatTarget() {
      return state.chatContacts.find(function (c) { return String(c.id) === String(state.chatTargetId); }) || null;
    }

    function updateFinanceChatState() {
      var target = financeChatTarget();
      var ready = Boolean(target) && !state.chatLoading;
      var input = $('#financeChatInput');
      if (input) input.disabled = !ready;
      var btn = $('#financeChatSendBtn');
      if (btn) btn.disabled = !ready;
    }

    function renderFinanceChat() {
      var thread = $('#financeChatThread');
      if (!thread) return;
      var target = financeChatTarget();
      if (!target) {
        thread.innerHTML = '<div class="chat-empty">Select a parent to see messages.</div>';
        updateFinanceChatState();
        return;
      }
      if (!state.chatMessages.length) {
        thread.innerHTML = '<div class="chat-empty">No messages yet.<br>Start a conversation with ' + esc(target.username || 'the parent') + ' about deposits, payments or statements.</div>';
        updateFinanceChatState();
        return;
      }
      thread.innerHTML = state.chatMessages.map(function (m) {
        var mine = m.isSender === true;
        return '<div class="bubble' + (mine ? ' me' : '') + '">' + esc(m.message) +
          '<span class="bubble-meta">' + (mine ? 'You' : esc(String(target.username || 'Parent').split(' ')[0])) + ' · ' + esc(shortDateTime(m.timestamp)) + '</span></div>';
      }).join('');
      thread.scrollTop = thread.scrollHeight;
      updateFinanceChatState();
    }

    function loadFinanceChat(contactId) {
      if (!contactId) { state.chatMessages = []; renderFinanceChat(); return Promise.resolve(); }
      state.chatLoading = true;
      updateFinanceChatState();
      return api('/api/chat/messages/' + encodeURIComponent(contactId)).then(function (messages) {
        if (String(state.chatTargetId) !== String(contactId)) return;
        state.chatMessages = Array.isArray(messages) ? messages : [];
        state.chatLoading = false;
        renderFinanceChat();
      }).catch(function (err) {
        state.chatLoading = false;
        updateFinanceChatState();
        toast(errorMessage(err), 'error');
      });
    }

    function loadFinanceContacts() {
      return api('/api/chat/contacts').then(function (contacts) {
        state.chatContacts = Array.isArray(contacts) ? contacts : [];
        var sel = $('#financeChatTarget');
        if (!sel) return;
        var current = state.chatTargetId || sel.value || '';
        if (current && !state.chatContacts.some(function (c) { return String(c.id) === String(current); })) current = '';
        state.chatTargetId = current || null;
        sel.innerHTML = options(state.chatContacts.map(function (c) {
          return { value: c.id, label: c.username + (c.phone_number ? ' · ' + c.phone_number : '') };
        }), current, true, state.chatContacts.length ? 'Choose a parent...' : 'No approved parents at your school yet');
        if (current) sel.value = current;
      }).catch(function () { /* chat contacts are optional for finance tools */ });
    }

    var financeChatTargetSel = $('#financeChatTarget');
    if (financeChatTargetSel) {
      financeChatTargetSel.addEventListener('change', function () {
        state.chatTargetId = financeChatTargetSel.value || null;
        state.chatMessages = [];
        renderFinanceChat();
        loadFinanceChat(state.chatTargetId);
      });
    }

    var financeChatForm = $('#financeChatForm');
    if (financeChatForm) {
      financeChatForm.addEventListener('submit', function (event) {
        event.preventDefault();
        var target = financeChatTarget();
        if (!target) { toast('Select a parent first.', 'error'); return; }
        var input = $('#financeChatInput');
        var message = String((input && input.value) || '').trim();
        if (!message) { toast('Type a message before sending.', 'error'); return; }
        var btn = $('#financeChatSendBtn');
        setBusy(btn, true, 'Sending...');
        api('/api/chat/messages', { method: 'POST', body: { receiverId: target.id, message: message } })
          .then(function () {
            setBusy(btn, false, null, 'Send');
            if (input) input.value = '';
            return loadFinanceChat(target.id);
          })
          .catch(function (err) {
            setBusy(btn, false, null, 'Send');
            toast(errorMessage(err), 'error');
          });
      });
    }

    var financeChatRefreshBtn = $('#financeChatRefreshBtn');
    if (financeChatRefreshBtn) {
      financeChatRefreshBtn.addEventListener('click', function () {
        loadFinanceContacts().then(function () {
          if (state.chatTargetId) return loadFinanceChat(state.chatTargetId);
        }).then(function () { toast('Chat refreshed.', 'info'); });
      });
    }

    /* ---------------------------------------------------------------- */
    /* Report downloads                                                  */
    /* ---------------------------------------------------------------- */
    var finQuizCsv = $('#financeDownloadQuizCsvBtn');
    if (finQuizCsv) {
      finQuizCsv.addEventListener('click', function () {
        if (!schoolCode) { toast('Your account has no school code assigned.', 'error'); return; }
        downloadApi('/api/reports/school/' + encodeURIComponent(schoolCode) + '/quiz-report.csv', 'school-quiz-report.csv')
          .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
          .catch(function (err) { toast(errorMessage(err), 'error'); });
      });
    }
    var finStmtCsv = $('#financeDownloadStatementCsvBtn');
    if (finStmtCsv) {
      finStmtCsv.addEventListener('click', function () {
        if (!schoolCode) { toast('Your account has no school code assigned.', 'error'); return; }
        downloadApi('/api/reports/school/' + encodeURIComponent(schoolCode) + '/financial-statement.csv', 'school-financial-statement.csv')
          .then(function (f) { toast('Downloaded ' + f + '.', 'success'); })
          .catch(function (err) { toast(errorMessage(err), 'error'); });
      });
    }

    refreshFinance().then(function () {
      loadFinanceContacts();
      checkPendingDeposit(students().map(function (s) { return s.id; }), function () {
        refreshFinance();
      });
      /* Returning from NardoPay checkout without a tracked pending deposit:
       * query the stored payment by ?reference= so the return is acknowledged
       * without ever crediting from the browser return alone. */
      handlePaymentReturn();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Page bootstrap                                                       */
  /* ------------------------------------------------------------------ */

  function boot() {
    bindModalChrome();
    initResponsiveTables();
    var page = (document.body && document.body.getAttribute('data-page')) || '';
    if (page === 'landing') {
      applyTheme(currentTheme());
      bindThemeButtons();
      setText('#landingYear', String(new Date().getFullYear()));
    }
    else if (page === 'login') initLogin();
    else if (page === 'careers') initCareersPage();
    else if (page === 'partnership') initPartnershipPage();
    else if (page === 'schools') initSchoolsPage();
    else if (page === 'payments') initPaymentsPage();
    else if (page === 'support') initSupportPage();
    else if (page === 'legal') initLegalPages();
    else if (page === 'student') initStudent();
    else if (page === 'parent') initParent();
    else if (page === 'teacher') initTeacher();
    else if (page === 'school-admin') initSchoolAdmin();
    else if (page === 'finance') initFinance();
    else if (page === 'admin') initAdmin();
    enhancePortalSearchableSelects();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
