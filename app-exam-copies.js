/* Roll Book — Exam Copy Auto-Scanner & PDF Converter (Zero-dependency UMD)
 * Converts teacher notebook/exam copy photos into clean, shadow-removed scanned A4 PDFs
 * and enforces strict per-student visibility in the student portal.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.RBExamCopies = api;
  } else if (root) {
    root.RBExamCopies = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_PDF_BYTES = 700 * 1024;
  var MAX_PAGES = 12;
  var SCAN_MODES = [
    { id: 'magic', label: 'Magic Scan' },
    { id: 'bw', label: 'Crisp B&W' },
    { id: 'original', label: 'Original' }
  ];

  function defaultEsc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pickEsc(fn) {
    return typeof fn === 'function' ? fn : defaultEsc;
  }

  function copiesForStudent(copies, studentId) {
    if (!Array.isArray(copies) || !studentId) return [];
    var sid = String(studentId);
    return copies.filter(function (c) { return c && String(c.studentId) === sid; })
      .slice()
      .sort(function (a, b) { return String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')); });
  }

  function copiesForStaff(copies, scopedStudentIds) {
    if (!Array.isArray(copies)) return [];
    if (!scopedStudentIds) {
      return copies.slice().sort(function (a, b) { return String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')); });
    }
    var allowed = scopedStudentIds instanceof Set ? scopedStudentIds : new Set(scopedStudentIds.map(String));
    return copies.filter(function (c) { return c && allowed.has(String(c.studentId)); })
      .slice()
      .sort(function (a, b) { return String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')); });
  }

  function estimateDataUrlBytes(dataUrl) {
    if (typeof dataUrl !== 'string') return 0;
    var idx = dataUrl.indexOf(',');
    var b64 = idx > -1 ? dataUrl.slice(idx + 1) : dataUrl;
    var padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }

  /* Pure pixel-level CamScanner-style document enhancement:
   * Levels uneven phone shadows using a downsampled box-blurred background estimate,
   * stretches white notebook paper toward crisp white, and sharpens handwritten ink.
   */
  function applyDocumentFilter(imageData, width, height, mode) {
    if (!imageData || !imageData.data || mode === 'original') return imageData;
    var d = imageData.data;
    var total = width * height;
    var lum = new Uint8Array(total);
    var i, p;
    for (i = 0, p = 0; i < total; i++, p += 4) {
      lum[i] = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
    }

    // Coarse illumination grid (removes phone shadows across paper!)
    var step = Math.max(12, Math.floor(Math.min(width, height) / 14));
    var gw = Math.max(1, Math.ceil(width / step));
    var gh = Math.max(1, Math.ceil(height / step));
    var grid = new Float32Array(gw * gh);
    var gx, gy, x, y, maxV, v, idx;
    for (gy = 0; gy < gh; gy++) {
      var y0 = gy * step;
      var y1 = Math.min(height, y0 + step);
      for (gx = 0; gx < gw; gx++) {
        var x0 = gx * step;
        var x1 = Math.min(width, x0 + step);
        // Sample 90th-percentile-like bright paper level using top max (clamped against glare)
        var sum = 0;
        var cnt = 0;
        maxV = 120;
        for (y = y0; y < y1; y += 2) {
          for (x = x0; x < x1; x += 2) {
            v = lum[y * width + x];
            if (v > maxV) maxV = v;
            sum += v;
            cnt++;
          }
        }
        var mean = cnt ? sum / cnt : 200;
        grid[gy * gw + gx] = Math.max(110, Math.min(255, maxV * 0.65 + mean * 0.35));
      }
    }

    for (y = 0; y < height; y++) {
      var gyf = (y / step);
      var gy0 = Math.min(gh - 1, Math.floor(gyf));
      for (x = 0; x < width; x++) {
        var gxf = (x / step);
        var gx0 = Math.min(gw - 1, Math.floor(gxf));
        idx = y * width + x;
        p = idx * 4;
        var bg = grid[gy0 * gw + gx0];
        var gain = 248 / bg;

        if (mode === 'bw') {
          var norm = Math.min(255, Math.max(0, lum[idx] * gain));
          // Soft-threshold photocopy curve so pen/pencil stays sharp without jagged noise
          var out;
          if (norm > 192) out = 255;
          else if (norm < 118) out = Math.max(0, Math.round(norm * 0.62));
          else out = Math.round(((norm - 118) / (192 - 118)) * 255);
          d[p] = out;
          d[p + 1] = out;
          d[p + 2] = out;
        } else {
          // Magic Scan (keeps blue/red ink & teacher checkmarks crisp on clean white paper!)
          var r = Math.min(255, d[p] * gain);
          var g = Math.min(255, d[p + 1] * gain);
          var b = Math.min(255, d[p + 2] * gain);
          // Mild S-curve contrast + push near-white paper fully clean
          var l = 0.299 * r + 0.587 * g + 0.114 * b;
          var sat = Math.max(r, g, b) - Math.min(r, g, b);
          if (l > 210 && sat < 28) {
            r = 255; g = 255; b = 255;
          } else {
            r = Math.min(255, Math.max(0, (r - 128) * 1.18 + 132));
            g = Math.min(255, Math.max(0, (g - 128) * 1.18 + 132));
            b = Math.min(255, Math.max(0, (b - 128) * 1.18 + 132));
          }
          d[p] = r;
          d[p + 1] = g;
          d[p + 2] = b;
        }
      }
    }
    return imageData;
  }

  function defaultCorners() {
    return [
      { x: 0.03, y: 0.03 },
      { x: 0.97, y: 0.03 },
      { x: 0.97, y: 0.97 },
      { x: 0.03, y: 0.97 }
    ];
  }

  function fullCorners() {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 }
    ];
  }

  function cloneCorners(corners) {
    if (!Array.isArray(corners) || corners.length !== 4) return fullCorners();
    return corners.map(function (pt) {
      return {
        x: Math.max(0, Math.min(1, Number(pt && pt.x) || 0)),
        y: Math.max(0, Math.min(1, Number(pt && pt.y) || 0))
      };
    });
  }

  function isFullCorners(corners) {
    if (!Array.isArray(corners) || corners.length !== 4) return true;
    var f = fullCorners();
    for (var i = 0; i < 4; i++) {
      if (Math.abs((corners[i].x || 0) - f[i].x) > 0.015 || Math.abs((corners[i].y || 0) - f[i].y) > 0.015) {
        return false;
      }
    }
    return true;
  }

  function quadArea(pts) {
    var sum = 0;
    for (var i = 0; i < 4; i++) {
      var a = pts[i];
      var b = pts[(i + 1) % 4];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) / 2;
  }

  function isConvexQuad(pts) {
    if (!Array.isArray(pts) || pts.length !== 4) return false;
    var sign = 0;
    for (var i = 0; i < 4; i++) {
      var a = pts[i];
      var b = pts[(i + 1) % 4];
      var c = pts[(i + 2) % 4];
      var cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) < 1e-6) return false;
      var s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (sign !== s) return false;
    }
    return true;
  }

  /* Fast pure-pixel document boundary detector:
   * Finds the largest bright paper region contrasting against the desk background
   * using a 4-connected BFS flood fill, then extracts TL/TR/BR/BL extremal corners.
   */
  function detectPageCornersFromPixels(rgba, w, h) {
    var total = w * h;
    if (!rgba || total < 64) return { corners: defaultCorners(), detected: false };
    var lum = new Uint8Array(total);
    var borderSum = 0;
    var borderCnt = 0;
    var x, y, i, p;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        i = y * w + x;
        p = i * 4;
        var v = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
        lum[i] = v;
        if (x < 3 || y < 3 || x >= w - 3 || y >= h - 3) {
          borderSum += v;
          borderCnt++;
        }
      }
    }
    var borderMean = borderCnt ? borderSum / borderCnt : 0;

    // Sample interior histogram to locate paper brightness (around 80th percentile)
    var hist = new Uint32Array(256);
    var innerCnt = 0;
    var y0 = Math.floor(h * 0.1);
    var y1 = Math.ceil(h * 0.9);
    var x0 = Math.floor(w * 0.1);
    var x1 = Math.ceil(w * 0.9);
    for (y = y0; y < y1; y++) {
      for (x = x0; x < x1; x++) {
        hist[lum[y * w + x]]++;
        innerCnt++;
      }
    }
    var acc = 0;
    var p80 = 200;
    var target = Math.floor(innerCnt * 0.8);
    for (i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) { p80 = i; break; }
    }

    // Require clear contrast between desk rim and notebook paper
    if (p80 - borderMean < 20) {
      return { corners: defaultCorners(), detected: false };
    }
    var thresh = Math.round(borderMean + (p80 - borderMean) * 0.48);

    // Find largest connected bright component (paper sheet)
    var visited = new Uint8Array(total);
    var queue = new Int32Array(total);
    var bestPts = null;
    var bestSize = 0;
    for (i = 0; i < total; i++) {
      if (visited[i] || lum[i] < thresh) continue;
      var qh = 0;
      var qt = 0;
      queue[qt++] = i;
      visited[i] = 1;
      var minSum = Infinity, maxSum = -Infinity;
      var minDiff = Infinity, maxDiff = -Infinity;
      var tl = null, tr = null, br = null, bl = null;
      while (qh < qt) {
        var cur = queue[qh++];
        var cy = (cur / w) | 0;
        var cx = cur - cy * w;
        var s = cx + cy;
        var df = cx - cy;
        if (s < minSum) { minSum = s; tl = { x: cx, y: cy }; }
        if (s > maxSum) { maxSum = s; br = { x: cx, y: cy }; }
        if (df > maxDiff) { maxDiff = df; tr = { x: cx, y: cy }; }
        if (df < minDiff) { minDiff = df; bl = { x: cx, y: cy }; }
        if (cx > 0 && !visited[cur - 1] && lum[cur - 1] >= thresh) { visited[cur - 1] = 1; queue[qt++] = cur - 1; }
        if (cx + 1 < w && !visited[cur + 1] && lum[cur + 1] >= thresh) { visited[cur + 1] = 1; queue[qt++] = cur + 1; }
        if (cy > 0 && !visited[cur - w] && lum[cur - w] >= thresh) { visited[cur - w] = 1; queue[qt++] = cur - w; }
        if (cy + 1 < h && !visited[cur + w] && lum[cur + w] >= thresh) { visited[cur + w] = 1; queue[qt++] = cur + w; }
      }
      if (qt > bestSize) {
        bestSize = qt;
        bestPts = [tl, tr, br, bl];
      }
    }

    if (!bestPts || bestSize < total * 0.16) {
      return { corners: defaultCorners(), detected: false };
    }

    var norm = bestPts.map(function (pt) {
      return {
        x: Math.max(0, Math.min(1, pt.x / Math.max(1, w - 1))),
        y: Math.max(0, Math.min(1, pt.y / Math.max(1, h - 1)))
      };
    });
    var area = quadArea(norm);
    if (!isConvexQuad(norm) || area < 0.18 || area > 0.96) {
      return { corners: defaultCorners(), detected: false };
    }
    return { corners: norm, detected: true };
  }

  function detectPageCornersFromSource(source, maxDim) {
    if (typeof document === 'undefined' || !source) return { corners: defaultCorners(), detected: false };
    var srcW = source.videoWidth || source.naturalWidth || source.width || 0;
    var srcH = source.videoHeight || source.naturalHeight || source.height || 0;
    if (srcW < 16 || srcH < 16) return { corners: defaultCorners(), detected: false };
    var limit = Number(maxDim) || 190;
    var k = Math.min(1, limit / Math.max(srcW, srcH));
    var cw = Math.max(16, Math.round(srcW * k));
    var ch = Math.max(16, Math.round(srcH * k));
    var c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, cw, ch);
    var data = ctx.getImageData(0, 0, cw, ch).data;
    return detectPageCornersFromPixels(data, cw, ch);
  }

  function solveLinear8(A, b) {
    var n = 8;
    var M = [];
    var i, j, k;
    for (i = 0; i < n; i++) {
      M.push(A[i].slice().concat([b[i]]));
    }
    for (i = 0; i < n; i++) {
      var piv = i;
      for (k = i + 1; k < n; k++) {
        if (Math.abs(M[k][i]) > Math.abs(M[piv][i])) piv = k;
      }
      if (Math.abs(M[piv][i]) < 1e-12) return null;
      if (piv !== i) {
        var tmp = M[i]; M[i] = M[piv]; M[piv] = tmp;
      }
      var div = M[i][i];
      for (j = i; j <= n; j++) M[i][j] /= div;
      for (k = 0; k < n; k++) {
        if (k === i) continue;
        var f = M[k][i];
        for (j = i; j <= n; j++) M[k][j] -= f * M[i][j];
      }
    }
    return M.map(function (row) { return row[n]; });
  }

  // Maps destination rect [0..dstW-1]x[0..dstH-1] -> source quad pixels [TL, TR, BR, BL]
  function computeHomography(srcPts, dstW, dstH) {
    var dstPts = [
      { x: 0, y: 0 },
      { x: dstW - 1, y: 0 },
      { x: dstW - 1, y: dstH - 1 },
      { x: 0, y: dstH - 1 }
    ];
    var A = [];
    var b = [];
    for (var i = 0; i < 4; i++) {
      var u = dstPts[i].x;
      var v = dstPts[i].y;
      var x = srcPts[i].x;
      var y = srcPts[i].y;
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
      b.push(y);
    }
    return solveLinear8(A, b);
  }

  function warpPerspectiveToCanvas(img, corners, maxDim) {
    var srcW = img.naturalWidth || img.width || 800;
    var srcH = img.naturalHeight || img.height || 1000;
    var norm = cloneCorners(corners);
    var srcPts = norm.map(function (pt) {
      return { x: pt.x * (srcW - 1), y: pt.y * (srcH - 1) };
    });
    if (!isConvexQuad(srcPts)) {
      srcPts = [
        { x: 0, y: 0 },
        { x: srcW - 1, y: 0 },
        { x: srcW - 1, y: srcH - 1 },
        { x: 0, y: srcH - 1 }
      ];
    }

    function dist(a, b) { return Math.hypot(b.x - a.x, b.y - a.y); }
    var topW = dist(srcPts[0], srcPts[1]);
    var botW = dist(srcPts[3], srcPts[2]);
    var leftH = dist(srcPts[0], srcPts[3]);
    var rightH = dist(srcPts[1], srcPts[2]);
    var rawW = Math.max(20, Math.round((topW + botW) / 2));
    var rawH = Math.max(20, Math.round((leftH + rightH) / 2));
    var scale = Math.min(1, (Number(maxDim) || 1240) / Math.max(rawW, rawH));
    var dstW = Math.max(20, Math.round(rawW * scale));
    var dstH = Math.max(20, Math.round(rawH * scale));

    var H = computeHomography(srcPts, dstW, dstH);
    var dstCanvas = document.createElement('canvas');
    dstCanvas.width = dstW;
    dstCanvas.height = dstH;
    var dCtx = dstCanvas.getContext('2d', { willReadFrequently: true });
    if (!H) {
      dCtx.drawImage(img, 0, 0, dstW, dstH);
      return dstCanvas;
    }

    // Draw source at capped working resolution for fast bilinear sampling
    var workScale = Math.min(1, 1600 / Math.max(srcW, srcH));
    var ww = Math.max(2, Math.round(srcW * workScale));
    var wh = Math.max(2, Math.round(srcH * workScale));
    var srcCanvas = document.createElement('canvas');
    srcCanvas.width = ww;
    srcCanvas.height = wh;
    var sCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
    sCtx.drawImage(img, 0, 0, ww, wh);
    var sData = sCtx.getImageData(0, 0, ww, wh).data;

    var scaledSrcPts = srcPts.map(function (pt) { return { x: pt.x * workScale, y: pt.y * workScale }; });
    var Hs = computeHomography(scaledSrcPts, dstW, dstH) || H;

    var outImg = dCtx.createImageData(dstW, dstH);
    var oData = outImg.data;
    var h0 = Hs[0], h1 = Hs[1], h2 = Hs[2], h3 = Hs[3], h4 = Hs[4], h5 = Hs[5], h6 = Hs[6], h7 = Hs[7];
    var maxX = ww - 1;
    var maxY = wh - 1;
    var x, y, di, denom, sx, sy, x0, y0, x1, y1, fx, fy, w00, w10, w01, w11, p00, p10, p01, p11;
    for (y = 0; y < dstH; y++) {
      for (x = 0; x < dstW; x++) {
        denom = h6 * x + h7 * y + 1;
        sx = (h0 * x + h1 * y + h2) / denom;
        sy = (h3 * x + h4 * y + h5) / denom;
        if (sx < 0) sx = 0; else if (sx > maxX) sx = maxX;
        if (sy < 0) sy = 0; else if (sy > maxY) sy = maxY;
        x0 = Math.floor(sx);
        y0 = Math.floor(sy);
        x1 = x0 < maxX ? x0 + 1 : x0;
        y1 = y0 < maxY ? y0 + 1 : y0;
        fx = sx - x0;
        fy = sy - y0;
        w00 = (1 - fx) * (1 - fy);
        w10 = fx * (1 - fy);
        w01 = (1 - fx) * fy;
        w11 = fx * fy;
        p00 = (y0 * ww + x0) * 4;
        p10 = (y0 * ww + x1) * 4;
        p01 = (y1 * ww + x0) * 4;
        p11 = (y1 * ww + x1) * 4;
        di = (y * dstW + x) * 4;
        oData[di] = sData[p00] * w00 + sData[p10] * w10 + sData[p01] * w01 + sData[p11] * w11;
        oData[di + 1] = sData[p00 + 1] * w00 + sData[p10 + 1] * w10 + sData[p01 + 1] * w01 + sData[p11 + 1] * w11;
        oData[di + 2] = sData[p00 + 2] * w00 + sData[p10 + 2] * w10 + sData[p01 + 2] * w01 + sData[p11 + 2] * w11;
        oData[di + 3] = 255;
      }
    }
    dCtx.putImageData(outImg, 0, 0);
    return dstCanvas;
  }

  function loadImageFromSrc(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('Could not read image')); };
      img.src = src;
    });
  }

  function fileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error('Could not read file')); };
      reader.readAsDataURL(file);
    });
  }

  async function renderScannedPageDataUrl(rawSrc, opts) {
    var o = opts || {};
    var mode = o.mode || 'magic';
    var rotation = ((Number(o.rotation) || 0) % 360 + 360) % 360;
    var maxDim = Number(o.maxDim) || 1280;
    var quality = Number(o.quality) || 0.78;
    var corners = o.corners ? cloneCorners(o.corners) : null;
    var img = typeof rawSrc === 'string' ? await loadImageFromSrc(rawSrc) : rawSrc;

    var baseCanvas;
    if (corners && !isFullCorners(corners) && isConvexQuad(corners)) {
      baseCanvas = warpPerspectiveToCanvas(img, corners, maxDim);
    } else {
      var srcW = img.naturalWidth || img.width || 800;
      var srcH = img.naturalHeight || img.height || 1000;
      var scale0 = Math.min(1, maxDim / Math.max(srcW, srcH));
      baseCanvas = document.createElement('canvas');
      baseCanvas.width = Math.max(1, Math.round(srcW * scale0));
      baseCanvas.height = Math.max(1, Math.round(srcH * scale0));
      var bCtx = baseCanvas.getContext('2d', { willReadFrequently: true });
      bCtx.fillStyle = '#FFFFFF';
      bCtx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
      bCtx.drawImage(img, 0, 0, baseCanvas.width, baseCanvas.height);
    }

    var bw = baseCanvas.width;
    var bh = baseCanvas.height;
    var swap = rotation === 90 || rotation === 270;
    var cw = swap ? bh : bw;
    var ch = swap ? bw : bh;

    var canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, cw, ch);
    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(baseCanvas, -bw / 2, -bh / 2, bw, bh);
    ctx.restore();

    if (mode !== 'original') {
      var imgData = ctx.getImageData(0, 0, cw, ch);
      applyDocumentFilter(imgData, cw, ch, mode);
      ctx.putImageData(imgData, 0, 0);
    }

    return {
      dataUrl: canvas.toDataURL('image/jpeg', quality),
      width: cw,
      height: ch
    };
  }

  async function addRawSourcePage(rawSrc, mode, preDetectedCorners) {
    var img = await loadImageFromSrc(rawSrc);
    var det = preDetectedCorners
      ? { corners: cloneCorners(preDetectedCorners), detected: true }
      : detectPageCornersFromSource(img, 190);
    var chosenCorners = det.detected ? det.corners : fullCorners();
    var preview = await renderScannedPageDataUrl(img, {
      mode: mode || 'magic',
      rotation: 0,
      corners: chosenCorners,
      maxDim: 820,
      quality: 0.72
    });
    return {
      id: 'pg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      rawSrc: rawSrc,
      corners: chosenCorners,
      autoCropped: !!det.detected,
      previewUrl: preview.dataUrl,
      width: preview.width,
      height: preview.height,
      rotation: 0,
      mode: mode || 'magic'
    };
  }

  async function addPhotoFile(file, mode) {
    if (!file) throw new Error('No photo selected');
    var rawSrc = await fileToDataUrl(file);
    return await addRawSourcePage(rawSrc, mode || 'magic');
  }

  async function refreshPagePreview(page) {
    if (!page || !page.rawSrc) return page;
    var out = await renderScannedPageDataUrl(page.rawSrc, {
      mode: page.mode || 'magic',
      rotation: page.rotation || 0,
      corners: page.corners || fullCorners(),
      maxDim: 820,
      quality: 0.72
    });
    page.previewUrl = out.dataUrl;
    page.width = out.width;
    page.height = out.height;
    return page;
  }

  async function buildExamCopyPdf(opts) {
    var o = opts || {};
    var pages = Array.isArray(o.pages) ? o.pages : [];
    var student = o.student || {};
    var inst = o.institute || {};
    var title = String(o.title || 'Exam Copy').trim();
    var subject = String(o.subject || '').trim();
    var dateStr = String(o.date || new Date().toISOString().slice(0, 10));
    var isCoaching = !!o.isCoaching;
    var maxBytes = Number(o.maxBytes) || MAX_PDF_BYTES;
    var loadPdfLib = o.loadPdfLib;

    if (!pages.length) return { ok: false, error: 'Add at least one copy photo first.' };
    if (pages.length > MAX_PAGES) return { ok: false, error: 'Please upload up to ' + MAX_PAGES + ' pages per PDF (split larger copies into Part 1 / Part 2).' };
    if (typeof loadPdfLib === 'function') await loadPdfLib();
    if (!window.jspdf || !window.jspdf.jsPDF) {
      return { ok: false, error: 'PDF library could not load. Check your internet connection.' };
    }

    var attempts = [
      { maxDim: 1240, quality: 0.74 },
      { maxDim: 1020, quality: 0.60 },
      { maxDim: 860, quality: 0.46 },
      { maxDim: 720, quality: 0.34 }
    ];

    for (var ai = 0; ai < attempts.length; ai++) {
      var att = attempts[ai];
      var doc = new window.jspdf.jsPDF({ orientation: 'p', unit: 'mm', format: 'a4', compress: true });
      var pageW = 210;
      var pageH = 297;

      for (var pi = 0; pi < pages.length; pi++) {
        if (pi > 0) doc.addPage();
        var pg = pages[pi];
        var scanned = await renderScannedPageDataUrl(pg.rawSrc, {
          mode: pg.mode || 'magic',
          rotation: pg.rotation || 0,
          corners: pg.corners || fullCorners(),
          maxDim: att.maxDim,
          quality: att.quality
        });

        // Header bar on page 1 (compact stripe on subsequent pages)
        var topMargin = pi === 0 ? 28 : 14;
        if (pi === 0) {
          doc.setFillColor(91, 79, 233);
          doc.rect(0, 0, pageW, 22, 'F');
          doc.setTextColor(255, 255, 255);
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(12);
          doc.text((inst.name || 'Roll Book') + '  —  ' + title, 10, 9);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(8.5);
          var metaLine = 'Student: ' + (student.name || '')
            + '   |   Class ' + (student.class || '') + (student.stream ? ' ' + student.stream : '') + ' · ' + (isCoaching ? 'Batch ' : 'Sec ') + (student.section || '')
            + (!isCoaching && student.rollNo ? '   |   Roll ' + student.rollNo : '')
            + (subject ? '   |   ' + subject : '');
          doc.text(metaLine, 10, 16.5);
        } else {
          doc.setFillColor(244, 243, 255);
          doc.rect(0, 0, pageW, 10, 'F');
          doc.setTextColor(65, 62, 120);
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8.5);
          doc.text((student.name || '') + ' — ' + title, 10, 6.5);
        }

        // Fit scanned image cleanly inside A4 margins without distortion
        var boxX = 8;
        var boxY = topMargin;
        var boxW = pageW - 16;
        var boxH = pageH - topMargin - 14;
        var imgRatio = scanned.width / scanned.height;
        var boxRatio = boxW / boxH;
        var fitW = imgRatio > boxRatio ? boxW : boxH * imgRatio;
        var fitH = imgRatio > boxRatio ? boxW / imgRatio : boxH;
        var drawX = boxX + (boxW - fitW) / 2;
        var drawY = boxY + (boxH - fitH) / 2;

        doc.setDrawColor(215, 212, 240);
        doc.setLineWidth(0.3);
        doc.rect(drawX - 0.5, drawY - 0.5, fitW + 1, fitH + 1);
        doc.addImage(scanned.dataUrl, 'JPEG', drawX, drawY, fitW, fitH, undefined, 'FAST');

        // Footer
        doc.setTextColor(120, 122, 150);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.text('Scanned copy · ' + dateStr + ' · Confidential (Student Copy Only)', 10, pageH - 6);
        doc.text('Page ' + (pi + 1) + ' of ' + pages.length, pageW - 10, pageH - 6, { align: 'right' });
      }

      var dataUrl = doc.output('datauristring');
      var bytes = estimateDataUrlBytes(dataUrl);
      if (bytes <= maxBytes) {
        return {
          ok: true,
          dataUrl: dataUrl,
          bytes: bytes,
          sizeKb: Math.max(1, Math.round(bytes / 1024)),
          pageCount: pages.length
        };
      }
    }

    return {
      ok: false,
      error: 'Too many dense pages to fit under 700 KB. Remove a few pages or upload as Part 1 and Part 2.'
    };
  }

  /* Full-screen interactive 4-corner perspective crop & straighten editor.
   * Uses Pointer Events so dragging works smoothly on Android, iOS, and desktop mouse.
   */
  function openCropEditorOverlay(opts) {
    var o = opts || {};
    var page = o.page;
    var onApply = typeof o.onApply === 'function' ? o.onApply : function () {};
    var onCancel = typeof o.onCancel === 'function' ? o.onCancel : function () {};
    if (!page || !page.rawSrc || typeof document === 'undefined') return null;

    var existing = document.getElementById('ec-crop-overlay');
    if (existing) existing.remove();

    var corners = cloneCorners(page.corners || fullCorners());
    var overlay = document.createElement('div');
    overlay.id = 'ec-crop-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10020;background:#0f1224;display:flex;flex-direction:column;color:#fff;font-family:system-ui,-apple-system,sans-serif;touch-action:none;';

    overlay.innerHTML = ''
      + '<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:rgba(0,0,0,0.45);gap:8px;">'
      + '  <button type="button" id="ec-crop-cancel" style="background:rgba(255,255,255,0.14);color:#fff;border:0;border-radius:10px;padding:8px 12px;font-weight:700;cursor:pointer;">Cancel</button>'
      + '  <div style="font-weight:700;font-size:0.92rem;">Drag corners to crop page</div>'
      + '  <button type="button" id="ec-crop-apply" style="background:#0EAE9E;color:#fff;border:0;border-radius:10px;padding:8px 14px;font-weight:800;cursor:pointer;">Apply</button>'
      + '</div>'
      + '<div id="ec-crop-stage" style="flex:1;position:relative;display:flex;align-items:center;justify-content:center;padding:18px;overflow:hidden;">'
      + '  <div id="ec-crop-box" style="position:relative;display:inline-block;max-width:100%;max-height:100%;line-height:0;touch-action:none;">'
      + '    <img id="ec-crop-img" src="" alt="Crop preview" style="max-width:100%;max-height:68vh;display:block;border-radius:4px;user-select:none;-webkit-user-drag:none;">'
      + '    <svg id="ec-crop-svg" viewBox="0 0 100 100" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;">'
      + '      <path id="ec-crop-mask" fill="rgba(0,0,0,0.52)" fill-rule="evenodd" d=""></path>'
      + '      <polygon id="ec-crop-poly" fill="none" stroke="#1FBF75" stroke-width="0.9" vector-effect="non-scaling-stroke" points=""></polygon>'
      + '    </svg>'
      + '  </div>'
      + '</div>'
      + '<div style="display:flex;gap:8px;justify-content:center;padding:12px 14px 18px;background:rgba(0,0,0,0.45);">'
      + '  <button type="button" id="ec-crop-auto" style="flex:1;max-width:170px;background:rgba(91,79,233,0.92);color:#fff;border:0;border-radius:10px;padding:10px 12px;font-weight:700;cursor:pointer;">Auto Detect</button>'
      + '  <button type="button" id="ec-crop-full" style="flex:1;max-width:170px;background:rgba(255,255,255,0.16);color:#fff;border:0;border-radius:10px;padding:10px 12px;font-weight:700;cursor:pointer;">Full Page</button>'
      + '</div>'
      + '<div id="ec-crop-msg" style="position:fixed;bottom:76px;left:50%;transform:translateX(-50%);background:#B5243C;color:#fff;padding:6px 14px;border-radius:99px;font-size:0.8rem;font-weight:700;display:none;"></div>';

    document.body.appendChild(overlay);
    var boxEl = overlay.querySelector('#ec-crop-box');
    var imgEl = overlay.querySelector('#ec-crop-img');
    var maskEl = overlay.querySelector('#ec-crop-mask');
    var polyEl = overlay.querySelector('#ec-crop-poly');
    var msgEl = overlay.querySelector('#ec-crop-msg');
    var handles = [];
    var labels = ['TL', 'TR', 'BR', 'BL'];

    function flashMsg(txt) {
      msgEl.textContent = txt;
      msgEl.style.display = 'block';
      setTimeout(function () { if (msgEl) msgEl.style.display = 'none'; }, 1800);
    }

    function syncVisuals() {
      var ptsStr = corners.map(function (pt) {
        return (pt.x * 100).toFixed(2) + ',' + (pt.y * 100).toFixed(2);
      }).join(' ');
      polyEl.setAttribute('points', ptsStr);
      var outer = 'M0,0 L100,0 L100,100 L0,100 Z ';
      var hole = 'M' + (corners[0].x * 100).toFixed(2) + ',' + (corners[0].y * 100).toFixed(2)
        + ' L' + (corners[1].x * 100).toFixed(2) + ',' + (corners[1].y * 100).toFixed(2)
        + ' L' + (corners[2].x * 100).toFixed(2) + ',' + (corners[2].y * 100).toFixed(2)
        + ' L' + (corners[3].x * 100).toFixed(2) + ',' + (corners[3].y * 100).toFixed(2) + ' Z';
      maskEl.setAttribute('d', outer + hole);
      polyEl.setAttribute('stroke', isConvexQuad(corners) ? '#1FBF75' : '#FF5D73');
      handles.forEach(function (hEl, idx) {
        hEl.style.left = (corners[idx].x * 100) + '%';
        hEl.style.top = (corners[idx].y * 100) + '%';
      });
    }

    function makeHandle(idx) {
      var h = document.createElement('button');
      h.type = 'button';
      h.setAttribute('aria-label', 'Corner ' + labels[idx]);
      h.style.cssText = 'position:absolute;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:999px;border:3px solid #1FBF75;background:rgba(31,191,117,0.28);box-shadow:0 2px 10px rgba(0,0,0,0.45);cursor:grab;touch-action:none;padding:0;display:flex;align-items:center;justify-content:center;color:#fff;font-size:10px;font-weight:800;';
      h.textContent = '';
      var dragging = false;
      h.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        dragging = true;
        if (h.setPointerCapture) h.setPointerCapture(e.pointerId);
        h.style.cursor = 'grabbing';
        h.style.background = 'rgba(31,191,117,0.6)';
      });
      h.addEventListener('pointermove', function (e) {
        if (!dragging) return;
        var rect = boxEl.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        corners[idx].x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        corners[idx].y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        syncVisuals();
      });
      function endDrag() {
        dragging = false;
        h.style.cursor = 'grab';
        h.style.background = 'rgba(31,191,117,0.28)';
      }
      h.addEventListener('pointerup', endDrag);
      h.addEventListener('pointercancel', endDrag);
      return h;
    }

    for (var hi = 0; hi < 4; hi++) {
      var hEl = makeHandle(hi);
      handles.push(hEl);
      boxEl.appendChild(hEl);
    }

    imgEl.onload = function () { syncVisuals(); };
    imgEl.src = page.rawSrc;

    function close() {
      overlay.remove();
    }

    overlay.querySelector('#ec-crop-cancel').onclick = function () {
      close();
      onCancel();
    };
    overlay.querySelector('#ec-crop-auto').onclick = function () {
      var det = detectPageCornersFromSource(imgEl, 190);
      corners = cloneCorners(det.corners);
      syncVisuals();
      if (!det.detected) flashMsg('No clear paper edge — drag corners manually');
    };
    overlay.querySelector('#ec-crop-full').onclick = function () {
      corners = fullCorners();
      syncVisuals();
    };
    overlay.querySelector('#ec-crop-apply').onclick = async function () {
      if (!isConvexQuad(corners)) {
        flashMsg('Keep corners in a normal 4-sided shape');
        return;
      }
      var btn = overlay.querySelector('#ec-crop-apply');
      btn.disabled = true;
      btn.textContent = 'Saving…';
      page.corners = cloneCorners(corners);
      page.autoCropped = !isFullCorners(corners);
      try {
        await refreshPagePreview(page);
      } catch (e) {}
      close();
      onApply(page);
    };

    return { close: close };
  }

  /* Full-screen live in-app multi-page camera scanner with real-time edge guide.
   * Stops ALL media tracks cleanly on Done, Close, Escape, or external stop().
   */
  function openLiveScannerOverlay(opts) {
    var o = opts || {};
    var getPageCount = typeof o.getPageCount === 'function' ? o.getPageCount : function () { return 0; };
    var getLastThumb = typeof o.getLastThumb === 'function' ? o.getLastThumb : function () { return ''; };
    var maxPages = Number(o.maxPages) || MAX_PAGES;
    var getScanMode = typeof o.getScanMode === 'function' ? o.getScanMode : function () { return o.scanMode || 'magic'; };
    var onCapture = typeof o.onCapture === 'function' ? o.onCapture : async function () {};
    var onCropLast = typeof o.onCropLast === 'function' ? o.onCropLast : function () {};
    var onGallery = typeof o.onGallery === 'function' ? o.onGallery : function () {};
    var onClose = typeof o.onClose === 'function' ? o.onClose : function () {};
    var onError = typeof o.onError === 'function' ? o.onError : function () {};

    if (typeof document === 'undefined') return { stop: function () {} };
    var old = document.getElementById('ec-cam-overlay');
    if (old) old.remove();

    var overlay = document.createElement('div');
    overlay.id = 'ec-cam-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:10010;background:#000;display:flex;flex-direction:column;color:#fff;font-family:system-ui,-apple-system,sans-serif;';
    overlay.innerHTML = ''
      + '<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:rgba(0,0,0,0.65);z-index:2;gap:8px;">'
      + '  <span id="ec-cam-count" style="background:rgba(255,255,255,0.16);padding:6px 12px;border-radius:99px;font-size:0.82rem;font-weight:700;">Pages: ' + getPageCount() + ' / ' + maxPages + '</span>'
      + '  <div style="display:flex;gap:8px;align-items:center;">'
      + '    <button type="button" id="ec-cam-torch" hidden style="background:rgba(255,255,255,0.18);color:#fff;border:0;border-radius:99px;padding:7px 11px;font-weight:700;cursor:pointer;">⚡ Flash</button>'
      + '    <button type="button" id="ec-cam-done" style="background:#0EAE9E;color:#fff;border:0;border-radius:99px;padding:7px 14px;font-weight:800;cursor:pointer;">Done</button>'
      + '  </div>'
      + '</div>'
      + '<div style="flex:1;position:relative;overflow:hidden;background:#000;display:flex;align-items:center;justify-content:center;">'
      + '  <video id="ec-cam-video" autoplay muted playsinline style="width:100%;height:100%;object-fit:cover;display:block;"></video>'
      + '  <svg id="ec-cam-guide" viewBox="0 0 100 100" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;">'
      + '    <polygon id="ec-cam-quad" fill="rgba(31,191,117,0.12)" stroke="#1FBF75" stroke-width="0.9" vector-effect="non-scaling-stroke" points="8,8 92,8 92,92 8,92"></polygon>'
      + '  </svg>'
      + '  <div id="ec-cam-flash" style="position:absolute;inset:0;background:#fff;opacity:0;pointer-events:none;transition:opacity .18s;"></div>'
      + '  <div id="ec-cam-hint" style="position:absolute;bottom:14px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.62);padding:5px 12px;border-radius:99px;font-size:0.78rem;white-space:nowrap;">Place copy flat in frame &amp; tap shutter</div>'
      + '</div>'
      + '<div style="display:flex;justify-content:space-around;align-items:center;padding:16px 20px 24px;background:rgba(0,0,0,0.82);gap:12px;">'
      + '  <button type="button" id="ec-cam-thumb-btn" title="Adjust crop of last page" style="width:52px;height:52px;border-radius:10px;border:2px solid rgba(255,255,255,0.35);background:rgba(255,255,255,0.1);padding:0;overflow:hidden;cursor:pointer;color:#fff;font-size:0.66rem;font-weight:700;">'
      + '    <img id="ec-cam-thumb" src="" alt="" style="width:100%;height:100%;object-fit:cover;display:none;">'
      + '    <span id="ec-cam-thumb-lbl">Crop</span>'
      + '  </button>'
      + '  <button type="button" id="ec-cam-shutter" aria-label="Capture page" style="width:72px;height:72px;border-radius:999px;border:5px solid #fff;background:rgba(255,255,255,0.28);cursor:pointer;box-shadow:0 0 0 3px rgba(14,174,158,0.65);"></button>'
      + '  <button type="button" id="ec-cam-gallery" style="width:52px;height:52px;border-radius:10px;border:2px solid rgba(255,255,255,0.35);background:rgba(255,255,255,0.12);color:#fff;font-size:1.3rem;cursor:pointer;">🖼️</button>'
      + '</div>';

    document.body.appendChild(overlay);
    var videoEl = overlay.querySelector('#ec-cam-video');
    var quadEl = overlay.querySelector('#ec-cam-quad');
    var countEl = overlay.querySelector('#ec-cam-count');
    var hintEl = overlay.querySelector('#ec-cam-hint');
    var flashEl = overlay.querySelector('#ec-cam-flash');
    var torchBtn = overlay.querySelector('#ec-cam-torch');
    var shutterBtn = overlay.querySelector('#ec-cam-shutter');
    var thumbImg = overlay.querySelector('#ec-cam-thumb');
    var thumbLbl = overlay.querySelector('#ec-cam-thumb-lbl');

    var stream = null;
    var videoTrack = null;
    var detectTimer = null;
    var stopped = false;
    var busy = false;
    var torchOn = false;
    var lastDet = null;

    function syncHeader() {
      countEl.textContent = 'Pages: ' + getPageCount() + ' / ' + maxPages;
      var t = getLastThumb();
      if (t) {
        thumbImg.src = t;
        thumbImg.style.display = 'block';
        thumbLbl.style.display = 'none';
      } else {
        thumbImg.style.display = 'none';
        thumbLbl.style.display = 'inline';
      }
    }
    syncHeader();

    function stop() {
      if (stopped) return;
      stopped = true;
      if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
      if (stream) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        stream = null;
      }
      if (videoEl) { try { videoEl.srcObject = null; } catch (e) {} }
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        stop();
        onClose();
      }
    }
    document.addEventListener('keydown', onKey);

    overlay.querySelector('#ec-cam-done').onclick = function () {
      stop();
      onClose();
    };
    overlay.querySelector('#ec-cam-gallery').onclick = function () {
      stop();
      onGallery();
    };
    overlay.querySelector('#ec-cam-thumb-btn').onclick = function () {
      if (getPageCount() > 0) {
        onCropLast(syncHeader);
      }
    };
    torchBtn.onclick = async function () {
      if (!videoTrack || !videoTrack.applyConstraints) return;
      torchOn = !torchOn;
      try {
        await videoTrack.applyConstraints({ advanced: [{ torch: torchOn }] });
        torchBtn.style.background = torchOn ? '#FFB238' : 'rgba(255,255,255,0.18)';
        torchBtn.style.color = torchOn ? '#111' : '#fff';
      } catch (e) { torchOn = !torchOn; }
    };

    shutterBtn.onclick = async function () {
      if (busy || stopped || !videoEl || videoEl.readyState < 2) return;
      if (getPageCount() >= maxPages) {
        hintEl.textContent = 'Maximum ' + maxPages + ' pages reached — tap Done';
        return;
      }
      busy = true;
      shutterBtn.style.opacity = '0.5';
      flashEl.style.opacity = '0.75';
      setTimeout(function () { if (flashEl) flashEl.style.opacity = '0'; }, 160);
      try {
        var vw = videoEl.videoWidth || 1280;
        var vh = videoEl.videoHeight || 720;
        var capCanvas = document.createElement('canvas');
        capCanvas.width = vw;
        capCanvas.height = vh;
        var ctx = capCanvas.getContext('2d');
        ctx.drawImage(videoEl, 0, 0, vw, vh);
        var rawSrc = capCanvas.toDataURL('image/jpeg', 0.90);
        var detCorners = (lastDet && lastDet.detected) ? lastDet.corners : null;
        var pg = await addRawSourcePage(rawSrc, getScanMode(), detCorners);
        await onCapture(pg);
        syncHeader();
        hintEl.textContent = pg.autoCropped
          ? '✓ Auto-cropped & cleaned! Snap next page or tap Done'
          : '✓ Page saved! Tap corner preview to crop, or snap next';
      } catch (err) {
        hintEl.textContent = 'Could not capture frame — try again';
      } finally {
        busy = false;
        if (shutterBtn) shutterBtn.style.opacity = '1';
      }
    };

    async function begin() {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        stop();
        onError('Camera not available in this browser — use Gallery or Single Photo.');
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false
        });
        if (stopped) { stop(); return; }
        videoEl.srcObject = stream;
        await videoEl.play();
        videoTrack = stream.getVideoTracks && stream.getVideoTracks()[0];
        if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
          var caps = videoTrack.getCapabilities() || {};
          if (caps.torch) torchBtn.hidden = false;
        }
      } catch (err) {
        stop();
        onError('Could not open camera. Allow camera permission or use Gallery / Camera Photo.');
        return;
      }

      detectTimer = setInterval(function () {
        if (stopped || busy || !videoEl || videoEl.readyState < 2) return;
        try {
          var det = detectPageCornersFromSource(videoEl, 160);
          lastDet = det;
          var pts = (det.detected ? det.corners : defaultCorners()).map(function (pt) {
            return (pt.x * 100).toFixed(1) + ',' + (pt.y * 100).toFixed(1);
          }).join(' ');
          quadEl.setAttribute('points', pts);
          quadEl.setAttribute('stroke', det.detected ? '#1FBF75' : 'rgba(255,255,255,0.65)');
          quadEl.setAttribute('fill', det.detected ? 'rgba(31,191,117,0.14)' : 'rgba(255,255,255,0.03)');
        } catch (e) {}
      }, 280);
    }

    begin();
    return { stop: stop, syncHeader: syncHeader };
  }

  function renderTeacherExamCopiesHtml(opts) {
    var o = opts || {};
    var esc = pickEsc(o.esc);
    var students = Array.isArray(o.students) ? o.students : [];
    var groups = Array.isArray(o.groups) ? o.groups : [];
    var selGroup = o.selectedGroup || (groups[0] || '');
    var selStudentId = o.selectedStudentId || '';
    var title = o.title || '';
    var subject = o.subject || '';
    var pages = Array.isArray(o.pages) ? o.pages : [];
    var copies = Array.isArray(o.copies) ? o.copies : [];
    var isCoaching = !!o.isCoaching;
    var scanMode = o.scanMode || 'magic';
    var uploading = !!o.uploading;

    var html = [];
    html.push('<div class="card">');
    html.push('<h2>📄 Scan &amp; Upload Exam Copy (Auto PDF)</h2>');
    html.push('<p class="hint" style="margin-bottom:10px;">Open the live scanner to snap multiple pages in a row with <strong>auto/manual page crop &amp; straightening</strong>, shadow cleanup, and A4 PDF conversion — shared <strong>only with that student</strong>.</p>');

    html.push('<div class="grid cols-2">');
    html.push('<div class="field"><label for="ec-group">Class / Section</label><select id="ec-group">');
    groups.forEach(function (g) {
      html.push('<option value="' + esc(g) + '"' + (g === selGroup ? ' selected' : '') + '>' + esc(g) + '</option>');
    });
    html.push('</select></div>');
    html.push('<div class="field"><label for="ec-student">Student (Private Copy Owner)</label><select id="ec-student">');
    html.push('<option value="">Select student…</option>');
    students.forEach(function (s) {
      var lbl = (!isCoaching && s.rollNo ? 'Roll ' + s.rollNo + ' · ' : '') + s.name;
      html.push('<option value="' + esc(s.id) + '"' + (String(s.id) === String(selStudentId) ? ' selected' : '') + '>' + esc(lbl) + '</option>');
    });
    html.push('</select></div>');
    html.push('<div class="field"><label for="ec-title">Exam / Copy Title</label><input id="ec-title" value="' + esc(title) + '" placeholder="e.g. Half Yearly Copy"></div>');
    html.push('<div class="field"><label for="ec-subject">Subject (optional)</label><input id="ec-subject" value="' + esc(subject) + '" placeholder="e.g. Mathematics"></div>');
    html.push('</div>');

    html.push('<div style="margin:6px 0 10px;"><label style="font-size:.82rem;font-weight:700;color:var(--ink-soft);display:block;margin-bottom:4px;">Scan Style</label>');
    html.push('<div class="types" style="grid-template-columns:repeat(3,1fr);">');
    SCAN_MODES.forEach(function (m) {
      html.push('<button type="button" data-ec-mode="' + esc(m.id) + '" class="' + (scanMode === m.id ? 'on' : '') + '">' + esc(m.label) + '</button>');
    });
    html.push('</div></div>');

    html.push('<button type="button" id="ec-open-cam" class="btn full" style="margin-bottom:8px;">📷 Open Live Scanner (Multi-Page + Auto Crop)</button>');
    html.push('<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">');
    html.push('<label class="btn secondary small" style="flex:1;text-align:center;cursor:pointer;">📸 Camera Photo<input type="file" accept="image/*" capture="environment" class="ec-photo-inp" multiple hidden></label>');
    html.push('<label class="btn secondary small" id="ec-gallery-lbl" style="flex:1;text-align:center;cursor:pointer;">🖼️ Add From Gallery<input type="file" accept="image/*" class="ec-photo-inp" id="ec-gallery-inp" multiple hidden></label>');
    html.push('</div>');

    if (pages.length) {
      html.push('<div style="margin-bottom:10px;"><div class="hint" style="margin-bottom:6px;">Scanned pages (' + pages.length + ' / ' + MAX_PAGES + ') — tap <strong>Crop</strong> to adjust corners:</div>');
      html.push('<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;">');
      pages.forEach(function (pg, idx) {
        html.push('<div style="background:#fff;border:1.5px solid var(--line);border-radius:10px;padding:6px;text-align:center;">');
        html.push('<img src="' + esc(pg.previewUrl) + '" alt="Page ' + (idx + 1) + '" style="width:100%;height:126px;object-fit:contain;background:#f8f8fb;border-radius:6px;display:block;">');
        html.push('<div style="font-size:.72rem;font-weight:700;margin:4px 0 2px;">Page ' + (idx + 1) + (pg.autoCropped ? ' <span class="pill present" style="font-size:.6rem;padding:1px 5px;">Cropped</span>' : '') + '</div>');
        html.push('<button type="button" class="btn small secondary" style="width:100%;margin-bottom:4px;padding:3px 6px;font-size:.72rem;" data-ec-crop="' + esc(pg.id) + '">✂️ Crop &amp; Straighten</button>');
        html.push('<div style="display:flex;gap:4px;justify-content:center;flex-wrap:wrap;">');
        html.push('<button type="button" class="btn small secondary" style="padding:3px 6px;font-size:.72rem;" data-ec-rot="' + esc(pg.id) + '" title="Rotate">↻</button>');
        if (idx > 0) html.push('<button type="button" class="btn small secondary" style="padding:3px 6px;font-size:.72rem;" data-ec-up="' + esc(pg.id) + '" title="Move up">←</button>');
        if (idx < pages.length - 1) html.push('<button type="button" class="btn small secondary" style="padding:3px 6px;font-size:.72rem;" data-ec-down="' + esc(pg.id) + '" title="Move down">→</button>');
        html.push('<button type="button" class="btn small danger" style="padding:3px 6px;font-size:.72rem;" data-ec-rm="' + esc(pg.id) + '" title="Remove">✕</button>');
        html.push('</div></div>');
      });
      html.push('</div></div>');
    }

    html.push('<button type="button" id="ec-upload-btn" class="btn teal full"' + (uploading || !pages.length ? ' disabled' : '') + '>' + (uploading ? 'Converting & uploading PDF…' : ('Convert to PDF & Upload' + (pages.length ? ' (' + pages.length + ' page' + (pages.length > 1 ? 's' : '') + ')' : ''))) + '</button>');
    html.push('</div>');

    html.push('<div class="card"><h3>Uploaded Exam Copies (' + copies.length + ')</h3>');
    if (!copies.length) {
      html.push('<div class="hint">No scanned exam copies uploaded yet.</div>');
    } else {
      copies.forEach(function (c) {
        html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 0;border-bottom:1px solid var(--line);">');
        html.push('<div style="min-width:160px;flex:1;">');
        html.push('<div style="font-weight:700;font-size:.9rem;">' + esc(c.title || 'Exam Copy') + (c.subject ? ' · ' + esc(c.subject) : '') + '</div>');
        html.push('<div class="hint">' + esc(c.studentName || '') + ' · Class ' + esc(c.class || '') + (c.stream ? ' ' + esc(c.stream) : '') + ' ' + esc(c.section || '') + ' · ' + esc(c.pageCount || 1) + ' pg · ' + esc(c.sizeKb || 0) + ' KB · Private to student</div>');
        html.push('</div>');
        html.push('<div style="display:flex;gap:6px;flex-wrap:wrap;">');
        html.push('<button type="button" class="btn small secondary" data-ec-file="' + esc(c.fileId) + '" data-ec-fname="' + esc((c.fileName || 'exam-copy.pdf')) + '">📄 Open PDF</button>');
        html.push('<button type="button" class="btn small danger" data-ec-del="' + esc(c.id) + '">Delete</button>');
        html.push('</div></div>');
      });
    }
    html.push('</div>');
    return html.join('');
  }

  function renderStudentExamCopiesHtml(opts) {
    var o = opts || {};
    var esc = pickEsc(o.esc);
    var copies = Array.isArray(o.copies) ? o.copies : [];
    var html = ['<div class="card"><h3>📄 My Scanned Exam Copies</h3>'];
    if (!copies.length) {
      html.push('<div class="hint">No checked answer copies uploaded for you yet.</div></div>');
      return html.join('');
    }
    copies.forEach(function (c) {
      html.push('<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line);">');
      html.push('<div style="min-width:150px;flex:1;">');
      html.push('<div style="font-weight:700;font-size:.9rem;">' + esc(c.title || 'Exam Copy') + (c.subject ? ' · ' + esc(c.subject) : '') + '</div>');
      html.push('<div class="hint">' + esc(c.pageCount || 1) + ' page' + ((c.pageCount || 1) > 1 ? 's' : '') + ' · ' + esc((c.uploadedAt || '').slice(0, 10)) + (c.uploadedBy ? ' · by ' + esc(c.uploadedBy) : '') + '</div>');
      html.push('</div>');
      html.push('<button type="button" class="btn small teal" data-ec-file="' + esc(c.fileId) + '" data-ec-fname="' + esc(c.fileName || 'exam-copy.pdf') + '">📄 Download PDF</button>');
      html.push('</div>');
    });
    html.push('</div>');
    return html.join('');
  }

  return {
    MAX_PDF_BYTES: MAX_PDF_BYTES,
    MAX_PAGES: MAX_PAGES,
    SCAN_MODES: SCAN_MODES,
    defaultCorners: defaultCorners,
    fullCorners: fullCorners,
    isConvexQuad: isConvexQuad,
    detectPageCornersFromPixels: detectPageCornersFromPixels,
    detectPageCornersFromSource: detectPageCornersFromSource,
    computeHomography: computeHomography,
    copiesForStudent: copiesForStudent,
    copiesForStaff: copiesForStaff,
    estimateDataUrlBytes: estimateDataUrlBytes,
    applyDocumentFilter: applyDocumentFilter,
    renderScannedPageDataUrl: renderScannedPageDataUrl,
    addRawSourcePage: addRawSourcePage,
    addPhotoFile: addPhotoFile,
    refreshPagePreview: refreshPagePreview,
    buildExamCopyPdf: buildExamCopyPdf,
    openCropEditorOverlay: openCropEditorOverlay,
    openLiveScannerOverlay: openLiveScannerOverlay,
    renderTeacherExamCopiesHtml: renderTeacherExamCopiesHtml,
    renderStudentExamCopiesHtml: renderStudentExamCopiesHtml
  };
});
