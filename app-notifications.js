/* Rollbook notifications & notice targeting/expiry helper (zero dependencies).
 * Exposes window.RBNotif in browsers and module.exports in CommonJS/Node.
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.RBNotif = api;
  } else if (typeof self !== 'undefined') {
    self.RBNotif = api;
  }
})(function () {
  'use strict';

  var MAX_NOTICE_DAYS = 90;
  var NOTIF_CAP = 120;
  var PORTAL_NOTIF_CAP = 50;
  var NOTIF_TTL_DAYS = 30;
  var READ_ID_CAP = 300;
  var DEDUPE_WINDOW_MS = 60 * 1000;
  var MS_PER_DAY = 24 * 60 * 60 * 1000;
  var READ_KEY_PREFIX = 'rb_notif_read_';

  var EXPIRY_PRESETS = [
    { days: 1, label: '1 day' },
    { days: 3, label: '3 days' },
    { days: 7, label: '1 week (7 days)' },
    { days: 14, label: '2 weeks (14 days)' },
    { days: 30, label: '1 month (30 days)' },
    { days: 60, label: '2 months (60 days)' },
    { days: 90, label: '3 months (90 days)' }
  ];

  var VALID_TYPES = { fee: true, attendance: true, result: true, notice: true, copy: true };
  var VALID_AUDIENCES = { student: true, teacher: true, both: true };
  var VALID_SCOPES = { all: true, single: true, classes: true };
  var SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var TYPE_META = {
    fee: { icon: '💳', label: 'Fee', bg: '#EEECFF', fg: '#4238C4' },
    attendance: { icon: '📋', label: 'Attendance', bg: '#FFF1D6', fg: '#B87206' },
    result: { icon: '📝', label: 'Result', bg: '#DCF7E9', fg: '#158C55' },
    notice: { icon: '📢', label: 'Notice', bg: '#FFE8EE', fg: '#C93A52' },
    copy: { icon: '📄', label: 'Exam Copy', bg: '#E3F6FF', fg: '#0A6E9A' }
  };

  function defaultEsc(s) {
    if (s === undefined || s === null) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pickEsc(esc) {
    return typeof esc === 'function' ? esc : defaultEsc;
  }

  function uniqueStrings(arr) {
    if (!Array.isArray(arr)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i];
      if (v === undefined || v === null) continue;
      var s = String(v).trim();
      if (!s || seen[s]) continue;
      seen[s] = true;
      out.push(s);
    }
    return out;
  }

  // ---------- DATE / EXPIRY HELPERS (UTC-safe, DST-proof) ----------

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatUtcDate(dt) {
    return dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate());
  }

  function parseDateStr(dateStr) {
    if (typeof dateStr !== 'string') return null;
    var trimmed = dateStr.trim();
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!m) return null;
    var y = Number(m[1]);
    var mo = Number(m[2]);
    var d = Number(m[3]);
    if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null;
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    var dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
      return null;
    }
    return dt;
  }

  function fallbackTodayStr() {
    return formatUtcDate(new Date());
  }

  function addDaysStr(dateStr, days) {
    var dt = parseDateStr(dateStr);
    if (!dt) return '';
    var d = Number(days);
    if (!Number.isFinite(d)) d = 0;
    dt.setUTCDate(dt.getUTCDate() + Math.round(d));
    return formatUtcDate(dt);
  }

  function clampNoticeExpiry(baseDate, chosenDate, days) {
    var base = parseDateStr(baseDate) ? baseDate.trim() : fallbackTodayStr();
    var maxDate = addDaysStr(base, MAX_NOTICE_DAYS);
    var target = '';

    if (typeof chosenDate === 'string' && chosenDate.trim()) {
      if (parseDateStr(chosenDate)) {
        target = chosenDate.trim();
      }
    }

    if (!target) {
      var rawDays = Number(days);
      var span = (Number.isFinite(rawDays) && rawDays !== 0) ? rawDays : MAX_NOTICE_DAYS;
      target = addDaysStr(base, span);
    }

    if (!target) return maxDate;
    if (target < base) return base;
    if (target > maxDate) return maxDate;
    return target;
  }

  function isNoticeExpired(notice, todayStr) {
    if (!notice || typeof notice !== 'object') return false;
    var exp = notice.expiresAt;
    if (typeof exp !== 'string' || !parseDateStr(exp)) return false;
    var today = parseDateStr(todayStr) ? todayStr.trim() : fallbackTodayStr();
    return exp.trim() < today;
  }

  function pruneExpiredNotices(notices, todayStr) {
    var kept = [];
    var removed = [];
    if (!Array.isArray(notices)) return { kept: kept, removed: removed };
    for (var i = 0; i < notices.length; i++) {
      var n = notices[i];
      if (isNoticeExpired(n, todayStr)) {
        removed.push(n);
      } else {
        kept.push(n);
      }
    }
    return { kept: kept, removed: removed };
  }

  // ---------- NOTICE AUDIENCE VISIBILITY HELPERS ----------

  function noticeVisibleToStudent(notice, student) {
    if (!notice || typeof notice !== 'object') return false;
    if (!notice.scope || notice.scope === 'all') return true;
    if (!student || typeof student !== 'object') return false;
    if (student.class === undefined || student.class === null) return false;
    var cls = String(student.class).trim();
    if (!cls) return false;
    var targets = Array.isArray(notice.targetClasses)
      ? notice.targetClasses.map(function (c) { return String(c).trim(); })
      : [];
    return targets.indexOf(cls) !== -1;
  }

  function noticeVisibleToTeacher(notice) {
    return true;
  }

  function noticeAudienceLabel(notice) {
    if (!notice || !notice.scope || notice.scope === 'all') {
      var fallbackTargets = notice && Array.isArray(notice.targetClasses)
        ? uniqueStrings(notice.targetClasses)
        : [];
      if (!notice || notice.scope === 'all' || fallbackTargets.length === 0) {
        return 'Whole School';
      }
      return fallbackTargets.length === 1
        ? 'Class ' + fallbackTargets[0]
        : 'Classes ' + fallbackTargets.join(', ');
    }
    var targets = uniqueStrings(notice.targetClasses);
    if (targets.length === 0) return 'Whole School';
    return targets.length === 1
      ? 'Class ' + targets[0]
      : 'Classes ' + targets.join(', ');
  }

  // ---------- NOTIFICATION DATA & SCOPING HELPERS ----------

  function makeId() {
    return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function parseAtMs(n) {
    if (!n || typeof n !== 'object') return NaN;
    if (typeof n.at === 'number') return Number.isFinite(n.at) ? n.at : NaN;
    if (typeof n.at !== 'string') return NaN;
    var t = Date.parse(n.at);
    return Number.isFinite(t) ? t : NaN;
  }

  function sortNewestFirst(list) {
    return list.slice().sort(function (a, b) {
      var ta = parseAtMs(a);
      var tb = parseAtMs(b);
      if (!Number.isFinite(ta) && !Number.isFinite(tb)) return 0;
      if (!Number.isFinite(ta)) return 1;
      if (!Number.isFinite(tb)) return -1;
      return tb - ta;
    });
  }

  function pruneNotifications(list, nowMs) {
    if (!Array.isArray(list)) return [];
    var now = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
    var cutoff = now - NOTIF_TTL_DAYS * MS_PER_DAY;
    var valid = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || typeof n !== 'object') continue;
      var t = parseAtMs(n);
      if (!Number.isFinite(t) || t < cutoff) continue;
      valid.push(n);
    }
    return sortNewestFirst(valid).slice(0, NOTIF_CAP);
  }

  function makeNotification(input) {
    var o = (input && typeof input === 'object') ? input : {};
    var type = VALID_TYPES[o.type] ? o.type : 'notice';
    var audience = VALID_AUDIENCES[o.audience] ? o.audience : 'both';
    var atMs = (typeof o.at === 'string' && Number.isFinite(Date.parse(o.at)))
      ? Date.parse(o.at)
      : (typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : Date.now());

    var notif = {
      id: (o.id !== undefined && o.id !== null && String(o.id).trim()) ? String(o.id).trim() : makeId(),
      at: new Date(atMs).toISOString(),
      type: type,
      audience: audience,
      title: (o.title === undefined || o.title === null) ? '' : String(o.title),
      body: (o.body === undefined || o.body === null) ? '' : String(o.body)
    };

    if (o.studentId !== undefined && o.studentId !== null && String(o.studentId).trim() !== '') {
      notif.studentId = String(o.studentId).trim();
    }
    if (o.cls !== undefined && o.cls !== null && String(o.cls).trim() !== '') {
      notif.cls = String(o.cls).trim();
    }
    if (o.stream !== undefined && o.stream !== null && String(o.stream).trim() !== '') {
      notif.stream = String(o.stream).trim();
    }
    if (o.section !== undefined && o.section !== null && String(o.section) !== '') {
      notif.section = String(o.section).trim();
    }
    if (VALID_SCOPES[o.scope]) {
      notif.scope = o.scope;
    }
    if (Array.isArray(o.targetClasses)) {
      var tc = uniqueStrings(o.targetClasses);
      if (tc.length > 0) notif.targetClasses = tc;
    }
    if (o.refId !== undefined && o.refId !== null && String(o.refId).trim() !== '') {
      notif.refId = String(o.refId).trim();
    }
    if (o.by !== undefined && o.by !== null && String(o.by).trim() !== '') {
      notif.by = String(o.by).trim();
    }
    if (o.dedupeKey !== undefined && o.dedupeKey !== null && String(o.dedupeKey).trim() !== '') {
      notif.dedupeKey = String(o.dedupeKey).trim();
    }
    return notif;
  }

  function pushNotifications(state, items, opts) {
    if (!state || typeof state !== 'object') return 0;
    if (!Array.isArray(state.notifications)) state.notifications = [];
    var o = (opts && typeof opts === 'object') ? opts : {};
    var nowMs = (typeof o.nowMs === 'number' && Number.isFinite(o.nowMs)) ? o.nowMs : Date.now();
    var windowMs = (typeof o.dedupeWindowMs === 'number' && Number.isFinite(o.dedupeWindowMs))
      ? o.dedupeWindowMs
      : DEDUPE_WINDOW_MS;

    var incoming = Array.isArray(items) ? items : (items && typeof items === 'object' ? [items] : []);
    var working = state.notifications.slice();
    var added = 0;

    for (var i = 0; i < incoming.length; i++) {
      var raw = incoming[i];
      if (!raw || typeof raw !== 'object') continue;
      var item = (raw.id && Number.isFinite(parseAtMs(raw))) ? raw : makeNotification(raw);
      var itemMs = parseAtMs(item);
      if (!Number.isFinite(itemMs)) continue;

      var dk = (typeof item.dedupeKey === 'string' && item.dedupeKey.trim()) ? item.dedupeKey.trim() : '';
      if (!dk) {
        working.push(item);
        added++;
        continue;
      }

      var matchIdx = -1;
      for (var j = 0; j < working.length; j++) {
        var existing = working[j];
        if (!existing || existing.dedupeKey !== dk) continue;
        var existingMs = parseAtMs(existing);
        if (Number.isFinite(existingMs) && Math.abs(itemMs - existingMs) <= windowMs) {
          matchIdx = j;
          break;
        }
      }

      if (matchIdx === -1) {
        working.push(item);
        added++;
      } else {
        var prevMs = parseAtMs(working[matchIdx]);
        if (itemMs >= prevMs) {
          working[matchIdx] = item;
        }
      }
    }

    state.notifications = pruneNotifications(working, nowMs);
    return added;
  }

  function matchesAssignment(n, assignments) {
    if (!Array.isArray(assignments) || assignments.length === 0) return false;
    if (n.cls === undefined || n.cls === null || String(n.cls).trim() === '') return false;
    if (n.section === undefined || n.section === null) return false;
    var nCls = String(n.cls).trim();
    var nStream = (n.stream === undefined || n.stream === null) ? '' : String(n.stream).trim();
    var nSec = String(n.section).trim();

    for (var i = 0; i < assignments.length; i++) {
      var a = assignments[i];
      if (!a || typeof a !== 'object') continue;
      if (a.class === undefined || a.class === null || String(a.class).trim() === '') continue;
      if (a.section === undefined || a.section === null) continue;
      var aCls = String(a.class).trim();
      var aStream = (a.stream === undefined || a.stream === null) ? '' : String(a.stream).trim();
      var aSec = String(a.section).trim();
      if (aCls === nCls && (!aStream || !nStream || aStream === nStream) && aSec === nSec) {
        return true;
      }
    }
    return false;
  }

  function notificationsForStaff(state, user, opts) {
    if (!user || typeof user !== 'object') return [];
    var o = (opts && typeof opts === 'object') ? opts : {};
    var isCoaching = !!o.isCoaching;
    var list = Array.isArray(state)
      ? state
      : (state && Array.isArray(state.notifications) ? state.notifications : []);

    var out = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || typeof n !== 'object') continue;
      if (isCoaching && (n.type === 'result' || n.type === 'copy')) continue;

      if (user.role === 'admin') {
        out.push(n);
      } else if (user.role === 'teacher') {
        if (n.type === 'notice') {
          out.push(n);
        } else if (n.type === 'fee' || n.type === 'attendance' || n.type === 'result' || n.type === 'copy') {
          if (matchesAssignment(n, user.assignments)) {
            out.push(n);
          }
        }
      }
    }
    return sortNewestFirst(out);
  }

  function noticeNotifVisibleToStudent(n, studentObj, noticesById) {
    if (n.scope === 'all') return true;
    if (Array.isArray(n.targetClasses) && n.targetClasses.length > 0) {
      if (!studentObj || studentObj.class === undefined || studentObj.class === null) return false;
      var cls = String(studentObj.class).trim();
      if (!cls) return false;
      return n.targetClasses.map(function (c) { return String(c).trim(); }).indexOf(cls) !== -1;
    }
    if (n.scope) {
      return noticeVisibleToStudent(n, studentObj);
    }
    if (n.refId && noticesById[String(n.refId)]) {
      return noticeVisibleToStudent(noticesById[String(n.refId)], studentObj);
    }
    return true;
  }

  function notificationsForStudent(portalOrList, studentObj, opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    var isCoaching = !!o.isCoaching;
    var portalPreScoped = !!o.portalPreScoped;
    var list = [];
    var noticesById = Object.create(null);

    if (Array.isArray(portalOrList)) {
      list = portalOrList;
    } else if (portalOrList && typeof portalOrList === 'object') {
      if (Array.isArray(portalOrList.notifications)) list = portalOrList.notifications;
      if (Array.isArray(portalOrList.notices)) {
        for (var k = 0; k < portalOrList.notices.length; k++) {
          var nt = portalOrList.notices[k];
          if (nt && nt.id !== undefined && nt.id !== null) {
            noticesById[String(nt.id)] = nt;
          }
        }
      }
    }

    var hasStudentId = !!(studentObj && studentObj.id !== undefined && studentObj.id !== null && String(studentObj.id).trim() !== '');
    var sid = hasStudentId ? String(studentObj.id).trim() : '';
    var out = [];

    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || typeof n !== 'object') continue;
      if (n.audience === 'teacher') continue;
      if (isCoaching && (n.type === 'result' || n.type === 'copy')) continue;

      if (n.type === 'notice') {
        if (portalPreScoped) {
          out.push(n);
        } else if (noticeNotifVisibleToStudent(n, studentObj, noticesById)) {
          out.push(n);
        }
      } else if (n.type === 'fee' || n.type === 'attendance' || n.type === 'result' || n.type === 'copy') {
        var nHasSid = n.studentId !== undefined && n.studentId !== null && String(n.studentId).trim() !== '';
        if (hasStudentId && nHasSid && String(n.studentId).trim() === sid) {
          out.push(n);
        } else if (portalPreScoped) {
          if (!hasStudentId || !nHasSid || String(n.studentId).trim() === sid) {
            out.push(n);
          }
        }
      }
    }
    return sortNewestFirst(out).slice(0, PORTAL_NOTIF_CAP);
  }

  // ---------- LOCALSTORAGE READ TRACKING (0 Firestore writes) ----------

  function resolveStorage(storage) {
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (e) {}
    return null;
  }

  function storageKey(userKey) {
    return READ_KEY_PREFIX + String(userKey === undefined || userKey === null || userKey === '' ? 'anon' : userKey);
  }

  function getReadIds(userKey, storage) {
    var st = resolveStorage(storage);
    if (!st) return [];
    try {
      var raw = st.getItem(storageKey(userKey));
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return uniqueStrings(parsed);
    } catch (e) {
      return [];
    }
  }

  function getReadSet(userKey, storage) {
    var ids = getReadIds(userKey, storage);
    var set = new Set();
    for (var i = 0; i < ids.length; i++) set.add(ids[i]);
    return set;
  }

  function markAllRead(userKey, ids, storage) {
    var existing = getReadIds(userKey, storage);
    var incoming = uniqueStrings(Array.isArray(ids) ? ids : []);
    var incomingSet = new Set(incoming);
    var merged = [];
    for (var i = 0; i < existing.length; i++) {
      if (!incomingSet.has(existing[i])) merged.push(existing[i]);
    }
    for (var j = 0; j < incoming.length; j++) {
      merged.push(incoming[j]);
    }
    var capped = merged.length > READ_ID_CAP ? merged.slice(merged.length - READ_ID_CAP) : merged;

    var st = resolveStorage(storage);
    if (st) {
      try {
        st.setItem(storageKey(userKey), JSON.stringify(capped));
      } catch (e) {}
    }
    return new Set(capped);
  }

  function unreadCount(list, userKey, storage) {
    if (!Array.isArray(list) || list.length === 0) return 0;
    var read = getReadSet(userKey, storage);
    var count = 0;
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || n.id === undefined || n.id === null) continue;
      if (!read.has(String(n.id))) count++;
    }
    return count;
  }

  // ---------- TIME FORMATTING & BROWSER ALERTS ----------

  function formatTimeAgo(iso, nowMs) {
    var now = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
    var t = typeof iso === 'number' ? iso : Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    var diffSec = Math.floor((now - t) / 1000);
    if (diffSec < 60) return 'Just now';
    var diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + 'm ago';
    var diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return diffHr + 'h ago';
    var diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return diffDay + 'd ago';
    var dt = new Date(t);
    var nowYear = new Date(now).getUTCFullYear();
    var label = dt.getUTCDate() + ' ' + SHORT_MONTHS[dt.getUTCMonth()];
    if (dt.getUTCFullYear() !== nowYear) label += ' ' + dt.getUTCFullYear();
    return label;
  }

  function maybeFireBrowserNotif(notif, enabled) {
    if (!enabled || !notif || typeof notif !== 'object') return false;
    if (typeof Notification === 'undefined' || !Notification || Notification.permission !== 'granted') {
      return false;
    }
    try {
      var title = (notif.title === undefined || notif.title === null) ? 'Notification' : String(notif.title);
      var opts = {
        body: (notif.body === undefined || notif.body === null) ? '' : String(notif.body)
      };
      if (notif.dedupeKey || notif.id) opts.tag = String(notif.dedupeKey || notif.id);
      new Notification(title, opts);
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---------- UI HTML BUILDERS ----------

  function bellButtonHtml(count, opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    var escFn = pickEsc(o.esc);
    var c = Math.max(0, Math.floor(Number(count) || 0));
    var label = o.label ? String(o.label) : 'Notifications';
    var aria = label + (c > 0 ? ' (' + c + ' unread)' : '');
    var badgeText = c > 9 ? '9+' : String(c);
    var badgeHtml = c > 0
      ? '<span class="notif-badge" style="position:absolute;top:-5px;right:-5px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--coral,#FF5D73);color:#fff;font-size:10px;font-weight:800;line-height:18px;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,0.2)">' + escFn(badgeText) + '</span>'
      : '';
    var svg = '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>'
      + '<path d="M13.73 21a2 2 0 0 1-3.46 0"></path>'
      + '</svg>';

    return '<button type="button" class="notif-bell-btn" data-open-notif="1" aria-label="' + escFn(aria) + '" title="' + escFn(label) + '" '
      + 'style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:12px;border:1px solid rgba(255,255,255,0.28);background:rgba(255,255,255,0.16);color:#fff;cursor:pointer;padding:0;flex-shrink:0">'
      + svg + badgeHtml + '</button>';
  }

  function renderNotificationsModal(opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    var escFn = pickEsc(o.esc);
    var isCoaching = !!o.isCoaching;
    var isAdmin = !!o.isAdmin;
    var readSet = getReadSet(o.userKey, o.storage);
    var rawList = Array.isArray(o.list) ? o.list : [];
    var nowMs = (typeof o.nowMs === 'number' && Number.isFinite(o.nowMs)) ? o.nowMs : Date.now();

    var scoped = [];
    for (var i = 0; i < rawList.length; i++) {
      var n = rawList[i];
      if (!n || typeof n !== 'object') continue;
      if (isCoaching && n.type === 'result') continue;
      scoped.push(n);
    }
    scoped = sortNewestFirst(scoped);

    var tabs = [
      { key: 'all', label: 'All' },
      { key: 'fee', label: 'Fees' },
      { key: 'attendance', label: 'Attendance' }
    ];
    if (!isCoaching) { tabs.push({ key: 'result', label: 'Results' }); tabs.push({ key: 'copy', label: 'Copies' }); }
    tabs.push({ key: 'notice', label: 'Notices' });

    var activeFilter = (typeof o.filter === 'string' && o.filter) ? o.filter : 'all';
    var validTab = false;
    for (var t = 0; t < tabs.length; t++) {
      if (tabs[t].key === activeFilter) { validTab = true; break; }
    }
    if (!validTab) activeFilter = 'all';

    var filtered = activeFilter === 'all'
      ? scoped
      : scoped.filter(function (n) { return n.type === activeFilter; });

    var unread = 0;
    for (var u = 0; u < scoped.length; u++) {
      if (scoped[u].id !== undefined && scoped[u].id !== null && !readSet.has(String(scoped[u].id))) {
        unread++;
      }
    }

    var showEnableBtn = false;
    if (o.browserPerm === 'default') {
      showEnableBtn = true;
    } else if (o.browserPerm === undefined && typeof Notification !== 'undefined' && Notification && Notification.permission === 'default') {
      showEnableBtn = true;
    }

    var pillsHtml = tabs.map(function (tab) {
      var on = tab.key === activeFilter;
      return '<button type="button" class="notif-filter-btn' + (on ? ' on' : '') + '" data-notif-filter="' + escFn(tab.key) + '" '
        + 'style="padding:6px 12px;border-radius:999px;border:1px solid ' + (on ? 'var(--primary,#5B4FE9)' : 'var(--line,#DAD6F5)') + ';'
        + 'background:' + (on ? 'var(--primary,#5B4FE9)' : 'var(--paper,#F2F1FB)') + ';'
        + 'color:' + (on ? '#fff' : 'var(--ink-soft,#5B5E85)') + ';font-size:0.78rem;font-weight:700;cursor:pointer;white-space:nowrap">'
        + escFn(tab.label) + '</button>';
    }).join('');

    var rowsHtml = filtered.map(function (n) {
      var meta = TYPE_META[n.type] || TYPE_META.notice;
      var isUnread = n.id !== undefined && n.id !== null && !readSet.has(String(n.id));
      var timeLabel = formatTimeAgo(n.at, nowMs);
      var tagText = '';
      if (n.type === 'notice') {
        if (n.scope || (Array.isArray(n.targetClasses) && n.targetClasses.length > 0)) {
          tagText = noticeAudienceLabel(n);
        }
      } else if (n.cls && (isAdmin || n.section)) {
        tagText = 'Class ' + String(n.cls)
          + (n.stream ? ' ' + String(n.stream) : '')
          + (n.section ? ' — ' + String(n.section) : '');
      }

      return '<div class="notif-item' + (isUnread ? ' unread' : '') + '" data-notif-id="' + escFn(n.id || '') + '" '
        + 'style="display:flex;gap:10px;align-items:flex-start;padding:11px 12px;border-radius:14px;'
        + 'border:1px solid ' + (isUnread ? '#C7C1FB' : 'var(--line,#DAD6F5)') + ';'
        + 'background:' + (isUnread ? '#F4F2FF' : 'var(--white,#FFFFFF)') + ';margin-bottom:8px">'
        + '<div style="flex-shrink:0;width:34px;height:34px;border-radius:10px;background:' + meta.bg + ';color:' + meta.fg + ';'
        + 'display:flex;align-items:center;justify-content:center;font-size:1rem">' + meta.icon + '</div>'
        + '<div style="flex:1;min-width:0">'
        + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px">'
        + (isUnread ? '<span class="notif-unread-dot" aria-label="Unread" style="display:inline-block;width:7px;height:7px;border-radius:999px;background:var(--primary,#5B4FE9);flex-shrink:0"></span>' : '')
        + '<span class="pill" style="background:' + meta.bg + ';color:' + meta.fg + ';padding:2px 8px;font-size:0.68rem">' + escFn(meta.label) + '</span>'
        + (tagText ? '<span style="font-size:0.7rem;font-weight:700;color:var(--ink-soft,#5B5E85)">' + escFn(tagText) + '</span>' : '')
        + (timeLabel ? '<span style="margin-left:auto;font-size:0.7rem;color:var(--ink-soft,#5B5E85);white-space:nowrap">' + escFn(timeLabel) + '</span>' : '')
        + '</div>'
        + '<div style="font-weight:700;font-size:0.88rem;color:var(--ink,#22254A);word-break:break-word">' + escFn(n.title || '') + '</div>'
        + (n.body ? '<div style="font-size:0.82rem;color:var(--ink-soft,#5B5E85);margin-top:2px;line-height:1.38;word-break:break-word">' + escFn(n.body) + '</div>' : '')
        + (n.by ? '<div style="font-size:0.7rem;color:var(--ink-soft,#5B5E85);margin-top:4px">By ' + escFn(n.by) + '</div>' : '')
        + '</div></div>';
    }).join('');

    var bodyHtml = rowsHtml || '<div class="hint" style="text-align:center;padding:24px 12px;color:var(--ink-soft,#5B5E85)">No notifications yet.</div>';

    return '<div class="modal-bg notif-modal-bg" data-close-notif="1" role="dialog" aria-modal="true" aria-label="Notifications" style="z-index:80">'
      + '<div class="modal notif-modal" style="max-width:520px">'
      + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">'
      + '<h2 style="margin:0;font-size:1.18rem;display:flex;align-items:center;gap:8px">Notifications'
      + (unread > 0 ? '<span class="pill" style="background:#FFE3E7;color:var(--coral,#FF5D73);font-size:0.72rem">' + escFn(String(unread) + ' new') + '</span>' : '')
      + '</h2>'
      + '<button type="button" class="btn secondary small" data-close-notif="1" aria-label="Close notifications">✕</button>'
      + '</div>'
      + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">'
      + '<button type="button" class="btn secondary small" id="notif-mark-read">Mark all read</button>'
      + (showEnableBtn ? '<button type="button" class="btn small" id="notif-enable-browser">🔔 Enable alerts</button>' : '')
      + '</div>'
      + '<div class="notif-filters" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">' + pillsHtml + '</div>'
      + '<div class="notif-list" style="max-height:58vh;overflow-y:auto">' + bodyHtml + '</div>'
      + '</div></div>';
  }

  function renderNoticeFormExtrasHtml(opts) {
    var o = (opts && typeof opts === 'object') ? opts : {};
    var escFn = pickEsc(o.esc);
    var draft = (o.draft && typeof o.draft === 'object') ? o.draft : {};
    var today = parseDateStr(o.todayStr) ? o.todayStr.trim() : fallbackTodayStr();
    var maxDate = addDaysStr(today, MAX_NOTICE_DAYS);
    var classes = uniqueStrings(Array.isArray(o.classList) ? o.classList : []);

    var scope = VALID_SCOPES[draft.scope] ? draft.scope : 'all';
    var selectedClasses = uniqueStrings(Array.isArray(draft.targetClasses) ? draft.targetClasses : []);
    var selectedSet = new Set(selectedClasses);
    var singleVal = selectedClasses.length > 0 ? selectedClasses[0] : (classes[0] || '');

    var presetDays = String(MAX_NOTICE_DAYS);
    if (draft.expiryDays !== undefined && draft.expiryDays !== null && String(draft.expiryDays).trim() !== '') {
      var parsedPreset = Number(draft.expiryDays);
      if (Number.isFinite(parsedPreset) && parsedPreset > 0) {
        presetDays = String(Math.min(MAX_NOTICE_DAYS, Math.round(parsedPreset)));
      }
    }

    var customDate = '';
    if (typeof draft.expiresAt === 'string' && parseDateStr(draft.expiresAt)) {
      customDate = clampNoticeExpiry(today, draft.expiresAt, Number(presetDays));
    }

    var scopeOptions = [
      { key: 'all', label: 'Whole School' },
      { key: 'single', label: 'Single Class' },
      { key: 'classes', label: 'Specific Classes' }
    ];

    var scopeHtml = scopeOptions.map(function (opt) {
      var active = scope === opt.key;
      return '<label class="notif-scope-pill' + (active ? ' on' : '') + '" '
        + 'style="display:inline-flex;align-items:center;gap:6px;padding:7px 11px;border-radius:999px;cursor:pointer;white-space:nowrap;'
        + 'border:1px solid ' + (active ? 'var(--primary,#5B4FE9)' : 'var(--line,#DAD6F5)') + ';'
        + 'background:' + (active ? '#EEECFF' : 'var(--white,#FFFFFF)') + ';'
        + 'color:' + (active ? 'var(--primary-dark,#4238C4)' : 'var(--ink,#22254A)') + ';font-size:0.8rem;font-weight:700">'
        + '<input type="radio" name="n-scope" data-n-scope="' + escFn(opt.key) + '" value="' + escFn(opt.key) + '"'
        + (active ? ' checked' : '') + ' style="width:auto;margin:0;accent-color:var(--primary,#5B4FE9)">'
        + escFn(opt.label) + '</label>';
    }).join('');

    var singleOptsHtml = classes.length > 0
      ? classes.map(function (c) {
        return '<option value="' + escFn(c) + '"' + (c === singleVal ? ' selected' : '') + '>Class ' + escFn(c) + '</option>';
      }).join('')
      : '<option value="">No classes available</option>';

    var checksHtml = classes.length > 0
      ? classes.map(function (c) {
        var checked = selectedSet.has(c);
        return '<label style="display:inline-flex;align-items:center;gap:5px;padding:6px 10px;border-radius:10px;cursor:pointer;white-space:nowrap;'
          + 'border:1px solid ' + (checked ? 'var(--primary,#5B4FE9)' : 'var(--line,#DAD6F5)') + ';background:' + (checked ? '#EEECFF' : 'var(--white,#FFFFFF)') + ';font-size:0.8rem;font-weight:600">'
          + '<input type="checkbox" data-n-cls="' + escFn(c) + '" value="' + escFn(c) + '"'
          + (checked ? ' checked' : '') + ' style="width:auto;margin:0;accent-color:var(--primary,#5B4FE9)">'
          + 'Class ' + escFn(c) + '</label>';
      }).join('')
      : '<span class="hint" style="font-size:0.8rem;color:var(--ink-soft,#5B5E85)">No classes added yet.</span>';

    var presetOptsHtml = EXPIRY_PRESETS.map(function (p) {
      return '<option value="' + escFn(String(p.days)) + '"' + (String(p.days) === presetDays ? ' selected' : '') + '>'
        + escFn(p.label) + '</option>';
    }).join('');

    return '<div class="notif-form-extras" style="margin:10px 0 12px;padding:12px;border-radius:14px;background:var(--paper,#F2F1FB);border:1px solid var(--line,#DAD6F5)">'
      + '<div style="margin-bottom:10px">'
      + '<div style="font-size:0.78rem;font-weight:700;color:var(--ink,#22254A);margin-bottom:6px">Audience</div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap">' + scopeHtml + '</div>'
      + '</div>'
      + '<div id="n-single-wrap" class="n-single-wrap" style="margin-bottom:10px;' + (scope === 'single' ? '' : 'display:none;') + '">'
      + '<label for="n-single-class" style="display:block;font-size:0.76rem;font-weight:700;color:var(--ink-soft,#5B5E85);margin-bottom:4px">Select class</label>'
      + '<select id="n-single-class" style="width:100%">' + singleOptsHtml + '</select>'
      + '</div>'
      + '<div id="n-multi-wrap" class="n-classes-wrap" style="margin-bottom:10px;' + (scope === 'classes' ? '' : 'display:none;') + '">'
      + '<div style="font-size:0.76rem;font-weight:700;color:var(--ink-soft,#5B5E85);margin-bottom:6px">Select classes</div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap">' + checksHtml + '</div>'
      + '</div>'
      + '<div style="display:grid;grid-template-columns:minmax(0,1fr);gap:8px">'
      + '<div>'
      + '<label for="n-expiry-preset" style="display:block;font-size:0.76rem;font-weight:700;color:var(--ink-soft,#5B5E85);margin-bottom:4px">Auto-delete after</label>'
      + '<select id="n-expiry-preset" style="width:100%">' + presetOptsHtml + '</select>'
      + '</div>'
      + '<div>'
      + '<label for="n-expiry-date" style="display:block;font-size:0.76rem;font-weight:700;color:var(--ink-soft,#5B5E85);margin-bottom:4px">Or custom date</label>'
      + '<input type="date" id="n-expiry-date" min="' + escFn(today) + '" max="' + escFn(maxDate) + '" value="' + escFn(customDate) + '" style="width:100%">'
      + '</div>'
      + '</div>'
      + '<div style="font-size:0.72rem;color:var(--ink-soft,#5B5E85);margin-top:6px">All teachers see every notice. Notices auto-delete after at most ' + MAX_NOTICE_DAYS + ' days (by ' + escFn(maxDate) + ').</div>'
      + '</div>';
  }

  function readNoticeFormExtras(rootEl, todayStr) {
    var today = parseDateStr(todayStr) ? todayStr.trim() : fallbackTodayStr();
    var defaultExpiry = clampNoticeExpiry(today, '', MAX_NOTICE_DAYS);
    if (!rootEl || typeof rootEl.querySelector !== 'function') {
      return { scope: 'all', targetClasses: [], expiresAt: defaultExpiry, expiryDays: MAX_NOTICE_DAYS };
    }

    var scope = 'all';
    var scopeEl = rootEl.querySelector('input[data-n-scope]:checked')
      || rootEl.querySelector('select[data-n-scope]')
      || rootEl.querySelector('[data-n-scope].on, [data-n-scope].active, [data-n-scope][aria-pressed="true"]');
    if (scopeEl) {
      var rawScope = (typeof scopeEl.getAttribute === 'function' ? scopeEl.getAttribute('data-n-scope') : '') || scopeEl.value || '';
      if (VALID_SCOPES[rawScope]) scope = rawScope;
    }

    var targetClasses = [];
    if (scope === 'single') {
      var singleEl = rootEl.querySelector('#n-single-class');
      if (singleEl && singleEl.value !== undefined && singleEl.value !== null && String(singleEl.value).trim() !== '') {
        targetClasses = [String(singleEl.value).trim()];
      }
    } else if (scope === 'classes') {
      var checks = [];
      if (typeof rootEl.querySelectorAll === 'function') {
        checks = rootEl.querySelectorAll('[data-n-cls]');
      }
      var picked = [];
      for (var i = 0; i < checks.length; i++) {
        var el = checks[i];
        if (!el || !el.checked) continue;
        var val = (typeof el.getAttribute === 'function' ? el.getAttribute('data-n-cls') : '') || el.value || '';
        if (String(val).trim()) picked.push(String(val).trim());
      }
      targetClasses = uniqueStrings(picked);
    }

    var presetEl = rootEl.querySelector('#n-expiry-preset');
    var dateEl = rootEl.querySelector('#n-expiry-date');
    var rawDays = (presetEl && presetEl.value !== undefined && presetEl.value !== '') ? Number(presetEl.value) : MAX_NOTICE_DAYS;
    var chosenDate = (dateEl && dateEl.value) ? String(dateEl.value).trim() : '';
    var expiresAt = clampNoticeExpiry(today, chosenDate, rawDays);

    var baseDt = parseDateStr(today);
    var expDt = parseDateStr(expiresAt);
    var expiryDays = (baseDt && expDt) ? Math.round((expDt.getTime() - baseDt.getTime()) / MS_PER_DAY) : MAX_NOTICE_DAYS;

    return {
      scope: scope,
      targetClasses: targetClasses,
      expiresAt: expiresAt,
      expiryDays: expiryDays
    };
  }

  return {
    MAX_NOTICE_DAYS: MAX_NOTICE_DAYS,
    NOTIF_CAP: NOTIF_CAP,
    PORTAL_NOTIF_CAP: PORTAL_NOTIF_CAP,
    NOTIF_TTL_DAYS: NOTIF_TTL_DAYS,
    EXPIRY_PRESETS: EXPIRY_PRESETS,
    addDaysStr: addDaysStr,
    clampNoticeExpiry: clampNoticeExpiry,
    isNoticeExpired: isNoticeExpired,
    pruneExpiredNotices: pruneExpiredNotices,
    noticeVisibleToStudent: noticeVisibleToStudent,
    noticeVisibleToTeacher: noticeVisibleToTeacher,
    noticeAudienceLabel: noticeAudienceLabel,
    pruneNotifications: pruneNotifications,
    makeNotification: makeNotification,
    pushNotifications: pushNotifications,
    notificationsForStaff: notificationsForStaff,
    notificationsForStudent: notificationsForStudent,
    getReadSet: getReadSet,
    markAllRead: markAllRead,
    unreadCount: unreadCount,
    bellButtonHtml: bellButtonHtml,
    renderNotificationsModal: renderNotificationsModal,
    renderNoticeFormExtrasHtml: renderNoticeFormExtrasHtml,
    readNoticeFormExtras: readNoticeFormExtras,
    formatTimeAgo: formatTimeAgo,
    maybeFireBrowserNotif: maybeFireBrowserNotif
  };
});
