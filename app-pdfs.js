/*
 * app-pdfs.js — Zero-dependency fancy Report Card & Period Fee PDF / HTML suite for Roll Book.
 * Exposes window.RBPdfs in browsers and module.exports in Node for testing.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.RBPdfs = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MONTH_FULL = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  // ---------- 1. Internal safe helpers ----------

  function clean(s, keepNewlines) {
    var out = String(s === undefined || s === null ? '' : s)
      .replace(/[\u2014\u2013]/g, '-')
      .replace(/\u20B9/g, 'Rs. ');
    return keepNewlines
      ? out.replace(/[^\x20-\x7E\n]/g, '')
      : out.replace(/[^\x20-\x7E]/g, '');
  }

  function moneyPdf(n) {
    var num = Number(n);
    var safe = Number.isFinite(num) ? num : 0;
    return 'Rs. ' + safe.toLocaleString('en-IN');
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeLogoInfo(logoDataUrl) {
    if (typeof logoDataUrl !== 'string') return null;
    var trimmed = logoDataUrl.trim();
    var m = trimmed.match(/^data:image\/(png|jpeg|jpg);base64,/i);
    if (!m) return null;
    return {
      dataUrl: trimmed,
      fmt: m[1].toLowerCase() === 'png' ? 'PNG' : 'JPEG'
    };
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function parseIsoDate(s) {
    if (typeof s !== 'string') return null;
    var m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    var y = Number(m[1]);
    var mo = Number(m[2]);
    var day = Number(m[3]);
    if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
    var d = new Date(Date.UTC(y, mo - 1, day));
    if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== day) return null;
    return d;
  }

  function fmtDateUtc(d) {
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  function formatMonthShort(ym) {
    var m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return String(ym || '');
    var idx = Number(m[2]) - 1;
    if (idx < 0 || idx > 11) return String(ym || '');
    return MONTH_SHORT[idx] + ' ' + m[1];
  }

  function formatShortDateUtc(d) {
    return d.getUTCDate() + ' ' + MONTH_SHORT[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }

  function normalizeDateStr(v) {
    if (typeof v !== 'string') return '';
    var m = v.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (!m) return '';
    return parseIsoDate(m[1]) ? m[1] : '';
  }

  function safeFileSlug(s) {
    return String(s || '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'all';
  }

  function groupLabelFor(student, isCoaching) {
    if (!student) return '';
    var cls = student.class ? 'Class ' + student.class : '';
    var sec = String(student.section || '').trim();
    if (isCoaching) {
      var bLabel = sec ? (/^batch\b/i.test(sec) ? sec : 'Batch ' + sec) : '';
      return [cls, bLabel].filter(Boolean).join(' - ');
    }
    var clsStream = [cls, String(student.stream || '').trim()].filter(Boolean).join(' ');
    return [clsStream, sec].filter(Boolean).join(' - ');
  }

  function studentPhone(student) {
    if (!student) return '';
    return String(student.contact || student.phone || '').trim();
  }

  function studentMonthlyRate(student, classRateFn) {
    if (student && Number(student.monthlyFee) > 0) return Number(student.monthlyFee);
    if (typeof classRateFn === 'function' && student) {
      var r = Number(classRateFn(student.class));
      if (Number.isFinite(r) && r > 0) return r;
    }
    return 0;
  }

  function markStatusOf(rec) {
    if (!rec) return '';
    return typeof rec === 'string' ? rec : String(rec.status || '');
  }

  function feePaidAmountOf(f) {
    if (!f) return 0;
    var amt = Math.max(0, Number(f.amount) || 0);
    if (f.status === 'paid') return amt;
    if (f.status === 'partial') return Math.max(0, Number(f.paidAmount) || 0);
    return 0;
  }

  function statusMeta(status) {
    var st = String(status || '').toLowerCase();
    if (st === 'paid') return { label: 'PAID', rgb: [5, 150, 105], bgRgb: [209, 250, 229], hex: '#059669', bgHex: '#D1FAE5' };
    if (st === 'partial') return { label: 'PARTIAL', rgb: [180, 83, 9], bgRgb: [254, 243, 199], hex: '#B45309', bgHex: '#FEF3C7' };
    if (st === 'pending' || st === 'unpaid') return { label: 'PENDING', rgb: [190, 18, 60], bgRgb: [255, 228, 230], hex: '#BE123C', bgHex: '#FFE4E6' };
    if (st === 'legacy-undated') return { label: 'LEGACY', rgb: [146, 64, 14], bgRgb: [254, 243, 199], hex: '#92400E', bgHex: '#FEF3C7' };
    return { label: 'NO RECORD', rgb: [71, 85, 105], bgRgb: [226, 232, 240], hex: '#475569', bgHex: '#E2E8F0' };
  }

  function truncateForWidth(text, colW, fontSize) {
    var s = clean(text);
    var charW = (fontSize || 8) * 0.21;
    var maxChars = Math.max(3, Math.floor((colW - 3) / charW));
    if (s.length <= maxChars) return s;
    return s.slice(0, Math.max(1, maxChars - 2)) + '..';
  }

  function safeTextWidth(doc, str, fontSize) {
    if (doc && typeof doc.getTextWidth === 'function') {
      try {
        var w = doc.getTextWidth(str);
        if (Number.isFinite(w) && w >= 0) return w;
      } catch (e) { /* fall through */ }
    }
    return String(str || '').length * (fontSize || 8) * 0.21;
  }

  // ---------- 2. Grading helper ----------

  function gradeForPct(pct) {
    var num = Number(pct);
    var p = Number.isFinite(num) ? num : 0;
    if (p >= 90) return { grade: 'A+', label: 'Outstanding', rgb: [16, 185, 129], bgRgb: [220, 252, 231], hex: '#10B981' };
    if (p >= 80) return { grade: 'A', label: 'Excellent', rgb: [5, 150, 105], bgRgb: [209, 250, 229], hex: '#059669' };
    if (p >= 70) return { grade: 'B+', label: 'Very Good', rgb: [14, 174, 158], bgRgb: [204, 251, 241], hex: '#0EAE9E' };
    if (p >= 60) return { grade: 'B', label: 'Good', rgb: [91, 79, 233], bgRgb: [232, 230, 250], hex: '#5B4FE9' };
    if (p >= 50) return { grade: 'C', label: 'Average', rgb: [217, 119, 6], bgRgb: [254, 243, 199], hex: '#D97706' };
    if (p >= 35) return { grade: 'D', label: 'Pass', rgb: [234, 88, 12], bgRgb: [255, 237, 213], hex: '#EA580C' };
    return { grade: 'F', label: 'Needs Work', rgb: [225, 29, 72], bgRgb: [255, 228, 230], hex: '#E11D48' };
  }

  // ---------- 3. Period helpers ----------

  function getPeriodRange(period, refValue) {
    var p = String(period || 'month').toLowerCase();
    var ref = String(refValue || '').trim();
    var today = todayIso();

    if (p === 'week') {
      var anchor = parseIsoDate(ref) || parseIsoDate(today);
      var dow = anchor.getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
      var offsetToMon = dow === 0 ? -6 : 1 - dow;
      var startD = new Date(anchor.getTime() + offsetToMon * 86400000);
      var endD = new Date(startD.getTime() + 6 * 86400000);
      var months = [];
      for (var i = 0; i < 7; i++) {
        var cur = new Date(startD.getTime() + i * 86400000);
        var ym = cur.getUTCFullYear() + '-' + pad2(cur.getUTCMonth() + 1);
        if (months.indexOf(ym) === -1) months.push(ym);
      }
      var label;
      if (startD.getUTCFullYear() === endD.getUTCFullYear() && startD.getUTCMonth() === endD.getUTCMonth()) {
        label = startD.getUTCDate() + ' - ' + endD.getUTCDate() + ' ' + MONTH_SHORT[endD.getUTCMonth()] + ' ' + endD.getUTCFullYear();
      } else if (startD.getUTCFullYear() === endD.getUTCFullYear()) {
        label = startD.getUTCDate() + ' ' + MONTH_SHORT[startD.getUTCMonth()] + ' - ' + endD.getUTCDate() + ' ' + MONTH_SHORT[endD.getUTCMonth()] + ' ' + endD.getUTCFullYear();
      } else {
        label = formatShortDateUtc(startD) + ' - ' + formatShortDateUtc(endD);
      }
      return {
        period: 'week',
        start: fmtDateUtc(startD),
        end: fmtDateUtc(endD),
        label: label,
        monthsCovered: months
      };
    }

    if (p === 'quarter') {
      var qm = ref.match(/^(\d{4})-Q([1-4])$/i);
      var qy, qn;
      if (qm) {
        qy = Number(qm[1]);
        qn = Number(qm[2]);
      } else {
        var nowD = parseIsoDate(today);
        qy = nowD.getUTCFullYear();
        qn = Math.floor(nowD.getUTCMonth() / 3) + 1;
      }
      var sm = (qn - 1) * 3 + 1;
      var em = sm + 2;
      var qMonths = [
        qy + '-' + pad2(sm),
        qy + '-' + pad2(sm + 1),
        qy + '-' + pad2(em)
      ];
      return {
        period: 'quarter',
        start: qy + '-' + pad2(sm) + '-01',
        end: qy + '-' + pad2(em) + '-' + pad2(daysInMonth(qy, em)),
        label: 'Q' + qn + ' ' + qy + ' (' + MONTH_SHORT[sm - 1] + ' - ' + MONTH_SHORT[em - 1] + ')',
        monthsCovered: qMonths
      };
    }

    if (p === 'year') {
      var ymMatch = ref.match(/^(\d{4})$/);
      var yr = ymMatch ? Number(ymMatch[1]) : Number(today.slice(0, 4));
      var yMonths = [];
      for (var m = 1; m <= 12; m++) {
        yMonths.push(yr + '-' + pad2(m));
      }
      return {
        period: 'year',
        start: yr + '-01-01',
        end: yr + '-12-31',
        label: 'Year ' + yr + ' (Jan - Dec)',
        monthsCovered: yMonths
      };
    }

    // Default: 'month'
    var mm = ref.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    var my = mm ? Number(mm[1]) : Number(today.slice(0, 4));
    var mn = mm ? Number(mm[2]) : Number(today.slice(5, 7));
    var refYm = my + '-' + pad2(mn);
    return {
      period: 'month',
      start: refYm + '-01',
      end: refYm + '-' + pad2(daysInMonth(my, mn)),
      label: MONTH_FULL[mn - 1] + ' ' + my,
      monthsCovered: [refYm]
    };
  }

  // ---------- 4. Fee computation helpers ----------

  function computeStudentPeriodFees(student, range, opts) {
    var s = student || {};
    var o = opts || {};
    var fees = Array.isArray(s.fees) ? s.fees : [];
    var receipts = Array.isArray(o.feeReceipts) ? o.feeReceipts : [];
    var baseRate = studentMonthlyRate(s, o.classRateFn);
    var rRange = range && range.start && range.end && Array.isArray(range.monthsCovered)
      ? range
      : getPeriodRange('month', todayIso().slice(0, 7));

    var feeByMonth = {};
    fees.forEach(function (f) {
      if (f && f.month) feeByMonth[f.month] = f;
    });

    var studentReceipts = receipts.filter(function (r) {
      return r && s.id !== undefined && s.id !== null && r.studentId === s.id;
    });

    function findLatestReceiptForMonth(ym) {
      var best = null;
      var bestDate = '';
      studentReceipts.forEach(function (r) {
        if (Array.isArray(r.months) && r.months.indexOf(ym) !== -1) {
          var rd = normalizeDateStr(r.at);
          if (!best || rd >= bestDate) {
            best = r;
            bestDate = rd;
          }
        }
      });
      return best;
    }

    var rows = [];
    var expected = 0;
    var collected = 0;
    var pending = 0;
    var paidCount = 0;
    var partialCount = 0;
    var pendingCount = 0;
    var legacyNote = '';

    if (rRange.period === 'week') {
      var matchedMonths = {};

      // 1) Direct s.fees entries whose paidAt falls inside [start, end]
      fees.forEach(function (f) {
        if (!f || !f.month) return;
        var paidAt = normalizeDateStr(f.paidAt);
        if (!paidAt || paidAt < rRange.start || paidAt > rRange.end) return;
        var expAmt = Number(f.amount) > 0 ? Number(f.amount) : baseRate;
        var paidAmt = feePaidAmountOf(f);
        var pendAmt = Math.max(0, expAmt - paidAmt);
        var st = f.status || (paidAmt >= expAmt && expAmt > 0 ? 'paid' : (paidAmt > 0 ? 'partial' : 'pending'));
        rows.push({
          month: f.month,
          date: paidAt,
          expected: expAmt,
          paid: paidAmt,
          pending: pendAmt,
          status: st,
          note: 'Recorded payment'
        });
        matchedMonths[f.month] = true;
      });

      // 2) Receipts dated inside [start, end] not already represented by dated s.fees entries
      studentReceipts.forEach(function (r) {
        var rDate = normalizeDateStr(r.at);
        if (!rDate || rDate < rRange.start || rDate > rRange.end) return;
        var rMonths = Array.isArray(r.months) ? r.months.filter(Boolean) : [];
        var unmatched = rMonths.filter(function (m) { return !matchedMonths[m]; });
        if (rMonths.length > 0 && unmatched.length === 0) return;

        var feeBacked = unmatched.filter(function (m) { return !!feeByMonth[m]; });
        if (feeBacked.length === unmatched.length && unmatched.length > 0) {
          unmatched.forEach(function (m) {
            var f = feeByMonth[m];
            var expAmt = Number(f.amount) > 0 ? Number(f.amount) : baseRate;
            var paidAmt = feePaidAmountOf(f);
            if (paidAmt === 0 && unmatched.length === 1 && Number(r.amount) > 0) {
              paidAmt = Number(r.amount);
            }
            var pendAmt = Math.max(0, expAmt - paidAmt);
            var st = f.status || r.status || (paidAmt >= expAmt && expAmt > 0 ? 'paid' : (paidAmt > 0 ? 'partial' : 'pending'));
            rows.push({
              month: m,
              date: rDate,
              expected: expAmt,
              paid: paidAmt,
              pending: pendAmt,
              status: st,
              note: 'From receipt'
            });
            matchedMonths[m] = true;
          });
        } else {
          var recAmt = Math.max(0, Number(r.amount) || 0);
          var recSt = r.status || 'paid';
          var recPaid = recSt === 'unpaid' ? 0 : recAmt;
          var recPend = Math.max(0, recAmt - recPaid);
          rows.push({
            month: unmatched.length ? unmatched.join(', ') : rDate.slice(0, 7),
            date: rDate,
            expected: recAmt,
            paid: recPaid,
            pending: recPend,
            status: recSt,
            note: 'From receipt'
          });
          unmatched.forEach(function (m) { matchedMonths[m] = true; });
        }
      });

      // 3) Check overlapping months for legacy undated fee records
      var undatedMonths = [];
      rRange.monthsCovered.forEach(function (m) {
        var f = feeByMonth[m];
        if (!f || matchedMonths[m]) return;
        var hasExactDate = !!normalizeDateStr(f.paidAt);
        var hasActivity = feePaidAmountOf(f) > 0 || f.status === 'paid' || f.status === 'partial';
        if (!hasExactDate && hasActivity) {
          undatedMonths.push(m);
        }
      });
      if (undatedMonths.length > 0) {
        legacyNote = undatedMonths.length + ' legacy fee record' + (undatedMonths.length > 1 ? 's' : '') +
          ' in ' + undatedMonths.map(formatMonthShort).join(', ') +
          ' ha' + (undatedMonths.length > 1 ? 've' : 's') +
          ' no exact payment date recorded, so ' + (undatedMonths.length > 1 ? 'they are' : 'it is') +
          ' excluded from this weekly range.';
      }

      rows.sort(function (a, b) {
        return (a.date || a.month).localeCompare(b.date || b.month);
      });
    } else {
      // month / quarter / year
      rRange.monthsCovered.forEach(function (m) {
        var f = feeByMonth[m];
        var rec = findLatestReceiptForMonth(m);
        var expAmt = (f && Number(f.amount) > 0) ? Number(f.amount) : baseRate;
        if (f) {
          var paidAmt = feePaidAmountOf(f);
          var pendAmt = Math.max(0, expAmt - paidAmt);
          var st = f.status || (paidAmt >= expAmt && expAmt > 0 ? 'paid' : (paidAmt > 0 ? 'partial' : 'pending'));
          var fDate = normalizeDateStr(f.paidAt);
          var rDate = rec ? normalizeDateStr(rec.at) : '';
          var dateStr = fDate || rDate || '';
          var note = '';
          if (!fDate && rDate) note = 'Date from receipt';
          else if (!fDate && paidAmt > 0) note = 'Legacy (no date)';
          else if (st === 'partial') note = 'Partial payment';
          else if (st === 'unpaid' || st === 'pending') note = 'Unpaid';
          rows.push({
            month: m,
            date: dateStr,
            expected: expAmt,
            paid: paidAmt,
            pending: pendAmt,
            status: st,
            note: note
          });
        } else {
          rows.push({
            month: m,
            date: '',
            expected: expAmt,
            paid: 0,
            pending: expAmt,
            status: 'no-record',
            note: 'No record'
          });
        }
      });
    }

    rows.forEach(function (row) {
      expected += Number(row.expected) || 0;
      collected += Number(row.paid) || 0;
      pending += Number(row.pending) || 0;
      if (row.status === 'paid') paidCount++;
      else if (row.status === 'partial') partialCount++;
      else pendingCount++;
    });

    var pct = expected > 0
      ? Math.min(100, Math.round((collected / expected) * 100))
      : (collected > 0 ? 100 : 0);

    var overallStatus;
    if (rRange.period === 'week' && rows.length === 0) {
      overallStatus = legacyNote ? 'legacy-undated' : 'no-record';
    } else if (expected > 0 && pending === 0 && collected >= expected) {
      overallStatus = 'paid';
    } else if (collected > 0 && pending > 0) {
      overallStatus = 'partial';
    } else if (collected > 0 && expected === 0) {
      overallStatus = 'paid';
    } else if (rows.length > 0 && rows.every(function (r) { return r.status === 'no-record'; }) && expected === 0) {
      overallStatus = 'no-record';
    } else {
      overallStatus = 'pending';
    }

    return {
      expected: expected,
      collected: collected,
      pending: pending,
      pct: pct,
      status: overallStatus,
      rows: rows,
      paidCount: paidCount,
      partialCount: partialCount,
      pendingCount: pendingCount,
      legacyNote: legacyNote
    };
  }

  function computeClassPeriodFees(students, range, opts) {
    var list = Array.isArray(students) ? students : [];
    var rRange = range && range.start ? range : getPeriodRange('month', todayIso().slice(0, 7));
    var expected = 0;
    var collected = 0;
    var pending = 0;
    var paidCount = 0;
    var partialCount = 0;
    var pendingCount = 0;
    var legacyNoteCount = 0;
    var studentSummaries = [];

    list.forEach(function (s) {
      var sum = computeStudentPeriodFees(s, rRange, opts);
      expected += sum.expected;
      collected += sum.collected;
      pending += sum.pending;
      if (sum.status === 'paid') paidCount++;
      else if (sum.status === 'partial') partialCount++;
      else if (sum.status === 'pending' || sum.status === 'unpaid' || (rRange.period !== 'week' && sum.status === 'no-record' && sum.expected > 0)) {
        pendingCount++;
      }
      if (sum.legacyNote) legacyNoteCount++;
      studentSummaries.push(Object.assign({ student: s }, sum));
    });

    var pct = expected > 0
      ? Math.min(100, Math.round((collected / expected) * 100))
      : (collected > 0 ? 100 : 0);

    return {
      expected: expected,
      collected: collected,
      pending: pending,
      pct: pct,
      totalStudents: list.length,
      paidCount: paidCount,
      partialCount: partialCount,
      pendingCount: pendingCount,
      studentSummaries: studentSummaries,
      legacyNoteCount: legacyNoteCount
    };
  }

  // ---------- 5. Report Card data & HTML view ----------

  function peerKey(s) {
    if (!s) return '';
    return [
      String(s.class || '').trim().toLowerCase(),
      String(s.stream || '').trim().toLowerCase(),
      String(s.section || '').trim().toLowerCase()
    ].join('|');
  }

  function buildReportCardData(student, exam, allStudents, state) {
    var st = student || {};
    var ex = exam || { id: '', name: 'Exam', max: 100, date: '' };
    var dataState = state || {};
    var maxPerSub = Number(ex.max) > 0 ? Number(ex.max) : 100;
    var examMarksMap = (dataState.marks && ex.id && dataState.marks[ex.id]) || {};
    var stuMarks = examMarksMap[st.id] || {};

    var baseSubs = (Array.isArray(st.subjects) && st.subjects.length)
      ? st.subjects
      : ((dataState.structure && Array.isArray(dataState.structure.subjects)) ? dataState.structure.subjects : []);
    var subList = [];
    var seen = {};
    baseSubs.concat(Object.keys(stuMarks)).forEach(function (name) {
      var trimmed = String(name || '').trim();
      if (!trimmed || seen[trimmed]) return;
      seen[trimmed] = true;
      subList.push(trimmed);
    });

    var subjects = [];
    var totalObtained = 0;
    var totalMax = 0;
    var attemptedCount = 0;
    var absentCount = 0;
    var allAttemptedPassed = true;

    subList.forEach(function (subName) {
      var raw = stuMarks[subName];
      var isAb = typeof raw === 'string' && raw.trim().toUpperCase() === 'AB';
      var hasNum = !isAb && raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw));
      if (isAb) {
        absentCount++;
        totalMax += maxPerSub;
        subjects.push({
          name: subName,
          raw: 'AB',
          displayMark: 'AB',
          obtained: 0,
          max: maxPerSub,
          pct: 0,
          gradeInfo: gradeForPct(0),
          passed: false,
          isAbsent: true,
          hasMark: true
        });
      } else if (hasNum) {
        var obt = Number(raw);
        var rawPct = maxPerSub > 0 ? (obt / maxPerSub) * 100 : 0;
        var pct = Math.round(rawPct);
        var passed = rawPct >= 35;
        if (!passed) allAttemptedPassed = false;
        attemptedCount++;
        totalObtained += obt;
        totalMax += maxPerSub;
        subjects.push({
          name: subName,
          raw: obt,
          displayMark: String(obt),
          obtained: obt,
          max: maxPerSub,
          pct: pct,
          gradeInfo: gradeForPct(pct),
          passed: passed,
          isAbsent: false,
          hasMark: true
        });
      } else {
        subjects.push({
          name: subName,
          raw: null,
          displayMark: '-',
          obtained: null,
          max: maxPerSub,
          pct: null,
          gradeInfo: null,
          passed: null,
          isAbsent: false,
          hasMark: false
        });
      }
    });

    var rawOverallPct = totalMax > 0 ? (totalObtained / totalMax) * 100 : 0;
    var overallPct = Math.round(rawOverallPct);
    var gradeInfo = gradeForPct(overallPct);
    var overallPassed = attemptedCount > 0 && allAttemptedPassed && rawOverallPct >= 35;

    // Class rank among peers in same class + stream + section who have marks in this exam
    var pool = Array.isArray(allStudents) && allStudents.length
      ? allStudents
      : (Array.isArray(dataState.students) ? dataState.students : []);
    var myKey = peerKey(st);
    var rankedPeers = [];

    pool.forEach(function (peer) {
      if (!peer || peerKey(peer) !== myKey) return;
      var pm = examMarksMap[peer.id];
      if (!pm || typeof pm !== 'object') return;
      var keys = Object.keys(pm);
      var pGot = 0;
      var pMax = 0;
      var pHas = false;
      keys.forEach(function (k) {
        var v = pm[k];
        if (typeof v === 'string' && v.trim().toUpperCase() === 'AB') {
          pMax += maxPerSub;
          pHas = true;
        } else if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) {
          pGot += Number(v);
          pMax += maxPerSub;
          pHas = true;
        }
      });
      if (!pHas) return;
      rankedPeers.push({
        id: peer.id,
        obtained: pGot,
        max: pMax,
        rawPct: pMax > 0 ? (pGot / pMax) * 100 : 0
      });
    });

    rankedPeers.sort(function (a, b) {
      if (Math.abs(b.rawPct - a.rawPct) > 1e-9) return b.rawPct - a.rawPct;
      return b.obtained - a.obtained;
    });

    var rank = null;
    var lastRank = 1;
    rankedPeers.forEach(function (p, i) {
      if (i > 0) {
        var prev = rankedPeers[i - 1];
        if (Math.abs(p.rawPct - prev.rawPct) > 1e-9 || p.obtained !== prev.obtained) {
          lastRank = i + 1;
        }
      }
      if (p.id === st.id) rank = lastRank;
    });

    // Attendance summary
    var attObj = (dataState.attendance && typeof dataState.attendance === 'object') ? dataState.attendance : {};
    var holidays = (dataState.holidays && typeof dataState.holidays === 'object') ? dataState.holidays : {};
    var attPresent = 0;
    var attAbsent = 0;
    var attLeave = 0;
    Object.keys(attObj).forEach(function (dateKey) {
      if (holidays[dateKey]) return;
      var dayRec = attObj[dateKey];
      if (!dayRec || typeof dayRec !== 'object') return;
      var mStatus = markStatusOf(dayRec[st.id]);
      if (mStatus === 'present') attPresent++;
      else if (mStatus === 'absent') attAbsent++;
      else if (mStatus === 'leave') attLeave++;
    });
    var attTotal = attPresent + attAbsent + attLeave;
    var attPct = attTotal > 0 ? Math.round((attPresent / attTotal) * 100) : null;

    var remark;
    if (attemptedCount === 0 && absentCount === 0) {
      remark = 'Marks have not been recorded for this examination yet.';
    } else if (attemptedCount === 0 && absentCount > 0) {
      remark = 'Student was absent for all recorded subjects. Please coordinate for a re-test if eligible.';
    } else if (overallPct >= 90 && overallPassed) {
      remark = 'Outstanding academic performance! Keep up this exemplary dedication and consistency.';
    } else if (overallPct >= 80 && overallPassed) {
      remark = 'Excellent result with strong mastery across subjects. Keep aiming higher.';
    } else if (overallPct >= 70 && overallPassed) {
      remark = 'Very good performance. Focused revision can push scores into the top bracket.';
    } else if (overallPct >= 60 && overallPassed) {
      remark = 'Good steady progress. Consistent practice will build even stronger confidence.';
    } else if (overallPassed) {
      remark = 'Satisfactory pass. Regular practice in weaker topics is encouraged for the next exam.';
    } else {
      remark = 'Needs extra academic support and regular revision to strengthen foundational concepts.';
    }
    if (absentCount > 0 && attemptedCount > 0) {
      remark += ' Note: Absent in ' + absentCount + ' subject' + (absentCount > 1 ? 's' : '') + '.';
    }

    return {
      exam: ex,
      subjects: subjects,
      totalObtained: totalObtained,
      totalMax: totalMax,
      overallPct: overallPct,
      pct: overallPct,
      gradeInfo: gradeInfo,
      passed: overallPassed,
      overallPassed: overallPassed,
      attemptedCount: attemptedCount,
      absentCount: absentCount,
      rank: rank,
      rankOutOf: rankedPeers.length,
      attPresent: attPresent,
      attAbsent: attAbsent,
      attLeave: attLeave,
      attTotal: attTotal,
      attPct: attPct,
      remarks: remark
    };
  }

  function renderReportCardHtml(data, student, institute, opts) {
    var d = data || {};
    var s = student || {};
    var inst = institute || {};
    var o = opts || {};
    var coaching = !!o.isCoaching;
    var ex = d.exam || { id: '', name: 'Examination', max: 100, date: '' };
    var logo = safeLogoInfo(inst.logo);
    var instName = inst.name || (coaching ? 'Coaching Center' : 'School');
    var gi = d.gradeInfo || gradeForPct(d.overallPct || 0);
    var passed = !!(d.passed !== undefined ? d.passed : d.overallPassed);
    var hasAnyMarks = (d.attemptedCount || 0) > 0 || (d.absentCount || 0) > 0;
    var resultText = !hasAnyMarks ? 'PENDING' : (passed ? 'PASSED' : 'NEEDS WORK');
    var resultBg = !hasAnyMarks ? '#64748B' : (passed ? '#059669' : '#E11D48');
    var groupTxt = groupLabelFor(s, coaching);

    var badges = [];
    if (groupTxt) badges.push('<span style="background:#EEF2FF;color:#4338CA;padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:700;">' + esc(groupTxt) + '</span>');
    if (!coaching && s.rollNo !== undefined && s.rollNo !== null && String(s.rollNo).trim() !== '') {
      badges.push('<span style="background:#E0F2FE;color:#0369A1;padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:700;">Roll ' + esc(s.rollNo) + '</span>');
    }
    if (s.idNo || s.idCardNo) {
      badges.push('<span style="background:#F1F5F9;color:#334155;padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:600;">ID: ' + esc(s.idNo || s.idCardNo) + '</span>');
    }
    if (s.guardianName) {
      badges.push('<span style="background:#FDF4FF;color:#86198F;padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:600;">Guardian: ' + esc(s.guardianName) + '</span>');
    }
    if (s.dob) {
      badges.push('<span style="background:#FFFBEB;color:#92400E;padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:600;">DOB: ' + esc(s.dob) + '</span>');
    }

    var rowsHtml = (d.subjects || []).map(function (sub, idx) {
      var bg = idx % 2 === 1 ? '#F8FAFF' : '#FFFFFF';
      var barPct = sub.hasMark && !sub.isAbsent ? Math.max(0, Math.min(100, sub.pct || 0)) : 0;
      var barColor = sub.isAbsent ? '#E11D48' : (sub.gradeInfo ? sub.gradeInfo.hex : '#94A3B8');
      var gradePill = !sub.hasMark
        ? '<span style="color:#94A3B8;font-size:.78rem;">-</span>'
        : (sub.isAbsent
          ? '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#FFE4E6;color:#BE123C;font-size:.72rem;font-weight:800;">AB</span>'
          : '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:rgb(' + sub.gradeInfo.bgRgb.join(',') + ');color:' + sub.gradeInfo.hex + ';font-size:.72rem;font-weight:800;">' + esc(sub.gradeInfo.grade) + '</span>');
      var statusPill = !sub.hasMark
        ? '<span style="color:#94A3B8;font-size:.72rem;">-</span>'
        : (sub.isAbsent
          ? '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#FFE4E6;color:#BE123C;font-size:.7rem;font-weight:800;">ABSENT</span>'
          : (sub.passed
            ? '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#D1FAE5;color:#059669;font-size:.7rem;font-weight:800;">PASS</span>'
            : '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#FFE4E6;color:#E11D48;font-size:.7rem;font-weight:800;">FAIL</span>'));
      return '<tr style="background:' + bg + ';border-bottom:1px solid #E2E8F0;">' +
        '<td style="padding:9px 10px;font-weight:600;color:#1E293B;">' + esc(sub.name) + '</td>' +
        '<td style="padding:9px 8px;text-align:right;font-weight:700;color:' + (sub.isAbsent ? '#E11D48' : '#1E293B') + ';">' + esc(sub.displayMark) + '</td>' +
        '<td style="padding:9px 8px;text-align:right;color:#64748B;">' + esc(sub.max) + '</td>' +
        '<td style="padding:9px 10px;min-width:110px;">' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            '<div style="flex:1;height:8px;border-radius:999px;background:#E2E8F0;overflow:hidden;">' +
              '<div style="height:100%;width:' + barPct + '%;background:' + barColor + ';border-radius:999px;"></div>' +
            '</div>' +
            '<span style="font-size:.74rem;font-weight:700;color:#475569;min-width:30px;text-align:right;">' + (sub.hasMark ? (sub.isAbsent ? '0%' : esc(sub.pct) + '%') : '-') + '</span>' +
          '</div>' +
        '</td>' +
        '<td style="padding:9px 8px;text-align:center;">' + gradePill + '</td>' +
        '<td style="padding:9px 8px;text-align:center;">' + statusPill + '</td>' +
      '</tr>';
    }).join('');

    var logoHtml = logo
      ? '<img src="' + esc(logo.dataUrl) + '" alt="Logo" style="width:52px;height:52px;border-radius:12px;object-fit:cover;background:#FFFFFF;padding:2px;box-shadow:0 2px 8px rgba(0,0,0,.18);">'
      : '<div style="width:52px;height:52px;border-radius:12px;background:#FFFFFF;color:#4338CA;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:1.5rem;flex-shrink:0;">' + esc((instName[0] || 'R').toUpperCase()) + '</div>';

    var dlBtn = o.showDownloadBtn === false ? '' :
      '<button type="button" data-dl-report-card="' + esc(ex.id) + '" style="border:none;border-radius:10px;padding:10px 16px;background:linear-gradient(120deg,#4338CA,#0EAE9E);color:#FFFFFF;font-weight:700;font-size:.86rem;cursor:pointer;box-shadow:0 4px 12px rgba(67,56,202,.24);">Download Colour PDF</button>';

    var kpiBox = function (label, value, sub, bg, border, color) {
      return '<div style="background:' + bg + ';border:1px solid ' + border + ';border-top:3px solid ' + color + ';border-radius:12px;padding:10px 12px;text-align:center;">' +
        '<div style="font-size:.66rem;letter-spacing:.04em;text-transform:uppercase;color:#64748B;font-weight:700;">' + esc(label) + '</div>' +
        '<div style="font-size:1.15rem;font-weight:800;color:' + color + ';margin-top:3px;">' + esc(value) + '</div>' +
        (sub ? '<div style="font-size:.7rem;color:#475569;margin-top:2px;">' + esc(sub) + '</div>' : '') +
      '</div>';
    };

    var rankText = d.rank ? ('#' + d.rank + (d.rankOutOf ? ' / ' + d.rankOutOf : '')) : '-';
    var attText = d.attPct !== null && d.attPct !== undefined ? d.attPct + '%' : '-';
    var attSub = d.attTotal > 0 ? (d.attPresent + '/' + d.attTotal + ' days') : 'No records';

    return '<div class="rb-rc-wrap" style="background:#FFFFFF;border:1px solid #DAD6F5;border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(67,56,202,.10);margin-bottom:16px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;color:#1E293B;">' +
      '<div style="background:linear-gradient(120deg,#3730A3,#5B4FE9 58%,#0EAE9E);color:#FFFFFF;padding:16px 18px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-bottom:4px solid #FFB238;">' +
        '<div style="display:flex;align-items:center;gap:12px;min-width:0;">' +
          logoHtml +
          '<div style="min-width:0;">' +
            '<div style="font-size:1.15rem;font-weight:800;letter-spacing:-.01em;">' + esc(instName) + '</div>' +
            '<div style="font-size:.86rem;opacity:.95;font-weight:600;margin-top:2px;">Report Card &middot; ' + esc(ex.name) + '</div>' +
            '<div style="font-size:.74rem;opacity:.85;margin-top:2px;">' +
              esc([inst.address, inst.phone ? 'Ph: ' + inst.phone : '', ex.date ? 'Date: ' + ex.date : ''].filter(Boolean).join('  |  ')) +
            '</div>' +
          '</div>' +
        '</div>' +
        '<span style="background:' + resultBg + ';color:#FFFFFF;padding:6px 14px;border-radius:999px;font-size:.76rem;font-weight:800;letter-spacing:.05em;box-shadow:0 2px 6px rgba(0,0,0,.18);">' + esc(resultText) + '</span>' +
      '</div>' +
      '<div style="padding:16px;">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;">' +
          '<div>' +
            '<div style="font-size:1.2rem;font-weight:800;color:#22254A;">' + esc(s.name || 'Student') + '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">' + badges.join('') + '</div>' +
          '</div>' +
          dlBtn +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));gap:10px;margin-bottom:14px;">' +
          kpiBox('Total Marks', (d.totalObtained || 0) + ' / ' + (d.totalMax || 0), (d.attemptedCount || 0) + ' attempted', '#EEF2FF', '#C7D2FE', '#4338CA') +
          kpiBox('Percentage', (d.overallPct || 0) + '%', gi.label, '#F0FDFA', '#99F6E4', '#0F766E') +
          kpiBox('Grade', gi.grade, gi.label, 'rgb(' + gi.bgRgb.join(',') + ')', '#E2E8F0', gi.hex) +
          kpiBox('Class Rank', rankText, d.rankOutOf > 0 ? ('of ' + d.rankOutOf + ' peers') : 'N/A', '#FFFBEB', '#FDE68A', '#B45309') +
          kpiBox('Attendance', attText, attSub, '#F8FAFC', '#E2E8F0', '#334155') +
        '</div>' +
        '<div style="overflow-x:auto;border:1px solid #E2E8F0;border-radius:12px;margin-bottom:14px;">' +
          '<table style="width:100%;border-collapse:collapse;font-size:.86rem;">' +
            '<thead>' +
              '<tr style="background:#3730A3;color:#FFFFFF;">' +
                '<th style="padding:9px 10px;text-align:left;font-weight:700;">Subject</th>' +
                '<th style="padding:9px 8px;text-align:right;font-weight:700;">Obtained</th>' +
                '<th style="padding:9px 8px;text-align:right;font-weight:700;">Max</th>' +
                '<th style="padding:9px 10px;text-align:left;font-weight:700;">Score</th>' +
                '<th style="padding:9px 8px;text-align:center;font-weight:700;">Grade</th>' +
                '<th style="padding:9px 8px;text-align:center;font-weight:700;">Status</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + (rowsHtml || '<tr><td colspan="6" style="padding:14px;text-align:center;color:#64748B;">No subjects found.</td></tr>') + '</tbody>' +
          '</table>' +
        '</div>' +
        '<div style="background:' + (passed ? '#ECFDF5' : (hasAnyMarks ? '#FFF1F2' : '#F8FAFC')) + ';border:1px solid ' + (passed ? '#A7F3D0' : (hasAnyMarks ? '#FECDD3' : '#E2E8F0')) + ';border-left:4px solid ' + resultBg + ';border-radius:10px;padding:10px 12px;margin-bottom:12px;">' +
          '<div style="font-size:.74rem;font-weight:800;text-transform:uppercase;color:' + resultBg + ';letter-spacing:.04em;">Remarks</div>' +
          '<div style="font-size:.86rem;color:#1E293B;margin-top:3px;">' + esc(d.remarks || '') + '</div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px;padding-top:16px;text-align:center;font-size:.75rem;color:#64748B;">' +
          '<div style="border-top:1px dashed #CBD5E1;padding-top:5px;">Class Teacher</div>' +
          '<div style="border-top:1px dashed #CBD5E1;padding-top:5px;">' + esc(inst.principal ? inst.principal + ' (Principal)' : 'Principal') + '</div>' +
          '<div style="border-top:1px dashed #CBD5E1;padding-top:5px;">Parent / Guardian</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // ---------- 6. Fancy PDF Panel HTML for Fees reports ----------

  function renderFeesPdfPanelHtml(opts) {
    var o = opts || {};
    var coaching = !!o.isCoaching;
    var period = String(o.period || 'month').toLowerCase();
    if (['week', 'month', 'quarter', 'year'].indexOf(period) === -1) period = 'month';
    var today = todayIso();
    var curYear = Number(today.slice(0, 4));
    var curMonth = today.slice(0, 7);
    var curQuarter = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;

    var weekVal = o.week || today;
    var monthVal = o.month || curMonth;
    var qVal = o.quarter || ('Q' + curQuarter);
    if (!/^Q[1-4]$/i.test(qVal)) qVal = 'Q' + curQuarter;
    qVal = qVal.toUpperCase();
    var qYearVal = o.qyear || curYear;
    var yearVal = o.year || curYear;

    var classes = Array.isArray(o.classes) ? o.classes : [];
    var sections = Array.isArray(o.sections) ? o.sections : [];
    var students = Array.isArray(o.students) ? o.students : [];
    var selectedClass = o.selectedClass !== undefined ? String(o.selectedClass) : '';
    var selectedSection = o.selectedSection !== undefined ? String(o.selectedSection) : '';
    var selectedStudent = o.selectedStudent !== undefined ? String(o.selectedStudent) : '';

    var classOpts = '<option value="">' + (coaching ? 'All Classes' : 'All Classes') + '</option>' +
      classes.map(function (c) {
        var val = typeof c === 'object' ? c.value : c;
        var lbl = typeof c === 'object' ? c.label : ('Class ' + c);
        return '<option value="' + esc(val) + '"' + (String(val) === selectedClass ? ' selected' : '') + '>' + esc(lbl) + '</option>';
      }).join('');

    var secLabel = coaching ? 'Batch' : 'Section';
    var secOpts = '<option value="">All ' + (coaching ? 'Batches' : 'Sections') + '</option>' +
      sections.map(function (sec) {
        var val = typeof sec === 'object' ? sec.value : sec;
        var lbl = typeof sec === 'object' ? sec.label : (coaching ? (/^batch\b/i.test(String(sec)) ? sec : 'Batch ' + sec) : 'Section ' + sec);
        return '<option value="' + esc(val) + '"' + (String(val) === selectedSection ? ' selected' : '') + '>' + esc(lbl) + '</option>';
      }).join('');

    var stuOpts = students.map(function (s) {
      var grp = groupLabelFor(s, coaching);
      var lbl = (!coaching && s.rollNo !== undefined && s.rollNo !== null && String(s.rollNo).trim() !== ''
        ? ('Roll ' + s.rollNo + ' - ')
        : '') + (s.name || 'Student') + (grp ? ' (' + grp + ')' : '');
      return '<option value="' + esc(s.id) + '"' + (String(s.id) === selectedStudent ? ' selected' : '') + '>' + esc(lbl) + '</option>';
    }).join('');

    var qOpts = [
      ['Q1', 'Q1 (Jan - Mar)'],
      ['Q2', 'Q2 (Apr - Jun)'],
      ['Q3', 'Q3 (Jul - Sep)'],
      ['Q4', 'Q4 (Oct - Dec)']
    ].map(function (pair) {
      return '<option value="' + pair[0] + '"' + (pair[0] === qVal ? ' selected' : '') + '>' + pair[1] + '</option>';
    }).join('');

    var inputStyle = 'width:100%;padding:8px 10px;border:1px solid #DAD6F5;border-radius:9px;background:#FFFFFF;color:#22254A;font-size:.86rem;';
    var labelStyle = 'display:block;font-size:.73rem;font-weight:700;color:#5B5E85;margin-bottom:4px;text-transform:uppercase;letter-spacing:.03em;';

    return '<div class="rb-fpdf-card" style="background:#FFFFFF;border:1px solid #DAD6F5;border-radius:16px;overflow:hidden;box-shadow:0 6px 22px rgba(91,79,233,.09);margin-bottom:14px;">' +
      '<div style="background:linear-gradient(120deg,#3730A3,#5B4FE9 55%,#0EAE9E);color:#FFFFFF;padding:12px 16px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;border-bottom:3px solid #FFB238;">' +
        '<div>' +
          '<div style="font-weight:800;font-size:.98rem;">Colour Fee Report PDFs</div>' +
          '<div style="font-size:.75rem;opacity:.9;">Weekly &middot; Monthly &middot; Quarterly &middot; Yearly statements for classes &amp; students</div>' +
        '</div>' +
        '<span style="background:rgba(255,255,255,.18);padding:4px 10px;border-radius:999px;font-size:.72rem;font-weight:700;">' + esc(coaching ? 'Batch Mode' : 'Class Mode') + '</span>' +
      '</div>' +
      '<div style="padding:14px 16px;">' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px;">' +
          '<div>' +
            '<label for="fpdf-period" style="' + labelStyle + '">Report Period</label>' +
            '<select id="fpdf-period" style="' + inputStyle + '">' +
              '<option value="week"' + (period === 'week' ? ' selected' : '') + '>Weekly (Mon - Sun)</option>' +
              '<option value="month"' + (period === 'month' ? ' selected' : '') + '>Monthly</option>' +
              '<option value="quarter"' + (period === 'quarter' ? ' selected' : '') + '>Quarterly (Q1 - Q4)</option>' +
              '<option value="year"' + (period === 'year' ? ' selected' : '') + '>Yearly (Jan - Dec)</option>' +
            '</select>' +
          '</div>' +
          '<div data-fpdf-group="week" style="' + (period === 'week' ? '' : 'display:none;') + '">' +
            '<label for="fpdf-week" style="' + labelStyle + '">Any Date in Week</label>' +
            '<input type="date" id="fpdf-week" value="' + esc(weekVal) + '" style="' + inputStyle + '">' +
          '</div>' +
          '<div data-fpdf-group="month" style="' + (period === 'month' ? '' : 'display:none;') + '">' +
            '<label for="fpdf-month" style="' + labelStyle + '">Month</label>' +
            '<input type="month" id="fpdf-month" value="' + esc(monthVal) + '" style="' + inputStyle + '">' +
          '</div>' +
          '<div data-fpdf-group="quarter" style="' + (period === 'quarter' ? '' : 'display:none;') + '">' +
            '<label for="fpdf-quarter" style="' + labelStyle + '">Quarter &amp; Year</label>' +
            '<div style="display:flex;gap:6px;">' +
              '<select id="fpdf-quarter" style="' + inputStyle + 'flex:1.3;">' + qOpts + '</select>' +
              '<input type="number" id="fpdf-qyear" value="' + esc(qYearVal) + '" min="2000" max="2100" style="' + inputStyle + 'flex:1;">' +
            '</div>' +
          '</div>' +
          '<div data-fpdf-group="year" style="' + (period === 'year' ? '' : 'display:none;') + '">' +
            '<label for="fpdf-year" style="' + labelStyle + '">Calendar Year</label>' +
            '<input type="number" id="fpdf-year" value="' + esc(yearVal) + '" min="2000" max="2100" style="' + inputStyle + '">' +
          '</div>' +
        '</div>' +
        '<div data-fpdf-group="week" style="' + (period === 'week' ? '' : 'display:none;') + 'background:#FFFBEB;border:1px solid #FDE68A;color:#92400E;padding:7px 10px;border-radius:8px;font-size:.76rem;margin-bottom:12px;">' +
          'Weekly reports match payments with an exact payment date (or receipt date). Legacy month-only entries without a date will be flagged in a note.' +
        '</div>' +
        '<div style="background:#F6F5FF;border:1px solid #E2DFFA;border-radius:12px;padding:12px;margin-bottom:10px;">' +
          '<div style="font-size:.8rem;font-weight:800;color:#4338CA;margin-bottom:8px;">Class / ' + esc(secLabel) + ' Fee Report</div>' +
          '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;align-items:end;">' +
            '<div><label for="fpdf-class" style="' + labelStyle + '">Class</label><select id="fpdf-class" style="' + inputStyle + '">' + classOpts + '</select></div>' +
            (sections.length ? '<div><label for="fpdf-section" style="' + labelStyle + '">' + esc(secLabel) + '</label><select id="fpdf-section" style="' + inputStyle + '">' + secOpts + '</select></div>' : '') +
            '<div><button type="button" id="fpdf-dl-class" style="width:100%;border:none;border-radius:9px;padding:9px 12px;background:linear-gradient(120deg,#4338CA,#5B4FE9);color:#FFFFFF;font-weight:700;font-size:.84rem;cursor:pointer;">Download Class PDF</button></div>' +
          '</div>' +
        '</div>' +
        '<div style="background:#F0FDFA;border:1px solid #CCFBF1;border-radius:12px;padding:12px;">' +
          '<div style="font-size:.8rem;font-weight:800;color:#0F766E;margin-bottom:8px;">Individual Student Fee Statement</div>' +
          '<div style="display:grid;grid-template-columns:minmax(180px,2fr) minmax(150px,1fr);gap:8px;align-items:end;">' +
            '<div><label for="fpdf-student" style="' + labelStyle + '">Student</label><select id="fpdf-student" style="' + inputStyle + '">' + (stuOpts || '<option value="">No students in filter</option>') + '</select></div>' +
            '<div><button type="button" id="fpdf-dl-student" style="width:100%;border:none;border-radius:9px;padding:9px 12px;background:linear-gradient(120deg,#0EAE9E,#0F766E);color:#FFFFFF;font-weight:700;font-size:.84rem;cursor:pointer;">Download Student PDF</button></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // ---------- 7. Shared jsPDF primitives & Colour PDF Generators ----------

  function setFill(doc, rgb) {
    doc.setFillColor(rgb[0], rgb[1], rgb[2]);
  }
  function setDraw(doc, rgb) {
    doc.setDrawColor(rgb[0], rgb[1], rgb[2]);
  }
  function setTxt(doc, rgb) {
    doc.setTextColor(rgb[0], rgb[1], rgb[2]);
  }

  function resolveJsPdfCtor(loadPdfLib) {
    var loadPromise = typeof loadPdfLib === 'function' ? Promise.resolve(loadPdfLib()) : Promise.resolve();
    return loadPromise.then(function (loaded) {
      if (loaded && typeof loaded.jsPDF === 'function') return loaded.jsPDF;
      if (typeof loaded === 'function') return loaded;
      var g = (typeof window !== 'undefined' && window.jspdf) ||
              (typeof globalThis !== 'undefined' && globalThis.jspdf) ||
              null;
      if (g && typeof g.jsPDF === 'function') return g.jsPDF;
      throw new Error('jsPDF library is not available');
    });
  }

  function shareOrSavePdf(doc, fname, title) {
    var canShare = typeof navigator !== 'undefined' &&
      typeof File === 'function' &&
      typeof navigator.canShare === 'function' &&
      typeof navigator.share === 'function';
    if (canShare) {
      try {
        var blob = doc.output('blob');
        var file = new File([blob], fname, { type: 'application/pdf' });
        if (navigator.canShare({ files: [file] })) {
          return navigator.share({ files: [file], title: title || fname }).catch(function (e) {
            if (e && e.name === 'AbortError') return;
            doc.save(fname);
          });
        }
      } catch (e) { /* fall through to doc.save */ }
    }
    doc.save(fname);
    return Promise.resolve();
  }

  function drawFancyBanner(doc, opts) {
    var o = opts || {};
    var inst = o.institute || {};
    var pageW = doc.internal.pageSize.getWidth();
    var primary = o.primaryRgb || [55, 48, 163];
    var accent = o.accentRgb || [14, 174, 158];
    var rightBand = [
      Math.min(255, primary[0] + 24),
      Math.min(255, primary[1] + 18),
      Math.min(255, primary[2] + 35)
    ];

    // Background band + subtle right shade + teal/accent + gold stripes
    setFill(doc, primary);
    doc.rect(0, 0, pageW, 33, 'F');
    setFill(doc, rightBand);
    doc.rect(pageW - 60, 0, 60, 33, 'F');
    setFill(doc, accent);
    doc.rect(0, 33, pageW, 2.4, 'F');
    setFill(doc, [255, 178, 56]);
    doc.rect(0, 35.4, pageW, 0.8, 'F');

    // Logo badge or monogram
    var textX = 14;
    var logo = safeLogoInfo(inst.logo);
    var instName = clean(inst.name || (o.isCoaching ? 'Coaching Center' : 'Roll Book'));
    if (logo) {
      setFill(doc, [255, 255, 255]);
      doc.roundedRect(12, 6, 21, 21, 3, 3, 'F');
      try {
        doc.addImage(logo.dataUrl, logo.fmt, 13.5, 7.5, 18, 18);
      } catch (e) { /* ignore corrupt image */ }
      textX = 37;
    } else {
      setFill(doc, [255, 255, 255]);
      doc.roundedRect(12, 7, 19, 19, 3, 3, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(15);
      setTxt(doc, primary);
      doc.text((instName[0] || 'R').toUpperCase(), 21.5, 19.5, { align: 'center' });
      textX = 35;
    }

    // Right-side pill badge
    var badgeReserve = 0;
    if (o.badgeText) {
      var bText = clean(o.badgeText).toUpperCase();
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      var bW = Math.min(54, Math.max(24, safeTextWidth(doc, bText, 7.8) + 10));
      var bX = pageW - 12 - bW;
      setFill(doc, accent);
      doc.roundedRect(bX, 8.5, bW, 7.5, 3.7, 3.7, 'F');
      setTxt(doc, [255, 255, 255]);
      doc.text(bText, bX + bW / 2, 13.5, { align: 'center' });
      badgeReserve = bW + 10;
    }

    var titleMaxW = pageW - textX - 14 - badgeReserve;
    setTxt(doc, [255, 255, 255]);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text(truncateForWidth(instName, titleMaxW, 14), textX, 13);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    setTxt(doc, [232, 230, 255]);
    doc.text(truncateForWidth(clean(o.title || ''), pageW - textX - 14, 10), textX, 19.5);

    if (o.subtitle) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      setTxt(doc, [215, 224, 255]);
      doc.text(truncateForWidth(clean(o.subtitle), pageW - textX - 14, 8), textX, 25);
    }

    var meta = ['Generated: ' + todayIso()];
    if (inst.phone) meta.push('Ph: ' + clean(inst.phone));
    if (inst.address) meta.push(clean(inst.address));
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    setTxt(doc, [199, 210, 254]);
    doc.text(truncateForWidth(meta.join('  |  '), pageW - textX - 14, 7.2), textX, 29.8);

    setTxt(doc, [34, 37, 74]);
    return 42;
  }

  function drawKpiCards(doc, y, cards, opts) {
    var list = Array.isArray(cards) ? cards : [];
    if (!list.length) return y;
    var o = opts || {};
    var pageW = doc.internal.pageSize.getWidth();
    var marginX = o.marginX || 14;
    var gap = o.gap || 3.2;
    var totalW = pageW - marginX * 2;
    var cardW = (totalW - gap * (list.length - 1)) / list.length;
    var hasSub = list.some(function (c) { return !!c.sub; });
    var cardH = o.height || (hasSub ? 21 : 18);

    list.forEach(function (c, i) {
      var x = marginX + i * (cardW + gap);
      var bg = c.bgRgb || [246, 245, 255];
      var accent = c.accentRgb || [91, 79, 233];
      var valRgb = c.valueRgb || accent;

      setFill(doc, bg);
      setDraw(doc, [218, 214, 245]);
      doc.setLineWidth(0.25);
      doc.roundedRect(x, y, cardW, cardH, 2.4, 2.4, 'FD');

      setFill(doc, accent);
      doc.rect(x + 1.5, y, cardW - 3, 1.8, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.6);
      setTxt(doc, [91, 94, 133]);
      doc.text(clean(c.label || '').toUpperCase(), x + cardW / 2, y + 6.2, { align: 'center' });

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(list.length >= 5 ? 10 : 11.2);
      setTxt(doc, valRgb);
      doc.text(truncateForWidth(clean(c.value), cardW - 2, list.length >= 5 ? 10 : 11.2), x + cardW / 2, y + 12.8, { align: 'center' });

      if (c.sub) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        setTxt(doc, [100, 116, 139]);
        doc.text(truncateForWidth(clean(c.sub), cardW - 2, 6.5), x + cardW / 2, y + 17.8, { align: 'center' });
      }
    });

    setTxt(doc, [34, 37, 74]);
    return y + cardH + 5.5;
  }

  function drawProgressBar(doc, x, y, w, h, pct, fillRgb, opts) {
    var o = opts || {};
    var p = Math.max(0, Math.min(100, Number(pct) || 0));
    var track = o.trackRgb || [226, 232, 240];
    var fill = fillRgb || [14, 174, 158];
    var r = Math.min(h / 2, 2);

    setFill(doc, track);
    doc.roundedRect(x, y, w, h, r, r, 'F');
    if (p > 0) {
      var fw = Math.min(w, Math.max(h, (w * p) / 100));
      setFill(doc, fill);
      doc.roundedRect(x, y, fw, h, r, r, 'F');
    }

    if (o.showLabel !== false) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(o.fontSize || 7.2);
      setTxt(doc, o.labelRgb || [51, 65, 85]);
      doc.text(Math.round(p) + '%', x + w + 2.5, y + h - 0.5);
    }
    setTxt(doc, [34, 37, 74]);
  }

  function drawColorTable(doc, startY, columns, rows, opts) {
    var o = opts || {};
    var pageW = doc.internal.pageSize.getWidth();
    var pageH = doc.internal.pageSize.getHeight();
    var marginX = o.marginX || 14;
    var tableW = columns.reduce(function (t, c) { return t + c.w; }, 0);
    var headH = o.headH || 8.5;
    var rowH = o.rowH || 7.6;
    var fontSize = o.fontSize || 7.8;
    var headRgb = o.headerRgb || [55, 48, 163];
    var bottomMargin = o.bottomMargin || 18;
    var y = startY;

    function drawHead() {
      setFill(doc, headRgb);
      doc.rect(marginX, y, tableW, headH, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(fontSize);
      setTxt(doc, [255, 255, 255]);
      var hx = marginX;
      columns.forEach(function (c) {
        var align = c.align || 'left';
        var tx = align === 'right' ? hx + c.w - 2 : (align === 'center' ? hx + c.w / 2 : hx + 2);
        doc.text(truncateForWidth(clean(c.label), c.w, fontSize), tx, y + 5.6, align === 'left' ? undefined : { align: align });
        hx += c.w;
      });
      y += headH;
      setTxt(doc, [34, 37, 74]);
    }

    if (y + headH + rowH > pageH - bottomMargin) {
      doc.addPage();
      y = 16;
    }
    drawHead();

    rows.forEach(function (row, rIdx) {
      if (y + rowH > pageH - bottomMargin) {
        doc.addPage();
        y = 16;
        if (o.repeatTitle) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8.5);
          setTxt(doc, headRgb);
          doc.text(clean(o.repeatTitle), marginX, y);
          y += 4;
        }
        drawHead();
      }

      var customBg = typeof o.rowBgFn === 'function' ? o.rowBgFn(row, rIdx) : null;
      if (customBg) {
        setFill(doc, customBg);
        doc.rect(marginX, y, tableW, rowH, 'F');
      } else if (rIdx % 2 === 1) {
        setFill(doc, [246, 247, 253]);
        doc.rect(marginX, y, tableW, rowH, 'F');
      } else {
        setFill(doc, [255, 255, 255]);
        doc.rect(marginX, y, tableW, rowH, 'F');
      }

      setDraw(doc, [226, 230, 245]);
      doc.setLineWidth(0.18);
      doc.line(marginX, y + rowH, marginX + tableW, y + rowH);

      var cx = marginX;
      columns.forEach(function (c, ci) {
        var cell = row[ci];
        var isObj = cell !== null && typeof cell === 'object';
        var align = (isObj && cell.align) || c.align || 'left';

        if (isObj && cell.pill) {
          var pText = clean(cell.pill.text || '');
          var pBg = cell.pill.bgRgb || [226, 232, 240];
          var pTxt = cell.pill.textRgb || [51, 65, 85];
          var pillW = Math.min(c.w - 3, Math.max(12, safeTextWidth(doc, pText, 6.4) + 5));
          var pillH = 4.6;
          var pillX = cx + (c.w - pillW) / 2;
          var pillY = y + (rowH - pillH) / 2;
          setFill(doc, pBg);
          doc.roundedRect(pillX, pillY, pillW, pillH, 2.2, 2.2, 'F');
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(6.4);
          setTxt(doc, pTxt);
          doc.text(pText, pillX + pillW / 2, pillY + 3.2, { align: 'center' });
        } else if (isObj && cell.bar) {
          var barW = Math.max(10, c.w - 14);
          var barH = 3.2;
          var barX = cx + 2;
          var barY = y + (rowH - barH) / 2;
          drawProgressBar(doc, barX, barY, barW, barH, cell.bar.pct, cell.bar.fillRgb, {
            showLabel: cell.bar.showLabel !== false,
            fontSize: 6.7
          });
        } else {
          var val = isObj ? cell.text : cell;
          doc.setFont('helvetica', (isObj && cell.bold) ? 'bold' : 'normal');
          doc.setFontSize(fontSize);
          setTxt(doc, (isObj && cell.color) ? cell.color : [34, 37, 74]);
          var tx = align === 'right' ? cx + c.w - 2 : (align === 'center' ? cx + c.w / 2 : cx + 2);
          doc.text(truncateForWidth(clean(val), c.w, fontSize), tx, y + rowH * 0.64, align === 'left' ? undefined : { align: align });
        }
        cx += c.w;
      });
      y += rowH;
    });

    setDraw(doc, headRgb);
    doc.setLineWidth(0.3);
    doc.line(marginX, y, marginX + tableW, y);
    setTxt(doc, [34, 37, 74]);
    return y;
  }

  function addFancyFooters(doc, label) {
    var count = doc.internal.getNumberOfPages();
    var pageW = doc.internal.pageSize.getWidth();
    var pageH = doc.internal.pageSize.getHeight();
    var footLabel = clean(label || 'Roll Book');

    for (var i = 1; i <= count; i++) {
      doc.setPage(i);
      setDraw(doc, [218, 214, 245]);
      doc.setLineWidth(0.3);
      doc.line(14, pageH - 12, pageW - 14, pageH - 12);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.4);
      setTxt(doc, [100, 105, 135]);
      doc.text(footLabel, 14, pageH - 7);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.4);
      setTxt(doc, [67, 56, 202]);
      doc.text('Page ' + i + ' of ' + count, pageW - 14, pageH - 7, { align: 'right' });
    }
  }

  // ---------- Generator A: Fancy Colour Report Card PDF ----------

  function downloadFancyReportCardPdf(opts) {
    var o = opts || {};
    var student = o.student || {};
    var exam = o.exam || { id: '', name: 'Exam', max: 100, date: '' };
    var allStudents = o.allStudents || (o.state && o.state.students) || [];
    var state = o.state || {};
    var inst = o.institute || state.institute || {};
    var coaching = !!o.isCoaching;

    return resolveJsPdfCtor(o.loadPdfLib).then(function (JsPdfCtor) {
      var data = buildReportCardData(student, exam, allStudents, state);
      var doc = new JsPdfCtor('p', 'mm', 'a4');
      var pageW = doc.internal.pageSize.getWidth();
      var pageH = doc.internal.pageSize.getHeight();
      var hasMarks = data.attemptedCount > 0 || data.absentCount > 0;
      var badgeText = !hasMarks ? 'PENDING' : (data.overallPassed ? 'PASSED' : 'NEEDS WORK');
      var accentRgb = !hasMarks ? [100, 116, 139] : (data.overallPassed ? [16, 185, 129] : [225, 29, 72]);

      var y = drawFancyBanner(doc, {
        institute: inst,
        title: 'STUDENT REPORT CARD',
        subtitle: (exam.name || 'Examination') + (exam.date ? '  |  Exam Date: ' + exam.date : ''),
        badgeText: badgeText,
        primaryRgb: [55, 48, 163],
        accentRgb: accentRgb,
        isCoaching: coaching
      });

      // Rounded Student Details card
      var cardH = coaching ? 25 : 29;
      setFill(doc, [246, 245, 255]);
      setDraw(doc, [218, 214, 245]);
      doc.setLineWidth(0.3);
      doc.roundedRect(14, y, pageW - 28, cardH, 3, 3, 'FD');
      setFill(doc, [91, 79, 233]);
      doc.rect(14, y + 2, 2.2, cardH - 4, 'F');

      var detailX = 20;
      var photo = safeLogoInfo(student.photo);
      if (photo) {
        try {
          setFill(doc, [255, 255, 255]);
          doc.roundedRect(19, y + 3.5, 19, 19, 2.2, 2.2, 'F');
          doc.addImage(photo.dataUrl, photo.fmt, 19.8, y + 4.3, 17.4, 17.4);
          detailX = 42;
        } catch (e) { /* skip invalid photo */ }
      }

      var grpText = groupLabelFor(student, coaching) || '-';
      var leftFields = [
        ['Student Name', student.name || '-'],
        [coaching ? 'Class / Batch' : 'Class / Section', grpText],
        ['Guardian', student.guardianName || '-']
      ];
      var rightFields = [
        ['ID No.', student.idNo || student.idCardNo || '-'],
        ['Date of Birth', student.dob || '-'],
        ['Exam Date', exam.date || '-']
      ];
      if (!coaching) {
        leftFields.splice(2, 0, ['Roll No.', student.rollNo !== undefined && student.rollNo !== null && String(student.rollNo).trim() !== '' ? String(student.rollNo) : '-']);
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      setTxt(doc, [34, 37, 74]);
      doc.text(truncateForWidth(clean(student.name || 'Student'), 90, 12), detailX, y + 7);

      var midX = pageW / 2 + 12;
      doc.setFontSize(8);
      var rowOffset = y + 12.8;
      var lineStep = 4.6;

      var subLeft = leftFields.slice(1);
      subLeft.forEach(function (pair, i) {
        doc.setFont('helvetica', 'bold'); setTxt(doc, [91, 94, 133]);
        doc.text(clean(pair[0]) + ':', detailX, rowOffset + i * lineStep);
        doc.setFont('helvetica', 'normal'); setTxt(doc, [34, 37, 74]);
        doc.text(truncateForWidth(clean(pair[1]), 62, 8), detailX + 26, rowOffset + i * lineStep);
      });
      rightFields.forEach(function (pair, i) {
        doc.setFont('helvetica', 'bold'); setTxt(doc, [91, 94, 133]);
        doc.text(clean(pair[0]) + ':', midX, rowOffset + i * lineStep);
        doc.setFont('helvetica', 'normal'); setTxt(doc, [34, 37, 74]);
        doc.text(truncateForWidth(clean(pair[1]), 52, 8), midX + 24, rowOffset + i * lineStep);
      });

      y += cardH + 5.5;

      // 5 KPI boxes
      y = drawKpiCards(doc, y, [
        {
          label: 'Total Marks',
          value: data.totalObtained + ' / ' + data.totalMax,
          sub: data.attemptedCount + ' attempted',
          accentRgb: [67, 56, 202],
          bgRgb: [238, 242, 255]
        },
        {
          label: 'Percentage',
          value: data.overallPct + '%',
          sub: data.gradeInfo.label,
          accentRgb: [14, 174, 158],
          bgRgb: [240, 253, 250]
        },
        {
          label: 'Grade',
          value: data.gradeInfo.grade,
          sub: data.gradeInfo.label,
          accentRgb: data.gradeInfo.rgb,
          bgRgb: data.gradeInfo.bgRgb
        },
        {
          label: 'Class Rank',
          value: data.rank ? ('#' + data.rank + ' / ' + data.rankOutOf) : '-',
          sub: data.rankOutOf > 0 ? ('among ' + data.rankOutOf) : 'N/A',
          accentRgb: [217, 119, 6],
          bgRgb: [255, 251, 235]
        },
        {
          label: 'Attendance',
          value: data.attPct !== null ? (data.attPct + '%') : '-',
          sub: data.attTotal > 0 ? (data.attPresent + '/' + data.attTotal + ' days') : 'No records',
          accentRgb: [71, 85, 105],
          bgRgb: [248, 250, 252]
        }
      ]);

      // Subjects table
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      setTxt(doc, [55, 48, 163]);
      doc.text('SUBJECT-WISE PERFORMANCE', 14, y);
      y += 3.5;

      var cols = [
        { label: 'Subject', w: 50 },
        { label: 'Obtained', w: 22, align: 'right' },
        { label: 'Max', w: 18, align: 'right' },
        { label: 'Performance', w: 48 },
        { label: 'Grade', w: 20, align: 'center' },
        { label: 'Result', w: 24, align: 'center' }
      ];

      var tRows = data.subjects.map(function (sub) {
        var gradePill = !sub.hasMark
          ? { text: '-', color: [148, 163, 184], align: 'center' }
          : (sub.isAbsent
            ? { pill: { text: 'AB', bgRgb: [255, 228, 230], textRgb: [190, 18, 60] } }
            : { pill: { text: sub.gradeInfo.grade, bgRgb: sub.gradeInfo.bgRgb, textRgb: sub.gradeInfo.rgb } });
        var statusPill = !sub.hasMark
          ? { text: '-', color: [148, 163, 184], align: 'center' }
          : (sub.isAbsent
            ? { pill: { text: 'ABSENT', bgRgb: [255, 228, 230], textRgb: [190, 18, 60] } }
            : (sub.passed
              ? { pill: { text: 'PASS', bgRgb: [209, 250, 229], textRgb: [5, 150, 105] } }
              : { pill: { text: 'FAIL', bgRgb: [255, 228, 230], textRgb: [225, 29, 72] } }));
        return [
          { text: sub.name, bold: true },
          { text: sub.displayMark, bold: true, color: sub.isAbsent ? [225, 29, 72] : [34, 37, 74] },
          { text: String(sub.max), color: [100, 116, 139] },
          { bar: { pct: sub.hasMark && !sub.isAbsent ? sub.pct : 0, fillRgb: sub.isAbsent ? [225, 29, 72] : (sub.gradeInfo ? sub.gradeInfo.rgb : [148, 163, 184]) } },
          gradePill,
          statusPill
        ];
      });

      y = drawColorTable(doc, y, cols, tRows, {
        headerRgb: [55, 48, 163],
        repeatTitle: 'SUBJECT-WISE PERFORMANCE (contd.)',
        bottomMargin: 22
      });
      y += 6;

      // Overall Performance bar card
      if (y > pageH - 68) { doc.addPage(); y = 18; }
      setFill(doc, [246, 245, 255]);
      setDraw(doc, [218, 214, 245]);
      doc.roundedRect(14, y, pageW - 28, 16, 2.5, 2.5, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.2);
      setTxt(doc, [55, 48, 163]);
      doc.text('OVERALL PERFORMANCE', 18, y + 6);
      if (data.absentCount > 0) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.4);
        setTxt(doc, [190, 18, 60]);
        doc.text('Absent in ' + data.absentCount + ' subject' + (data.absentCount > 1 ? 's' : ''), pageW - 18, y + 6, { align: 'right' });
      }
      drawProgressBar(doc, 18, y + 9.2, pageW - 52, 4.2, data.overallPct, data.gradeInfo.rgb, { fontSize: 7.8 });
      y += 21;

      // Remarks box
      var remBg = !hasMarks ? [248, 250, 252] : (data.overallPassed ? [236, 253, 245] : [255, 241, 242]);
      var remBorder = !hasMarks ? [203, 213, 225] : (data.overallPassed ? [167, 243, 208] : [254, 205, 211]);
      var remAccent = accentRgb;
      setFill(doc, remBg);
      setDraw(doc, remBorder);
      doc.roundedRect(14, y, pageW - 28, 18, 2.5, 2.5, 'FD');
      setFill(doc, remAccent);
      doc.rect(14, y + 2, 2, 14, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.8);
      setTxt(doc, remAccent);
      doc.text('TEACHER REMARKS', 19, y + 6.2);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.2);
      setTxt(doc, [30, 41, 59]);
      doc.text(clean(data.remarks), 19, y + 11.8, { maxWidth: pageW - 40 });
      y += 28;

      // Signature lines
      if (y > pageH - 28) { doc.addPage(); y = 28; }
      var sigY = Math.max(y + 10, pageH - 28);
      var sigLabels = [
        'Class Teacher',
        inst.principal ? (clean(inst.principal) + ' (Principal)') : 'Principal',
        'Parent / Guardian'
      ];
      var sigW = (pageW - 28 - 20) / 3;
      sigLabels.forEach(function (lbl, idx) {
        var sx = 14 + idx * (sigW + 10);
        setDraw(doc, [148, 163, 184]);
        doc.setLineWidth(0.3);
        doc.line(sx, sigY, sx + sigW, sigY);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.8);
        setTxt(doc, [71, 85, 105]);
        doc.text(truncateForWidth(lbl, sigW, 7.8), sx + sigW / 2, sigY + 4.5, { align: 'center' });
      });

      var instName = clean(inst.name || (coaching ? 'Coaching Center' : 'Roll Book'));
      addFancyFooters(doc, instName + '  |  Report Card - ' + clean(exam.name || 'Exam'));

      var fname = 'report-card-' + safeFileSlug(student.name) + '-' + safeFileSlug(exam.name) + '.pdf';
      return shareOrSavePdf(doc, fname, 'Report Card - ' + clean(student.name));
    });
  }

  // ---------- Generator B: Fancy Colour Class Fee Report PDF ----------

  function periodBadgeText(period) {
    var p = String(period || 'month').toLowerCase();
    if (p === 'week') return 'WEEKLY';
    if (p === 'quarter') return 'QUARTERLY';
    if (p === 'year') return 'YEARLY';
    return 'MONTHLY';
  }

  function downloadFancyClassFeesPdf(opts) {
    var o = opts || {};
    var students = Array.isArray(o.students) ? o.students : [];
    var range = o.range && o.range.start ? o.range : getPeriodRange('month', todayIso().slice(0, 7));
    var inst = o.institute || {};
    var coaching = !!o.isCoaching;
    var classLabel = o.classLabel || 'All Classes';
    var sectionLabel = o.sectionLabel || (coaching ? 'All Batches' : 'All Sections');
    var periodBadge = periodBadgeText(range.period);

    return resolveJsPdfCtor(o.loadPdfLib).then(function (JsPdfCtor) {
      var summary = computeClassPeriodFees(students, range, {
        classRateFn: o.classRateFn,
        feeReceipts: o.feeReceipts
      });
      var doc = new JsPdfCtor('p', 'mm', 'a4');
      var pageW = doc.internal.pageSize.getWidth();
      var pageH = doc.internal.pageSize.getHeight();

      var y = drawFancyBanner(doc, {
        institute: inst,
        title: 'CLASS FEE COLLECTION REPORT',
        subtitle: classLabel + '  |  ' + sectionLabel + '  |  ' + range.label,
        badgeText: periodBadge,
        primaryRgb: [49, 46, 129],
        accentRgb: [14, 174, 158],
        isCoaching: coaching
      });

      y = drawKpiCards(doc, y, [
        { label: 'Expected', value: moneyPdf(summary.expected), sub: summary.totalStudents + ' students', accentRgb: [67, 56, 202], bgRgb: [238, 242, 255] },
        { label: 'Collected', value: moneyPdf(summary.collected), sub: summary.paidCount + ' paid', accentRgb: [5, 150, 105], bgRgb: [236, 253, 245] },
        { label: 'Pending', value: moneyPdf(summary.pending), sub: summary.pendingCount + ' pending', accentRgb: [225, 29, 72], bgRgb: [255, 241, 242] },
        { label: 'Collection %', value: summary.pct + '%', sub: periodBadge, accentRgb: [14, 174, 158], bgRgb: [240, 253, 250] }
      ]);

      // Visual collection progress bar + status counts pill strip
      setFill(doc, [248, 250, 252]);
      setDraw(doc, [226, 232, 240]);
      doc.roundedRect(14, y, pageW - 28, 16, 2.5, 2.5, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      setTxt(doc, [71, 85, 105]);
      doc.text('COLLECTION PROGRESS', 18, y + 5.5);
      drawProgressBar(doc, 18, y + 8.5, 92, 4.2, summary.pct, [14, 174, 158], { fontSize: 7.4 });

      var pills = [
        { text: summary.paidCount + ' PAID', bg: [209, 250, 229], fg: [5, 150, 105] },
        { text: summary.partialCount + ' PARTIAL', bg: [254, 243, 199], fg: [180, 83, 9] },
        { text: summary.pendingCount + ' PENDING', bg: [255, 228, 230], fg: [190, 18, 60] }
      ];
      var px = pageW - 18;
      for (var pi = pills.length - 1; pi >= 0; pi--) {
        var pl = pills[pi];
        var pw = Math.max(19, safeTextWidth(doc, pl.text, 6.4) + 5);
        px -= pw;
        setFill(doc, pl.bg);
        doc.roundedRect(px, y + 6.5, pw, 5.2, 2.5, 2.5, 'F');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.4);
        setTxt(doc, pl.fg);
        doc.text(pl.text, px + pw / 2, y + 10, { align: 'center' });
        px -= 2.5;
      }
      y += 20;

      if (range.period === 'week' && summary.legacyNoteCount > 0) {
        setFill(doc, [255, 251, 235]);
        setDraw(doc, [253, 230, 138]);
        doc.roundedRect(14, y, pageW - 28, 10, 2, 2, 'FD');
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.2);
        setTxt(doc, [146, 64, 14]);
        doc.text(clean('Note: ' + summary.legacyNoteCount + ' student(s) have legacy month-only fee records in overlapping month(s) without an exact payment date.'), 17, y + 6.2, { maxWidth: pageW - 34 });
        y += 13.5;
      }

      // Colour-coded Student Table (strictly omits Roll No when isCoaching is truthy)
      var cols = coaching ? [
        { label: 'Student Name', w: 54 },
        { label: 'Class / Batch', w: 34 },
        { label: 'Expected', w: 24, align: 'right' },
        { label: 'Collected', w: 24, align: 'right' },
        { label: 'Pending', w: 24, align: 'right' },
        { label: 'Status', w: 22, align: 'center' }
      ] : [
        { label: 'Roll', w: 14, align: 'center' },
        { label: 'Student Name', w: 44 },
        { label: 'Class / Sec', w: 30 },
        { label: 'Expected', w: 24, align: 'right' },
        { label: 'Collected', w: 24, align: 'right' },
        { label: 'Pending', w: 24, align: 'right' },
        { label: 'Status', w: 22, align: 'center' }
      ];

      var tRows = summary.studentSummaries.map(function (item) {
        var s = item.student || {};
        var sm = statusMeta(item.status);
        var core = [
          { text: s.name || '-', bold: true },
          groupLabelFor(s, coaching) || '-',
          { text: moneyPdf(item.expected), align: 'right' },
          { text: moneyPdf(item.collected), align: 'right', color: item.collected > 0 ? [5, 150, 105] : [100, 116, 139] },
          { text: moneyPdf(item.pending), align: 'right', color: item.pending > 0 ? [190, 18, 60] : [100, 116, 139] },
          { pill: { text: sm.label, bgRgb: sm.bgRgb, textRgb: sm.rgb } }
        ];
        if (!coaching) {
          var rVal = s.rollNo !== undefined && s.rollNo !== null && String(s.rollNo).trim() !== '' ? String(s.rollNo) : '-';
          return [{ text: rVal, align: 'center', bold: true }].concat(core);
        }
        return core;
      });

      if (!tRows.length) {
        setFill(doc, [248, 250, 252]);
        doc.roundedRect(14, y, pageW - 28, 16, 2.5, 2.5, 'F');
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        setTxt(doc, [100, 116, 139]);
        doc.text('No students found in the selected filter.', pageW / 2, y + 9.5, { align: 'center' });
        y += 20;
      } else {
        y = drawColorTable(doc, y, cols, tRows, {
          headerRgb: [49, 46, 129],
          repeatTitle: 'CLASS FEE COLLECTION REPORT (contd.)',
          bottomMargin: 24
        });
      }

      // Total Row Banner
      if (y + 15 > pageH - 20) { doc.addPage(); y = 18; }
      y += 4;
      setFill(doc, [49, 46, 129]);
      doc.roundedRect(14, y, pageW - 28, 10.5, 2, 2, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      setTxt(doc, [255, 255, 255]);
      doc.text('TOTAL (' + summary.totalStudents + ' students)', 18, y + 6.7);
      doc.text(
        'Exp: ' + moneyPdf(summary.expected) + '  |  Col: ' + moneyPdf(summary.collected) + '  |  Pend: ' + moneyPdf(summary.pending) + '  (' + summary.pct + '%)',
        pageW - 18, y + 6.7, { align: 'right' }
      );
      y += 22;

      // Signature footer
      if (y > pageH - 24) { doc.addPage(); y = 26; }
      var sigY = Math.max(y + 4, pageH - 26);
      setDraw(doc, [148, 163, 184]);
      doc.setLineWidth(0.3);
      doc.line(pageW - 70, sigY, pageW - 14, sigY);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.8);
      setTxt(doc, [71, 85, 105]);
      doc.text('Authorised Signatory', pageW - 42, sigY + 4.5, { align: 'center' });

      var instName = clean(inst.name || (coaching ? 'Coaching Center' : 'Roll Book'));
      addFancyFooters(doc, instName + '  |  ' + periodBadge + ' Fee Report - ' + range.label);

      var fname = 'fees-' + safeFileSlug(range.period) + '-' + safeFileSlug(range.start) + '-' + safeFileSlug(classLabel) + '-' + safeFileSlug(sectionLabel) + '.pdf';
      return shareOrSavePdf(doc, fname, periodBadge + ' Fee Report - ' + classLabel);
    });
  }

  // ---------- Generator C: Fancy Colour Individual Student Fee Statement PDF ----------

  function downloadFancyStudentFeesPdf(opts) {
    var o = opts || {};
    var student = o.student || {};
    var range = o.range && o.range.start ? o.range : getPeriodRange('month', todayIso().slice(0, 7));
    var inst = o.institute || {};
    var coaching = !!o.isCoaching;
    var periodBadge = periodBadgeText(range.period);
    var baseRate = studentMonthlyRate(student, o.classRateFn);

    return resolveJsPdfCtor(o.loadPdfLib).then(function (JsPdfCtor) {
      var summary = computeStudentPeriodFees(student, range, {
        classRateFn: o.classRateFn,
        feeReceipts: o.feeReceipts
      });
      var doc = new JsPdfCtor('p', 'mm', 'a4');
      var pageW = doc.internal.pageSize.getWidth();
      var pageH = doc.internal.pageSize.getHeight();

      var y = drawFancyBanner(doc, {
        institute: inst,
        title: 'STUDENT FEE STATEMENT',
        subtitle: (student.name || 'Student') + '  |  ' + range.label,
        badgeText: periodBadge,
        primaryRgb: [67, 56, 202],
        accentRgb: [14, 174, 158],
        isCoaching: coaching
      });

      // Rounded Student Profile card
      var pCardH = 23;
      setFill(doc, [240, 253, 250]);
      setDraw(doc, [153, 246, 228]);
      doc.setLineWidth(0.3);
      doc.roundedRect(14, y, pageW - 28, pCardH, 3, 3, 'FD');
      setFill(doc, [14, 174, 158]);
      doc.rect(14, y + 2, 2.2, pCardH - 4, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11.5);
      setTxt(doc, [15, 118, 110]);
      doc.text(truncateForWidth(clean(student.name || 'Student'), 110, 11.5), 20, y + 6.8);

      var leftInfo = [
        [coaching ? 'Class / Batch' : 'Class / Section', groupLabelFor(student, coaching) || '-'],
        ['Guardian', student.guardianName || '-']
      ];
      var rightInfo = [
        ['Phone', studentPhone(student) || '-'],
        ['Monthly Fee', baseRate > 0 ? moneyPdf(baseRate) : 'Not set']
      ];
      if (!coaching) {
        rightInfo.unshift(['Roll No.', student.rollNo !== undefined && student.rollNo !== null && String(student.rollNo).trim() !== '' ? String(student.rollNo) : '-']);
      }

      doc.setFontSize(7.8);
      leftInfo.forEach(function (pair, i) {
        doc.setFont('helvetica', 'bold'); setTxt(doc, [91, 94, 133]);
        doc.text(pair[0] + ':', 20, y + 12.6 + i * 4.7);
        doc.setFont('helvetica', 'normal'); setTxt(doc, [30, 41, 59]);
        doc.text(truncateForWidth(clean(pair[1]), 62, 7.8), 46, y + 12.6 + i * 4.7);
      });
      var rx = pageW / 2 + 12;
      var rStep = rightInfo.length >= 3 ? 4.3 : 4.7;
      var rStart = rightInfo.length >= 3 ? y + 10.6 : y + 12.6;
      rightInfo.forEach(function (pair, i) {
        doc.setFont('helvetica', 'bold'); setTxt(doc, [91, 94, 133]);
        doc.text(pair[0] + ':', rx, rStart + i * rStep);
        doc.setFont('helvetica', 'normal'); setTxt(doc, [30, 41, 59]);
        doc.text(truncateForWidth(clean(pair[1]), 50, 7.8), rx + 23, rStart + i * rStep);
      });
      y += pCardH + 5.5;

      // 4 KPI cards
      y = drawKpiCards(doc, y, [
        { label: 'Expected', value: moneyPdf(summary.expected), accentRgb: [67, 56, 202], bgRgb: [238, 242, 255] },
        { label: 'Paid', value: moneyPdf(summary.collected), accentRgb: [5, 150, 105], bgRgb: [236, 253, 245] },
        { label: 'Pending', value: moneyPdf(summary.pending), accentRgb: [225, 29, 72], bgRgb: [255, 241, 242] },
        { label: 'Paid %', value: summary.pct + '%', accentRgb: [14, 174, 158], bgRgb: [240, 253, 250] }
      ]);

      // Progress bar
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      setTxt(doc, [71, 85, 105]);
      doc.text('PAYMENT PROGRESS', 14, y + 3);
      drawProgressBar(doc, 14, y + 5.2, pageW - 42, 4.2, summary.pct, summary.pct >= 100 ? [5, 150, 105] : [14, 174, 158], { fontSize: 7.6 });
      y += 14;

      // Legacy-data warning box if set
      if (summary.legacyNote) {
        setFill(doc, [255, 251, 235]);
        setDraw(doc, [253, 230, 138]);
        doc.roundedRect(14, y, pageW - 28, 12, 2, 2, 'FD');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.2);
        setTxt(doc, [146, 64, 14]);
        doc.text('LEGACY DATA NOTE: ' + clean(summary.legacyNote), 17, y + 5.2, { maxWidth: pageW - 34 });
        y += 16;
      }

      // Period breakdown table (182mm total)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      setTxt(doc, [15, 118, 110]);
      doc.text('FEE BREAKDOWN - ' + clean(range.label).toUpperCase(), 14, y);
      y += 3.5;

      if (!summary.rows.length) {
        setFill(doc, [248, 250, 252]);
        setDraw(doc, [226, 232, 240]);
        doc.roundedRect(14, y, pageW - 28, 16, 2.5, 2.5, 'FD');
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        setTxt(doc, [100, 116, 139]);
        doc.text('No fee payments recorded within this period.', pageW / 2, y + 9.5, { align: 'center' });
        y += 22;
      } else {
        var cols = [
          { label: 'Month / Period', w: 32 },
          { label: 'Paid Date', w: 26, align: 'center' },
          { label: 'Expected', w: 24, align: 'right' },
          { label: 'Paid', w: 24, align: 'right' },
          { label: 'Pending', w: 24, align: 'right' },
          { label: 'Status', w: 22, align: 'center' },
          { label: 'Note', w: 30 }
        ];
        var tRows = summary.rows.map(function (row) {
          var sm = statusMeta(row.status);
          return [
            { text: formatMonthShort(row.month), bold: true },
            { text: row.date || '-', align: 'center', color: row.date ? [30, 41, 59] : [148, 163, 184] },
            { text: moneyPdf(row.expected), align: 'right' },
            { text: moneyPdf(row.paid), align: 'right', color: row.paid > 0 ? [5, 150, 105] : [100, 116, 139] },
            { text: moneyPdf(row.pending), align: 'right', color: row.pending > 0 ? [190, 18, 60] : [100, 116, 139] },
            { pill: { text: sm.label, bgRgb: sm.bgRgb, textRgb: sm.rgb } },
            { text: row.note || '-', color: [100, 116, 139] }
          ];
        });
        y = drawColorTable(doc, y, cols, tRows, {
          headerRgb: [15, 118, 110],
          repeatTitle: 'FEE BREAKDOWN (contd.)',
          bottomMargin: 24
        });
        y += 6;
      }

      // Summary Totals Box
      if (y + 24 > pageH - 22) { doc.addPage(); y = 18; }
      var overallMeta = statusMeta(summary.status);
      setFill(doc, [246, 245, 255]);
      setDraw(doc, [91, 79, 233]);
      doc.setLineWidth(0.35);
      doc.roundedRect(pageW - 96, y, 82, 24, 2.5, 2.5, 'FD');

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.2);
      setTxt(doc, [71, 85, 105]);
      doc.text('Total Expected:', pageW - 91, y + 6.5);
      doc.text('Total Paid:', pageW - 91, y + 12.2);
      doc.setFont('helvetica', 'bold');
      setTxt(doc, [34, 37, 74]);
      doc.text(moneyPdf(summary.expected), pageW - 19, y + 6.5, { align: 'right' });
      setTxt(doc, [5, 150, 105]);
      doc.text(moneyPdf(summary.collected), pageW - 19, y + 12.2, { align: 'right' });

      setDraw(doc, [218, 214, 245]);
      doc.line(pageW - 91, y + 14.8, pageW - 19, y + 14.8);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      setTxt(doc, summary.pending > 0 ? [190, 18, 60] : [5, 150, 105]);
      doc.text('Balance Due:', pageW - 91, y + 20);
      doc.text(moneyPdf(summary.pending), pageW - 19, y + 20, { align: 'right' });

      // Status pill next to totals box
      setFill(doc, overallMeta.bgRgb);
      doc.roundedRect(14, y + 6, 36, 10, 4, 4, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      setTxt(doc, overallMeta.rgb);
      doc.text(overallMeta.label, 32, y + 12.2, { align: 'center' });

      y += 32;
      if (y > pageH - 22) { doc.addPage(); y = 26; }
      var sigY = Math.max(y + 4, pageH - 26);
      setDraw(doc, [148, 163, 184]);
      doc.setLineWidth(0.3);
      doc.line(pageW - 70, sigY, pageW - 14, sigY);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.8);
      setTxt(doc, [71, 85, 105]);
      doc.text('Authorised Signatory', pageW - 42, sigY + 4.5, { align: 'center' });

      var instName = clean(inst.name || (coaching ? 'Coaching Center' : 'Roll Book'));
      addFancyFooters(doc, instName + '  |  Student Fee Statement - ' + clean(student.name || 'Student'));

      var fname = 'fee-statement-' + safeFileSlug(student.name) + '-' + safeFileSlug(range.period) + '-' + safeFileSlug(range.start) + '.pdf';
      return shareOrSavePdf(doc, fname, 'Fee Statement - ' + clean(student.name));
    });
  }

  return {
    // Grading & period helpers
    gradeForPct: gradeForPct,
    getPeriodRange: getPeriodRange,
    // Fee computation
    computeStudentPeriodFees: computeStudentPeriodFees,
    computeClassPeriodFees: computeClassPeriodFees,
    // Report Card & Fees Panel HTML
    buildReportCardData: buildReportCardData,
    renderReportCardHtml: renderReportCardHtml,
    renderFeesPdfPanelHtml: renderFeesPdfPanelHtml,
    // Shared PDF primitives (also useful for extensions & tests)
    drawFancyBanner: drawFancyBanner,
    drawKpiCards: drawKpiCards,
    drawProgressBar: drawProgressBar,
    drawColorTable: drawColorTable,
    addFancyFooters: addFancyFooters,
    // Fancy Colour PDF Generators
    downloadFancyReportCardPdf: downloadFancyReportCardPdf,
    downloadFancyClassFeesPdf: downloadFancyClassFeesPdf,
    downloadFancyStudentFeesPdf: downloadFancyStudentFeesPdf,
    // Safe utilities exposed for callers/tests
    _clean: clean,
    _moneyPdf: moneyPdf,
    _esc: esc,
    _safeLogoInfo: safeLogoInfo
  };
});
