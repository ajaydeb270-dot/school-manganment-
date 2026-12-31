/* Roll Book — Continuous QR Code Attendance Session Module (Zero-dependency UMD) */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.RBQrAtt = api;
  } else if (root) {
    root.RBQrAtt = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_SESSION_MINUTES = 20;
  var SESSION_DURATIONS = [15, 20, 25, 30];
  var COOLDOWN_MS = 2500;
  var MAX_RECENT = 8;

  var MESSAGES = {
    unregistered: 'Student QR code not found.',
    invalid: 'Unable to read QR code. Try again.',
    duplicate: 'Attendance already marked.',
    cameraErr: 'Could not open camera. Allow camera permission or use Photo / Manual ID below.',
    dbFail: 'Database connection failure — attendance was NOT saved. Please retry.',
    wrongGroup: 'Wrong class or section — attendance cannot be marked outside this session.',
    closed: 'QR attendance session closed.',
    expired: 'Session timer expired — QR attendance session closed automatically.'
  };

  function defaultEsc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pickEsc(fn) {
    return typeof fn === 'function' ? fn : defaultEsc;
  }

  function formatTimer(totalSec) {
    var s = Math.max(0, Math.floor(Number(totalSec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function parseStudentIdNo(raw) {
    var t = String(raw || '').toUpperCase().trim();
    if (!t) return null;
    var m = t.match(/RB-([A-Z0-9]{6})/) || t.match(/^(?:ROLLBOOK\s+)?(?:RB)?([A-Z0-9]{6})$/);
    if (!m) return null;
    return 'RB-' + m[1];
  }

  function attendanceQrText(student) {
    if (!student || !student.idNo) return '';
    return 'ROLLBOOK ' + String(student.idNo).toUpperCase().trim();
  }

  function getAttendanceStatus(rec) {
    if (!rec) return '';
    return typeof rec === 'string' ? rec : (rec.status || '');
  }

  function normalizeGroupKey(cls, stream, section) {
    return String(cls || '') + '|' + String(stream || '') + '|' + String(section || '');
  }

  function createQrSessionManager(deps) {
    var d = deps || {};
    var getState = typeof d.getState === 'function' ? d.getState : function () { return { attendance: {} }; };
    var saveAttendanceImmediate = typeof d.saveAttendanceImmediate === 'function' ? d.saveAttendanceImmediate : function () { return Promise.resolve(false); };
    var onUpdate = typeof d.onUpdate === 'function' ? d.onUpdate : function () {};
    var onComplete = typeof d.onComplete === 'function' ? d.onComplete : function () {};
    var onStopCamera = typeof d.onStopCamera === 'function' ? d.onStopCamera : function () {};
    var isStudentInOtherGroup = typeof d.isStudentInOtherGroup === 'function' ? d.isStudentInOtherGroup : function () { return false; };
    var todayStr = typeof d.todayStr === 'function' ? d.todayStr : function () { return new Date().toISOString().slice(0, 10); };
    var nowIso = typeof d.nowIso === 'function' ? d.nowIso : function () { return new Date().toISOString(); };
    var beepFn = typeof d.beepFn === 'function' ? d.beepFn : function () {};
    var cooldownMs = Number.isFinite(Number(d.cooldownMs)) ? Number(d.cooldownMs) : COOLDOWN_MS;

    var session = null;
    var lastSummary = null;
    var tickTimer = null;
    var expireTimer = null;
    var inFlight = false;
    var lastRawCode = '';
    var lastRawAt = 0;

    function clearTimers() {
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; }
    }

    function setBanner(type, text) {
      if (session) session.lastBanner = { type: type, text: text, at: nowIso() };
    }

    function getSnapshot() {
      var ref = session;
      if (!ref) return lastSummary ? Object.assign({}, lastSummary) : null;
      var remMs = ref.status === 'active' ? Math.max(0, ref.expiresAt - Date.now()) : 0;
      var remSec = Math.ceil(remMs / 1000);
      var present = ref.markedIds.size;
      var total = ref.totalCount;
      var unmarkedList = [];
      ref.studentsMap.forEach(function (stu, sid) {
        if (!ref.markedIds.has(sid)) unmarkedList.push(stu);
      });
      return {
        status: ref.status,
        cls: ref.cls,
        stream: ref.stream,
        section: ref.section,
        groupKey: ref.groupKey,
        date: ref.date,
        teacherName: ref.teacherName,
        total: total,
        present: present,
        unmarked: Math.max(0, total - present),
        unmarkedStudents: unmarkedList,
        remainingSec: remSec,
        remainingText: formatTimer(remSec),
        recent: ref.recent.slice(),
        lastBanner: ref.lastBanner ? Object.assign({}, ref.lastBanner) : null,
        stats: Object.assign({}, ref.stats),
        reason: ref.closeReason || ''
      };
    }

    function closeSession(reason) {
      var closeReason = reason || 'manual';
      if (!session || session.status !== 'active') {
        clearTimers();
        try { onStopCamera(); } catch (e) {}
        return lastSummary;
      }
      clearTimers();
      try { onStopCamera(); } catch (e) {}
      session.status = closeReason === 'expired' ? 'expired' : 'closed';
      session.closeReason = closeReason;
      setBanner(closeReason === 'expired' ? 'warn' : 'info', closeReason === 'expired' ? MESSAGES.expired : MESSAGES.closed);
      lastSummary = getSnapshot();
      try { onComplete(lastSummary); } catch (e) {}
      onUpdate(lastSummary);
      return lastSummary;
    }

    function startSession(opts) {
      var o = opts || {};
      if (session && session.status === 'active') closeSession('replaced');
      var cls = String(o.cls || '');
      var stream = String(o.stream || '');
      var section = String(o.section || '');
      var groupKey = normalizeGroupKey(cls, stream, section);
      var date = o.date ? String(o.date) : todayStr();
      var rawDur = Number(o.durationMinutes);
      var durationMinutes = (Number.isFinite(rawDur) && rawDur > 0) ? rawDur : DEFAULT_SESSION_MINUTES;
      var durationMs = Math.max(10, Math.round(durationMinutes * 60000));

      var studentsList = Array.isArray(o.studentsInGroup) ? o.studentsInGroup : [];
      var studentsMap = new Map();
      var byIdNo = new Map();
      studentsList.forEach(function (s) {
        if (!s || !s.id) return;
        studentsMap.set(String(s.id), s);
        if (s.idNo) byIdNo.set(String(s.idNo).toUpperCase().trim(), s);
      });

      var st = getState() || {};
      var dayRec = (st.attendance && st.attendance[date]) || {};
      var markedIds = new Set();
      studentsMap.forEach(function (s, sid) {
        if (getAttendanceStatus(dayRec[sid]) === 'present') markedIds.add(sid);
      });

      lastRawCode = '';
      lastRawAt = 0;
      lastSummary = null;

      session = {
        status: 'active',
        cls: cls,
        stream: stream,
        section: section,
        groupKey: groupKey,
        date: date,
        teacherName: o.teacherName ? String(o.teacherName) : 'Teacher',
        studentsMap: studentsMap,
        byIdNo: byIdNo,
        totalCount: studentsMap.size,
        markedIds: markedIds,
        startedAt: nowIso(),
        expiresAt: Date.now() + durationMs,
        recent: [],
        lastBanner: { type: 'info', text: 'Camera active — hold student QR ID cards one by one.', at: nowIso() },
        stats: { verified: 0, duplicates: 0, unregistered: 0, invalid: 0, dbErrors: 0, wrongGroup: 0 },
        closeReason: ''
      };

      tickTimer = setInterval(function () {
        if (!session || session.status !== 'active') { clearTimers(); return; }
        if (Date.now() >= session.expiresAt) { closeSession('expired'); return; }
        onUpdate(getSnapshot());
      }, 1000);
      if (typeof tickTimer.unref === 'function') tickTimer.unref();

      expireTimer = setTimeout(function () {
        if (session && session.status === 'active') closeSession('expired');
      }, durationMs + 15);
      if (typeof expireTimer.unref === 'function') expireTimer.unref();

      onUpdate(getSnapshot());
      return getSnapshot();
    }

    async function processCode(rawText, opts) {
      var o = opts || {};
      if (!session || session.status !== 'active') {
        return { ok: false, reason: 'closed', message: MESSAGES.closed };
      }
      if (Date.now() >= session.expiresAt) {
        closeSession('expired');
        return { ok: false, reason: 'expired', message: MESSAGES.expired };
      }
      var raw = String(rawText || '').trim();
      var now = Date.now();
      if (!o.skipCooldown && raw && raw === lastRawCode && (now - lastRawAt) < cooldownMs) {
        return { ok: false, reason: 'cooldown', ignored: true };
      }
      if (inFlight) return { ok: false, reason: 'busy', ignored: true };

      inFlight = true;
      lastRawCode = raw;
      lastRawAt = now;
      try {
        var idNo = parseStudentIdNo(raw);
        if (!idNo) {
          session.stats.invalid++;
          setBanner('error', MESSAGES.invalid);
          beepFn('err');
          onUpdate(getSnapshot());
          return { ok: false, reason: 'invalid', message: MESSAGES.invalid };
        }

        var stu = session.byIdNo.get(idNo);
        if (!stu) {
          if (isStudentInOtherGroup(idNo, session.groupKey)) {
            session.stats.wrongGroup++;
            setBanner('error', MESSAGES.wrongGroup);
            beepFn('err');
            onUpdate(getSnapshot());
            return { ok: false, reason: 'wrongGroup', message: MESSAGES.wrongGroup };
          }
          session.stats.unregistered++;
          setBanner('warn', MESSAGES.unregistered);
          beepFn('err');
          onUpdate(getSnapshot());
          return { ok: false, reason: 'unregistered', message: MESSAGES.unregistered };
        }

        // Strict session isolation
        var stuGroup = normalizeGroupKey(stu.class, stu.stream || '', stu.section);
        if (stuGroup !== session.groupKey) {
          session.stats.wrongGroup++;
          setBanner('error', MESSAGES.wrongGroup);
          beepFn('err');
          onUpdate(getSnapshot());
          return { ok: false, reason: 'wrongGroup', message: MESSAGES.wrongGroup };
        }

        // Duplicate prevention
        var st = getState() || {};
        var dayRec = (st.attendance && st.attendance[session.date]) || {};
        if (session.markedIds.has(String(stu.id)) || getAttendanceStatus(dayRec[String(stu.id)]) === 'present') {
          session.markedIds.add(String(stu.id));
          session.stats.duplicates++;
          setBanner('warn', MESSAGES.duplicate + ' (' + stu.name + ')');
          beepFn('dup');
          onUpdate(getSnapshot());
          return { ok: false, reason: 'duplicate', message: MESSAGES.duplicate, student: stu };
        }

        // DB-write-first: NEVER show success until saved!
        var saved = false;
        try {
          saved = !!(await saveAttendanceImmediate(session.date, String(stu.id), 'present', {
            via: 'qr',
            idNo: idNo,
            by: session.teacherName
          }));
        } catch (err) {
          saved = false;
        }
        if (!saved) {
          session.stats.dbErrors++;
          setBanner('error', MESSAGES.dbFail);
          beepFn('err');
          onUpdate(getSnapshot());
          return { ok: false, reason: 'dbFail', message: MESSAGES.dbFail };
        }

        session.markedIds.add(String(stu.id));
        session.stats.verified++;
        var ev = {
          studentId: String(stu.id),
          name: stu.name,
          rollNo: stu.rollNo || '',
          idNo: idNo,
          at: nowIso()
        };
        session.recent.unshift(ev);
        if (session.recent.length > MAX_RECENT) session.recent = session.recent.slice(0, MAX_RECENT);
        setBanner('ok', '✓ ' + stu.name + ' marked PRESENT');
        beepFn('ok');
        onUpdate(getSnapshot());
        return { ok: true, student: stu, event: ev };
      } finally {
        inFlight = false;
      }
    }

    function syncMarkedId(sid) {
      if (session && sid) session.markedIds.add(String(sid));
    }

    function isActive() {
      return !!(session && session.status === 'active');
    }

    return {
      startSession: startSession,
      closeSession: closeSession,
      processCode: processCode,
      syncMarkedId: syncMarkedId,
      getSnapshot: getSnapshot,
      isActive: isActive
    };
  }

  function startCameraLoop(opts) {
    var o = opts || {};
    var videoEl = o.videoEl;
    var canvasEl = o.canvasEl;
    var onCode = typeof o.onCode === 'function' ? o.onCode : function () {};
    var onError = typeof o.onError === 'function' ? o.onError : function () {};
    var intervalMs = Number(o.intervalMs) || 320;
    var stopped = false;
    var stream = null;
    var timer = null;
    var detector = null;

    function stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (stream) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        stream = null;
      }
      if (videoEl) {
        try { videoEl.srcObject = null; } catch (e) {}
      }
    }

    async function ensureJsQr() {
      if (typeof window === 'undefined') return null;
      if (window.jsQR) return window.jsQR;
      await new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
      });
      return window.jsQR || null;
    }

    async function begin() {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        onError(MESSAGES.cameraErr);
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false
        });
        if (stopped) { stop(); return; }
        videoEl.srcObject = stream;
        videoEl.setAttribute('playsinline', 'true');
        await videoEl.play();
      } catch (e) {
        stop();
        onError(MESSAGES.cameraErr);
        return;
      }

      if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
        try { detector = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { detector = null; }
      }
      if (!detector) {
        try { await ensureJsQr(); } catch (e) {}
      }

      var scanning = false;
      timer = setInterval(async function () {
        if (stopped || scanning || !videoEl || videoEl.readyState < 2) return;
        scanning = true;
        try {
          if (detector) {
            var found = await detector.detect(videoEl);
            if (found && found.length && found[0].rawValue) {
              await onCode(found[0].rawValue);
            }
          } else if (typeof window !== 'undefined' && window.jsQR && canvasEl) {
            var w = videoEl.videoWidth || 320;
            var h = videoEl.videoHeight || 240;
            var k = Math.min(1, 480 / Math.max(w, h));
            canvasEl.width = Math.round(w * k);
            canvasEl.height = Math.round(h * k);
            var ctx = canvasEl.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
            var imgData = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
            var qr = window.jsQR(imgData.data, imgData.width, imgData.height);
            if (qr && qr.data) {
              await onCode(qr.data);
            }
          }
        } catch (e) { /* keep scanning */ }
        scanning = false;
      }, intervalMs);
    }

    var ready = begin();
    return { stop: stop, ready: ready };
  }

  function bannerColors(type) {
    if (type === 'ok') return { bg: '#E6FAF1', bd: '#1FBF75', fg: '#0E7A48' };
    if (type === 'warn') return { bg: '#FFF7E0', bd: '#FFB238', fg: '#8A5A00' };
    if (type === 'error') return { bg: '#FFE8EC', bd: '#FF5D73', fg: '#B5243C' };
    return { bg: '#EEECFF', bd: '#5B4FE9', fg: '#3930A8' };
  }

  function renderQrAttendanceHtml(opts) {
    var o = opts || {};
    var esc = pickEsc(o.esc);
    var ui = o.ui || {};
    var classList = Array.isArray(o.classList) ? o.classList : ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
    var sections = Array.isArray(o.sections) ? o.sections : ['A'];
    var isCoaching = !!o.isCoaching;
    var snap = o.activeSnapshot || null;
    var studentsInGroup = Array.isArray(o.studentsInGroup) ? o.studentsInGroup : [];
    var selCls = ui.qrClass !== undefined ? String(ui.qrClass) : (classList[0] || '');
    var selStream = ui.qrStream !== undefined ? String(ui.qrStream) : '';
    var selSection = ui.qrSection !== undefined ? String(ui.qrSection) : (sections[0] || '');
    var selDur = Number(ui.qrDuration) || DEFAULT_SESSION_MINUTES;
    var showStream = !isCoaching && (selCls === '11' || selCls === '12');
    var secWord = isCoaching ? 'Batch' : 'Section';

    var html = [];

    if (snap && snap.status === 'active') {
      var bc = bannerColors(snap.lastBanner && snap.lastBanner.type);
      html.push('<div class="card" id="qr-att-live" style="border:2px solid #0EAE9E;">');
      html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">');
      html.push('<div><h2 style="margin:0;">📷 QR Attendance — Class ' + esc(snap.cls) + (snap.stream ? ' ' + esc(snap.stream) : '') + ' · ' + esc(secWord) + ' ' + esc(snap.section) + '</h2>');
      html.push('<div class="hint">Hold each student\'s QR ID card inside the box below</div></div>');
      html.push('<div id="qr-att-timer" style="font-family:Georgia,serif;font-size:2rem;font-weight:700;line-height:1.1;color:#0EAE9E;font-variant-numeric:tabular-nums;">' + esc(snap.remainingText) + '</div>');
      html.push('</div>');

      html.push('<div style="position:relative;border-radius:16px;overflow:hidden;background:#111827;margin-bottom:12px;aspect-ratio:4/3;max-height:290px;">');
      html.push('<video id="qr-att-video" autoplay muted playsinline style="width:100%;height:100%;object-fit:cover;display:block;"></video>');
      html.push('<canvas id="qr-att-canvas" hidden></canvas>');
      html.push('<div style="position:absolute;inset:14%;border:3px solid rgba(31,191,117,0.85);border-radius:16px;box-shadow:0 0 0 999px rgba(0,0,0,0.32);pointer-events:none;"></div>');
      html.push('</div>');

      html.push('<div id="qr-att-banner" role="status" aria-live="polite" style="padding:11px 14px;border-radius:10px;border:1.5px solid ' + bc.bd + ';background:' + bc.bg + ';color:' + bc.fg + ';font-weight:700;font-size:0.9rem;margin-bottom:12px;">' + esc((snap.lastBanner && snap.lastBanner.text) || 'Scanning…') + '</div>');

      html.push('<div class="stat-row" id="qr-att-stats" style="margin-bottom:12px;">');
      html.push('<div class="stat"><div class="num">' + snap.total + '</div><div class="lbl">Total</div></div>');
      html.push('<div class="stat"><div class="num" style="color:var(--green);">' + snap.present + '</div><div class="lbl">Present</div></div>');
      html.push('<div class="stat"><div class="num" style="color:var(--coral);">' + snap.unmarked + '</div><div class="lbl">Not yet marked</div></div>');
      html.push('</div>');

      html.push('<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">');
      html.push('<label class="btn secondary small" style="flex:1;text-align:center;cursor:pointer;">📷 Snap QR Photo<input type="file" accept="image/*" capture="environment" class="qr-att-file" hidden></label>');
      html.push('<label class="btn secondary small" style="flex:1;text-align:center;cursor:pointer;">🖼️ Gallery QR<input type="file" accept="image/*" class="qr-att-file" hidden></label>');
      html.push('</div>');

      html.push('<div style="display:flex;gap:8px;margin-bottom:12px;">');
      html.push('<input id="qr-att-manual-code" placeholder="Or type ID (e.g. RB-23ABCD)" style="flex:1;margin:0;">');
      html.push('<button type="button" class="btn teal small" id="qr-att-manual-go">Mark</button>');
      html.push('</div>');

      html.push('<div id="qr-att-lists">');
      if (snap.recent && snap.recent.length) {
        html.push('<div style="margin-bottom:12px;"><h3 style="margin:0 0 6px;">Recently Scanned</h3>');
        snap.recent.forEach(function (r) {
          html.push('<div class="row" style="padding:6px 0;"><span><strong>' + esc(r.name) + '</strong>' + (!isCoaching && r.rollNo ? ' · Roll ' + esc(r.rollNo) : '') + ' <span class="hint">(' + esc(r.idNo) + ')</span></span><span class="pill present">Present</span></div>');
        });
        html.push('</div>');
      }

      if (snap.unmarkedStudents && snap.unmarkedStudents.length) {
        html.push('<details style="margin-bottom:12px;"><summary style="cursor:pointer;font-weight:700;font-size:.84rem;color:var(--ink-soft);">Manual fallback (' + snap.unmarkedStudents.length + ' unmarked)</summary><div style="margin-top:8px;">');
        snap.unmarkedStudents.slice(0, 60).forEach(function (ms) {
          html.push('<div class="row" style="padding:5px 0;"><span>' + (!isCoaching && ms.rollNo ? 'Roll ' + esc(ms.rollNo) + ' · ' : '') + esc(ms.name) + '</span><button type="button" class="btn small teal" data-qr-manual="' + esc(ms.id) + '">Mark Present</button></div>');
        });
        html.push('</div></details>');
      }
      html.push('</div>');

      html.push('<button type="button" id="qr-att-close-btn" class="btn danger full">Close QR Session</button>');
      html.push('</div>');
      return html.join('');
    }

    if (snap && (snap.status === 'closed' || snap.status === 'expired')) {
      html.push('<div class="card" style="border-left:4px solid #0EAE9E;">');
      html.push('<h2>' + (snap.status === 'expired' ? '⏰ QR Session Expired' : '✅ QR Session Complete') + '</h2>');
      html.push('<p class="hint" style="margin-bottom:8px;">Class ' + esc(snap.cls) + ' · ' + esc(secWord) + ' ' + esc(snap.section) + ' — ' + snap.present + ' of ' + snap.total + ' present, ' + snap.unmarked + ' not yet marked.</p>');
      html.push('<div style="display:flex;gap:6px;flex-wrap:wrap;"><span class="pill present">Verified: ' + snap.stats.verified + '</span><span class="pill leave">Duplicates blocked: ' + snap.stats.duplicates + '</span>' + (snap.stats.wrongGroup ? '<span class="pill absent">Wrong class blocked: ' + snap.stats.wrongGroup + '</span>' : '') + '</div>');
      html.push('</div>');
    }

    html.push('<div class="card">');
    html.push('<h2>📷 Mark Attendance by QR Code</h2>');
    html.push('<div class="info-note" style="margin-bottom:10px;">Works on <strong>any phone camera</strong> (₹0 extra hardware). Print each student\'s attendance QR card below, start a 20-minute session, and scan students continuously one after another.</div>');
    html.push('<div class="grid cols-2">');
    html.push('<div class="field"><label for="qr-att-cls">Class</label><select id="qr-att-cls">' + classList.map(function (c) {
      return '<option value="' + esc(c) + '"' + (String(c) === selCls ? ' selected' : '') + '>Class ' + esc(c) + '</option>';
    }).join('') + '</select></div>');
    if (showStream) {
      html.push('<div class="field"><label for="qr-att-stream">Stream</label><select id="qr-att-stream"><option value="">All streams</option>' + ['Science', 'Commerce', 'Arts'].map(function (st) {
        return '<option value="' + esc(st) + '"' + (st === selStream ? ' selected' : '') + '>' + esc(st) + '</option>';
      }).join('') + '</select></div>');
    }
    html.push('<div class="field"><label for="qr-att-section">' + esc(secWord) + '</label><select id="qr-att-section">' + sections.map(function (sec) {
      return '<option value="' + esc(sec) + '"' + (String(sec) === selSection ? ' selected' : '') + '>' + esc(secWord) + ' ' + esc(sec) + '</option>';
    }).join('') + '</select></div>');
    html.push('<div class="field"><label for="qr-att-duration">Session Timer</label><select id="qr-att-duration">' + SESSION_DURATIONS.map(function (m) {
      return '<option value="' + m + '"' + (m === selDur ? ' selected' : '') + '>' + m + ' minutes</option>';
    }).join('') + '</select></div>');
    html.push('</div>');
    html.push('<div class="hint" style="margin-bottom:10px;">Students in selected group: <strong>' + studentsInGroup.length + '</strong></div>');
    html.push('<button type="button" id="qr-att-start-btn" class="btn teal full"' + (studentsInGroup.length ? '' : ' disabled') + '>Start QR Attendance</button>');
    html.push('<button type="button" id="qr-att-print-cards" class="btn secondary full" style="margin-top:8px;"' + (studentsInGroup.length ? '' : ' disabled') + '>🖨️ Print / Save QR ID Cards (' + studentsInGroup.length + ')</button>');
    html.push('</div>');

    return html.join('');
  }

  function openPrintableQrSheet(opts) {
    var o = opts || {};
    var esc = pickEsc(o.esc);
    var students = Array.isArray(o.students) ? o.students : [];
    var inst = o.institute || {};
    var isCoaching = !!o.isCoaching;
    var qrLib = (typeof window !== 'undefined' && window.qrcode) ? window.qrcode : null;
    if (!qrLib) return { ok: false, error: 'QR generator is still loading — try again in a second.' };
    if (!students.length) return { ok: false, error: 'No students to print QR cards for.' };

    var cards = students.map(function (s) {
      var payload = attendanceQrText(s);
      var q = qrLib(0, 'M');
      q.addData(payload);
      q.make();
      var svg = q.createSvgTag(4, 6);
      var grp = 'Class ' + esc(s.class) + (s.stream ? ' ' + esc(s.stream) : '') + ' · ' + (isCoaching ? 'Batch ' : 'Sec ') + esc(s.section);
      return '<div class="qr-card">'
        + '<div class="org">' + esc(inst.name || 'Roll Book') + '</div>'
        + '<div class="svg">' + svg + '</div>'
        + '<div class="nm">' + esc(s.name) + '</div>'
        + '<div class="meta">' + grp + (!isCoaching && s.rollNo ? ' · Roll ' + esc(s.rollNo) : '') + '</div>'
        + '<div class="code">' + esc(s.idNo || '') + '</div>'
        + '</div>';
    }).join('');

    var docHtml = '<!doctype html><html><head><meta charset="utf-8"><title>QR Attendance Cards</title>'
      + '<style>body{font-family:system-ui,sans-serif;margin:16px;background:#f7f7fb;color:#22254a}'
      + '.bar{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}'
      + '.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}'
      + '.qr-card{background:#fff;border:1.5px solid #dad6f5;border-radius:12px;padding:12px;text-align:center;page-break-inside:avoid}'
      + '.org{font-size:11px;font-weight:800;color:#5b4fe9;margin-bottom:6px}'
      + '.svg svg{width:130px;height:130px;display:block;margin:0 auto}'
      + '.nm{font-size:13px;font-weight:800;margin-top:6px}'
      + '.meta{font-size:10.5px;color:#5b5e85;margin-top:2px}'
      + '.code{font-size:11px;font-weight:700;letter-spacing:.08em;margin-top:4px;background:#eeecff;display:inline-block;padding:2px 8px;border-radius:99px}'
      + '@media print{.bar{display:none}body{background:#fff;margin:8px}.grid{gap:8px}}</style></head>'
      + '<body><div class="bar"><b>Student Attendance QR Cards (' + students.length + ')</b><button onclick="window.print()" style="padding:8px 16px;border:0;border-radius:8px;background:#5b4fe9;color:#fff;font-weight:700;cursor:pointer">Print / Save PDF</button></div>'
      + '<div class="grid">' + cards + '</div></body></html>';

    var win = window.open('', '_blank');
    if (!win) return { ok: false, error: 'Pop-up blocked — allow pop-ups to print QR cards.' };
    win.document.open();
    win.document.write(docHtml);
    win.document.close();
    return { ok: true };
  }

  return {
    DEFAULT_SESSION_MINUTES: DEFAULT_SESSION_MINUTES,
    SESSION_DURATIONS: SESSION_DURATIONS,
    MESSAGES: MESSAGES,
    formatTimer: formatTimer,
    parseStudentIdNo: parseStudentIdNo,
    attendanceQrText: attendanceQrText,
    normalizeGroupKey: normalizeGroupKey,
    createQrSessionManager: createQrSessionManager,
    startCameraLoop: startCameraLoop,
    renderQrAttendanceHtml: renderQrAttendanceHtml,
    openPrintableQrSheet: openPrintableQrSheet
  };
});
