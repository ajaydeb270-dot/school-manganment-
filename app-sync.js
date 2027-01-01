(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.RBSync = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var CACHE_PREFIX = 'rb-cache-';
  var PORTAL_HASH_PREFIX = 'rb-phash-';
  var UNSAFE_KEY_RE = /[./~*\[\]]/;

  function toUtf8Bytes(str) {
    var s = str == null ? '' : String(str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    var bytes = [];
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
          bytes.push(
            0xf0 | (code >> 18),
            0x80 | ((code >> 12) & 0x3f),
            0x80 | ((code >> 6) & 0x3f),
            0x80 | (code & 0x3f)
          );
        } else {
          bytes.push(0xef, 0xbf, 0xbd);
        }
      } else if (code >= 0xd800 && code <= 0xdfff) {
        bytes.push(0xef, 0xbf, 0xbd);
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return bytes;
  }

  function simpleHash(str) {
    var bytes = toUtf8Bytes(str);
    var hash = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function isSafeFieldKey(key) {
    if (typeof key !== 'string' || key.length === 0) return false;
    if (UNSAFE_KEY_RE.test(key)) return false;
    if (key.indexOf('__') === 0) return false;
    if (key.length >= 2 && key.lastIndexOf('__') === key.length - 2) return false;
    return true;
  }

  function cloneState(obj) {
    if (obj === undefined || obj === null) return obj;
    var serialized = JSON.stringify(obj);
    if (serialized === undefined) return undefined;
    return JSON.parse(serialized);
  }

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
  }

  function normalizeJsonValue(v) {
    if (v && typeof v === 'object' && typeof v.toJSON === 'function') {
      return v.toJSON();
    }
    if (typeof v === 'number' && !isFinite(v)) {
      return null;
    }
    if (typeof v === 'function' || typeof v === 'symbol') {
      return undefined;
    }
    return v;
  }

  function valuesEqual(a, b) {
    a = normalizeJsonValue(a);
    b = normalizeJsonValue(b);
    if (a === b) return true;
    if (a == null || b == null) return a === undefined && b === undefined;
    if (typeof a !== typeof b) return false;
    if (typeof a !== 'object') return false;

    var i;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b)) return false;
      if (a.length !== b.length) return false;
      for (i = 0; i < a.length; i++) {
        var av = normalizeJsonValue(a[i]);
        var bv = normalizeJsonValue(b[i]);
        if (av === undefined) av = null;
        if (bv === undefined) bv = null;
        if (!valuesEqual(av, bv)) return false;
      }
      return true;
    }

    var aKeys = Object.keys(a);
    var bKeys = Object.keys(b);
    var aDefinedCount = 0;
    for (i = 0; i < aKeys.length; i++) {
      var ak = aKeys[i];
      var aVal = normalizeJsonValue(a[ak]);
      if (aVal === undefined) continue;
      aDefinedCount++;
      var bVal = Object.prototype.hasOwnProperty.call(b, ak) ? normalizeJsonValue(b[ak]) : undefined;
      if (bVal === undefined || !valuesEqual(aVal, bVal)) return false;
    }
    var bDefinedCount = 0;
    for (i = 0; i < bKeys.length; i++) {
      if (normalizeJsonValue(b[bKeys[i]]) !== undefined) bDefinedCount++;
    }
    return aDefinedCount === bDefinedCount;
  }

  function stableStringify(val) {
    val = normalizeJsonValue(val);
    if (val === undefined) return 'null';
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    var i;
    if (Array.isArray(val)) {
      var arrParts = [];
      for (i = 0; i < val.length; i++) {
        arrParts.push(stableStringify(val[i]));
      }
      return '[' + arrParts.join(',') + ']';
    }
    var keys = Object.keys(val).sort();
    var objParts = [];
    for (i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = normalizeJsonValue(val[k]);
      if (v === undefined) continue;
      objParts.push(JSON.stringify(k) + ':' + stableStringify(v));
    }
    return '{' + objParts.join(',') + '}';
  }

  function unionKeys(a, b) {
    var seen = Object.create(null);
    var keys = [];
    var i, k;
    if (a && typeof a === 'object') {
      var aKeys = Object.keys(a);
      for (i = 0; i < aKeys.length; i++) {
        k = aKeys[i];
        if (!seen[k]) {
          seen[k] = true;
          keys.push(k);
        }
      }
    }
    if (b && typeof b === 'object') {
      var bKeys = Object.keys(b);
      for (i = 0; i < bKeys.length; i++) {
        k = bKeys[i];
        if (!seen[k]) {
          seen[k] = true;
          keys.push(k);
        }
      }
    }
    return keys;
  }

  function addUnique(map, list, item) {
    if (item == null || item === '') return;
    var key = String(item);
    if (!map[key]) {
      map[key] = true;
      list.push(key);
    }
  }

  function groupKeyFor(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return (obj.class == null ? '' : String(obj.class)) + '|' + (obj.stream || '') + '|' + (obj.section || '');
  }

  function recordTargetsForNoticeOrExam(item, addClass, markAll) {
    if (!item || typeof item !== 'object') {
      markAll();
      return;
    }
    if (item.scope === 'all') {
      markAll();
      return;
    }
    if (Array.isArray(item.classes) && item.classes.length > 0) {
      for (var i = 0; i < item.classes.length; i++) addClass(item.classes[i]);
      return;
    }
    if (Array.isArray(item.targetClasses) && item.targetClasses.length > 0) {
      for (var j = 0; j < item.targetClasses.length; j++) addClass(item.targetClasses[j]);
      return;
    }
    if (Array.isArray(item.groups) && item.groups.length > 0) {
      for (var g = 0; g < item.groups.length; g++) addClass(item.groups[g]);
      return;
    }
    if (item.group) {
      addClass(item.group);
      return;
    }
    if (item.class != null && String(item.class) !== '') {
      if (item.section != null && String(item.section) !== '') {
        addClass(groupKeyFor(item));
      } else {
        addClass(String(item.class));
      }
      return;
    }
    if (item.scope && item.scope !== 'all' && item.target) {
      addClass(item.target);
      return;
    }
    markAll();
  }

  function recordTargetsForHomework(item, addClass, addStudent, markAll) {
    if (!item || typeof item !== 'object') {
      markAll();
      return;
    }
    if (item.sid) {
      addStudent(item.sid);
    }
    if (item.group) {
      addClass(item.group);
      return;
    }
    if (Array.isArray(item.classes) && item.classes.length > 0) {
      for (var i = 0; i < item.classes.length; i++) addClass(item.classes[i]);
      return;
    }
    if (item.class != null && String(item.class) !== '') {
      if (item.section != null && String(item.section) !== '') {
        addClass(groupKeyFor(item));
      } else {
        addClass(String(item.class));
      }
      return;
    }
    if (!item.sid) {
      markAll();
    }
  }

  function removePrefixKeys(patch, prefix) {
    var keys = Object.keys(patch);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) {
        delete patch[keys[i]];
      }
    }
  }

  function indexByIdOrPos(arr) {
    var map = Object.create(null);
    var order = [];
    for (var i = 0; i < arr.length; i++) {
      var item = arr[i];
      var key = item && typeof item === 'object' && item.id != null && item.id !== ''
        ? 'id:' + String(item.id)
        : 'idx:' + i;
      if (!Object.prototype.hasOwnProperty.call(map, key)) {
        order.push(key);
      }
      map[key] = item;
    }
    return { map: map, order: order };
  }

  function diffTwoLevelStudentMap(topKey, prevMap, nextMap, patch, options, addStudent) {
    var hasSentinel = options.hasSentinel;
    var deleteSentinel = options.deleteSentinel;
    var maxDotDepth = options.maxDotDepth;
    var changed = false;

    if (valuesEqual(prevMap, nextMap)) return false;
    changed = true;

    if (!isPlainObject(prevMap) || !isPlainObject(nextMap) || maxDotDepth < 1 || !isSafeFieldKey(topKey)) {
      if (isPlainObject(prevMap) || isPlainObject(nextMap)) {
        var outerKeys = unionKeys(isPlainObject(prevMap) ? prevMap : null, isPlainObject(nextMap) ? nextMap : null);
        for (var oi = 0; oi < outerKeys.length; oi++) {
          var ok = outerKeys[oi];
          var pv = isPlainObject(prevMap) ? prevMap[ok] : undefined;
          var nv = isPlainObject(nextMap) ? nextMap[ok] : undefined;
          if (valuesEqual(pv, nv)) continue;
          var sKeys = unionKeys(isPlainObject(pv) ? pv : null, isPlainObject(nv) ? nv : null);
          for (var si = 0; si < sKeys.length; si++) {
            var sk = sKeys[si];
            if (!valuesEqual(isPlainObject(pv) ? pv[sk] : undefined, isPlainObject(nv) ? nv[sk] : undefined)) {
              addStudent(sk);
            }
          }
        }
      }
      if (nextMap === undefined) {
        if (hasSentinel && isSafeFieldKey(topKey)) {
          patch[topKey] = deleteSentinel;
          return true;
        }
        return 'USE_SET';
      }
      patch[topKey] = cloneState(nextMap);
      return true;
    }

    var replaceTop = false;
    var topPrefix = topKey + '.';
    var groupKeys = unionKeys(prevMap, nextMap);

    for (var i = 0; i < groupKeys.length; i++) {
      var gk = groupKeys[i];
      var pGroup = Object.prototype.hasOwnProperty.call(prevMap, gk) ? prevMap[gk] : undefined;
      var nGroup = Object.prototype.hasOwnProperty.call(nextMap, gk) ? nextMap[gk] : undefined;
      if (valuesEqual(pGroup, nGroup)) continue;

      if (!isSafeFieldKey(gk)) {
        replaceTop = true;
      }

      if (nGroup === undefined) {
        if (isPlainObject(pGroup)) {
          var removedIds = Object.keys(pGroup);
          for (var r = 0; r < removedIds.length; r++) addStudent(removedIds[r]);
        }
        if (!replaceTop) {
          if (hasSentinel) {
            patch[topPrefix + gk] = deleteSentinel;
          } else {
            replaceTop = true;
          }
        }
        continue;
      }

      if (pGroup === undefined) {
        if (isPlainObject(nGroup)) {
          var addedIds = Object.keys(nGroup);
          for (var a = 0; a < addedIds.length; a++) addStudent(addedIds[a]);
        }
        if (!replaceTop) {
          patch[topPrefix + gk] = cloneState(nGroup);
        }
        continue;
      }

      if (!isPlainObject(pGroup) || !isPlainObject(nGroup) || maxDotDepth < 2) {
        var idsAny = unionKeys(isPlainObject(pGroup) ? pGroup : null, isPlainObject(nGroup) ? nGroup : null);
        for (var ai = 0; ai < idsAny.length; ai++) {
          var aid = idsAny[ai];
          var ap = isPlainObject(pGroup) ? pGroup[aid] : undefined;
          var an = isPlainObject(nGroup) ? nGroup[aid] : undefined;
          if (!valuesEqual(ap, an)) addStudent(aid);
        }
        if (!replaceTop) {
          patch[topPrefix + gk] = cloneState(nGroup);
        }
        continue;
      }

      var studentIds = unionKeys(pGroup, nGroup);
      var replaceGroup = false;
      var groupPrefix = topPrefix + gk + '.';
      for (var j = 0; j < studentIds.length; j++) {
        var sid = studentIds[j];
        var pVal = Object.prototype.hasOwnProperty.call(pGroup, sid) ? pGroup[sid] : undefined;
        var nVal = Object.prototype.hasOwnProperty.call(nGroup, sid) ? nGroup[sid] : undefined;
        if (valuesEqual(pVal, nVal)) continue;
        addStudent(sid);
        if (replaceTop || replaceGroup) continue;
        if (!isSafeFieldKey(sid)) {
          replaceGroup = true;
        } else if (nVal === undefined) {
          if (hasSentinel) {
            patch[groupPrefix + sid] = deleteSentinel;
          } else {
            replaceGroup = true;
          }
        } else {
          patch[groupPrefix + sid] = cloneState(nVal);
        }
      }
      if (!replaceTop && replaceGroup) {
        removePrefixKeys(patch, groupPrefix);
        patch[topPrefix + gk] = cloneState(nGroup);
      }
    }

    if (replaceTop) {
      removePrefixKeys(patch, topPrefix);
      patch[topKey] = cloneState(nextMap);
    }

    return changed;
  }

  function diffOneLevelMap(topKey, prevMap, nextMap, patch, options) {
    var hasSentinel = options.hasSentinel;
    var deleteSentinel = options.deleteSentinel;
    var maxDotDepth = options.maxDotDepth;

    if (valuesEqual(prevMap, nextMap)) return false;

    if (!isPlainObject(prevMap) || !isPlainObject(nextMap) || maxDotDepth < 1 || !isSafeFieldKey(topKey)) {
      if (nextMap === undefined) {
        if (hasSentinel && isSafeFieldKey(topKey)) {
          patch[topKey] = deleteSentinel;
          return true;
        }
        return 'USE_SET';
      }
      patch[topKey] = cloneState(nextMap);
      return true;
    }

    var replaceTop = false;
    var topPrefix = topKey + '.';
    var keys = unionKeys(prevMap, nextMap);

    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var pv = Object.prototype.hasOwnProperty.call(prevMap, k) ? prevMap[k] : undefined;
      var nv = Object.prototype.hasOwnProperty.call(nextMap, k) ? nextMap[k] : undefined;
      if (valuesEqual(pv, nv)) continue;
      if (!isSafeFieldKey(k)) {
        replaceTop = true;
        break;
      }
      if (nv === undefined) {
        if (hasSentinel) {
          patch[topPrefix + k] = deleteSentinel;
        } else {
          replaceTop = true;
          break;
        }
      } else {
        patch[topPrefix + k] = cloneState(nv);
      }
    }

    if (replaceTop) {
      removePrefixKeys(patch, topPrefix);
      patch[topKey] = cloneState(nextMap);
    }

    return true;
  }

  function computeDiffPatch(prev, next, opts) {
    opts = opts || {};
    var safeNext = next && typeof next === 'object' ? next : {};
    if (!prev) {
      return {
        hasChanges: true,
        useSet: true,
        patch: cloneState(safeNext),
        changedTopKeys: Object.keys(safeNext),
        changedStudentIds: [],
        noticeOrExamOrHolidayChanged: true,
        touchedClasses: null
      };
    }

    var hasSentinel = opts.deleteSentinel !== undefined && opts.deleteSentinel !== null;
    var diffOpts = {
      hasSentinel: hasSentinel,
      deleteSentinel: opts.deleteSentinel,
      maxDotDepth: typeof opts.maxDotDepth === 'number' ? opts.maxDotDepth : 2
    };

    var patch = {};
    var changedTopKeys = [];
    var changedStudentIds = [];
    var changedStudentMap = Object.create(null);
    var touchedClassesList = [];
    var touchedClassesMap = Object.create(null);
    var allClassesTouched = false;
    var noticeOrExamOrHolidayChanged = false;
    var useSet = false;

    function addStudent(id) {
      addUnique(changedStudentMap, changedStudentIds, id);
    }
    function addClass(cls) {
      if (!allClassesTouched) addUnique(touchedClassesMap, touchedClassesList, cls);
    }
    function markAllClasses() {
      allClassesTouched = true;
    }

    var topKeys = unionKeys(prev, safeNext);
    for (var ti = 0; ti < topKeys.length; ti++) {
      var key = topKeys[ti];
      var pVal = Object.prototype.hasOwnProperty.call(prev, key) ? prev[key] : undefined;
      var nVal = Object.prototype.hasOwnProperty.call(safeNext, key) ? safeNext[key] : undefined;

      if (normalizeJsonValue(pVal) === undefined && normalizeJsonValue(nVal) === undefined) continue;
      if (valuesEqual(pVal, nVal)) continue;

      if (!isSafeFieldKey(key)) {
        useSet = true;
      }

      if (key === 'attendance' || key === 'marks') {
        var nestedRes = diffTwoLevelStudentMap(key, pVal, nVal, patch, diffOpts, addStudent);
        if (nestedRes === 'USE_SET') {
          useSet = true;
        }
        if (nestedRes) changedTopKeys.push(key);
        continue;
      }

      if (key === 'sent') {
        var sentRes = diffOneLevelMap(key, pVal, nVal, patch, diffOpts);
        if (sentRes === 'USE_SET') useSet = true;
        if (sentRes) changedTopKeys.push(key);
        continue;
      }

      if (key === 'holidays') {
        var holRes = diffOneLevelMap(key, pVal, nVal, patch, diffOpts);
        if (holRes === 'USE_SET') useSet = true;
        if (holRes) {
          changedTopKeys.push(key);
          noticeOrExamOrHolidayChanged = true;
          markAllClasses();
        }
        continue;
      }

      if (key === 'students') {
        changedTopKeys.push(key);
        if (nVal === undefined) {
          if (hasSentinel) patch[key] = diffOpts.deleteSentinel;
          else useSet = true;
          if (Array.isArray(pVal)) {
            for (var rp = 0; rp < pVal.length; rp++) {
              if (pVal[rp] && pVal[rp].id != null) addStudent(pVal[rp].id);
              if (pVal[rp]) addClass(groupKeyFor(pVal[rp]));
            }
          }
          continue;
        }
        if (Array.isArray(pVal) && Array.isArray(nVal)) {
          var pIdx = indexByIdOrPos(pVal);
          var nIdx = indexByIdOrPos(nVal);
          var sKeys = unionKeys(pIdx.map, nIdx.map);
          for (var si = 0; si < sKeys.length; si++) {
            var sk = sKeys[si];
            var ps = pIdx.map[sk];
            var ns = nIdx.map[sk];
            if (!valuesEqual(ps, ns)) {
              if (ps && ps.id != null) addStudent(ps.id);
              if (ns && ns.id != null) addStudent(ns.id);
              if (ps) addClass(groupKeyFor(ps));
              if (ns) addClass(groupKeyFor(ns));
            }
          }
        }
        patch[key] = cloneState(nVal);
        continue;
      }

      if (key === 'notices' || key === 'exams' || key === 'homework' || key === 'examCopies') {
        changedTopKeys.push(key);
        noticeOrExamOrHolidayChanged = true;
        if (nVal === undefined) {
          if (hasSentinel) patch[key] = diffOpts.deleteSentinel;
          else useSet = true;
        } else {
          patch[key] = cloneState(nVal);
        }
        if (Array.isArray(pVal) && Array.isArray(nVal)) {
          var pList = indexByIdOrPos(pVal);
          var nList = indexByIdOrPos(nVal);
          var itemKeys = unionKeys(pList.map, nList.map);
          var anyItemDiff = false;
          for (var ii = 0; ii < itemKeys.length; ii++) {
            var ik = itemKeys[ii];
            var pi = pList.map[ik];
            var ni = nList.map[ik];
            if (valuesEqual(pi, ni)) continue;
            anyItemDiff = true;
            if (key === 'examCopies') {
              if (pi && pi.studentId != null && pi.studentId !== '') addStudent(pi.studentId);
              if (ni && ni.studentId != null && ni.studentId !== '') addStudent(ni.studentId);
            } else if (key === 'homework') {
              if (pi !== undefined) recordTargetsForHomework(pi, addClass, addStudent, markAllClasses);
              if (ni !== undefined) recordTargetsForHomework(ni, addClass, addStudent, markAllClasses);
            } else {
              if (pi !== undefined) recordTargetsForNoticeOrExam(pi, addClass, markAllClasses);
              if (ni !== undefined) recordTargetsForNoticeOrExam(ni, addClass, markAllClasses);
            }
          }
          if (!anyItemDiff) {
            // Only array ordering changed.
            markAllClasses();
          }
        } else {
          markAllClasses();
        }
        continue;
      }

      changedTopKeys.push(key);
      if (nVal === undefined) {
        if (hasSentinel && isSafeFieldKey(key)) {
          patch[key] = diffOpts.deleteSentinel;
        } else {
          useSet = true;
        }
      } else {
        patch[key] = cloneState(nVal);
      }
    }

    var hasChanges = changedTopKeys.length > 0;
    if (useSet && hasChanges) {
      patch = cloneState(safeNext);
    }

    return {
      hasChanges: hasChanges,
      useSet: useSet && hasChanges,
      patch: hasChanges ? patch : {},
      changedTopKeys: changedTopKeys,
      changedStudentIds: changedStudentIds,
      noticeOrExamOrHolidayChanged: noticeOrExamOrHolidayChanged,
      touchedClasses: allClassesTouched ? null : touchedClassesList
    };
  }

  function isNotFoundError(err) {
    if (!err) return false;
    var code = err.code != null ? String(err.code).toLowerCase() : '';
    if (code === 'not-found' || code === '5') return true;
    var msg = err.message != null ? String(err.message).toLowerCase() : '';
    return msg.indexOf('no document to update') !== -1;
  }

  function resolveStorage(storage) {
    if (storage !== undefined) return storage;
    return typeof localStorage !== 'undefined' ? localStorage : null;
  }

  function getPortalHashes(schoolId, storage) {
    var st = resolveStorage(storage);
    if (!st || !schoolId) return {};
    try {
      var raw = st.getItem(PORTAL_HASH_PREFIX + schoolId);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function savePortalHashes(schoolId, map, storage) {
    var st = resolveStorage(storage);
    if (!st || !schoolId) return false;
    try {
      st.setItem(PORTAL_HASH_PREFIX + schoolId, JSON.stringify(map || {}));
      return true;
    } catch (e) {
      return false;
    }
  }

  function shouldWritePortal(schoolId, portalId, dataObj, storage) {
    var hash = simpleHash(stableStringify(dataObj));
    if (!schoolId || !portalId) return { write: true, hash: hash };
    var hashes = getPortalHashes(schoolId, storage);
    var prevHash = Object.prototype.hasOwnProperty.call(hashes, portalId) ? hashes[portalId] : undefined;
    return { write: prevHash !== hash, hash: hash };
  }

  function markPortalWritten(schoolId, portalId, hash, storage) {
    if (!schoolId || !portalId) return false;
    var hashes = getPortalHashes(schoolId, storage);
    hashes[portalId] = hash;
    return savePortalHashes(schoolId, hashes, storage);
  }

  function removePortalHash(schoolId, portalId, storage) {
    if (!schoolId || !portalId) return false;
    var hashes = getPortalHashes(schoolId, storage);
    if (Object.prototype.hasOwnProperty.call(hashes, portalId)) {
      delete hashes[portalId];
      return savePortalHashes(schoolId, hashes, storage);
    }
    return true;
  }

  function recordPortalStat(controller, written) {
    if (controller && typeof controller.recordPortalStat === 'function') {
      controller.recordPortalStat(written);
    }
  }

  function getUserAssignments(user) {
    if (!user || typeof user !== 'object') return [];
    if (Array.isArray(user.assignments)) return user.assignments;
    if (user.class != null && user.class !== '' && user.section != null && user.section !== '') {
      return [{ class: user.class, stream: user.stream || '', section: user.section }];
    }
    return [];
  }

  function studentMatchesAssignments(student, assignments) {
    if (!student || !Array.isArray(assignments) || assignments.length === 0) return false;
    for (var i = 0; i < assignments.length; i++) {
      var a = assignments[i];
      if (!a) continue;
      if (
        String(student.class) === String(a.class) &&
        (!a.stream || String(student.stream || '') === String(a.stream)) &&
        String(student.section || '') === String(a.section || '')
      ) {
        return true;
      }
    }
    return false;
  }

  function groupMatchesAssignments(groupStr, assignments) {
    if (typeof groupStr !== 'string' || !groupStr) return false;
    var parts = groupStr.split('|');
    if (parts.length < 3) return false;
    return studentMatchesAssignments(
      { class: parts[0], stream: parts[1], section: parts.slice(2).join('|') },
      assignments
    );
  }

  function filterStudentNestedMap(srcMap, allowedStudentIds) {
    var out = {};
    if (!isPlainObject(srcMap)) return out;
    var outerKeys = Object.keys(srcMap);
    for (var i = 0; i < outerKeys.length; i++) {
      var ok = outerKeys[i];
      var inner = srcMap[ok];
      if (!isPlainObject(inner)) continue;
      var filteredInner = null;
      var innerKeys = Object.keys(inner);
      for (var j = 0; j < innerKeys.length; j++) {
        var sid = innerKeys[j];
        if (!allowedStudentIds[sid]) continue;
        if (!filteredInner) filteredInner = {};
        filteredInner[sid] = cloneState(inner[sid]);
      }
      if (filteredInner) {
        out[ok] = filteredInner;
      }
    }
    return out;
  }

  function notificationMatchesTeacher(n, assignments, allowedStudentIds, allowedGroupKeys) {
    if (!n || typeof n !== 'object') return false;
    if (n.sid && allowedStudentIds[String(n.sid)]) return true;
    if (n.studentId && allowedStudentIds[String(n.studentId)]) return true;
    if (n.sid || n.studentId) return false;
    if (n.group) {
      return !!allowedGroupKeys[String(n.group)] || groupMatchesAssignments(String(n.group), assignments);
    }
    if (n.class != null && String(n.class) !== '') {
      if (n.section != null && String(n.section) !== '') {
        return studentMatchesAssignments({ class: n.class, stream: n.stream || '', section: n.section }, assignments);
      }
      for (var i = 0; i < assignments.length; i++) {
        var a = assignments[i];
        if (!a) continue;
        if (String(a.class) === String(n.class) && (!n.stream || !a.stream || String(a.stream) === String(n.stream))) {
          return true;
        }
      }
      return false;
    }
    if (n.scope === 'all' || n.type === 'notice' || !n.scope) {
      return true;
    }
    return false;
  }

  function copyIfPresent(dst, src, key) {
    if (Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined) {
      dst[key] = cloneState(src[key]);
    }
  }

  function buildScopedSnapshot(state, user) {
    if (!state || typeof state !== 'object') return null;
    if (!user || typeof user !== 'object') return null;

    if (user.role === 'admin') {
      return cloneState(state);
    }

    if (user.role === 'teacher') {
      var assignments = getUserAssignments(user);
      var allStudents = Array.isArray(state.students) ? state.students : [];
      var students = [];
      var allowedStudentIds = Object.create(null);
      var allowedGroupKeys = Object.create(null);
      var i;

      for (i = 0; i < assignments.length; i++) {
        if (assignments[i]) {
          allowedGroupKeys[groupKeyFor(assignments[i])] = true;
        }
      }

      for (i = 0; i < allStudents.length; i++) {
        var s = allStudents[i];
        if (studentMatchesAssignments(s, assignments)) {
          students.push(cloneState(s));
          if (s.id != null) allowedStudentIds[String(s.id)] = true;
          allowedGroupKeys[groupKeyFor(s)] = true;
        }
      }

      var homework = [];
      if (Array.isArray(state.homework)) {
        for (i = 0; i < state.homework.length; i++) {
          var h = state.homework[i];
          if (!h || typeof h !== 'object') continue;
          if (h.sid) {
            if (allowedStudentIds[String(h.sid)]) homework.push(cloneState(h));
          } else if (h.group) {
            if (allowedGroupKeys[String(h.group)] || groupMatchesAssignments(String(h.group), assignments)) {
              homework.push(cloneState(h));
            }
          } else if (h.class != null && h.section != null && String(h.class) !== '' && String(h.section) !== '') {
            if (studentMatchesAssignments({ class: h.class, stream: h.stream || '', section: h.section }, assignments)) {
              homework.push(cloneState(h));
            }
          }
        }
      }

      var notifications = [];
      if (Array.isArray(state.notifications)) {
        for (i = 0; i < state.notifications.length; i++) {
          var notif = state.notifications[i];
          if (notificationMatchesTeacher(notif, assignments, allowedStudentIds, allowedGroupKeys)) {
            notifications.push(cloneState(notif));
          }
        }
      }

      var users = [];
      if (Array.isArray(state.users)) {
        for (i = 0; i < state.users.length; i++) {
          var u = state.users[i];
          if (!u || typeof u !== 'object') continue;
          var isSelf = user.id != null && user.id !== ''
            ? u.id === user.id
            : (user.username != null && u.username === user.username);
          if (isSelf) {
            users.push(cloneState(u));
          }
        }
      }

      var scoped = {
        students: students,
        attendance: filterStudentNestedMap(state.attendance, allowedStudentIds),
        marks: filterStudentNestedMap(state.marks, allowedStudentIds),
        notices: Array.isArray(state.notices) ? cloneState(state.notices) : [],
        notifications: notifications,
        exams: Array.isArray(state.exams) ? cloneState(state.exams) : [],
        holidays: isPlainObject(state.holidays) ? cloneState(state.holidays) : {},
        homework: homework,
        users: users
      };

      copyIfPresent(scoped, state, 'structure');
      copyIfPresent(scoped, state, 'institute');
      copyIfPresent(scoped, state, 'orgType');
      copyIfPresent(scoped, state, 'coachingClasses');
      copyIfPresent(scoped, state, 'coachingSubjects');
      copyIfPresent(scoped, state, 'coachingClassFees');
      copyIfPresent(scoped, state, 'waSettings');
      copyIfPresent(scoped, state, 'auto');

      return scoped;
    }

    return null;
  }

  function saveLocalCache(key, data, storage) {
    var st = resolveStorage(storage);
    if (!st || !key) return false;
    try {
      st.setItem(key, JSON.stringify(data));
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadLocalCache(key, storage) {
    var st = resolveStorage(storage);
    if (!st || !key) return null;
    try {
      var raw = st.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function clearAllLocalCaches(storage) {
    var st = resolveStorage(storage);
    if (!st) return 0;
    var removed = 0;
    try {
      var toRemove = [];
      for (var i = 0; i < st.length; i++) {
        var k = st.key(i);
        if (k && (k.indexOf(CACHE_PREFIX) === 0 || k.indexOf(PORTAL_HASH_PREFIX) === 0)) {
          toRemove.push(k);
        }
      }
      for (var j = 0; j < toRemove.length; j++) {
        st.removeItem(toRemove[j]);
        removed++;
      }
    } catch (e) {
      return removed;
    }
    return removed;
  }

  function createSyncController(deps) {
    deps = deps || {};
    var debounceMs = typeof deps.debounceMs === 'number' ? deps.debounceMs : 700;
    var maxDotDepth = typeof deps.maxDotDepth === 'number' ? deps.maxDotDepth : 2;
    var baseline = null;
    var timer = null;
    var pendingSilent = true;
    var inFlight = false;
    var inFlightPromise = null;
    var queuedAgain = false;
    var queuedSilent = true;
    var echoCount = 0;
    var unbindUnload = null;

    var stats = {
      savesQueued: 0,
      savesFlushed: 0,
      writesSaved: 0,
      skippedNoOp: 0,
      lastPatchKeys: [],
      portalsSkipped: 0,
      portalsWritten: 0
    };

    function getStats() {
      return {
        savesQueued: stats.savesQueued,
        savesFlushed: stats.savesFlushed,
        writesSaved: stats.writesSaved,
        skippedNoOp: stats.skippedNoOp,
        lastPatchKeys: stats.lastPatchKeys.slice(),
        portalsSkipped: stats.portalsSkipped,
        portalsWritten: stats.portalsWritten
      };
    }

    function emitStats() {
      if (typeof deps.onStats === 'function') {
        try {
          deps.onStats(getStats());
        } catch (e) {}
      }
    }

    function markBaseline(state) {
      baseline = state == null ? null : cloneState(state);
    }

    function clearPendingTimer() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        return true;
      }
      return false;
    }

    function executeOneWrite(silent) {
      var doc = typeof deps.getDoc === 'function' ? deps.getDoc() : null;
      var currentState = typeof deps.getState === 'function' ? deps.getState() : null;
      if (!doc || !currentState) {
        return Promise.resolve(false);
      }

      var snapshot = cloneState(currentState);
      var diff = computeDiffPatch(baseline, snapshot, {
        deleteSentinel: deps.deleteSentinel,
        maxDotDepth: maxDotDepth
      });

      if (!diff.hasChanges) {
        stats.skippedNoOp++;
        emitStats();
        return Promise.resolve(true);
      }

      if (typeof deps.onBeforeWrite === 'function') {
        try {
          deps.onBeforeWrite(diff, snapshot, silent);
        } catch (e) {}
      }

      echoCount++;
      var writePromise;
      try {
        if (diff.useSet) {
          writePromise = Promise.resolve(doc.set(diff.patch));
        } else {
          writePromise = Promise.resolve(doc.update(diff.patch)).catch(function (err) {
            if (isNotFoundError(err)) {
              return Promise.resolve(doc.set(snapshot));
            }
            throw err;
          });
        }
      } catch (syncErr) {
        writePromise = Promise.reject(syncErr);
      }

      return writePromise.then(
        function () {
          markBaseline(snapshot);
          stats.savesFlushed++;
          stats.lastPatchKeys = Object.keys(diff.patch || {});
          emitStats();
          if (typeof deps.onAfterWrite === 'function') {
            try {
              deps.onAfterWrite(diff, snapshot, silent);
            } catch (e) {}
          }
          return true;
        },
        function (err) {
          if (echoCount > 0) echoCount--;
          emitStats();
          if (typeof deps.onError === 'function') {
            try {
              deps.onError(err, diff, silent);
            } catch (e) {}
          }
          return false;
        }
      );
    }

    function runDrain(initialSilent) {
      inFlight = true;
      var lastResult = true;

      function step(silent) {
        return executeOneWrite(silent).then(function (ok) {
          lastResult = ok;
          if (queuedAgain) {
            queuedAgain = false;
            var nextSilent = queuedSilent;
            queuedSilent = true;
            return step(nextSilent);
          }
          inFlight = false;
          inFlightPromise = null;
          return lastResult;
        });
      }

      inFlightPromise = step(initialSilent);
      return inFlightPromise;
    }

    function flushSaveInternal(silent, alreadyCountedTimer) {
      var hadTimer = clearPendingTimer();
      var effectiveSilent = hadTimer ? (pendingSilent && !!silent) : !!silent;
      pendingSilent = true;

      if (inFlight) {
        if (queuedAgain || (!alreadyCountedTimer && hadTimer)) {
          stats.writesSaved++;
        }
        queuedAgain = true;
        queuedSilent = queuedSilent && effectiveSilent;
        emitStats();
        return inFlightPromise;
      }

      return runDrain(effectiveSilent);
    }

    function flushSave(silent) {
      return flushSaveInternal(silent, false);
    }

    function scheduleSave(silent, opts) {
      opts = opts || {};
      stats.savesQueued++;

      if (typeof opts.onLocalCache === 'function') {
        try {
          opts.onLocalCache();
        } catch (e) {}
      }

      if (opts.immediate) {
        var counted = timer !== null;
        if (counted) {
          stats.writesSaved++;
        }
        emitStats();
        return flushSaveInternal(silent, counted);
      }

      var hadTimer = clearPendingTimer();
      if (hadTimer) {
        stats.writesSaved++;
        pendingSilent = pendingSilent && !!silent;
      } else {
        pendingSilent = !!silent;
      }

      emitStats();
      timer = setTimeout(function () {
        timer = null;
        var s = pendingSilent;
        pendingSilent = true;
        flushSave(s);
      }, debounceMs);

      return Promise.resolve(true);
    }

    function shouldSuppressEcho() {
      if (echoCount > 0) {
        echoCount--;
        return true;
      }
      return false;
    }

    function recordPortalStatInner(written) {
      if (written) {
        stats.portalsWritten++;
      } else {
        stats.portalsSkipped++;
      }
      emitStats();
    }

    function reset() {
      clearPendingTimer();
      pendingSilent = true;
      baseline = null;
      echoCount = 0;
      queuedAgain = false;
      queuedSilent = true;
    }

    function bindUnloadFlush() {
      if (unbindUnload) return unbindUnload;
      var hasDoc = typeof document !== 'undefined' && document && typeof document.addEventListener === 'function';
      var hasWin = typeof window !== 'undefined' && window && typeof window.addEventListener === 'function';

      function onVisibilityChange() {
        if (hasDoc && document.visibilityState === 'hidden' && timer !== null) {
          flushSave(true);
        }
      }

      function onPageUnload() {
        if (timer !== null) {
          flushSave(true);
        }
      }

      if (hasDoc) document.addEventListener('visibilitychange', onVisibilityChange);
      if (hasWin) {
        window.addEventListener('pagehide', onPageUnload);
        window.addEventListener('beforeunload', onPageUnload);
      }

      unbindUnload = function () {
        if (hasDoc && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        if (hasWin && typeof window.removeEventListener === 'function') {
          window.removeEventListener('pagehide', onPageUnload);
          window.removeEventListener('beforeunload', onPageUnload);
        }
        unbindUnload = null;
      };

      return unbindUnload;
    }

    return {
      markBaseline: markBaseline,
      scheduleSave: scheduleSave,
      flushSave: flushSave,
      shouldSuppressEcho: shouldSuppressEcho,
      recordPortalStat: recordPortalStatInner,
      reset: reset,
      getStats: getStats,
      bindUnloadFlush: bindUnloadFlush
    };
  }

  return {
    simpleHash: simpleHash,
    isSafeFieldKey: isSafeFieldKey,
    cloneState: cloneState,
    computeDiffPatch: computeDiffPatch,
    createSyncController: createSyncController,
    getPortalHashes: getPortalHashes,
    savePortalHashes: savePortalHashes,
    shouldWritePortal: shouldWritePortal,
    markPortalWritten: markPortalWritten,
    removePortalHash: removePortalHash,
    recordPortalStat: recordPortalStat,
    buildScopedSnapshot: buildScopedSnapshot,
    saveLocalCache: saveLocalCache,
    loadLocalCache: loadLocalCache,
    clearAllLocalCaches: clearAllLocalCaches
  };
});
