/* Roll Book — Fingerprint-Based Student Attendance Engine (zero dependencies).
 * Security-first, honest biometric attendance module using Web Crypto AES-256-GCM
 * template encryption, class+section indexed lookup, pluggable scanner bridges,
 * strict session isolation, and DB-write-first verification.
 *
 * Exposes window.RBFingerprint in browsers and module.exports in Node.js.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.RBFingerprint = api;
  } else if (typeof self !== 'undefined') {
    self.RBFingerprint = api;
  } else if (root && typeof root === 'object') {
    root.RBFingerprint = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  // ---------- 1. CONSTANTS & EXACT ERROR MESSAGES ----------

  var DEFAULT_SESSION_MINUTES = 20;
  var AUDIT_CAP = 300;
  var MIN_PASSPHRASE_LEN = 6;
  var PBKDF2_ITERATIONS = 120000;
  var VAULT_SENTINEL = 'RB_FP_VAULT_OK';
  var SALT_BYTES = 16;
  var IV_BYTES = 12;
  var SECUGEN_MATCH_THRESHOLD = 100;
  var MANTRA_MATCH_THRESHOLD = 1400;
  var SESSION_DURATIONS = [15, 20, 25, 30];

  var FINGERS = [
    'Right Index',
    'Right Thumb',
    'Left Index',
    'Left Thumb',
    'Right Middle',
    'Left Middle'
  ];

  var MESSAGES = {
    unregistered: 'Fingerprint not registered.',
    invalid: 'Unable to verify fingerprint. Try again.',
    duplicate: 'Attendance already marked.',
    disconnected: 'Fingerprint scanner disconnected.',
    dbFail: 'Database connection failure — attendance was NOT saved. Please retry.',
    wrongGroup: 'Wrong class or section — attendance cannot be marked outside this session.',
    closed: 'Attendance session closed.',
    expired: 'Session timer expired — attendance session closed automatically.'
  };

  var SCANNER_MODES = [
    { id: 'secugen-webapi', label: 'SecuGen WebAPI (USB/OTG)', defaultUrl: 'https://localhost:8443' },
    { id: 'mantra-local', label: 'Mantra MFS100 Local Service', defaultUrl: 'https://localhost:8003' },
    { id: 'generic-bridge', label: 'Generic RD / WebAPI Bridge', defaultUrl: 'https://localhost:8443' },
    { id: 'demo-simulator', label: 'Demo Test Mode (Simulator Only)', defaultUrl: '' }
  ];

  var RAW_IMAGE_KEYS = {
    rawimage: true,
    image: true,
    imagedata: true,
    bitmap: true,
    bitmapdata: true,
    bmp: true,
    bmpbase64: true,
    png: true,
    jpg: true,
    jpeg: true,
    wsq: true,
    raw: true,
    rawdata: true,
    img: true
  };

  var CONSENT_REQUIRED_MSG = 'Parental / guardian consent is required before registering a fingerprint.';
  var DATA_IMAGE_RE = /^data:image\//i;

  // ---------- SMALL UTILITIES ----------

  function defaultEsc(s) {
    if (s === undefined || s === null) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pickEsc(esc) {
    return typeof esc === 'function' ? esc : defaultEsc;
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function normalizeGroupKey(cls, stream, section) {
    return String(cls || '') + '|' + String(stream || '') + '|' + String(section || '');
  }

  function formatGroupTitle(cls, stream, section, isCoaching) {
    var c = String(cls || '').trim();
    var st = String(stream || '').trim();
    var sec = String(section || '').trim();
    var prefix = c ? ('Class ' + c + (st && !isCoaching ? ' ' + st : '')) : 'Selected Group';
    if (!sec) return prefix;
    var secLabel = isCoaching && !/^batch\b/i.test(sec) ? ('Batch ' + sec) : sec;
    return prefix + ' — ' + secLabel;
  }

  function formatTimer(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var mins = Math.floor(s / 60);
    var rem = s % 60;
    return (mins < 10 ? '0' + mins : String(mins)) + ':' + (rem < 10 ? '0' + rem : String(rem));
  }

  function formatShortTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var h = d.getHours();
    var m = d.getMinutes();
    var s = d.getSeconds();
    return (h < 10 ? '0' + h : h) + ':' + (m < 10 ? '0' + m : m) + ':' + (s < 10 ? '0' + s : s);
  }

  function formatShortDate(iso) {
    if (!iso) return '';
    var s = String(iso);
    return s.length >= 10 ? s.slice(0, 10) : s;
  }

  function getCrypto() {
    var c = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (!c && typeof window !== 'undefined') c = window.crypto;
    return c || null;
  }

  function getSubtle() {
    var c = getCrypto();
    if (!c || !c.subtle) {
      throw new Error('Web Crypto API is unavailable in this browser or context (HTTPS required).');
    }
    return c.subtle;
  }

  function randomBytes(len) {
    var arr = new Uint8Array(len);
    var c = getCrypto();
    if (c && typeof c.getRandomValues === 'function') {
      c.getRandomValues(arr);
    } else {
      throw new Error('Cryptographically secure random generator is unavailable.');
    }
    return arr;
  }

  function genId(prefix) {
    var rnd = randomBytes(6);
    var hex = '';
    for (var i = 0; i < rnd.length; i++) {
      var h = rnd[i].toString(16);
      hex += h.length === 1 ? '0' + h : h;
    }
    return String(prefix || 'fp') + '_' + Date.now().toString(36) + '_' + hex;
  }

  function utf8Encode(str) {
    var s = str === undefined || str === null ? '' : String(str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
          out.push(
            0xf0 | (code >> 18),
            0x80 | ((code >> 12) & 0x3f),
            0x80 | ((code >> 6) & 0x3f),
            0x80 | (code & 0x3f)
          );
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else if (code >= 0xd800 && code <= 0xdfff) {
        out.push(0xef, 0xbf, 0xbd);
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder().decode(bytes);
    }
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return decodeURIComponent(escape(out));
  }

  function bytesToBase64(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof btoa === 'function') {
      var chunk = 0x8000;
      var parts = [];
      for (var i = 0; i < u8.length; i += chunk) {
        parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + chunk)));
      }
      return btoa(parts.join(''));
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(u8).toString('base64');
    }
    throw new Error('Base64 encoder is unavailable.');
  }

  function base64ToBytes(b64) {
    if (typeof b64 !== 'string' || !b64) {
      throw new Error('Invalid base64 input.');
    }
    if (typeof atob === 'function') {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      var buf = Buffer.from(b64, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('Base64 decoder is unavailable.');
  }

  function getAttendanceStatus(rec) {
    if (!rec) return '';
    if (typeof rec === 'string') return rec;
    if (typeof rec === 'object' && rec.status) return String(rec.status);
    return '';
  }

  function stripRawImageFields(obj) {
    if (!obj || typeof obj !== 'object') return {};
    var clean = {};
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (RAW_IMAGE_KEYS[k.toLowerCase()]) continue;
      clean[k] = obj[k];
    }
    return clean;
  }

  // ---------- 2. DEVICE CAPABILITY CHECKER ----------

  async function detectCapabilities() {
    var c = getCrypto();
    var webCrypto = !!(c && c.subtle);
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? String(navigator.userAgent) : '';
    var isAndroid = /Android/i.test(ua);
    var isMobile = /Android|iPhone|iPad|iPod/i.test(ua);
    var platformAuth = false;

    try {
      var pkc = (typeof window !== 'undefined' && window.PublicKeyCredential)
        ? window.PublicKeyCredential
        : (typeof globalThis !== 'undefined' ? globalThis.PublicKeyCredential : null);
      if (pkc && typeof pkc.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
        platformAuth = !!(await pkc.isUserVerifyingPlatformAuthenticatorAvailable());
      }
    } catch (err) {
      platformAuth = false;
    }

    var note = 'Built-in Android/iOS fingerprint sensors verify only the teacher or device owner '
      + 'and cannot identify arbitrary students (1:N). An external USB/OTG or Wi-Fi fingerprint '
      + 'scanner with an RD/WebAPI bridge service is required for multi-student attendance identification.';

    return {
      webCrypto: webCrypto,
      platformAuth: platformAuth,
      isAndroid: isAndroid,
      isMobile: isMobile,
      note: note
    };
  }

  // ---------- 3. WEB CRYPTO AES-256-GCM TEMPLATE ENCRYPTION ----------

  async function createKeyFromPassphrase(passphrase, saltB64) {
    if (typeof passphrase !== 'string' || !passphrase) {
      throw new Error('Passphrase is required.');
    }
    if (!saltB64 && passphrase.length < MIN_PASSPHRASE_LEN) {
      throw new Error('Passphrase must be at least ' + MIN_PASSPHRASE_LEN + ' characters.');
    }
    var subtle = getSubtle();
    var saltBytes = saltB64 ? base64ToBytes(saltB64) : randomBytes(SALT_BYTES);
    var finalSaltB64 = saltB64 || bytesToBase64(saltBytes);

    var baseKey = await subtle.importKey(
      'raw',
      utf8Encode(passphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    var key = await subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    return { key: key, saltB64: finalSaltB64 };
  }

  async function encryptRawString(key, plaintext) {
    var subtle = getSubtle();
    var iv = randomBytes(IV_BYTES);
    var cipherBuf = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      utf8Encode(plaintext)
    );
    return {
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  async function decryptRawString(key, encObj) {
    if (!encObj || !encObj.iv || !encObj.ct) {
      throw new Error('Encrypted payload is missing iv or ciphertext.');
    }
    var subtle = getSubtle();
    var plainBuf = await subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(encObj.iv) },
      key,
      base64ToBytes(encObj.ct)
    );
    return utf8Decode(new Uint8Array(plainBuf));
  }

  async function initVault(state, passphrase, opts) {
    ensureFpState(state);
    if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LEN) {
      throw new Error('Passphrase must be at least ' + MIN_PASSPHRASE_LEN + ' characters.');
    }
    var derived = await createKeyFromPassphrase(passphrase);
    var sentinelEnc = await encryptRawString(derived.key, VAULT_SENTINEL);
    var prev = (state.fpMeta && typeof state.fpMeta === 'object') ? state.fpMeta : {};
    var o = opts && typeof opts === 'object' ? opts : {};

    state.fpMeta = {
      version: 1,
      salt: derived.saltB64,
      checkIv: sentinelEnc.iv,
      checkCt: sentinelEnc.ct,
      scannerMode: o.scannerMode || prev.scannerMode || 'secugen-webapi',
      bridgeUrl: o.bridgeUrl !== undefined ? String(o.bridgeUrl) : String(prev.bridgeUrl || ''),
      updatedAt: new Date().toISOString()
    };

    return { ok: true, key: derived.key, meta: state.fpMeta };
  }

  async function unlockVault(state, passphrase) {
    ensureFpState(state);
    var meta = state.fpMeta;
    if (!meta || !meta.salt || !meta.checkIv || !meta.checkCt) {
      return { ok: false, key: null, error: 'Fingerprint vault is not initialized.' };
    }
    if (typeof passphrase !== 'string' || !passphrase) {
      return { ok: false, key: null, error: 'Passphrase is required.' };
    }
    try {
      var derived = await createKeyFromPassphrase(passphrase, meta.salt);
      var check = await decryptRawString(derived.key, { iv: meta.checkIv, ct: meta.checkCt });
      if (check !== VAULT_SENTINEL) {
        return { ok: false, key: null, error: 'Incorrect vault passphrase.' };
      }
      return { ok: true, key: derived.key, error: null };
    } catch (err) {
      return { ok: false, key: null, error: 'Incorrect vault passphrase.' };
    }
  }

  function isCustomPassphraseVault(state) {
    var meta = state && state.fpMeta && typeof state.fpMeta === 'object' ? state.fpMeta : null;
    return !!(meta && meta.salt && meta.checkIv && meta.checkCt && !meta.autoKey);
  }

  async function ensureAutoVault(state, opts) {
    ensureFpState(state);
    if (isCustomPassphraseVault(state)) {
      return { ok: false, key: null, created: false, needsPassphrase: true, error: 'Enter your custom vault passphrase to unlock.' };
    }
    var subtle = getSubtle();
    var prev = (state.fpMeta && typeof state.fpMeta === 'object') ? state.fpMeta : {};
    var o = opts && typeof opts === 'object' ? opts : {};

    if (prev.autoKey) {
      try {
        var existingBytes = base64ToBytes(prev.autoKey);
        var existingKey = await subtle.importKey('raw', existingBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        if (prev.checkIv && prev.checkCt) {
          var check = await decryptRawString(existingKey, { iv: prev.checkIv, ct: prev.checkCt });
          if (check !== VAULT_SENTINEL) throw new Error('Vault check failed');
        }
        return { ok: true, key: existingKey, meta: prev, created: false, needsPassphrase: false, mode: 'auto' };
      } catch (e) {
        return { ok: false, key: null, created: false, needsPassphrase: false, error: 'Stored vault key could not be loaded.' };
      }
    }

    // Zero-setup per-school random AES-256-GCM key so templates are encrypted without forcing a passphrase prompt.
    var rawKey = randomBytes(32);
    var newKey = await subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    var sentinelEnc = await encryptRawString(newKey, VAULT_SENTINEL);
    state.fpMeta = {
      version: 1,
      mode: 'auto',
      autoKey: bytesToBase64(rawKey),
      checkIv: sentinelEnc.iv,
      checkCt: sentinelEnc.ct,
      scannerMode: o.scannerMode || prev.scannerMode || 'secugen-webapi',
      bridgeUrl: o.bridgeUrl !== undefined ? String(o.bridgeUrl) : String(prev.bridgeUrl || ''),
      updatedAt: new Date().toISOString()
    };
    return { ok: true, key: newKey, meta: state.fpMeta, created: true, needsPassphrase: false, mode: 'auto' };
  }

  async function autoDetectScanner(opts) {
    var o = opts && typeof opts === 'object' ? opts : {};
    var timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 1500;
    var candidates = [];
    function pushUnique(mode, bridgeUrl, label) {
      if (!mode || mode === 'demo-simulator') return;
      var url = String(bridgeUrl || '').trim();
      if (!url) return;
      for (var i = 0; i < candidates.length; i++) {
        if (candidates[i].mode === mode && candidates[i].bridgeUrl === url) return;
      }
      candidates.push({ mode: mode, bridgeUrl: url, label: label || mode });
    }
    if (o.preferredMode && o.preferredMode !== 'demo-simulator') {
      var prefDef = SCANNER_MODES.filter(function (m) { return m.id === o.preferredMode; })[0];
      pushUnique(o.preferredMode, o.preferredUrl || (prefDef && prefDef.defaultUrl) || '', prefDef ? prefDef.label : o.preferredMode);
    }
    pushUnique('secugen-webapi', 'https://localhost:8443', 'SecuGen WebAPI (USB/OTG)');
    pushUnique('mantra-local', 'https://localhost:8003', 'Mantra MFS100 Local Service');

    var probePromises = candidates.map(function (c) {
      var chk = validateBridgeUrl(c.bridgeUrl);
      if (!chk.ok) return Promise.resolve(null);
      var adapter;
      try {
        adapter = createScannerAdapter({ mode: c.mode, bridgeUrl: c.bridgeUrl, fetchImpl: o.fetchImpl || o.fetchFn });
      } catch (e) {
        return Promise.resolve(null);
      }
      var timer;
      var timeoutP = new Promise(function (resolve) {
        timer = setTimeout(function () { resolve(null); }, timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      });
      var checkP = Promise.resolve().then(function () { return adapter.checkStatus(); }).then(function (st) {
        clearTimeout(timer);
        if (st && st.ok) return { ok: true, mode: c.mode, bridgeUrl: c.bridgeUrl, label: c.label };
        return null;
      }).catch(function () {
        clearTimeout(timer);
        return null;
      });
      return Promise.race([checkP, timeoutP]);
    });

    var results = await Promise.all(probePromises);
    for (var r = 0; r < results.length; r++) {
      if (results[r] && results[r].ok) return results[r];
    }
    return { ok: false, error: 'No USB fingerprint scanner detected.' };
  }

  async function encryptTemplate(key, templateObj) {
    if (!key) throw new Error('Encryption key is required.');
    if (!templateObj || typeof templateObj !== 'object') {
      throw new Error('Template object is required.');
    }
    var stripped = stripRawImageFields(templateObj);
    var rawTpl = stripped.template !== undefined && stripped.template !== null ? String(stripped.template) : '';
    if (!rawTpl) {
      throw new Error('Template data is empty.');
    }
    if (DATA_IMAGE_RE.test(rawTpl.trim())) {
      throw new Error('Raw fingerprint images cannot be encrypted or stored. Provide a minutiae template.');
    }
    // Whitelist strictly non-image template fields.
    var payload = {
      template: rawTpl,
      format: stripped.format ? String(stripped.format) : '',
      finger: stripped.finger ? String(stripped.finger) : '',
      studentId: stripped.studentId ? String(stripped.studentId) : ''
    };
    return await encryptRawString(key, JSON.stringify(payload));
  }

  async function decryptTemplate(key, encObj) {
    if (!key) throw new Error('Decryption key is required.');
    var json = await decryptRawString(key, encObj);
    var parsed = JSON.parse(json);
    var stripped = stripRawImageFields(parsed);
    return {
      template: stripped.template !== undefined && stripped.template !== null ? String(stripped.template) : '',
      format: stripped.format ? String(stripped.format) : '',
      finger: stripped.finger ? String(stripped.finger) : '',
      studentId: stripped.studentId ? String(stripped.studentId) : ''
    };
  }

  // ---------- 4. INDEXED TEMPLATE STORE & CLASS+SECTION FILTERING ----------

  function ensureFpState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('State object is required.');
    }
    if (state.fpMeta === undefined || (state.fpMeta !== null && typeof state.fpMeta !== 'object')) {
      state.fpMeta = null;
    }
    if (!state.fpTemplates || typeof state.fpTemplates !== 'object' || Array.isArray(state.fpTemplates)) {
      state.fpTemplates = {};
    }
    if (!state.fpIndex || typeof state.fpIndex !== 'object' || Array.isArray(state.fpIndex)) {
      state.fpIndex = {};
    }
    if (!Array.isArray(state.fpAudit)) {
      state.fpAudit = [];
    }
    return state;
  }

  function rebuildIndex(state) {
    ensureFpState(state);
    var idx = {};
    var ids = Object.keys(state.fpTemplates);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var rec = state.fpTemplates[id];
      if (!rec || typeof rec !== 'object') continue;
      var gk = rec.groupKey || normalizeGroupKey(rec.class, rec.stream, rec.section);
      if (!idx[gk]) idx[gk] = [];
      idx[gk].push(id);
    }
    state.fpIndex = idx;
    return idx;
  }

  function addAuditLog(state, entry) {
    ensureFpState(state);
    var e = entry && typeof entry === 'object' ? entry : {};
    var record = {
      id: e.id ? String(e.id) : genId('fpa'),
      at: e.at ? String(e.at) : new Date().toISOString(),
      action: e.action ? String(e.action) : 'event',
      studentId: e.studentId ? String(e.studentId) : '',
      name: e.name ? String(e.name) : '',
      groupKey: e.groupKey ? String(e.groupKey) : '',
      by: e.by ? String(e.by) : '',
      detail: e.detail ? String(e.detail) : ''
    };
    state.fpAudit.unshift(record);
    if (state.fpAudit.length > AUDIT_CAP) {
      state.fpAudit.length = AUDIT_CAP;
    }
    return record;
  }

  function sanitizeTemplateMetadata(rec) {
    return {
      id: rec.id,
      studentId: rec.studentId,
      name: rec.name,
      rollNo: rec.rollNo,
      class: rec.class,
      stream: rec.stream,
      section: rec.section,
      groupKey: rec.groupKey,
      finger: rec.finger,
      templateFormat: rec.templateFormat,
      consentBy: rec.consentBy,
      consentAt: rec.consentAt,
      enrolledAt: rec.enrolledAt
    };
  }

  async function enrollTemplate(params) {
    var p = params && typeof params === 'object' ? params : {};
    var state = p.state;
    ensureFpState(state);

    if (p.consentGiven !== true) {
      return { ok: false, error: CONSENT_REQUIRED_MSG };
    }
    if (!p.cryptoKey) {
      return { ok: false, error: 'Fingerprint vault is locked. Unlock it before registering.' };
    }
    var student = p.student;
    if (!student || !student.id) {
      return { ok: false, error: 'Valid student record is required.' };
    }

    var rawInput = p.templateData;
    var templateStr = '';
    var formatStr = p.templateFormat ? String(p.templateFormat) : '';

    if (typeof rawInput === 'string') {
      templateStr = rawInput.trim();
    } else if (rawInput && typeof rawInput === 'object') {
      var stripped = stripRawImageFields(rawInput);
      if (stripped.template !== undefined && stripped.template !== null) {
        templateStr = String(stripped.template).trim();
      }
      if (!formatStr && stripped.format) {
        formatStr = String(stripped.format);
      }
    }

    if (!templateStr || DATA_IMAGE_RE.test(templateStr)) {
      return { ok: false, error: 'Valid fingerprint template data is required (raw images are never stored).' };
    }
    if (!formatStr) {
      formatStr = templateStr.indexOf('SIM::') === 0 ? 'SIM' : 'ISO';
    }

    var finger = p.finger ? String(p.finger).trim() : FINGERS[0];
    if (!finger) finger = FINGERS[0];

    var cls = String(student.class || '');
    var stream = String(student.stream || '');
    var section = String(student.section || '');
    var groupKey = normalizeGroupKey(cls, stream, section);
    var studentId = String(student.id);
    var now = new Date().toISOString();

    var enc = await encryptTemplate(p.cryptoKey, {
      template: templateStr,
      format: formatStr,
      finger: finger,
      studentId: studentId
    });

    var replaceId = p.replaceTemplateId ? String(p.replaceTemplateId).trim() : '';
    var existingRec = (replaceId && hasOwn(state.fpTemplates, replaceId)) ? state.fpTemplates[replaceId] : null;
    if (existingRec && String(existingRec.studentId) !== studentId) {
      return { ok: false, error: 'Cannot replace another student\'s fingerprint.' };
    }
    var id = existingRec ? existingRec.id : genId('fpt');
    var prevGroupKey = existingRec ? (existingRec.groupKey || normalizeGroupKey(existingRec.class, existingRec.stream, existingRec.section)) : '';
    var consentBy = p.consentBy ? String(p.consentBy).trim() : (existingRec && existingRec.consentBy ? existingRec.consentBy : 'Parent / Guardian');
    var actor = p.by ? String(p.by).trim() : consentBy;

    var rec = {
      id: id,
      studentId: studentId,
      name: String(student.name || ''),
      rollNo: (student.rollNo !== undefined && student.rollNo !== null) ? student.rollNo : '',
      class: cls,
      stream: stream,
      section: section,
      groupKey: groupKey,
      finger: finger,
      templateFormat: formatStr,
      consentBy: consentBy,
      consentAt: now,
      enrolledAt: existingRec && existingRec.enrolledAt ? existingRec.enrolledAt : now,
      updatedAt: now,
      enc: enc
    };

    if (existingRec && prevGroupKey && prevGroupKey !== groupKey) {
      removeIdFromBucket(state.fpIndex, prevGroupKey, id);
    }
    state.fpTemplates[id] = rec;
    if (!Array.isArray(state.fpIndex[groupKey])) {
      state.fpIndex[groupKey] = [];
    }
    if (state.fpIndex[groupKey].indexOf(id) === -1) {
      state.fpIndex[groupKey].push(id);
    }

    addAuditLog(state, {
      at: now,
      action: existingRec ? 'update' : 'enroll',
      studentId: studentId,
      name: rec.name,
      groupKey: groupKey,
      by: actor,
      detail: (existingRec ? 'Updated ' : 'Enrolled ') + finger + ' (' + formatStr + ') — consent by ' + consentBy
    });

    return { ok: true, id: id, updated: !!existingRec, record: sanitizeTemplateMetadata(rec) };
  }

  function removeIdFromBucket(index, key, templateId) {
    if (!index || !Array.isArray(index[key])) return;
    var filtered = index[key].filter(function (tid) { return tid !== templateId; });
    if (filtered.length === 0) {
      delete index[key];
    } else {
      index[key] = filtered;
    }
  }

  function deleteTemplate(state, templateId, by) {
    ensureFpState(state);
    if (!templateId || !hasOwn(state.fpTemplates, templateId)) {
      return { ok: false, error: 'Fingerprint template not found.' };
    }
    var rec = state.fpTemplates[templateId];
    var gk = rec.groupKey || normalizeGroupKey(rec.class, rec.stream, rec.section);
    var derivedGk = normalizeGroupKey(rec.class, rec.stream, rec.section);

    removeIdFromBucket(state.fpIndex, gk, templateId);
    if (derivedGk !== gk) {
      removeIdFromBucket(state.fpIndex, derivedGk, templateId);
    }
    delete state.fpTemplates[templateId];

    addAuditLog(state, {
      action: 'delete',
      studentId: rec.studentId || '',
      name: rec.name || '',
      groupKey: gk,
      by: by ? String(by) : 'Admin',
      detail: 'Removed ' + (rec.finger || 'fingerprint') + ' template'
    });

    return { ok: true, id: templateId };
  }

  function getStudentTemplates(state, studentId) {
    ensureFpState(state);
    var sid = String(studentId || '');
    if (!sid) return [];
    var out = [];
    var ids = Object.keys(state.fpTemplates);
    for (var i = 0; i < ids.length; i++) {
      var rec = state.fpTemplates[ids[i]];
      if (rec && String(rec.studentId) === sid) {
        out.push(sanitizeTemplateMetadata(rec));
      }
    }
    return out;
  }

  async function loadGroupSessionCache(params) {
    var p = params && typeof params === 'object' ? params : {};
    var state = p.state;
    ensureFpState(state);
    var groupKey = normalizeGroupKey(p.cls, p.stream, p.section);

    if (!p.cryptoKey) {
      return {
        groupKey: groupKey,
        templates: [],
        loadCount: 0,
        skippedWrongGroup: 0,
        error: 'Fingerprint vault is locked.'
      };
    }

    // STRICTLY index-only lookup: NEVER scan state.fpTemplates or state.students.
    var indexedIds = hasOwn(state.fpIndex, groupKey) && Array.isArray(state.fpIndex[groupKey])
      ? state.fpIndex[groupKey]
      : [];

    var templates = [];
    var skippedWrongGroup = 0;

    for (var i = 0; i < indexedIds.length; i++) {
      var tid = indexedIds[i];
      if (!tid || !hasOwn(state.fpTemplates, tid)) continue;
      var rec = state.fpTemplates[tid];
      if (!rec || !rec.enc) continue;

      var recDeclaredGk = String(rec.groupKey || '');
      var recComputedGk = normalizeGroupKey(rec.class, rec.stream, rec.section);

      // Session isolation BEFORE decryption: never decrypt cross-group records.
      if (recDeclaredGk !== groupKey || recComputedGk !== groupKey) {
        skippedWrongGroup++;
        continue;
      }

      var dec;
      try {
        dec = await decryptTemplate(p.cryptoKey, rec.enc);
      } catch (err) {
        continue;
      }

      // Guard against swapped ciphertext across students.
      if (dec.studentId && String(dec.studentId) !== String(rec.studentId)) {
        skippedWrongGroup++;
        continue;
      }

      templates.push({
        id: rec.id,
        studentId: String(rec.studentId),
        name: String(rec.name || ''),
        rollNo: (rec.rollNo !== undefined && rec.rollNo !== null) ? rec.rollNo : '',
        class: String(rec.class || ''),
        stream: String(rec.stream || ''),
        section: String(rec.section || ''),
        groupKey: rec.groupKey,
        finger: dec.finger || rec.finger || '',
        templateFormat: dec.format || rec.templateFormat || '',
        template: dec.template
      });
    }

    return {
      groupKey: groupKey,
      templates: templates,
      loadCount: templates.length,
      skippedWrongGroup: skippedWrongGroup
    };
  }

  // ---------- 5. PLUGGABLE SCANNER ADAPTERS ----------

  function isLocalHostname(hostname) {
    var h = String(hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function validateBridgeUrl(url) {
    var raw = typeof url === 'string' ? url.trim() : '';
    if (!raw) {
      return { ok: false, url: '', warning: null, error: 'Scanner bridge URL is required.' };
    }
    var parsed;
    try {
      parsed = new URL(raw);
    } catch (err) {
      return { ok: false, url: '', warning: null, error: 'Invalid scanner bridge URL.' };
    }
    var proto = String(parsed.protocol || '').toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      return { ok: false, url: '', warning: null, error: 'Only http:// and https:// scanner bridge URLs are allowed.' };
    }
    var normalized = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    var warning = null;
    if (proto === 'http:' && !isLocalHostname(parsed.hostname)) {
      warning = 'Warning: unencrypted HTTP to a non-localhost bridge URL. Prefer HTTPS for scanner traffic.';
    }
    return { ok: true, url: normalized, warning: warning, error: null };
  }

  async function fetchJsonWithTimeout(fetchFn, url, options, timeoutMs, externalSignal) {
    if (typeof fetchFn !== 'function') {
      return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
    }
    if (externalSignal && externalSignal.aborted) {
      return { ok: false, error: 'aborted', message: MESSAGES.closed };
    }

    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timedOut = false;
    var timer = null;
    var onExtAbort = null;

    if (ctrl) {
      if (externalSignal && typeof externalSignal.addEventListener === 'function') {
        onExtAbort = function () { ctrl.abort(); };
        externalSignal.addEventListener('abort', onExtAbort, { once: true });
      }
      timer = setTimeout(function () {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs || 12000);
    }

    try {
      var reqOpts = Object.assign({}, options || {});
      if (ctrl) reqOpts.signal = ctrl.signal;
      var resp = await fetchFn(url, reqOpts);
      var status = resp ? Number(resp.status || 0) : 0;
      var data = null;
      if (resp && typeof resp.text === 'function') {
        var txt = await resp.text();
        if (txt) {
          try {
            data = JSON.parse(txt);
          } catch (e) {
            data = { _rawText: txt };
          }
        }
      } else if (resp && typeof resp.json === 'function') {
        data = await resp.json();
      }
      return { ok: true, httpOk: !!(resp && resp.ok), status: status, data: data };
    } catch (err) {
      if (externalSignal && externalSignal.aborted && !timedOut) {
        return { ok: false, error: 'aborted', message: MESSAGES.closed };
      }
      return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExtAbort && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExtAbort);
      }
    }
  }

  function createSecuGenAdapter(baseUrl, fetchFn, timeoutMs) {
    var check = validateBridgeUrl(baseUrl || 'https://localhost:8443');
    if (!check.ok) throw new Error(check.error);
    var url = check.url;
    var disconnectCodes = { 1: true, 2: true, 51: true, 52: true, 55: true, 10001: true, 10002: true };

    return {
      mode: 'secugen-webapi',
      label: 'SecuGen WebAPI (USB/OTG)',
      bridgeUrl: url,
      warning: check.warning,
      isSimulator: false,
      checkStatus: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(fetchFn, url + '/SGIFPCapture', { method: 'GET' }, 3500, sig);
        if (!res.ok) return { ok: false, connected: false, error: res.error, message: res.message };
        return { ok: true, connected: true, message: 'SecuGen WebAPI bridge reachable.' };
      },
      capture: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/SGIFPCapture',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ Timeout: 10000, Quality: 50, TemplateFormat: 'ISO' })
          },
          timeoutMs || 13000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || typeof res.data !== 'object') {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var errCode = Number(res.data.ErrorCode);
        if (disconnectCodes[errCode]) {
          return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
        }
        if (errCode !== 0) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var template = res.data.TemplateBase64 ? String(res.data.TemplateBase64).trim() : '';
        var quality = Number(res.data.ImageQuality || 0);
        // Never keep BMPBase64 or any image field from the scanner response.
        if (!template || DATA_IMAGE_RE.test(template) || (quality > 0 && quality < 30)) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        return { ok: true, template: template, format: 'ISO', quality: quality };
      },
      match: async function (probeTemplate, galleryTemplate, opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/SGIMatchScore',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              Template1: probeTemplate,
              Template2: galleryTemplate,
              TemplateFormat: 'ISO'
            })
          },
          timeoutMs || 8000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || Number(res.data.ErrorCode) !== 0) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var score = Number(res.data.MatchingScore || 0);
        return { ok: true, matched: score >= SECUGEN_MATCH_THRESHOLD, score: score };
      }
    };
  }

  function createMantraAdapter(baseUrl, fetchFn, timeoutMs) {
    var check = validateBridgeUrl(baseUrl || 'https://localhost:8003');
    if (!check.ok) throw new Error(check.error);
    var url = check.url;

    return {
      mode: 'mantra-local',
      label: 'Mantra MFS100 Local Service',
      bridgeUrl: url,
      warning: check.warning,
      isSimulator: false,
      checkStatus: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(fetchFn, url + '/mfs100/info', { method: 'GET' }, 3500, sig);
        if (!res.ok) return { ok: false, connected: false, error: res.error, message: res.message };
        return { ok: true, connected: true, message: 'Mantra MFS100 local service reachable.' };
      },
      capture: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/mfs100/capture',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ Quality: 60, TimeOut: 10 })
          },
          timeoutMs || 13000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || typeof res.data !== 'object') {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var errCode = String(res.data.ErrorCode !== undefined ? res.data.ErrorCode : '-1');
        var errDesc = String(res.data.ErrorDescription || '');
        if (errCode !== '0') {
          if (/not\s*connected|no\s*device|disconnected|init\s*fail/i.test(errDesc)) {
            return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
          }
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        // Extract template only — discard BitmapData / image bytes immediately.
        var template = String(res.data.IsoTemplate || res.data.AnsiTemplate || res.data.Template || '').trim();
        var quality = Number(res.data.Quality || 0);
        if (!template || DATA_IMAGE_RE.test(template)) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        return { ok: true, template: template, format: 'FMR', quality: quality };
      },
      match: async function (probeTemplate, galleryTemplate, opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/mfs100/match',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ProbeTemplate: probeTemplate,
              GalleryTemplate: galleryTemplate,
              BioType: 'FMR'
            })
          },
          timeoutMs || 8000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || (res.data.ErrorCode !== undefined && String(res.data.ErrorCode) !== '0')) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var score = Number(res.data.Score || 0);
        return { ok: true, matched: score >= MANTRA_MATCH_THRESHOLD, score: score };
      }
    };
  }

  function createGenericBridgeAdapter(baseUrl, fetchFn, timeoutMs) {
    var check = validateBridgeUrl(baseUrl);
    if (!check.ok) throw new Error(check.error);
    var url = check.url;

    return {
      mode: 'generic-bridge',
      label: 'Generic RD / WebAPI Bridge',
      bridgeUrl: url,
      warning: check.warning,
      isSimulator: false,
      checkStatus: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(fetchFn, url + '/status', { method: 'GET' }, 3500, sig);
        if (!res.ok) return { ok: false, connected: false, error: res.error, message: res.message };
        var connected = res.httpOk && (!res.data || res.data.ok !== false);
        return {
          ok: connected,
          connected: connected,
          error: connected ? null : 'disconnected',
          message: connected ? 'Scanner bridge connected.' : MESSAGES.disconnected
        };
      },
      capture: async function (opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/capture',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          timeoutMs || 13000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || res.data.ok === false) {
          if (res.data && res.data.error === 'disconnected') {
            return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
          }
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        var clean = stripRawImageFields(res.data);
        var template = clean.template ? String(clean.template).trim() : '';
        if (!template || DATA_IMAGE_RE.test(template)) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        return {
          ok: true,
          template: template,
          format: clean.format ? String(clean.format) : 'ISO',
          quality: Number(clean.quality || 0)
        };
      },
      match: async function (probeTemplate, galleryTemplate, opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/match',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ probeTemplate: probeTemplate, galleryTemplate: galleryTemplate })
          },
          timeoutMs || 8000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || res.data.ok === false) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        return {
          ok: true,
          matched: !!res.data.matched,
          score: Number(res.data.score || 0)
        };
      },
      identify: async function (probeTemplate, galleryEntries, opts) {
        var sig = opts && opts.signal;
        var res = await fetchJsonWithTimeout(
          fetchFn,
          url + '/identify',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              probeTemplate: probeTemplate,
              gallery: Array.isArray(galleryEntries) ? galleryEntries : []
            })
          },
          timeoutMs || 8000,
          sig
        );
        if (!res.ok) return { ok: false, error: res.error, message: res.message };
        if (!res.data || typeof res.data !== 'object') {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        return res.data;
      }
    };
  }

  function createSimulatorAdapter() {
    var connected = true;
    var queue = [];

    return {
      mode: 'demo-simulator',
      label: 'Demo Test Mode (Simulator Only — Not Real Biometrics)',
      bridgeUrl: '',
      warning: 'Simulator only: does NOT read real fingerprints. Use only for workflow verification.',
      isSimulator: true,
      setConnected: function (flag) {
        connected = !!flag;
      },
      isConnected: function () {
        return connected;
      },
      enqueueProbe: function (token) {
        queue.push(token);
      },
      checkStatus: async function () {
        return {
          ok: connected,
          connected: connected,
          isSimulator: true,
          error: connected ? null : 'disconnected',
          message: connected ? 'Demo Test Mode ready (simulator only).' : MESSAGES.disconnected
        };
      },
      capture: async function () {
        if (!connected) {
          return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
        }
        if (queue.length === 0) {
          return { ok: false, error: 'idle', isSimulator: true };
        }
        var next = queue.shift();
        if (next === 'SIM::DISCONNECT' || (next && next.error === 'disconnected')) {
          return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
        }
        if (next === 'SIM::INVALID' || (next && next.error === 'invalid')) {
          return { ok: false, error: 'invalid', message: MESSAGES.invalid };
        }
        if (typeof next === 'string') {
          return { ok: true, template: next, format: 'SIM', quality: 100, isSimulator: true };
        }
        if (next && typeof next === 'object' && next.template) {
          return { ok: true, template: String(next.template), format: 'SIM', quality: 100, isSimulator: true };
        }
        return { ok: false, error: 'invalid', message: MESSAGES.invalid };
      },
      match: async function (probeTemplate, galleryTemplate) {
        if (!connected) {
          return { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
        }
        if (
          typeof probeTemplate === 'string' &&
          probeTemplate.indexOf('SIM::') === 0 &&
          probeTemplate !== 'SIM::UNREGISTERED' &&
          probeTemplate !== 'SIM::INVALID' &&
          probeTemplate !== 'SIM::DISCONNECT' &&
          probeTemplate === galleryTemplate
        ) {
          return { ok: true, matched: true, score: 1000 };
        }
        return { ok: true, matched: false, score: 0 };
      }
    };
  }

  function createScannerAdapter(config) {
    var cfg = config && typeof config === 'object' ? config : {};
    var mode = cfg.mode || 'secugen-webapi';
    var fetchFn = typeof cfg.fetchImpl === 'function'
      ? cfg.fetchImpl
      : (typeof fetch === 'function' ? fetch : null);
    var timeoutMs = Number(cfg.timeoutMs) || 12000;

    if (mode === 'secugen-webapi') {
      return createSecuGenAdapter(cfg.bridgeUrl, fetchFn, timeoutMs);
    }
    if (mode === 'mantra-local') {
      return createMantraAdapter(cfg.bridgeUrl, fetchFn, timeoutMs);
    }
    if (mode === 'generic-bridge') {
      return createGenericBridgeAdapter(cfg.bridgeUrl, fetchFn, timeoutMs);
    }
    if (mode === 'demo-simulator') {
      return createSimulatorAdapter();
    }
    throw new Error('Unsupported scanner mode: ' + String(mode));
  }

  async function matchAgainstGroupCache(adapter, probeTemplate, groupCache, opts) {
    if (typeof probeTemplate !== 'string' || !probeTemplate.trim()) {
      return { matched: false, reason: 'invalid' };
    }
    var probe = probeTemplate.trim();
    if (probe === 'SIM::INVALID') {
      return { matched: false, reason: 'invalid' };
    }
    if (probe === 'SIM::DISCONNECT') {
      return { matched: false, reason: 'disconnected' };
    }
    if (adapter && adapter.isSimulator && typeof adapter.isConnected === 'function' && !adapter.isConnected()) {
      return { matched: false, reason: 'disconnected' };
    }
    if (probe === 'SIM::UNREGISTERED') {
      return { matched: false, reason: 'unregistered' };
    }

    var templates = (groupCache && Array.isArray(groupCache.templates)) ? groupCache.templates : [];
    if (templates.length === 0) {
      return { matched: false, reason: 'unregistered' };
    }

    // Iterate ONLY the pre-filtered class+section groupCache.
    var bestEntry = null;
    var bestScore = -Infinity;

    for (var i = 0; i < templates.length; i++) {
      var entry = templates[i];
      if (!entry || !entry.template) continue;

      if (adapter && adapter.isSimulator && probe.indexOf('SIM::') === 0) {
        if (probe === entry.template) {
          return { matched: true, entry: entry, score: 1000 };
        }
        continue;
      }

      if (!adapter || typeof adapter.match !== 'function') {
        return { matched: false, reason: 'disconnected' };
      }

      var res = await adapter.match(probe, entry.template, opts);
      if (!res || res.error === 'disconnected') {
        return { matched: false, reason: 'disconnected' };
      }
      if (res.error === 'aborted') {
        return { matched: false, reason: 'aborted' };
      }
      if (res.error === 'invalid') {
        continue;
      }
      if (res.ok && res.matched) {
        var score = Number(res.score || 0);
        if (score > bestScore) {
          bestScore = score;
          bestEntry = entry;
        }
      }
    }

    if (bestEntry) {
      return { matched: true, entry: bestEntry, score: bestScore };
    }
    return { matched: false, reason: 'unregistered' };
  }

  // ---------- 6. ACTIVE ATTENDANCE SESSION ENGINE ----------

  function createSessionManager(deps) {
    var d = deps && typeof deps === 'object' ? deps : {};
    var getState = typeof d.getState === 'function' ? d.getState : function () { return {}; };
    var saveAttendanceImmediate = typeof d.saveAttendanceImmediate === 'function'
      ? d.saveAttendanceImmediate
      : async function () { return false; };
    var onUpdate = typeof d.onUpdate === 'function' ? d.onUpdate : function () {};
    var onComplete = typeof d.onComplete === 'function' ? d.onComplete : function () {};
    var onNotify = typeof d.onNotify === 'function' ? d.onNotify : function () {};
    var todayStr = typeof d.todayStr === 'function'
      ? d.todayStr
      : function () { return new Date().toISOString().slice(0, 10); };
    var nowIso = typeof d.nowIso === 'function'
      ? d.nowIso
      : function () { return new Date().toISOString(); };
    var beepFn = typeof d.beepFn === 'function' ? d.beepFn : function () {};

    var session = null;
    var lastSummary = null;
    var timerId = null;
    var exactExpiryTimerId = null;
    var loopTimerId = null;
    var loopAbort = null;
    var scanChain = Promise.resolve();

    function safeBeep(kind) {
      try { beepFn(kind); } catch (e) { /* non-fatal */ }
    }

    function safeNotify(payload) {
      try { onNotify(payload); } catch (e) { /* non-fatal */ }
    }

    function clearTimers() {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
      if (exactExpiryTimerId !== null) {
        clearTimeout(exactExpiryTimerId);
        exactExpiryTimerId = null;
      }
      if (loopTimerId !== null) {
        clearTimeout(loopTimerId);
        loopTimerId = null;
      }
    }

    function wipeCache(cache) {
      if (!cache || !Array.isArray(cache.templates)) return;
      for (var i = 0; i < cache.templates.length; i++) {
        if (cache.templates[i] && typeof cache.templates[i] === 'object') {
          cache.templates[i].template = '';
        }
      }
      cache.templates.length = 0;
      cache.templates = [];
    }

    function setBanner(type, text) {
      if (session) {
        session.lastBanner = { type: type, text: text };
      }
    }

    function getSnapshot() {
      if (session && session.status === 'active') {
        var remainingMs = Math.max(0, session.expiresAt - Date.now());
        var remainingSec = Math.ceil(remainingMs / 1000);
        var presentCount = session.markedIds.size;
        return {
          status: 'active',
          active: true,
          cls: session.cls,
          stream: session.stream,
          section: session.section,
          groupKey: session.groupKey,
          date: session.date,
          teacherName: session.teacherName,
          startedAt: session.startedAt,
          expiresAt: session.expiresAt,
          remainingSec: remainingSec,
          remainingText: formatTimer(remainingSec),
          total: session.totalCount,
          present: presentCount,
          unmarked: Math.max(0, session.totalCount - presentCount),
          recent: session.recent.slice(),
          lastBanner: session.lastBanner ? { type: session.lastBanner.type, text: session.lastBanner.text } : null,
          stats: Object.assign({}, session.stats),
          isSimulator: !!(session.adapter && session.adapter.isSimulator),
          summary: null
        };
      }
      if (lastSummary) {
        return {
          status: lastSummary.reason === 'expired' ? 'expired' : 'closed',
          active: false,
          cls: lastSummary.cls,
          stream: lastSummary.stream,
          section: lastSummary.section,
          groupKey: lastSummary.groupKey,
          date: lastSummary.date,
          teacherName: lastSummary.teacherName,
          startedAt: lastSummary.startedAt,
          expiresAt: lastSummary.closedAt,
          remainingSec: 0,
          remainingText: '00:00',
          total: lastSummary.total,
          present: lastSummary.present,
          unmarked: lastSummary.unmarked,
          recent: [],
          lastBanner: {
            type: lastSummary.reason === 'expired' ? 'warn' : 'info',
            text: lastSummary.reason === 'expired' ? MESSAGES.expired : MESSAGES.closed
          },
          stats: {
            verified: lastSummary.verified,
            duplicates: lastSummary.duplicates,
            unregistered: lastSummary.unregistered,
            invalid: lastSummary.invalid,
            dbErrors: lastSummary.dbErrors,
            wrongGroup: lastSummary.wrongGroup
          },
          isSimulator: lastSummary.isSimulator,
          summary: Object.assign({}, lastSummary)
        };
      }
      return null;
    }

    function emitUpdate() {
      try { onUpdate(getSnapshot()); } catch (e) { /* non-fatal */ }
    }

    function closeSession(reason) {
      var closeReason = reason || 'manual';
      if (!session || session.status !== 'active') {
        clearTimers();
        return lastSummary;
      }

      clearTimers();
      if (loopAbort) {
        try { loopAbort.abort(); } catch (e) { /* ignore */ }
        loopAbort = null;
      }

      var activeRef = session;
      activeRef.status = closeReason === 'expired' ? 'expired' : 'closed';

      // Clear decrypted biometric templates from RAM immediately.
      wipeCache(activeRef.groupCache);

      var closedAt = nowIso();
      var present = activeRef.markedIds.size;
      var summary = {
        groupKey: activeRef.groupKey,
        cls: activeRef.cls,
        stream: activeRef.stream,
        section: activeRef.section,
        date: activeRef.date,
        teacherName: activeRef.teacherName,
        startedAt: activeRef.startedAt,
        closedAt: closedAt,
        reason: closeReason,
        isSimulator: !!(activeRef.adapter && activeRef.adapter.isSimulator),
        total: activeRef.totalCount,
        present: present,
        unmarked: Math.max(0, activeRef.totalCount - present),
        verified: activeRef.stats.verified,
        duplicates: activeRef.stats.duplicates,
        unregistered: activeRef.stats.unregistered,
        invalid: activeRef.stats.invalid,
        dbErrors: activeRef.stats.dbErrors,
        wrongGroup: activeRef.stats.wrongGroup
      };

      lastSummary = summary;
      session = null;

      var st = getState();
      if (st && typeof st === 'object') {
        try {
          addAuditLog(st, {
            at: closedAt,
            action: closeReason === 'expired' ? 'session_expire' : 'session_close',
            studentId: '',
            name: '',
            groupKey: summary.groupKey,
            by: summary.teacherName || 'Teacher',
            detail: 'Session ' + closeReason + ': ' + summary.present + '/' + summary.total + ' present'
          });
        } catch (e) { /* non-fatal */ }
      }

      safeBeep(closeReason === 'expired' ? 'warn' : 'close');
      safeNotify({
        type: 'session_complete',
        reason: closeReason,
        summary: Object.assign({}, summary)
      });
      try { onComplete(Object.assign({}, summary)); } catch (e) { /* non-fatal */ }
      emitUpdate();
      return summary;
    }

    async function processScanInternal(captureResult) {
      var s = session;
      if (!s || s.status !== 'active') {
        return { ok: false, reason: 'closed', message: MESSAGES.closed };
      }

      if (!captureResult || captureResult.error === 'aborted' || captureResult.error === 'idle') {
        return { ok: false, reason: captureResult ? captureResult.error : 'idle' };
      }

      if (captureResult.error === 'disconnected') {
        setBanner('error', MESSAGES.disconnected);
        safeBeep('err');
        emitUpdate();
        return { ok: false, reason: 'disconnected', message: MESSAGES.disconnected };
      }

      if (!captureResult.ok || !captureResult.template || captureResult.error === 'invalid' || captureResult.template === 'SIM::INVALID') {
        s.stats.invalid++;
        setBanner('warn', MESSAGES.invalid);
        safeBeep('warn');
        emitUpdate();
        return { ok: false, reason: 'invalid', message: MESSAGES.invalid };
      }

      var match = await matchAgainstGroupCache(
        s.adapter,
        captureResult.template,
        s.groupCache,
        loopAbort ? { signal: loopAbort.signal } : undefined
      );

      if (!session || session !== s || s.status !== 'active') {
        return { ok: false, reason: 'closed', message: MESSAGES.closed };
      }

      if (!match.matched) {
        if (match.reason === 'aborted') {
          return { ok: false, reason: 'aborted' };
        }
        if (match.reason === 'disconnected') {
          setBanner('error', MESSAGES.disconnected);
          safeBeep('err');
          emitUpdate();
          return { ok: false, reason: 'disconnected', message: MESSAGES.disconnected };
        }
        if (match.reason === 'invalid') {
          s.stats.invalid++;
          setBanner('warn', MESSAGES.invalid);
          safeBeep('warn');
          emitUpdate();
          return { ok: false, reason: 'invalid', message: MESSAGES.invalid };
        }
        s.stats.unregistered++;
        setBanner('warn', MESSAGES.unregistered);
        safeBeep('warn');
        emitUpdate();
        return { ok: false, reason: 'unregistered', message: MESSAGES.unregistered };
      }

      var entry = match.entry;
      var entryComputedGk = normalizeGroupKey(entry.class, entry.stream, entry.section);
      if (
        !entry ||
        entry.groupKey !== s.groupKey ||
        entryComputedGk !== s.groupKey ||
        !s.studentsMap.has(String(entry.studentId))
      ) {
        s.stats.wrongGroup++;
        setBanner('error', MESSAGES.wrongGroup);
        var stWrong = getState();
        if (stWrong && typeof stWrong === 'object') {
          try {
            addAuditLog(stWrong, {
              at: nowIso(),
              action: 'wrong_group',
              studentId: entry ? String(entry.studentId || '') : '',
              name: entry ? String(entry.name || '') : '',
              groupKey: s.groupKey,
              by: s.teacherName || 'Teacher',
              detail: MESSAGES.wrongGroup
            });
          } catch (e) { /* non-fatal */ }
        }
        safeBeep('err');
        emitUpdate();
        return { ok: false, reason: 'wrongGroup', message: MESSAGES.wrongGroup };
      }

      var sid = String(entry.studentId);
      var stNow = getState();
      var dayRec = (stNow && stNow.attendance && stNow.attendance[s.date]) ? stNow.attendance[s.date] : {};
      var alreadyPresentInDb = getAttendanceStatus(dayRec[sid]) === 'present';
      if (s.markedIds.has(sid) || alreadyPresentInDb) {
        s.markedIds.add(sid);
        s.stats.duplicates++;
        setBanner('warn', MESSAGES.duplicate);
        safeBeep('dup');
        emitUpdate();
        return { ok: false, reason: 'duplicate', studentId: sid, message: MESSAGES.duplicate };
      }

      // DB SAVE FIRST — NEVER mark locally or update counters unless save returns true.
      var saved = false;
      try {
        saved = await saveAttendanceImmediate(s.date, sid, 'present', {
          via: 'fingerprint',
          finger: entry.finger || '',
          score: match.score || 0,
          by: s.teacherName || ''
        });
      } catch (err) {
        saved = false;
      }

      if (saved !== true) {
        s.stats.dbErrors++;
        setBanner('error', MESSAGES.dbFail);
        var stDb = getState();
        if (stDb && typeof stDb === 'object') {
          try {
            addAuditLog(stDb, {
              at: nowIso(),
              action: 'db_fail',
              studentId: sid,
              name: entry.name || '',
              groupKey: s.groupKey,
              by: s.teacherName || 'Teacher',
              detail: MESSAGES.dbFail
            });
          } catch (e) { /* non-fatal */ }
        }
        safeBeep('err');
        emitUpdate();
        return { ok: false, reason: 'dbFail', studentId: sid, message: MESSAGES.dbFail };
      }

      // Commit to active session state ONLY after DB write succeeds.
      s.markedIds.add(sid);
      s.stats.verified++;
      var studentObj = s.studentsMap.get(sid) || {};
      var evt = {
        studentId: sid,
        name: entry.name || studentObj.name || '',
        rollNo: (entry.rollNo !== undefined && entry.rollNo !== null && entry.rollNo !== '')
          ? entry.rollNo
          : (studentObj.rollNo !== undefined && studentObj.rollNo !== null ? studentObj.rollNo : ''),
        finger: entry.finger || '',
        score: match.score || 0,
        at: nowIso()
      };
      s.recent.unshift(evt);
      if (s.recent.length > 8) s.recent.length = 8;

      var okText = '✓ ' + evt.name + ' marked PRESENT';
      setBanner('ok', okText);
      safeBeep('ok');
      emitUpdate();
      return { ok: true, studentId: sid, name: evt.name, score: match.score || 0, message: okText };
    }

    function enqueueScan(captureResult) {
      var task = scanChain.then(function () {
        return processScanInternal(captureResult);
      });
      scanChain = task.catch(function () { return null; });
      return task;
    }

    function scheduleNextLoop(delayMs, activeRef, abortSignal) {
      if (!session || session !== activeRef || activeRef.status !== 'active') return;
      if (abortSignal && abortSignal.aborted) return;
      loopTimerId = setTimeout(function () {
        loopTimerId = null;
        runLoop(activeRef, abortSignal);
      }, delayMs);
    }

    async function runLoop(activeRef, abortSignal) {
      if (!session || session !== activeRef || activeRef.status !== 'active') return;
      if (abortSignal && abortSignal.aborted) return;
      if (!activeRef.adapter || typeof activeRef.adapter.capture !== 'function') return;

      var res;
      try {
        res = await activeRef.adapter.capture({ signal: abortSignal });
      } catch (err) {
        res = { ok: false, error: 'disconnected', message: MESSAGES.disconnected };
      }

      if (!session || session !== activeRef || activeRef.status !== 'active') return;
      if (abortSignal && abortSignal.aborted) return;

      if (res && res.error === 'idle') {
        scheduleNextLoop(500, activeRef, abortSignal);
        return;
      }

      await enqueueScan(res);
      scheduleNextLoop(1200, activeRef, abortSignal);
    }

    function startSession(opts) {
      var o = opts && typeof opts === 'object' ? opts : {};
      if (session && session.status === 'active') {
        closeSession('replaced');
      }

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
      for (var i = 0; i < studentsList.length; i++) {
        var stu = studentsList[i];
        if (!stu || stu.id === undefined || stu.id === null) continue;
        // If student includes group fields, ensure strict match to session group.
        if (stu.class !== undefined || stu.section !== undefined) {
          var sgk = normalizeGroupKey(stu.class, stu.stream, stu.section);
          if (sgk !== groupKey) continue;
        }
        studentsMap.set(String(stu.id), stu);
      }

      var markedIds = new Set();
      var st = getState();
      var dayRec = (st && st.attendance && st.attendance[date]) ? st.attendance[date] : {};
      studentsMap.forEach(function (_stu, sid) {
        if (getAttendanceStatus(dayRec[sid]) === 'present') {
          markedIds.add(sid);
        }
      });

      var cacheInput = o.groupCache && typeof o.groupCache === 'object' ? o.groupCache : { groupKey: groupKey, templates: [] };
      var cacheCopy = {
        groupKey: cacheInput.groupKey || groupKey,
        templates: Array.isArray(cacheInput.templates) ? cacheInput.templates.slice() : []
      };

      var nowMs = Date.now();
      var startedAt = nowIso();

      session = {
        status: 'active',
        cls: cls,
        stream: stream,
        section: section,
        groupKey: groupKey,
        date: date,
        teacherName: o.teacherName ? String(o.teacherName) : 'Teacher',
        studentsMap: studentsMap,
        totalCount: studentsMap.size,
        groupCache: cacheCopy,
        adapter: o.adapter || createSimulatorAdapter(),
        markedIds: markedIds,
        startedAt: startedAt,
        expiresAt: nowMs + durationMs,
        recent: [],
        lastBanner: { type: 'info', text: 'Scanner active — students may place fingers one by one.' },
        stats: {
          verified: 0,
          duplicates: 0,
          unregistered: 0,
          invalid: 0,
          dbErrors: 0,
          wrongGroup: 0
        }
      };

      lastSummary = null;
      loopAbort = typeof AbortController === 'function' ? new AbortController() : null;

      if (st && typeof st === 'object') {
        try {
          addAuditLog(st, {
            at: startedAt,
            action: 'session_start',
            studentId: '',
            name: '',
            groupKey: groupKey,
            by: session.teacherName,
            detail: 'Started fingerprint session (' + durationMinutes + ' min, ' + cacheCopy.templates.length + ' templates cached)'
          });
        } catch (e) { /* non-fatal */ }
      }

      var activeRef = session;

      timerId = setInterval(function () {
        if (!session || session !== activeRef || activeRef.status !== 'active') {
          clearTimers();
          return;
        }
        if (Date.now() >= activeRef.expiresAt) {
          closeSession('expired');
          return;
        }
        emitUpdate();
      }, 1000);

      // Ensure sub-second test durations auto-expire accurately.
      if (durationMs < 1500) {
        exactExpiryTimerId = setTimeout(function () {
          if (session && session === activeRef && activeRef.status === 'active') {
            closeSession('expired');
          }
        }, durationMs + 5);
      }

      emitUpdate();

      if (o.autoLoop !== false) {
        scheduleNextLoop(50, activeRef, loopAbort ? loopAbort.signal : null);
      }

      return getSnapshot();
    }

    function manualScanOnce(probe) {
      if (typeof probe === 'string') {
        if (probe === 'SIM::DISCONNECT') {
          return enqueueScan({ ok: false, error: 'disconnected', message: MESSAGES.disconnected });
        }
        if (probe === 'SIM::INVALID') {
          return enqueueScan({ ok: false, error: 'invalid', message: MESSAGES.invalid });
        }
        return enqueueScan({
          ok: true,
          template: probe,
          format: probe.indexOf('SIM::') === 0 ? 'SIM' : '',
          quality: 100
        });
      }
      return enqueueScan(probe);
    }

    function syncMarkedId(studentId) {
      if (!session || session.status !== 'active') return;
      var sid = String(studentId || '');
      if (sid && session.studentsMap.has(sid)) {
        session.markedIds.add(sid);
        emitUpdate();
      }
    }

    return {
      startSession: startSession,
      closeSession: closeSession,
      manualScanOnce: manualScanOnce,
      getSnapshot: getSnapshot,
      isActive: function () { return !!(session && session.status === 'active'); },
      syncMarkedId: syncMarkedId
    };
  }

  // ---------- 7. CLEAN UI HTML BUILDERS (esc-safe, Roll Book design tokens) ----------

  function bannerColors(type) {
    if (type === 'ok') return { bg: '#DCF7E9', bd: 'var(--green)', fg: '#158C55' };
    if (type === 'warn') return { bg: '#FFF1D6', bd: '#FFB238', fg: '#9A5F04' };
    if (type === 'error') return { bg: '#FFE3E7', bd: 'var(--coral)', fg: '#C93A52' };
    return { bg: 'var(--paper-dim)', bd: 'var(--primary)', fg: 'var(--primary-dark)' };
  }

  function renderFingerprintHubHtml(opts) {
    var o = opts && typeof opts === 'object' ? opts : {};
    var esc = pickEsc(o.esc);
    var state = o.state && typeof o.state === 'object' ? o.state : {};
    var ui = o.ui && typeof o.ui === 'object' ? o.ui : {};
    var caps = o.caps && typeof o.caps === 'object' ? o.caps : null;
    var classList = Array.isArray(o.classList) ? o.classList : ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
    var sections = Array.isArray(o.sections) ? o.sections : ['A'];
    var isCoaching = !!o.isCoaching;
    var snap = o.activeSnapshot || null;
    var unlocked = !!o.unlocked;
    var studentsInGroup = Array.isArray(o.studentsInGroup) ? o.studentsInGroup : [];

    var meta = (state.fpMeta && typeof state.fpMeta === 'object') ? state.fpMeta : null;
    var customVault = isCustomPassphraseVault(state);
    var customVaultLocked = customVault && !unlocked;
    var scannerMode = (ui.fpScannerMode || (meta && meta.scannerMode) || 'secugen-webapi');
    var bridgeUrl = ui.fpBridgeUrl !== undefined
      ? String(ui.fpBridgeUrl)
      : ((meta && meta.bridgeUrl) ? String(meta.bridgeUrl) : '');
    if (!bridgeUrl && scannerMode === 'secugen-webapi') bridgeUrl = 'https://localhost:8443';
    if (!bridgeUrl && scannerMode === 'mantra-local') bridgeUrl = 'https://localhost:8003';
    var urlCheck = scannerMode === 'demo-simulator' ? { ok: true, warning: null } : validateBridgeUrl(bridgeUrl);

    var selectedCls = ui.fpClass !== undefined ? String(ui.fpClass) : (classList[0] || '');
    var selectedStream = ui.fpStream !== undefined ? String(ui.fpStream) : '';
    var selectedSection = ui.fpSection !== undefined ? String(ui.fpSection) : (sections[0] || '');
    var selectedDuration = Number(ui.fpDuration) || DEFAULT_SESSION_MINUTES;
    var showStream = !isCoaching && (selectedCls === '11' || selectedCls === '12');

    var templateCount = (state.fpTemplates && typeof state.fpTemplates === 'object')
      ? Object.keys(state.fpTemplates).length
      : 0;
    var auditList = Array.isArray(state.fpAudit) ? state.fpAudit.slice(0, 15) : [];

    var html = [];

    // Active Live Session Dashboard
    if (snap && snap.active) {
      var banner = snap.lastBanner || { type: 'info', text: 'Scanner active — students may place fingers one by one.' };
      var bc = bannerColors(banner.type);
      var groupTitle = formatGroupTitle(snap.cls, snap.stream, snap.section, isCoaching);
      var markedLookup = {};
      if (state.attendance && state.attendance[snap.date]) {
        var dayRec = state.attendance[snap.date];
        Object.keys(dayRec).forEach(function (sid) {
          if (getAttendanceStatus(dayRec[sid]) === 'present') markedLookup[sid] = true;
        });
      }
      if (Array.isArray(snap.recent)) {
        snap.recent.forEach(function (r) { if (r && r.studentId) markedLookup[String(r.studentId)] = true; });
      }
      var unmarkedStudents = studentsInGroup.filter(function (s) { return s && s.id && !markedLookup[String(s.id)]; });

      html.push('<div class="card" id="fp-live-session" style="border:2px solid var(--primary);">');
      html.push('<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px;">');
      html.push('<div>');
      html.push('<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">');
      html.push('<h2 style="margin:0;">' + esc(groupTitle) + '</h2>');
      html.push('<span class="pill present">LIVE</span>');
      if (snap.isSimulator) {
        html.push('<span class="pill leave">Demo Test Mode</span>');
      }
      html.push('</div>');
      html.push('<div class="hint">Date: ' + esc(snap.date || '') + ' · Teacher: ' + esc(snap.teacherName || 'Teacher') + '</div>');
      html.push('</div>');
      html.push('<div style="text-align:right;background:var(--paper);border:1.5px solid var(--line);border-radius:12px;padding:8px 16px;">');
      html.push('<div class="hint" style="margin:0;">Time left</div>');
      html.push('<div id="fp-timer" style="font-family:Georgia,serif;font-size:2rem;font-weight:700;line-height:1.1;color:var(--primary-dark);font-variant-numeric:tabular-nums;">' + esc(snap.remainingText || '00:00') + '</div>');
      html.push('</div>');
      html.push('</div>');

      // Stat tiles: Total / Present / Not yet marked
      html.push('<div class="stat-row" style="margin-bottom:14px;">');
      html.push('<div class="stat"><div class="num">' + esc(snap.total) + '</div><div class="lbl">Total</div></div>');
      html.push('<div class="stat" style="border-top-color:var(--green);"><div class="num" style="color:var(--green);">' + esc(snap.present) + '</div><div class="lbl">Present</div></div>');
      html.push('<div class="stat" style="border-top-color:var(--coral);"><div class="num" style="color:var(--coral);">' + esc(snap.unmarked) + '</div><div class="lbl">Not yet marked</div></div>');
      html.push('</div>');

      // Verification status banner
      html.push('<div id="fp-status-banner" role="status" aria-live="polite" style="padding:12px 14px;border-radius:10px;border:1.5px solid ' + bc.bd + ';background:' + bc.bg + ';color:' + bc.fg + ';font-weight:700;font-size:0.9rem;margin-bottom:14px;">'
        + esc(banner.text)
        + '</div>');

      // Recently verified student card + feed
      html.push('<div style="margin-bottom:14px;">');
      html.push('<h3 style="margin-bottom:8px;">Recently Verified</h3>');
      if (!snap.recent || snap.recent.length === 0) {
        html.push('<div class="hint">Waiting for the first verified fingerprint scan…</div>');
      } else {
        var latest = snap.recent[0];
        html.push('<div style="background:#DCF7E9;border:1px solid var(--green);border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">');
        html.push('<div><strong>' + esc(latest.name) + '</strong>'
          + (isCoaching || latest.rollNo === '' || latest.rollNo === undefined ? '' : ' <span class="hint">· Roll ' + esc(latest.rollNo) + '</span>')
          + '<div class="hint">' + esc(latest.finger || 'Fingerprint') + ' · ' + esc(formatShortTime(latest.at)) + '</div></div>');
        html.push('<span class="pill present">PRESENT</span>');
        html.push('</div>');

        if (snap.recent.length > 1) {
          html.push('<div style="display:flex;flex-direction:column;gap:4px;">');
          for (var r = 1; r < snap.recent.length; r++) {
            var item = snap.recent[r];
            html.push('<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-radius:8px;background:var(--paper);font-size:0.82rem;">');
            html.push('<span>' + esc(item.name)
              + (isCoaching || item.rollNo === '' || item.rollNo === undefined ? '' : ' · Roll ' + esc(item.rollNo))
              + '</span>');
            html.push('<span class="hint" style="margin:0;">' + esc(formatShortTime(item.at)) + '</span>');
            html.push('</div>');
          }
          html.push('</div>');
        }
      }
      html.push('</div>');

      // Simulator test buttons ONLY when isSimulator === true
      if (snap.isSimulator) {
        html.push('<div style="border-top:1px dashed var(--line);padding-top:12px;margin-bottom:14px;">');
        html.push('<h3 style="margin-bottom:8px;color:#9A5F04;">Simulator Test Controls (Demo Test Mode Only)</h3>');
        html.push('<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">');
        var simCap = Math.min(studentsInGroup.length, 20);
        for (var si = 0; si < simCap; si++) {
          var sObj = studentsInGroup[si];
          if (!sObj || !sObj.id) continue;
          html.push('<button type="button" class="btn small secondary" data-fp-sim="' + esc('SIM::' + sObj.id) + '">'
            + esc(sObj.name || sObj.id)
            + (isCoaching || sObj.rollNo === '' || sObj.rollNo === undefined ? '' : ' (#' + esc(sObj.rollNo) + ')')
            + '</button>');
        }
        html.push('</div>');
        html.push('<div style="display:flex;gap:6px;flex-wrap:wrap;">');
        html.push('<button type="button" class="btn small amber" data-fp-sim="SIM::UNREGISTERED">Unregistered</button>');
        html.push('<button type="button" class="btn small amber" data-fp-sim="SIM::INVALID">Invalid Scan</button>');
        html.push('<button type="button" class="btn small danger" data-fp-sim="SIM::DISCONNECT">Disconnect</button>');
        html.push('</div>');
        html.push('</div>');
      }

      // Manual Fallback list
      html.push('<div style="border-top:1px solid var(--line);padding-top:12px;margin-bottom:14px;">');
      html.push('<h3 style="margin-bottom:8px;">Manual Fallback (Not Yet Marked)</h3>');
      if (unmarkedStudents.length === 0) {
        html.push('<div class="hint">All students in this group are marked present.</div>');
      } else {
        html.push('<div style="display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;">');
        for (var u = 0; u < unmarkedStudents.length; u++) {
          var ms = unmarkedStudents[u];
          html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;background:var(--paper);border-radius:8px;">');
          html.push('<span style="font-size:0.84rem;"><strong>' + esc(ms.name || '') + '</strong>'
            + (isCoaching || ms.rollNo === '' || ms.rollNo === undefined ? '' : ' <span class="hint">Roll ' + esc(ms.rollNo) + '</span>')
            + '</span>');
          html.push('<button type="button" class="btn small teal" data-fp-manual="' + esc(ms.id) + '">Mark Present</button>');
          html.push('</div>');
        }
        html.push('</div>');
      }
      html.push('</div>');

      html.push('<button type="button" id="fp-close-btn" class="btn danger full">Close Attendance Session</button>');
      html.push('</div>');
    }

    // Session Complete summary card
    if (snap && !snap.active && snap.summary) {
      var sum = snap.summary;
      html.push('<div class="card" style="border-left:4px solid var(--green);">');
      html.push('<h2>Session Complete — ' + esc(formatGroupTitle(sum.cls, sum.stream, sum.section, isCoaching)) + '</h2>');
      html.push('<p class="hint" style="margin-bottom:10px;">' + esc(sum.reason === 'expired' ? MESSAGES.expired : MESSAGES.closed) + '</p>');
      html.push('<div class="stat-row" style="margin-bottom:10px;">');
      html.push('<div class="stat"><div class="num">' + esc(sum.total) + '</div><div class="lbl">Total</div></div>');
      html.push('<div class="stat" style="border-top-color:var(--green);"><div class="num">' + esc(sum.present) + '</div><div class="lbl">Present</div></div>');
      html.push('<div class="stat" style="border-top-color:var(--coral);"><div class="num">' + esc(sum.unmarked) + '</div><div class="lbl">Not marked</div></div>');
      html.push('</div>');
      html.push('<div class="hint">Duplicates blocked: ' + esc(sum.duplicates)
        + ' · Unregistered: ' + esc(sum.unregistered)
        + ' · Invalid: ' + esc(sum.invalid)
        + ' · Wrong class blocked: ' + esc(sum.wrongGroup)
        + ' · DB errors: ' + esc(sum.dbErrors)
        + '</div>');
      html.push('</div>');
    }

    // Clean Zero-Setup Start Card (plug in USB scanner → pick class → tap Start)
    if (!snap || !snap.active) {
      var statusPillClass = scannerMode === 'demo-simulator'
        ? 'leave'
        : (ui.fpConnOk ? 'present' : 'unmarked');
      var statusPillText = scannerMode === 'demo-simulator'
        ? 'Demo Test Mode'
        : (ui.fpConnOk
          ? ('🟢 ' + (ui.fpConnStatus || 'Scanner ready'))
          : (ui.fpAutoProbing ? 'Checking scanner…' : '🔌 Plug in scanner'));

      html.push('<div class="card">');
      html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">');
      html.push('<h2 style="margin:0;">🖐 Fingerprint Attendance</h2>');
      html.push('<span id="fp-conn-pill" class="pill ' + statusPillClass + '">' + esc(statusPillText) + '</span>');
      html.push('</div>');
      html.push('<p class="hint" style="margin-bottom:12px;">'
        + (scannerMode === 'demo-simulator'
          ? 'Demo Test Mode is active — no real scanner hardware is used.'
          : 'Plug in your USB fingerprint scanner, select the class below, and start.')
        + '</p>');

      html.push('<div class="grid cols-2">');
      html.push('<div class="field"><label for="fp-cls">Class</label><select id="fp-cls">');
      for (var ci = 0; ci < classList.length; ci++) {
        var cv = String(classList[ci]);
        html.push('<option value="' + esc(cv) + '"' + (selectedCls === cv ? ' selected' : '') + '>Class ' + esc(cv) + '</option>');
      }
      html.push('</select></div>');
      if (showStream) {
        html.push('<div class="field"><label for="fp-stream">Stream</label><select id="fp-stream">');
        var streams = ['', 'Science', 'Commerce', 'Arts'];
        for (var sti = 0; sti < streams.length; sti++) {
          var stv = streams[sti];
          html.push('<option value="' + esc(stv) + '"' + (selectedStream === stv ? ' selected' : '') + '>' + esc(stv || 'All / None') + '</option>');
        }
        html.push('</select></div>');
      }
      html.push('<div class="field"><label for="fp-section">' + (isCoaching ? 'Batch' : 'Section') + '</label><select id="fp-section">');
      for (var sci = 0; sci < sections.length; sci++) {
        var sv = String(sections[sci]);
        var slbl = isCoaching && !/^batch\b/i.test(sv) ? ('Batch ' + sv) : sv;
        html.push('<option value="' + esc(sv) + '"' + (selectedSection === sv ? ' selected' : '') + '>' + esc(slbl) + '</option>');
      }
      html.push('</select></div>');
      html.push('<div class="field"><label for="fp-duration">Session Timer</label><select id="fp-duration">');
      for (var di = 0; di < SESSION_DURATIONS.length; di++) {
        var dv = SESSION_DURATIONS[di];
        html.push('<option value="' + dv + '"' + (selectedDuration === dv ? ' selected' : '') + '>' + dv + ' minutes</option>');
      }
      html.push('</select></div>');
      html.push('</div>');

      // Only show passphrase unlock if an admin explicitly created a custom passphrase lock in Advanced Settings
      if (customVaultLocked) {
        html.push('<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin:8px 0 12px;">');
        html.push('<div class="field" style="flex:1 1 200px;margin-bottom:0;"><label for="fp-vault-pass">Custom Vault Passphrase</label><input id="fp-vault-pass" type="password" autocomplete="current-password" placeholder="Enter passphrase"></div>');
        html.push('<button type="button" id="fp-vault-unlock-btn" class="btn secondary">Unlock</button>');
        html.push('</div>');
      }

      html.push('<div class="hint" style="margin-bottom:10px;">Students in group: <strong>' + esc(studentsInGroup.length) + '</strong> · Registered fingerprints: <strong>' + esc(templateCount) + '</strong></div>');
      html.push('<button type="button" id="fp-start-btn" class="btn full"' + (customVaultLocked ? ' disabled' : '') + '>Start Fingerprint Attendance</button>');
      html.push('</div>');

      // Direct Save / Update Student Fingerprints Card (no need to dig into individual profiles!)
      var groupKey = normalizeGroupKey(selectedCls, showStream ? selectedStream : '', selectedSection);
      var groupIds = (state.fpIndex && Array.isArray(state.fpIndex[groupKey])) ? state.fpIndex[groupKey] : [];
      var byStudent = {};
      for (var gi = 0; gi < groupIds.length; gi++) {
        var recItem = state.fpTemplates && state.fpTemplates[groupIds[gi]];
        if (!recItem || !recItem.studentId) continue;
        var rSid = String(recItem.studentId);
        if (!byStudent[rSid]) byStudent[rSid] = [];
        byStudent[rSid].push(recItem);
      }
      var quickFinger = ui.fpQuickFinger || FINGERS[0];
      var quickConsent = !!ui.fpQuickConsent;
      var savedCount = studentsInGroup.filter(function (s) { return s && s.id && byStudent[String(s.id)] && byStudent[String(s.id)].length > 0; }).length;

      html.push('<div class="card" id="fp-enroll-card">');
      html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">');
      html.push('<h3 style="margin:0;">Save / Update Student Fingerprints</h3>');
      html.push('<span class="pill ' + (savedCount > 0 ? 'present' : 'unmarked') + '">' + esc(savedCount) + ' / ' + esc(studentsInGroup.length) + ' saved</span>');
      html.push('</div>');
      html.push('<p class="hint" style="margin-bottom:8px;">Save each student\'s fingerprint once so the scanner recognizes them during attendance. Tap <strong>Update</strong> anytime to re-scan.</p>');
      if (scannerMode === 'demo-simulator') {
        html.push('<div class="info-note" style="margin-bottom:8px;">Demo Test Mode is active — saving creates test entries without physical hardware.</div>');
      }
      html.push('<div class="grid cols-2" style="margin-bottom:8px;">');
      html.push('<div class="field" style="margin-bottom:0;"><label for="fp-quick-finger">Finger</label><select id="fp-quick-finger">');
      for (var qfi = 0; qfi < FINGERS.length; qfi++) {
        html.push('<option value="' + esc(FINGERS[qfi]) + '"' + (quickFinger === FINGERS[qfi] ? ' selected' : '') + '>' + esc(FINGERS[qfi]) + '</option>');
      }
      html.push('</select></div>');
      html.push('<div class="field" style="margin-bottom:0;display:flex;align-items:flex-end;"><label class="checkbox-row" style="margin:0;cursor:pointer;padding:8px 0;"><input type="checkbox" id="fp-quick-consent"' + (quickConsent ? ' checked' : '') + '> <span>Guardian consent obtained</span></label></div>');
      html.push('</div>');

      if (!studentsInGroup.length) {
        html.push('<div class="hint">No students in this class/section yet.</div>');
      } else {
        html.push('<div style="display:flex;flex-direction:column;gap:6px;max-height:320px;overflow-y:auto;">');
        for (var sti2 = 0; sti2 < studentsInGroup.length; sti2++) {
          var stuObj = studentsInGroup[sti2];
          if (!stuObj || !stuObj.id) continue;
          var listForStu = byStudent[String(stuObj.id)] || [];
          var firstTpl = listForStu[0] || null;
          html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;background:var(--paper);border-radius:10px;border:1px solid var(--line);">');
          html.push('<div style="min-width:140px;flex:1;">');
          html.push('<div style="font-size:0.86rem;font-weight:700;">' + esc(stuObj.name || '') + (isCoaching || stuObj.rollNo === '' || stuObj.rollNo === undefined ? '' : ' <span class="hint" style="font-weight:400;">· Roll ' + esc(stuObj.rollNo) + '</span>') + '</div>');
          if (firstTpl) {
            html.push('<div style="margin-top:2px;"><span class="pill present" style="font-size:0.68rem;">✅ ' + esc(firstTpl.finger || 'Saved') + '</span>' + (listForStu.length > 1 ? ' <span class="hint">+' + (listForStu.length - 1) + ' more</span>' : '') + '</div>');
          } else {
            html.push('<div style="margin-top:2px;"><span class="pill unmarked" style="font-size:0.68rem;">Not saved</span></div>');
          }
          html.push('</div>');
          html.push('<div style="display:flex;gap:6px;flex-wrap:wrap;">');
          if (firstTpl) {
            html.push('<button type="button" class="btn small secondary" data-fp-quick-update="' + esc(stuObj.id) + '" data-fp-tid="' + esc(firstTpl.id) + '" data-fp-finger="' + esc(firstTpl.finger || quickFinger) + '"' + (customVaultLocked ? ' disabled' : '') + '>Update</button>');
            html.push('<button type="button" class="btn small danger" data-fp-del="' + esc(firstTpl.id) + '">Remove</button>');
          } else {
            html.push('<button type="button" class="btn small teal" data-fp-quick-save="' + esc(stuObj.id) + '"' + (customVaultLocked ? ' disabled' : '') + '>Save Fingerprint</button>');
          }
          html.push('</div></div>');
        }
        html.push('</div>');
      }
      html.push('</div>');
    }

    // Collapsed Advanced Settings (hidden by default so normal users never see setup clutter)
    html.push('<details class="card" style="padding:12px 16px;">');
    html.push('<summary style="cursor:pointer;font-weight:700;font-size:0.84rem;color:var(--ink-soft);">⚙️ Advanced settings (scanner &amp; audit log)</summary>');
    html.push('<div style="margin-top:12px;">');

    html.push('<h3 style="margin-bottom:8px;">Scanner Connection</h3>');
    html.push('<div class="grid cols-2">');
    html.push('<div class="field"><label for="fp-scanner-mode">Scanner Mode</label><select id="fp-scanner-mode">');
    for (var mi = 0; mi < SCANNER_MODES.length; mi++) {
      var m = SCANNER_MODES[mi];
      html.push('<option value="' + esc(m.id) + '"' + (scannerMode === m.id ? ' selected' : '') + '>' + esc(m.label) + '</option>');
    }
    html.push('</select></div>');
    html.push('<div class="field"><label for="fp-bridge-url">Bridge URL</label><input id="fp-bridge-url" type="text" value="' + esc(bridgeUrl) + '" placeholder="https://localhost:8443"' + (scannerMode === 'demo-simulator' ? ' disabled' : '') + '></div>');
    html.push('</div>');
    if (urlCheck.warning) {
      html.push('<p class="hint" style="color:#9A5F04;margin-bottom:8px;">' + esc(urlCheck.warning) + '</p>');
    } else if (!urlCheck.ok && scannerMode !== 'demo-simulator') {
      html.push('<p class="hint" style="color:var(--coral);margin-bottom:8px;">' + esc(urlCheck.error) + '</p>');
    }
    html.push('<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px;">');
    html.push('<button type="button" id="fp-test-conn-btn" class="btn small secondary">Test Connection</button>');
    if (ui.fpConnStatus) {
      html.push('<span class="pill ' + (ui.fpConnOk ? 'present' : 'absent') + '">' + esc(ui.fpConnStatus) + '</span>');
    }
    html.push('</div>');

    if (caps && caps.platformAuth) {
      html.push('<label class="checkbox-row" style="margin:4px 0 14px;cursor:pointer;">');
      html.push('<input type="checkbox" id="fp-verify-teacher"> <span>Optional: verify teacher with phone fingerprint before starting</span>');
      html.push('</label>');
    }

    html.push('<div style="border-top:1px solid var(--line);padding-top:12px;margin-bottom:14px;">');
    html.push('<h3 style="margin-bottom:6px;">Security &amp; Protection</h3>');
    if (customVault) {
      if (unlocked) {
        html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">');
        html.push('<span class="hint" style="margin:0;">Custom passphrase lock active · ' + esc(templateCount) + ' encrypted template(s).</span>');
        html.push('<button type="button" id="fp-vault-lock-btn" class="btn small secondary">Lock</button>');
        html.push('</div>');
      } else {
        html.push('<p class="hint" style="margin:0;">Custom passphrase lock enabled. Unlock above to start scanning.</p>');
      }
    } else {
      html.push('<p class="hint" style="margin-bottom:8px;">Automatic protection is enabled (zero setup). Raw fingerprint images are never saved. ' + esc(templateCount) + ' encrypted template(s) stored.</p>');
      html.push('<div class="grid cols-2">');
      html.push('<div class="field"><label for="fp-vault-pass">Optional Custom Passphrase</label><input id="fp-vault-pass" type="password" autocomplete="new-password" placeholder="Leave blank for auto"></div>');
      html.push('<div class="field"><label for="fp-vault-pass2">Confirm Passphrase</label><input id="fp-vault-pass2" type="password" autocomplete="new-password" placeholder="Repeat passphrase"></div>');
      html.push('</div>');
      html.push('<button type="button" id="fp-vault-init-btn" class="btn small secondary">Enable Custom Passphrase Lock</button>');
    }
    html.push('</div>');

    html.push('<div style="border-top:1px solid var(--line);padding-top:12px;">');
    html.push('<h3 style="margin-bottom:8px;">Biometric Audit Log (Latest 15)</h3>');
    if (auditList.length === 0) {
      html.push('<div class="hint">No biometric events recorded yet.</div>');
    } else {
      html.push('<div class="table-wrap"><table style="min-width:360px;"><thead><tr><th>Time</th><th>Action</th><th>Student / Group</th><th>By</th><th>Detail</th></tr></thead><tbody>');
      for (var ai = 0; ai < auditList.length; ai++) {
        var ev = auditList[ai];
        html.push('<tr>');
        html.push('<td style="white-space:nowrap;font-size:0.78rem;">' + esc(formatShortDate(ev.at)) + ' ' + esc(formatShortTime(ev.at)) + '</td>');
        html.push('<td><span class="pill unmarked">' + esc(ev.action) + '</span></td>');
        html.push('<td>' + esc(ev.name || ev.groupKey || '—') + '</td>');
        html.push('<td>' + esc(ev.by || '—') + '</td>');
        html.push('<td style="font-size:0.78rem;">' + esc(ev.detail || '') + '</td>');
        html.push('</tr>');
      }
      html.push('</tbody></table></div>');
    }
    html.push('</div>');

    html.push('</div></details>');

    return html.join('');
  }

  function renderStudentFingerprintCardHtml(opts) {
    var o = opts && typeof opts === 'object' ? opts : {};
    var esc = pickEsc(o.esc);
    var student = o.student && typeof o.student === 'object' ? o.student : {};
    var templates = Array.isArray(o.templates) ? o.templates : [];
    var unlocked = !!o.unlocked;
    var customVault = !!o.customVault;
    var customVaultLocked = customVault && !unlocked;
    var isCoaching = !!o.isCoaching;

    var html = [];
    html.push('<div class="card" style="margin-top:12px;">');
    html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">');
    html.push('<h3 style="margin:0;">Fingerprint Biometrics</h3>');
    html.push('<span class="pill ' + (templates.length > 0 ? 'present' : 'unmarked') + '">' + esc(templates.length) + ' saved</span>');
    html.push('</div>');

    if (student.name) {
      html.push('<div class="hint" style="margin-bottom:8px;">' + esc(student.name)
        + (isCoaching || student.rollNo === '' || student.rollNo === undefined ? '' : ' · Roll ' + esc(student.rollNo))
        + '</div>');
    }

    if (templates.length === 0) {
      html.push('<p class="hint" style="margin-bottom:10px;">No fingerprint saved for this student yet.</p>');
    } else {
      html.push('<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">');
      for (var i = 0; i < templates.length; i++) {
        var t = templates[i];
        html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 9px;background:var(--paper);border-radius:8px;flex-wrap:wrap;">');
        html.push('<div style="font-size:0.83rem;">');
        html.push('<strong>' + esc(t.finger || 'Finger') + '</strong> <span class="hint">(' + esc(t.templateFormat || 'ISO') + ')</span>');
        html.push('<div style="margin-top:2px;"><span class="pill present" style="font-size:0.68rem;">Consent: ' + esc(t.consentBy || 'Guardian') + '</span>'
          + (t.updatedAt ? ' <span class="hint">Updated ' + esc(formatShortDate(t.updatedAt)) + '</span>' : (t.enrolledAt ? ' <span class="hint">' + esc(formatShortDate(t.enrolledAt)) + '</span>' : ''))
          + '</div>');
        html.push('</div>');
        html.push('<div style="display:flex;gap:6px;">');
        html.push('<button type="button" class="btn small secondary" data-fp-update="' + esc(t.id) + '" data-fp-update-student="' + esc(student.id || '') + '" data-fp-update-finger="' + esc(t.finger || FINGERS[0]) + '"' + (customVaultLocked ? ' disabled' : '') + '>Update</button>');
        html.push('<button type="button" class="btn small danger" data-fp-del="' + esc(t.id) + '">Remove</button>');
        html.push('</div>');
        html.push('</div>');
      }
      html.push('</div>');
    }

    html.push('<div style="border-top:1px solid var(--line);padding-top:10px;">');
    html.push('<div class="grid cols-2">');
    html.push('<div class="field"><label for="fp-enroll-finger">Finger</label><select id="fp-enroll-finger">');
    for (var fi = 0; fi < FINGERS.length; fi++) {
      html.push('<option value="' + esc(FINGERS[fi]) + '">' + esc(FINGERS[fi]) + '</option>');
    }
    html.push('</select></div>');
    html.push('<div class="field"><label for="fp-enroll-consent-by">Consent Given By</label><input id="fp-enroll-consent-by" type="text" placeholder="Parent / guardian name"></div>');
    html.push('</div>');
    html.push('<label class="checkbox-row" style="margin:4px 0 10px;cursor:pointer;">');
    html.push('<input type="checkbox" id="fp-enroll-consent"> <span>Parental / guardian consent obtained for encrypted template storage</span>');
    html.push('</label>');
    html.push('<button type="button" id="fp-enroll-btn" class="btn small full" data-fp-enroll-student="' + esc(student.id || '') + '"' + (customVaultLocked ? ' disabled' : '') + '>Save Fingerprint</button>');
    if (customVaultLocked) {
      html.push('<p class="hint" style="margin-top:5px;">Unlock your custom passphrase vault in Attendance → Fingerprint first.</p>');
    }
    html.push('</div>');
    html.push('</div>');

    return html.join('');
  }

  return {
    DEFAULT_SESSION_MINUTES: DEFAULT_SESSION_MINUTES,
    AUDIT_CAP: AUDIT_CAP,
    MIN_PASSPHRASE_LEN: MIN_PASSPHRASE_LEN,
    PBKDF2_ITERATIONS: PBKDF2_ITERATIONS,
    SESSION_DURATIONS: SESSION_DURATIONS,
    SCANNER_MODES: SCANNER_MODES,
    FINGERS: FINGERS,
    MESSAGES: MESSAGES,
    detectCapabilities: detectCapabilities,
    normalizeGroupKey: normalizeGroupKey,
    formatTimer: formatTimer,
    createKeyFromPassphrase: createKeyFromPassphrase,
    initVault: initVault,
    unlockVault: unlockVault,
    isCustomPassphraseVault: isCustomPassphraseVault,
    ensureAutoVault: ensureAutoVault,
    autoDetectScanner: autoDetectScanner,
    encryptTemplate: encryptTemplate,
    decryptTemplate: decryptTemplate,
    ensureFpState: ensureFpState,
    rebuildIndex: rebuildIndex,
    addAuditLog: addAuditLog,
    enrollTemplate: enrollTemplate,
    deleteTemplate: deleteTemplate,
    getStudentTemplates: getStudentTemplates,
    loadGroupSessionCache: loadGroupSessionCache,
    validateBridgeUrl: validateBridgeUrl,
    createScannerAdapter: createScannerAdapter,
    matchAgainstGroupCache: matchAgainstGroupCache,
    createSessionManager: createSessionManager,
    renderFingerprintHubHtml: renderFingerprintHubHtml,
    renderStudentFingerprintCardHtml: renderStudentFingerprintCardHtml
  };
});
