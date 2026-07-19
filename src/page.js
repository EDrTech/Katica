// page.js — runs in the page's JS world.
//
// Responsibilities
//   1. Patch XMLHttpRequest to capture GetFeatureInfo (parcel polygon + id
//      + WMS BBOX of the click), parcel-info (parcel detail + lr-unit
//      reference) and lr-unit (the "upisane osobe" owners).
//   2. Expose simulateClick(x, y) via window.postMessage. Multiple clicks
//      can be in flight at once. Arriving XHR responses are matched to a
//      pending click by content:
//        * GFI by BBOX centre proximity to the click's expectedGeo
//        * parcel-info by parcelId  → cesticaId from the matched GFI
//        * lr-unit by lrUnitNumber  → from the matched parcel-info
//      This is what lets content.js fire N clicks in parallel without
//      response cross-wiring.
//   3. Patch CanvasRenderingContext2D.drawImage to read the exact
//      geo↔pixel transform off OL's own compositing, every rendered
//      frame (pan, kinetic glide, animated zoom). See "Frame-transform
//      hook" below.

(function () {
  const TAG = '[katica]';
  const log = (...a) => console.log(TAG, ...a);

  // ----------------------------------------------------------------------
  // WMS context: host, base path, auth token. Captured from any observed
  // WMS URL the app fires — the map loads tiles on startup, so the token
  // is harvested before any of our probes run.
  // ----------------------------------------------------------------------
  const wmsCtx = {
    host: 'wms1-gs-oss.uredjenazemlja.hr',
    base: '/ows2-m',
    token: null,
  };
  function captureWmsCtx(url) {
    try {
      const u = new URL(url);
      wmsCtx.host = u.host;
      // pathname looks like "/ows2-m/wms" → base is "/ows2-m"
      wmsCtx.base = u.pathname.replace(/\/(wms|wfs|ows)$/, '');
      const t = u.searchParams.get('token');
      if (t) wmsCtx.token = t;
    } catch (_) {}
  }

  // ----------------------------------------------------------------------
  // XHR interception. Every relevant response is fed to the shared
  // matcher below (for the click-driven path) and also harvests the WMS
  // context for the direct-API path.
  // ----------------------------------------------------------------------
  const OrigXHR = window.XMLHttpRequest;
  function patchedXHR() {
    const xhr = new OrigXHR();
    let _url = '';
    const origOpen = xhr.open;
    xhr.open = function (method, url) {
      _url = url;
      return origOpen.apply(xhr, arguments);
    };
    xhr.addEventListener('loadend', () => {
      if (!_url || xhr.status !== 200) return;
      let kind = null;
      if (/GetFeatureInfo/i.test(_url)) {
        kind = 'gfi';
        captureWmsCtx(_url);
      } else if (/\/oss\/public\/cad\/parcel-info/.test(_url)) {
        kind = 'parcel';
      } else if (/\/oss\/public\/lr\/lr-unit/.test(_url)) {
        kind = 'lr';
      }
      if (!kind) return;
      let body;
      try { body = JSON.parse(xhr.responseText); } catch (_) { return; }
      onXhr(kind, _url, body);
    });
    return xhr;
  }
  patchedXHR.prototype = OrigXHR.prototype;
  // Static constants (XMLHttpRequest.DONE, .OPENED, …) must keep
  // resolving off the patched constructor — app code comparing
  // readyState against them would otherwise compare against undefined.
  Object.setPrototypeOf(patchedXHR, OrigXHR);
  window.XMLHttpRequest = patchedXHR;

  // ----------------------------------------------------------------------
  // Frame-transform hook. OL composites each WMS layer like this
  // (verified live — see debug/mock/live-drawimage.mjs):
  //   1. When a GetMap image loads, it is drawn once into an offscreen
  //      buffer canvas (viewport × ratio).
  //   2. EVERY rendered frame — drag, kinetic glide, animated zoom,
  //      pinch — the buffer is drawn into the visible .ol-viewport canvas
  //      with a dest rect that reflects the current view.
  // The GetMap URL carries the image's geo BBOX, so chaining (1)+(2)
  // yields an exact geo↔client-px transform for every painted frame. No
  // pixel reads happen, so cross-origin canvas taint is irrelevant.
  //
  // Two consumers, both driven from a microtask flush (microtasks run
  // after OL's rAF callback but BEFORE the browser paints, so both land
  // in the same visual frame as the map itself):
  //   a. The label/outline layers get a layer-level CSS matrix mapping
  //      their painted "anchor" transform (content.js stamps it on
  //      #katica-labels as data-katica-anchor) to the fresh frame — this
  //      is what glues labels to the map with zero lag.
  //   b. content.js gets a 'frame' postMessage so it can re-anchor,
  //      reconcile label membership, and stand down its legacy correctors.
  const bufferGeo = new WeakMap(); // canvas → {emin,nmin,emax,nmax, rx,ry,rw,rh}
  const imgGeoCache = new WeakMap(); // GetMap image → parsed bbox (or null)
  let framePending = null;
  let frameFlushQueued = false;

  function geoFromGetMapSrc(src) {
    if (!/[?&]REQUEST=GetMap/i.test(src)) return null;
    let q;
    try { q = new URL(src).searchParams; } catch (_) { return null; }
    const crs = q.get('CRS') || q.get('SRS') || '';
    if (crs && !/3765/.test(crs)) return null; // only our projection
    const bbox = (q.get('BBOX') || '').split(',').map(Number);
    if (bbox.length !== 4 || bbox.some((n) => !isFinite(n))) return null;
    const [emin, nmin, emax, nmax] = bbox;
    if (!(emax > emin) || !(nmax > nmin)) return null;
    return { emin, nmin, emax, nmax };
  }
  function geoOfImage(img) {
    // Keyed by element AND src: if a renderer ever reuses an image
    // element for a different GetMap request, the stale bbox must not
    // survive the swap.
    const src = img.src || '';
    const cached = imgGeoCache.get(img);
    if (cached && cached.src === src) return cached.g;
    const g = geoFromGetMapSrc(src);
    imgGeoCache.set(img, { src, g });
    return g;
  }

  // Map the anchor the labels were painted at (stamped by content.js) to
  // the fresh frame transform, as a layer-level CSS matrix. Pure
  // translate during pan; adds scale during a zoom animation.
  function applyMirror(t) {
    const layer = document.getElementById('katica-labels');
    if (!layer || !layer.dataset.katicaAnchor) return;
    const vp = layer.parentElement;
    if (!vp) return;
    const a = layer.dataset.katicaAnchor.split(' ').map(Number);
    if (a.length !== 6 || a.some((v) => !isFinite(v))) return;
    const [p0x, p0y, g0x, g0y, m0x, m0y] = a;
    const A = m0x / t.mppX;
    const D = m0y / t.mppY;
    const r = vp.getBoundingClientRect();
    const bx = t.px - A * p0x + (g0x - t.gx) / t.mppX + r.left * (A - 1);
    const by = t.py - D * p0y + (t.gy - g0y) / t.mppY + r.top * (D - 1);
    const tf =
      Math.abs(A - 1) < 1e-6 && Math.abs(D - 1) < 1e-6 && Math.abs(bx) < 0.5 && Math.abs(by) < 0.5
        ? ''
        : `matrix(${A}, 0, 0, ${D}, ${bx}, ${by})`;
    if (layer.style.transform !== tf) {
      layer.style.transform = tf;
      const outlines = document.getElementById('katica-outlines');
      if (outlines) outlines.style.transform = tf;
    }
  }

  function flushFrame() {
    frameFlushQueued = false;
    const f = framePending;
    framePending = null;
    if (!f) return;
    const c = f.canvas;
    if (!c.isConnected) return;
    const r = c.getBoundingClientRect();
    if (!r.width || !r.height || !c.width || !c.height) return;
    const kx = r.width / c.width; // canvas bitmap px → client px (handles DPR)
    const ky = r.height / c.height;
    const mppX = (f.eRight - f.eLeft) / (f.W * kx);
    const mppY = (f.nTop - f.nBottom) / (f.H * ky);
    if (!isFinite(mppX) || !isFinite(mppY) || mppX <= 0 || mppY <= 0) return;
    const t = {
      px: r.left + (f.X0 + f.W / 2) * kx,
      py: r.top + (f.Y0 + f.H / 2) * ky,
      gx: (f.eLeft + f.eRight) / 2,
      gy: (f.nTop + f.nBottom) / 2,
      mppX,
      mppY,
    };
    try { applyMirror(t); } catch (_) {}
    window.postMessage({ source: 'katica-page', type: 'frame', t }, '*');
  }

  function noteDraw(ctx, img, args) {
    // Resolve the geo mapping of the drawn source: a GetMap image, or a
    // buffer canvas we've previously seen one drawn into.
    let g = null;
    let isImage = false;
    if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement) {
      g = geoOfImage(img);
      isImage = true;
    } else if (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) {
      g = bufferGeo.get(img);
    }
    if (!g) return;

    // Normalise the three drawImage arg forms to source + dest rects.
    const iw = isImage ? img.naturalWidth || img.width : img.width;
    const ih = isImage ? img.naturalHeight || img.height : img.height;
    let sx = 0, sy = 0, sw = iw, sh = ih, dx, dy, dw, dh;
    if (args.length >= 8) {
      sx = args[0]; sy = args[1]; sw = args[2]; sh = args[3];
      dx = args[4]; dy = args[5]; dw = args[6]; dh = args[7];
    } else if (args.length >= 4) {
      dx = args[0]; dy = args[1]; dw = args[2]; dh = args[3];
    } else {
      dx = args[0]; dy = args[1]; dw = iw; dh = ih;
    }
    if (!(sw > 0) || !(sh > 0) || !(dw > 0) || !(dh > 0)) return;

    // Geo extent of the drawn source sub-rect (linear in pixel space).
    const gw = g.emax - g.emin;
    const gh = g.nmax - g.nmin;
    let eLeft, eRight, nTop, nBottom;
    if (isImage) {
      eLeft = g.emin + (sx / iw) * gw;
      eRight = g.emin + ((sx + sw) / iw) * gw;
      nTop = g.nmax - (sy / ih) * gh;
      nBottom = g.nmax - ((sy + sh) / ih) * gh;
    } else {
      eLeft = g.emin + ((sx - g.rx) / g.rw) * gw;
      eRight = g.emin + ((sx + sw - g.rx) / g.rw) * gw;
      nTop = g.nmax - ((sy - g.ry) / g.rh) * gh;
      nBottom = g.nmax - ((sy + sh - g.ry) / g.rh) * gh;
    }
    if (!(eRight > eLeft) || !(nTop > nBottom)) return;

    // Dest rect in the target canvas's bitmap space. The map is never
    // rotated; skip skewed/rotated transforms rather than mis-derive.
    let m;
    try { m = ctx.getTransform(); } catch (_) { return; }
    if (Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6) return;
    const X0 = m.a * dx + m.e;
    const Y0 = m.d * dy + m.f;
    const W = m.a * dw;
    const H = m.d * dh;
    if (!(W > 0) || !(H > 0)) return;

    // Register/refresh the target's own geo mapping so chained
    // buffer→buffer→viewport composites keep working.
    const c = ctx.canvas;
    bufferGeo.set(c, { emin: eLeft, emax: eRight, nmin: nBottom, nmax: nTop, rx: X0, ry: Y0, rw: W, rh: H });

    // Only draws onto the on-screen main-map canvas produce a frame.
    if (!c.isConnected) return;
    if (!c.closest || !c.closest('.ol-viewport') || c.closest('.ol-overviewmap')) return;
    if (c.clientWidth < 200) return; // ignore mini/locator maps
    framePending = { canvas: c, eLeft, eRight, nTop, nBottom, X0, Y0, W, H };
    if (!frameFlushQueued) {
      frameFlushQueued = true;
      queueMicrotask(flushFrame);
    }
  }

  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img) {
    const out = origDrawImage.apply(this, arguments);
    try {
      const args = [];
      for (let i = 1; i < arguments.length; i++) args.push(arguments[i]);
      noteDraw(this, img, args);
    } catch (_) {}
    return out;
  };

  // ----------------------------------------------------------------------
  // GFI parsing helpers.
  // ----------------------------------------------------------------------
  function parseGfiUrl(url) {
    try {
      const u = new URL(url);
      const bbox = (u.searchParams.get('BBOX') || '').split(',').map(parseFloat);
      const width = parseInt(u.searchParams.get('WIDTH') || '0', 10);
      const height = parseInt(u.searchParams.get('HEIGHT') || '0', 10);
      if (bbox.length !== 4 || !width || !height) return null;
      return { bbox, width, height };
    } catch (_) { return null; }
  }

  // Outer ring of a GFI feature geometry. Handles Polygon AND
  // MultiPolygon — parcels can be split into disjoint pieces, and naively
  // taking coordinates[0] of a MultiPolygon yields an array of RINGS
  // (not points), which poisoned the bbox/label maths with ±Infinity:
  // the parcel cached but could never be labelled, indexed, or used to
  // skip probes (so its grid points re-probed on every scan). For
  // multi-piece parcels the largest piece carries the label.
  function outerRing(geom) {
    if (!geom || !Array.isArray(geom.coordinates)) return null;
    if (geom.type === 'Polygon') {
      const r = geom.coordinates[0];
      return Array.isArray(r) && r.length >= 3 ? r : null;
    }
    if (geom.type !== 'MultiPolygon') return null;
    let best = null;
    let bestA = -1;
    for (const poly of geom.coordinates) {
      const ring = poly && poly[0];
      if (!Array.isArray(ring) || ring.length < 3) continue;
      let emin = Infinity, nmin = Infinity, emax = -Infinity, nmax = -Infinity;
      for (const [e, n] of ring) {
        if (e < emin) emin = e;
        if (n < nmin) nmin = n;
        if (e > emax) emax = e;
        if (n > nmax) nmax = n;
      }
      const a = (emax - emin) * (nmax - nmin);
      if (a > bestA) { bestA = a; best = ring; }
    }
    return best;
  }

  function readGfi(body, url) {
    // Always include the parsed GFI URL — matchGfi needs the BBOX even
    // for empty responses (so we can route a miss back to its click).
    const gfiUrl = parseGfiUrl(url);
    const f = body && body.features && body.features[0];
    if (!f) return { empty: true, gfi: gfiUrl };
    const p = f.properties || {};
    const polygon = outerRing(f.geometry);
    let centroid = null;
    if (polygon) {
      let sx = 0, sy = 0;
      for (const [x, y] of polygon) { sx += x; sy += y; }
      centroid = [sx / polygon.length, sy / polygon.length];
    }
    return {
      empty: false,
      cesticaId: p.CESTICA_ID,
      broj: p.BROJ_CESTICE || p.BROJ,
      koId: p.KATASTARSKA_OPCINA_ID,
      povrsina: p.POVRSINA_ATRIBUTNA || p.POVRSINA_GRAFICKA,
      centroidGeo: centroid,
      polygonGeo: polygon,
      gfi: gfiUrl,
    };
  }

  // Parse one candidate share value into a 0..1 fraction, or null.
  // Accepts "a/b" strings, fractions as numbers, and {numerator,
  // denominator} objects.
  function parseShareValue(v) {
    if (v == null) return null;
    if (typeof v === 'number') return v > 0 && v <= 1 ? v : null;
    if (typeof v === 'string') {
      const m = v.match(/^\s*(\d+)\s*\/\s*(\d+)\s*$/);
      if (!m) return null;
      const num = parseInt(m[1], 10);
      const den = parseInt(m[2], 10);
      return den > 0 && num > 0 && num <= den ? num / den : null;
    }
    if (typeof v === 'object' && v.numerator != null && v.denominator != null) {
      const num = Number(v.numerator);
      const den = Number(v.denominator);
      return den > 0 && num > 0 && num <= den ? num / den : null;
    }
    return null;
  }
  // Share fraction of one lrUnitShares entry. The live field name is
  // unverified, so likely candidates are tried first, then any pure
  // "a/b"-shaped value on the entry.
  function parseShare(entry) {
    if (!entry || typeof entry !== 'object') return null;
    for (const k of ['share', 'udio', 'shareRatio', 'ratio', 'portion', 'ownedPart']) {
      const p = parseShareValue(entry[k]);
      if (p != null) return p;
    }
    for (const v of Object.values(entry)) {
      const p = parseShareValue(v);
      if (p != null) return p;
    }
    return null;
  }

  // Owners of a lr unit with their ownership shares. Owners listed
  // together within one share entry hold it jointly, so the entry's
  // fraction is split equally among them (an owner-level share field
  // wins when present). Unknown shares stay null — consumers decide the
  // fallback.
  function readOwnersDetailed(lrBody) {
    const unit = lrBody && lrBody[0];
    if (!unit) return [];
    const shares = (unit.ownershipSheetB && unit.ownershipSheetB.lrUnitShares) || [];
    const out = [];
    for (const s of shares) {
      const owners = [];
      for (const o of s.lrOwners || []) if (o && o.name) owners.push(o);
      if (!owners.length) continue;
      const entryShare = parseShare(s);
      const per = entryShare != null ? entryShare / owners.length : null;
      for (const o of owners) {
        const own = parseShareValue(o.share ?? o.udio ?? o.ownedPart);
        out.push({ name: o.name, share: own != null ? own : per });
      }
    }
    return out;
  }
  function readOwners(lrBody) {
    return readOwnersDetailed(lrBody).map((o) => o.name);
  }

  function readPossessors(parcelBody) {
    const out = [];
    for (const ps of (parcelBody && parcelBody.possessionSheets) || []) {
      for (const p of ps.possessors || []) if (p && p.name) out.push(p.name);
    }
    return out;
  }

  // ----------------------------------------------------------------------
  // Dispatch the OL-acceptable pointer sequence (pointerdown + pointermove
  // + pointerup at the same coord on the inner canvas).
  // ----------------------------------------------------------------------
  function dispatchClickAt(x, y) {
    const canvas = document.querySelector('.ol-viewport canvas');
    if (!canvas) throw new Error('katica: no .ol-viewport canvas');
    const opts = {
      bubbles: true, cancelable: true, composed: true,
      clientX: x, clientY: y, screenX: x, screenY: y,
      button: 0, buttons: 1,
      pointerId: 1, pointerType: 'mouse', isPrimary: true, pressure: 0.5,
    };
    canvas.dispatchEvent(new PointerEvent('pointerdown', opts));
    canvas.dispatchEvent(new PointerEvent('pointermove', opts));
    canvas.dispatchEvent(new PointerEvent('pointerup', opts));
  }

  // ----------------------------------------------------------------------
  // Pending-click queue. Each entry tracks one in-flight click and gets
  // populated by matching incoming XHRs.
  // ----------------------------------------------------------------------
  const pending = [];

  function finishClick(clk, reason) {
    if (clk.done) return;
    clk.done = true;
    clearTimeout(clk.timer);
    const idx = pending.indexOf(clk);
    if (idx >= 0) pending.splice(idx, 1);
    const detailed = clk.lr ? readOwnersDetailed(clk.lr) : [];
    const lrOwners = detailed.map((o) => o.name);
    const possessors = clk.parcel ? readPossessors(clk.parcel) : [];
    const owners = lrOwners.length > 0 ? lrOwners : possessors;
    clk.resolve({
      ok: reason === 'ok' || reason === 'ok-no-lr',
      miss: reason === 'miss',
      partial: reason === 'timeout' && !!clk.gfi,
      reason,
      cesticaId: clk.gfi && clk.gfi.cesticaId,
      broj: clk.gfi && clk.gfi.broj,
      povrsina: clk.gfi && clk.gfi.povrsina,
      centroidGeo: clk.gfi && clk.gfi.centroidGeo,
      polygonGeo: clk.gfi && clk.gfi.polygonGeo,
      gfi: clk.gfi && clk.gfi.gfi,
      owners,
      ownersSource: lrOwners.length > 0 ? 'lr' : possessors.length > 0 ? 'cadastre' : 'none',
      ownerShares: lrOwners.length > 0 ? detailed : null,
    });
  }

  // Match an incoming GFI to the best pending click. With an expectedGeo
  // we pick the click whose expectedGeo is closest to the BBOX centre.
  // Without one (single-in-flight fallback), we take the first pending
  // click that hasn't been matched yet.
  function matchGfi(gfi) {
    const bbox = gfi.gfi && gfi.gfi.bbox;
    if (!bbox) return null;
    const cx = (bbox[0] + bbox[2]) / 2;
    const cy = (bbox[1] + bbox[3]) / 2;
    let best = null;
    let bestDist = Infinity;
    let firstUnmatched = null;
    for (const clk of pending) {
      if (clk.gfi) continue;
      if (!firstUnmatched) firstUnmatched = clk;
      if (!clk.expectedGeo) continue;
      const d = Math.hypot(cx - clk.expectedGeo[0], cy - clk.expectedGeo[1]);
      if (d < bestDist) { bestDist = d; best = clk; }
    }
    // Tolerance: the BBOX is centred on the click, so the centre should be
    // within a few meters of expectedGeo at any reasonable zoom. Pick the
    // generous threshold of (bbox width / 2) so we only reject if the
    // match is implausibly far off.
    const tol = (bbox[2] - bbox[0]);
    // With geo-tagged clicks pending, either the nearest one is a
    // plausible match or this GFI isn't ours (e.g. the user clicked the
    // map themselves mid-scan) — falling back to firstUnmatched here
    // cross-wired foreign GFIs onto pending clicks. firstUnmatched only
    // serves the case where no pending click carries an expectedGeo.
    if (best) return bestDist < tol ? best : null;
    return firstUnmatched;
  }

  function onXhr(kind, url, body) {
    if (kind === 'gfi') {
      const gfi = readGfi(body, url);
      const clk = matchGfi(gfi);
      if (!clk) return;
      clk.gfi = gfi;
      if (gfi.empty) {
        finishClick(clk, 'miss');
      } else {
        clk.cesticaId = gfi.cesticaId;
      }
    } else if (kind === 'parcel') {
      // Match by parcelId to the cesticaId of an earlier-matched click.
      for (const clk of pending) {
        if (clk.parcel || clk.cesticaId == null) continue;
        if (body && body.parcelId === clk.cesticaId) {
          clk.parcel = body;
          const hasLr = !!(body.lrUnit && body.lrUnit.lrUnitNumber);
          if (!hasLr) finishClick(clk, 'ok-no-lr');
          else clk.lrUnitNumber = body.lrUnit.lrUnitNumber;
          return;
        }
      }
    } else if (kind === 'lr') {
      const unit = body && body[0];
      if (!unit) return;
      for (const clk of pending) {
        if (clk.lr || clk.lrUnitNumber == null) continue;
        if (String(unit.lrUnitNumber) === String(clk.lrUnitNumber)) {
          clk.lr = body;
          finishClick(clk, 'ok');
          return;
        }
      }
    }
  }

  function simulateClick(x, y, expectedGeo, timeoutMs = 3000) {
    return new Promise((resolve) => {
      const clk = {
        x, y, expectedGeo,
        cesticaId: null, lrUnitNumber: null,
        gfi: null, parcel: null, lr: null,
        timer: null, done: false, resolve,
      };
      clk.timer = setTimeout(() => finishClick(clk, 'timeout'), timeoutMs);
      pending.push(clk);
      try { dispatchClickAt(x, y); }
      catch (e) { finishClick(clk, 'no-canvas'); }
    });
  }

  // ----------------------------------------------------------------------
  // Direct-API path: bulk-load parcels with WFS, fetch owners per parcel
  // with the same parcel-info + lr-unit pair the app uses on click. No
  // synthetic events involved → no OL dblclick zoom side-effects.
  // ----------------------------------------------------------------------

  // Per-request timeouts. A response that HANGS (server accepts the
  // request, never answers — the ISS-001 flakiness mode) is not a
  // rejection: without a signal each one pins one of Chrome's 6 per-host
  // HTTP/1.1 connections for minutes, and a handful of them starves every
  // other request to that host — GetMap tiles on the WMS host, the app's
  // own XHRs on the app origin. That was the "page freezes / map stops
  // loading until refresh" bug. Owner fetches die well inside the 12 s
  // RPC timeout in content.js, so a freed owner-queue slot always means
  // the underlying request is dead too (the slot recycle used to leak
  // ~5 fresh hung requests every 12 s — see debug/mock/repro-conncreep.mjs).
  const GFI_FETCH_TIMEOUT_MS = 10000;
  const OWNER_FETCH_TIMEOUT_MS = 5500;

  // One small-bbox WMS GetFeatureInfo query — standard pattern (no
  // BUFFER tricks). Used by gridGfiScan() below.
  async function singleGfi(centerGeoE, centerGeoN, mppX, mppY) {
    // 101×101 image centred on the geo point. BBOX is the half-width
    // (in geo) around it. Identical shape to what the app fires on click.
    const dx = mppX * 50, dy = mppY * 50;
    const bbox = [centerGeoE - dx, centerGeoN - dy, centerGeoE + dx, centerGeoN + dy];
    const url = new URL(`https://${wmsCtx.host}${wmsCtx.base}/wms`);
    url.searchParams.set('SERVICE', 'WMS');
    url.searchParams.set('VERSION', '1.3.0');
    url.searchParams.set('REQUEST', 'GetFeatureInfo');
    url.searchParams.set('FORMAT', 'image/png');
    url.searchParams.set('TRANSPARENT', 'true');
    url.searchParams.set('QUERY_LAYERS', 'oss:BZP_CESTICE');
    url.searchParams.set('LAYERS', 'oss:BZP_CESTICE');
    url.searchParams.set('STYLES', 'jis_cestice_kathr');
    url.searchParams.set('INFO_FORMAT', 'application/json');
    url.searchParams.set('I', '50');
    url.searchParams.set('J', '50');
    url.searchParams.set('CRS', 'EPSG:3765');
    url.searchParams.set('WIDTH', '101');
    url.searchParams.set('HEIGHT', '101');
    url.searchParams.set('BBOX', bbox.join(','));
    url.searchParams.set('FEATURE_COUNT', '1');
    if (wmsCtx.token) url.searchParams.set('token', wmsCtx.token);
    // One transparent retry — the CORS hiccup we saw is intermittent
    // under load, and a fresh request usually goes through. The timeout
    // signal turns a HUNG response into a retryable failure instead of a
    // pinned connection.
    // priority:'low' lets the map's own GetMap tile loads (same HTTP/1.1
    // host, max 6 connections) jump ahead of queued probes.
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch(url.toString(), {
          priority: 'low',
          signal: AbortSignal.timeout(GFI_FETCH_TIMEOUT_MS),
        });
        break;
      } catch (e) {
        if (attempt === 1) throw e;
      }
    }
    if (!res || !res.ok) throw new Error(`gfi HTTP ${res ? res.status : 'no response'}`);
    const ct = res.headers.get('content-type') || '';
    if (!/json/i.test(ct)) {
      const body = await res.text().catch(() => '');
      throw new Error(`gfi non-JSON (${ct}): ${body.slice(0, 100)}`);
    }
    const data = await res.json();
    const f = data && data.features && data.features[0];
    if (!f) return null;
    const p = f.properties || {};
    const polygon = outerRing(f.geometry);
    if (!p.CESTICA_ID || !polygon) return null;
    return {
      cesticaId: p.CESTICA_ID,
      broj: p.BROJ_CESTICE || p.BROJ,
      povrsina: p.POVRSINA_ATRIBUTNA || p.POVRSINA_GRAFICKA,
      polygonGeo: polygon,
    };
  }

  // wfsLoad(bbox, …) is kept as the RPC name for content.js compatibility.
  // The viewport-sized bulk query was capped server-side, so we use a
  // pixel grid of standard GFI requests with bounded concurrency. The
  // content script tells us which grid points to query (it already knows
  // which ones are covered by cached parcels and can skip them).
  // Each newly-discovered parcel is streamed back via a wfsLoad:parcel
  // postMessage so content.js can render labels as they arrive instead
  // of waiting for the full scan.
  // Session-scoped memory of grid points that returned NO parcel (water,
  // unmapped areas). "No parcel at point P" is a stable fact — auto-scans
  // skip these instead of re-probing them after every pan. Thorough
  // (user-initiated) scans ignore and refresh it. 8 m quantisation ≈
  // one cell per probe at any labelled zoom.
  const gfiMissCells = new Set();
  const missKey = (e, n) => Math.round(e / 8) + ':' + Math.round(n / 8);

  // Scans the content script has asked to cancel (second click on the
  // scan button / Clear / scan-RPC timeout). Workers check this each
  // iteration — without it a cancelled dense-view scan kept firing its
  // remaining probes. activeScans gates additions so an abort for a scan
  // that already finished can't park an entry here forever.
  const abortedScans = new Set();
  const activeScans = new Set();

  // While the user's own click chain is in flight (GFI + parcel-info +
  // lr-unit feeding the app's parcel side panel), probe workers yield the
  // HTTP pools: both hosts are HTTP/1.1 with 6 connections, and a pool
  // saturated by background probes made the panel load slowly enough
  // that the app's own fragile error handling sometimes dropped it.
  // content.js pauses its owner-fetch pump on the same signal.
  const CLICK_YIELD_MS = 5000;
  let clickYieldUntil = 0;
  window.addEventListener('pointerup', (e) => {
    if (!e.isTrusted) return;
    if (!e.target || !e.target.closest || !e.target.closest('.ol-viewport')) return;
    clickYieldUntil = performance.now() + CLICK_YIELD_MS;
  }, true);

  async function wfsLoad(bbox, viewportPxW, viewportPxH, gridGeoPoints, mppX, mppY, concurrency, scanId, thorough) {
    if (!Array.isArray(gridGeoPoints) || gridGeoPoints.length === 0) return [];
    if (scanId != null) activeScans.add(scanId);
    const found = new Map();
    let next = 0;
    let done = 0;
    let missSkips = 0;
    const conc = Math.max(1, Math.min(32, concurrency || 16));
    log(`gridGfi scan: ${gridGeoPoints.length} points, concurrency ${conc}${thorough ? ' (thorough)' : ''}`);

    // Cell-indexed skip filter for polygons discovered mid-scan. The old
    // flat array made every probe test EVERY prior polygon —
    // O(probes×parcels) point-in-polygon on the page's main thread, which
    // froze the tab on dense city views. Cell lookup tests only the
    // handful of polygons whose bbox overlaps the probe's 128 m cell.
    const SKIP_CELL_M = 128;
    const skipCells = new Map(); // packed cell key → rings
    const skipCellKey = (e, n) => Math.floor(e / SKIP_CELL_M) * 4194304 + Math.floor(n / SKIP_CELL_M);
    function addSkipPoly(ring) {
      let emin = Infinity, nmin = Infinity, emax = -Infinity, nmax = -Infinity;
      for (const [e, n] of ring) {
        if (e < emin) emin = e;
        if (n < nmin) nmin = n;
        if (e > emax) emax = e;
        if (n > nmax) nmax = n;
      }
      const cx0 = Math.floor(emin / SKIP_CELL_M), cx1 = Math.floor(emax / SKIP_CELL_M);
      const cy0 = Math.floor(nmin / SKIP_CELL_M), cy1 = Math.floor(nmax / SKIP_CELL_M);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const k = cx * 4194304 + cy;
          let arr = skipCells.get(k);
          if (!arr) { arr = []; skipCells.set(k, arr); }
          arr.push(ring);
        }
      }
    }
    function isCovered(e, n) {
      const arr = skipCells.get(skipCellKey(e, n));
      if (!arr) return false;
      for (const ring of arr) {
        if (pointInRing(e, n, ring)) return true;
      }
      return false;
    }
    function pointInRing(x, y, ring) {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1];
        const xj = ring[j][0], yj = ring[j][1];
        const intersect =
          yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi;
        if (intersect) inside = !inside;
      }
      return inside;
    }

    async function worker() {
      while (next < gridGeoPoints.length) {
        if (scanId != null && abortedScans.has(scanId)) break;
        while (performance.now() < clickYieldUntil) {
          if (scanId != null && abortedScans.has(scanId)) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (scanId != null && abortedScans.has(scanId)) break;
        const i = next++;
        const pt = gridGeoPoints[i];
        if (isCovered(pt.e, pt.n)) { done++; continue; }
        if (!thorough && gfiMissCells.has(missKey(pt.e, pt.n))) { done++; missSkips++; continue; }
        try {
          const parcel = await singleGfi(pt.e, pt.n, mppX, mppY);
          if (!parcel) gfiMissCells.add(missKey(pt.e, pt.n));
          else if (thorough) gfiMissCells.delete(missKey(pt.e, pt.n));
          if (parcel && !found.has(parcel.cesticaId)) {
            found.set(parcel.cesticaId, parcel);
            addSkipPoly(parcel.polygonGeo);
            if (scanId != null) {
              window.postMessage({
                source: 'katica-page',
                type: 'wfsLoad:parcel',
                scanId,
                parcel,
              }, '*');
            }
          }
        } catch (e) {
          console.warn('[katica] gridGfi point failed', pt, e.message);
        }
        done++;
      }
    }
    const workers = [];
    for (let i = 0; i < conc; i++) workers.push(worker());
    await Promise.all(workers);
    const wasAborted = scanId != null && abortedScans.has(scanId);
    if (scanId != null) { activeScans.delete(scanId); abortedScans.delete(scanId); }
    if (wasAborted) {
      log(`gridGfi scan: ABORTED after ${done} probes, ${found.size} parcels`);
    } else {
      log(`gridGfi scan: ${found.size} parcels from ${done} probes (${missSkips} known-miss skips)`);
    }
    return [...found.values()];
  }

  async function fetchOwners(parcelId) {
    // 1) parcel-info gives us the cadastral possessors *and* the lr-unit
    //    reference needed for step 2.
    // priority:'low' on both owner calls: the app origin is HTTP/1.1 too,
    // and the app's own XHRs (side panel, search) should never wait
    // behind our background queue.
    const piRes = await fetch(
      `/oss/public/cad/parcel-info?parcelId=${encodeURIComponent(parcelId)}`,
      { credentials: 'same-origin', priority: 'low', signal: AbortSignal.timeout(OWNER_FETCH_TIMEOUT_MS) },
    );
    if (!piRes.ok) throw new Error(`parcel-info HTTP ${piRes.status}`);
    const parcel = await piRes.json();
    const possessors = readPossessors(parcel);
    const lrRef = parcel && parcel.lrUnit;
    if (!lrRef || !lrRef.lrUnitNumber) {
      return {
        owners: possessors,
        ownersSource: possessors.length > 0 ? 'cadastre' : 'none',
        ownerShares: null,
      };
    }
    // 2) lr-unit yields the "upisane osobe" (ZK) owners.
    const lrUrl = new URL('/oss/public/lr/lr-unit', location.origin);
    lrUrl.searchParams.set('lrUnitNumber', String(lrRef.lrUnitNumber));
    lrUrl.searchParams.set('mainBookId', String(lrRef.mainBookId));
    lrUrl.searchParams.set('historicalOverview', 'false');
    const lrRes = await fetch(lrUrl.toString(), {
      credentials: 'same-origin', priority: 'low', signal: AbortSignal.timeout(OWNER_FETCH_TIMEOUT_MS),
    });
    if (!lrRes.ok) {
      // Fall back to possessors silently — same as the click-path does.
      return {
        owners: possessors,
        ownersSource: possessors.length > 0 ? 'cadastre' : 'none',
        ownerShares: null,
      };
    }
    const lrBody = await lrRes.json();
    const detailed = readOwnersDetailed(lrBody);
    const lrOwners = detailed.map((o) => o.name);
    const owners = lrOwners.length > 0 ? lrOwners : possessors;
    return {
      owners,
      ownersSource: lrOwners.length > 0 ? 'lr' : possessors.length > 0 ? 'cadastre' : 'none',
      ownerShares: lrOwners.length > 0 ? detailed : null,
    };
  }

  // ----------------------------------------------------------------------
  // postMessage bridge.
  // ----------------------------------------------------------------------
  window.addEventListener('message', async (e) => {
    if (e.source !== window) return;
    const msg = e.data;
    if (!msg || msg.source !== 'katica-cs') return;
    if (msg.type === 'simulateClick') {
      const data = await simulateClick(msg.x, msg.y, msg.expectedGeo || null, msg.timeoutMs || 3000);
      window.postMessage(
        { source: 'katica-page', id: msg.id, type: 'simulateClick:result', data },
        '*',
      );
    } else if (msg.type === 'wfsLoad') {
      let data;
      try {
        const parcels = await wfsLoad(
          msg.bbox,
          msg.viewportPxW,
          msg.viewportPxH,
          msg.gridGeoPoints,
          msg.mppX,
          msg.mppY,
          msg.concurrency,
          msg.scanId,
          msg.thorough,
        );
        data = { ok: true, parcels };
      } catch (err) {
        data = { ok: false, error: String(err && err.message || err) };
      }
      window.postMessage(
        { source: 'katica-page', id: msg.id, type: 'wfsLoad:result', data },
        '*',
      );
    } else if (msg.type === 'fetchOwners') {
      let data;
      try {
        data = { ok: true, ...(await fetchOwners(msg.parcelId)) };
      } catch (err) {
        data = { ok: false, error: String(err && err.message || err) };
      }
      window.postMessage(
        { source: 'katica-page', id: msg.id, type: 'fetchOwners:result', data },
        '*',
      );
    } else if (msg.type === 'wfsAbort') {
      // Fire-and-forget: mark the scan cancelled so its workers stop
      // firing probes on their next iteration. No reply.
      if (msg.scanId != null && activeScans.has(msg.scanId)) abortedScans.add(msg.scanId);
    } else if (msg.type === 'ping') {
      window.postMessage(
        {
          source: 'katica-page',
          id: msg.id,
          type: 'pong',
          ready: !!document.querySelector('.ol-viewport canvas'),
        },
        '*',
      );
    }
  });

  log('page.js ready');
})();
