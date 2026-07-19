// content.js — isolated-world content script.
//
// Boots the page-world script (page.js), mounts the UI, and runs the
// grid-scan loop that fills in owner labels for every visible čestica.

(function () {
  const TAG = '[katica]';
  const log = (...a) => console.log(TAG, ...a);

  // -- 1. Inject page.js --------------------------------------------------
  const s = document.createElement('script');
  s.src = chrome.runtime.getURL('src/page.js');
  s.onload = () => s.remove();
  (document.head || document.documentElement).appendChild(s);

  // -- 2. postMessage RPC -------------------------------------------------
  let _nextId = 1;
  const _pending = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const m = e.data;
    if (!m || m.source !== 'katica-page') return;
    if (m.type === 'frame' && m.t) { onFrameTransform(m.t); return; }
    const cb = _pending.get(m.id);
    if (!cb) return;
    _pending.delete(m.id);
    cb(m);
  });

  function call(type, payload = {}, timeoutMs = 6000) {
    const id = _nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _pending.delete(id);
        reject(new Error(`katica: ${type} timed out`));
      }, timeoutMs);
      _pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      window.postMessage({ source: 'katica-cs', id, type, ...payload }, '*');
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (lo, hi) => lo + Math.random() * (hi - lo);

  // -- 2b. Tunables -------------------------------------------------------
  // Above this resolution (m/px), labels are hidden and discovery is
  // skipped. Labels stay visible across one or two zoom-out levels
  // from a "deep" parcel view. A 30 m parcel renders as ~10 px wide
  // at 3 m/px — small but enough context for a label to mean something.
  const MAX_MPP_FOR_LABELS = 3.0;
  // Target probes per discovery scan. The grid spacing is computed from
  // this so a 4K monitor doesn't fire 5× more probes than a laptop.
  // 1200 at 5-way concurrency puts a fully fresh viewport at a minute or
  // two worst-case (the scan budget in scanVisible scales with the probe
  // count); a mostly-cached area finishes near-instantly because the
  // polygon-skip path filters probes inside known parcels before any
  // HTTP fires.
  const TARGET_GRID_PROBES = 1200;
  // Spatial-index tile size in metres (EPSG:3765). 256 m is small enough
  // that a viewport at MAX_MPP_FOR_LABELS hits only a handful of tiles,
  // but large enough that we don't bucket every parcel into its own tile.
  const TILE_SIZE_M = 256;
  // Bounded parallelism for the two HTTP-bound stages. The discovery and
  // owner-fetch stages hit different hosts (WMS vs the app's REST API),
  // so they don't compete with each other — but BOTH hosts are HTTP/1.1,
  // where Chrome runs at most 6 connections per host. Anything above ~5
  // never ran in parallel anyway; it just filled Chrome's request queue
  // ahead of the map's OWN tile loads (the WMS host also serves GetMap),
  // so panning during a scan left the map waiting seconds for tiles —
  // the "map freezes while loading" bug. 5 keeps one connection free for
  // tiles; measured cost is ~14% scan throughput (see
  // debug/mock/live-starve.mjs: tile load during scan 5591ms → 104ms).
  const WFS_CONCURRENCY = 5;
  const OWNER_FETCH_CONCURRENCY = 5;
  // Label declutter: in dense areas one label per ~label-footprint bucket
  // (biggest parcel wins), hard-capped overall. Unbounded label DOM was
  // the "laggy with lots of labels" bug — thousands of composited,
  // shadowed nodes; and past a few hundred they're unreadable overlap
  // anyway. Search matches bypass the declutter.
  const MAX_LABELS = 400;
  const LABEL_CELL_W_PX = 100;
  const LABEL_CELL_H_PX = 26;
  // Owner fetches enqueued for undisplayed (decluttered-out) parcels per
  // reconcile pass — bounded so a zoomed-out viewport with 15k cached
  // parcels doesn't flood the queue. Displayed labels always enqueue.
  const MAX_BACKGROUND_OWNER_FETCHES = 600;
  // Search outlines drawn per repaint — SVG rebuild cost is linear in
  // polygons and broad queries ("REPUBLIKA…") can match thousands.
  const MAX_SEARCH_OUTLINES = 400;

  // -- 2c. No persistence ---------------------------------------------------
  // Parcel/owner data is SESSION-ONLY by design: it lives in the in-memory
  // cache below and dies with the tab. Nothing is written to IndexedDB,
  // localStorage, extension storage or disk. Versions ≤ 0.6.x
  // persisted the cache to an IndexedDB database; delete it so previously
  // saved data doesn't linger on users' disks. Ditto the display
  // preference older versions kept in localStorage.
  try { indexedDB.deleteDatabase('katica'); } catch (_) {}
  try { localStorage.removeItem('katica-display'); } catch (_) {}

  // -- 3. Geometry helpers ------------------------------------------------
  // Builds a pixel<->geo transform from one GFI response. Once known it's
  // stable for the whole scan (user shouldn't pan mid-scan; if they do,
  // labels will be misplaced and we'd need a fresh anchor — fine for MVP).
  function buildTransform(clickPx, clickPy, gfi) {
    if (!gfi) return null;
    const [emin, nmin, emax, nmax] = gfi.bbox;
    return {
      px: clickPx,
      py: clickPy,
      // BBOX is centered on the click → its midpoint is the geo coord of (px, py).
      gx: (emin + emax) / 2,
      gy: (nmin + nmax) / 2,
      mppX: (emax - emin) / gfi.width,
      mppY: (nmax - nmin) / gfi.height,
    };
  }
  function geoToPx(t, e, n) {
    return {
      x: t.px + (e - t.gx) / t.mppX,
      // Screen Y axis runs top-down; geo northing runs bottom-up.
      y: t.py - (n - t.gy) / t.mppY,
    };
  }
  function pxToGeo(t, x, y) {
    return [
      t.gx + (x - t.px) * t.mppX,
      t.gy - (y - t.py) * t.mppY,
    ];
  }
  function pointInPolygon(x, y, ring) {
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

  // Shoelace centroid: the true area-weighted centroid. Inside the polygon
  // for convex shapes; for concave shapes (L, U, roads) it can land
  // outside, which is exactly the case we need to fall back on.
  function polygonCentroid(ring) {
    let cx = 0, cy = 0, a = 0;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const [x0, y0] = ring[i];
      const [x1, y1] = ring[(i + 1) % n];
      const cross = x0 * y1 - x1 * y0;
      a += cross;
      cx += (x0 + x1) * cross;
      cy += (y0 + y1) * cross;
    }
    if (a === 0) return null;
    return [cx / (3 * a), cy / (3 * a)];
  }

  function distPointToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function distPointToRing(x, y, ring) {
    let min = Infinity;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = ring[i];
      const [bx, by] = ring[(i + 1) % n];
      const d = distPointToSegment(x, y, ax, ay, bx, by);
      if (d < min) min = d;
    }
    return min;
  }

  // Pole of inaccessibility — the interior point farthest from any edge.
  // Guarantees the label sits inside the polygon, which is what we want
  // for irregular shapes (roads, L-shaped parcels). Fast path: shoelace
  // centroid if it happens to be inside. Slow path: 16×16 grid search
  // over the bbox, picking the deepest interior cell.
  //
  // All maths run in a LOCAL frame anchored at the ring's min corner.
  // EPSG:3765 easting/northing are ~3e5 / ~5e6, so the shoelace centroid
  // (which multiplies coordinate pairs, ~1e12, then subtracts near-equal
  // products) sheds ~7 significant digits to catastrophic cancellation.
  // On a small (<~15 m) parcel that error can shove the centroid outside
  // its own polygon, tripping the grid-search fallback and mis-centring
  // the label by several metres. Local coords (0..size) keep full precision.
  function poleOfInaccessibility(ring) {
    if (!ring || ring.length < 3) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of ring) {
      if (x < minX) minX = x; if (y < minY) minY = y;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
    const local = ring.map(([x, y]) => [x - minX, y - minY]);
    const w = maxX - minX;
    const h = maxY - minY;

    const c = polygonCentroid(local);
    if (c && pointInPolygon(c[0], c[1], local)) return [c[0] + minX, c[1] + minY];

    const N = 16;
    let best = null;
    let bestD = -Infinity;
    for (let i = 1; i < N; i++) {
      for (let j = 1; j < N; j++) {
        const x = (w * i) / N;
        const y = (h * j) / N;
        if (!pointInPolygon(x, y, local)) continue;
        const d = distPointToRing(x, y, local);
        if (d > bestD) { bestD = d; best = [x, y]; }
      }
    }
    const r = best || c || [w / 2, h / 2];
    return [r[0] + minX, r[1] + minY];
  }

  // -- 4. UI mounting -----------------------------------------------------
  // Button lives in a fixed-position root on <body>. The labels container
  // lives INSIDE .ol-viewport so it inherits the map's overflow:hidden —
  // labels can't paint over the app's header or sidebar.
  const SCAN_BTN_TITLE = 'Pretraži vidljivi dio karte i označi svaku česticu s upisanim vlasnikom';
  function ensureUI() {
    if (!document.getElementById('katica-root')) {
      const root = document.createElement('div');
      root.id = 'katica-root';
      // Bar 1: search + action buttons + version tag.
      const main = document.createElement('div');
      main.id = 'katica-main';
      main.className = 'katica-bar';
      const search = document.createElement('input');
      search.id = 'katica-search';
      search.type = 'search';
      search.placeholder = 'Istakni vlasnika…';
      search.autocomplete = 'off';
      search.addEventListener('input', onSearchInput);
      main.appendChild(search);
      const row = document.createElement('div');
      row.id = 'katica-buttons';
      const btn = document.createElement('button');
      btn.id = 'katica-btn';
      btn.type = 'button';
      btn.textContent = 'Prikaži vlasnike';
      btn.title = SCAN_BTN_TITLE;
      btn.addEventListener('click', onButtonClick);
      row.appendChild(btn);
      const clearBtn = document.createElement('button');
      clearBtn.id = 'katica-clear';
      clearBtn.type = 'button';
      clearBtn.title = 'Obriši dohvaćene podatke o vlasnicima';
      clearBtn.textContent = 'Očisti';
      clearBtn.addEventListener('click', onClearClick);
      row.appendChild(clearBtn);
      const redrawBtn = document.createElement('button');
      redrawBtn.id = 'katica-redraw';
      redrawBtn.type = 'button';
      redrawBtn.title = 'Ponovno usidri i iscrtaj oznake na točnim pozicijama';
      redrawBtn.textContent = 'Osvježi';
      redrawBtn.addEventListener('click', onRedrawClick);
      row.appendChild(redrawBtn);
      main.appendChild(row);
      const ver = document.createElement('span');
      ver.id = 'katica-ver';
      let v = '';
      try { v = chrome.runtime.getManifest().version; } catch (_) {}
      ver.textContent = v ? `v${v}` : 'katica';
      ver.title = `Katica ${v ? 'v' + v : ''}`;
      main.appendChild(ver);
      root.appendChild(main);
      // Bar 2: session-total scanned area.
      const stat = document.createElement('div');
      stat.id = 'katica-stat';
      stat.className = 'katica-bar';
      stat.title = 'Ukupna površina čestica s dohvaćenim vlasnicima u ovoj sesiji';
      stat.textContent = 'Pregledano: 0 m²';
      root.appendChild(stat);
      // Bar 3: owners ranking — a bar in the banner whose list drops
      // down when expanded; collapsed by default.
      root.appendChild(buildOwnersPanel());
      document.body.appendChild(root);
      applyOwnersPanelCollapsed();
    }
    ensureLabelLayer();
    ensureOutlineLayer();
    applyOwnersShown();
  }

  // -- 4e. Owners shown / hidden ----------------------------------------
  // OFF by default: nothing scans or shows until the user clicks
  // "Prikaži vlasnike". The same button then reads "Sakrij vlasnike" and
  // hides the LABEL layer only — ticked-owner highlights (outline layer)
  // stay painted, and auto-scans keep feeding them. Session-only state.
  let ownersShown = false;

  function applyOwnersShown() {
    const labelLayer = document.getElementById('katica-labels');
    if (labelLayer) labelLayer.style.display = ownersShown ? '' : 'none';
    if (!ownersShown) hideTip();
    const btn = document.getElementById('katica-btn');
    if (btn && !scanning) {
      btn.textContent = ownersShown ? 'Sakrij vlasnike' : 'Prikaži vlasnike';
      btn.title = ownersShown
        ? 'Sakrij oznake vlasnika (istaknuti vlasnici ostaju obojeni)'
        : SCAN_BTN_TITLE;
    }
  }

  // -- 4f. Display toggles: top-owners panel ------------------------------
  // Session-only state by design — owner names are data, never persisted.
  // The panel is always mounted; collapsed = only the header bar with the
  // Istaknuti/Skriveni summary, so the map stays visible while highlights
  // keep working. Starts collapsed.
  let ownersPanelCollapsed = true;
  let ownersSortMode = 'count'; // 'count' | 'area'
  // The registry enters the same person inconsistently — "John Doe",
  // "Doe John", "JOHN DOE"… — so owner identity everywhere below uses a
  // canonical KEY: lowercased, diacritics folded, name tokens sorted.
  // All orderings/casings of one name collapse to one key; per-parcel
  // labels still display the name exactly as delivered.
  function ownerKey(name) {
    return normalizeForMatch(name).split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ');
  }
  // Cached keys per cache record (identity-invalidated like ownersNorm).
  function ownerKeysOf(info) {
    if (info.ownerKeysOf !== info.owners) {
      info.ownerKeys = (info.owners || []).map(ownerKey);
      info.ownerKeysOf = info.owners;
    }
    return info.ownerKeys;
  }

  // owner KEY → { hue }. Parcels with a ticked owner get a per-owner
  // colour on label + polygon outline; hues assigned in tick order.
  const highlightedOwners = new Map();
  const OWNER_HUES = [210, 0, 120, 35, 280, 175, 320, 60, 240, 15, 145, 300];
  let ownerHueNext = 0;

  // Owners dropped from the ranking (the state, a dominant owner, …) —
  // owner KEY → display name. Exclusion only hides their row.
  const excludedOwners = new Map();

  function ownerHighlightFor(info) {
    if (!highlightedOwners.size || !info || !info.owners) return null;
    for (const k of ownerKeysOf(info)) {
      const c = highlightedOwners.get(k);
      if (c) return c;
    }
    return null;
  }

  // This owner's fraction of the parcel, for area weighting. Sums their
  // part-shares when the lr payload carried fractions (an owner can hold
  // several); otherwise an equal head-split among the parcel's owners, so
  // a co-owned parcel never credits any single owner its full area.
  function ownerShareOf(info, name) {
    const list = info.ownerShares;
    if (Array.isArray(list) && list.length) {
      let sum = 0;
      let allKnown = true;
      let present = false;
      for (const e of list) {
        if (!e || e.name !== name) continue;
        present = true;
        if (e.share == null) { allKnown = false; break; }
        sum += e.share;
      }
      if (present && allKnown && sum > 0) return Math.min(1, sum);
    }
    const n = (info.owners || []).length || 1;
    return 1 / n;
  }

  function labelTitleFor(info) {
    // One line per owner, with their registered share when known.
    const shareOf = new Map();
    if (Array.isArray(info.ownerShares)) {
      for (const e of info.ownerShares) {
        if (e && e.share != null) shareOf.set(e.name, (shareOf.get(e.name) || 0) + e.share);
      }
    }
    const ownerLines = (info.owners || []).map((o) => {
      const s = shareOf.get(o);
      return s != null ? `${o} (${Math.round(s * 100)}%)` : o;
    }).join('\n');
    return `Čestica ${info.broj}\n${ownerLines || (info.owners == null ? 'učitavanje…' : 'nema upisanih osoba')}`;
  }

  // Owners panel: ranks owners of viewport-intersecting parcels by parcel
  // count or by total area; each row's checkbox toggles that owner's
  // highlight. Highlights outlive a closed panel (the panel is just the
  // control surface).
  function buildOwnersPanel() {
    const panel = document.createElement('div');
    panel.id = 'katica-owners-panel';
    panel.className = 'katica-bar';
    const head = document.createElement('div');
    head.className = 'katica-op-head';
    const title = document.createElement('span');
    title.textContent = 'Vlasnici u prikazu';
    title.title = 'Površina je ponderirana upisanim udjelom vlasnika '
      + '(jednaka podjela među suvlasnicima kad udjeli nisu poznati). '
      + '✕ isključuje vlasnika iz rangiranja.';
    head.appendChild(title);
    // Compact summary shown only while collapsed.
    const summary = document.createElement('span');
    summary.className = 'katica-op-summary';
    head.appendChild(summary);
    const seg = document.createElement('div');
    seg.className = 'katica-op-seg';
    for (const [mode, text] of [['count', 'čestice'], ['area', 'površina']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.sort = mode;
      b.textContent = text;
      b.className = mode === ownersSortMode ? 'katica-op-seg--on' : '';
      b.addEventListener('click', () => {
        ownersSortMode = mode;
        for (const sb of seg.children) {
          sb.className = sb.dataset.sort === ownersSortMode ? 'katica-op-seg--on' : '';
        }
        renderOwnersPanel();
      });
      seg.appendChild(b);
    }
    head.appendChild(seg);
    const collapse = document.createElement('button');
    collapse.type = 'button';
    collapse.className = 'katica-op-collapse';
    collapse.textContent = '▾';
    collapse.title = 'Sklopi popis (oznake ostaju aktivne)';
    collapse.addEventListener('click', () => {
      ownersPanelCollapsed = !ownersPanelCollapsed;
      applyOwnersPanelCollapsed();
    });
    head.appendChild(collapse);
    panel.appendChild(head);
    // The ranking list + footer live in a dropdown card anchored under
    // the bar, so the bar itself always stays inside the banner.
    const drop = document.createElement('div');
    drop.className = 'katica-op-drop';
    const list = document.createElement('div');
    list.className = 'katica-op-list';
    drop.appendChild(list);
    const foot = document.createElement('div');
    foot.className = 'katica-op-foot';
    drop.appendChild(foot);
    panel.appendChild(drop);
    return panel;
  }

  function applyOwnersPanelCollapsed() {
    const panel = document.getElementById('katica-owners-panel');
    if (!panel) return;
    panel.classList.toggle('katica-op--collapsed', ownersPanelCollapsed);
    const btn = panel.querySelector('.katica-op-collapse');
    if (btn) {
      btn.textContent = ownersPanelCollapsed ? '▸' : '▾';
      btn.title = ownersPanelCollapsed
        ? 'Rasklopi popis'
        : 'Sklopi popis (oznake ostaju aktivne)';
    }
    renderOwnersPanel();
  }

  // Refresh the panel at most every 1.5 s as scans/pans change what's in
  // view (kicked from renderCachedLabels). Collapsed renders are cheap —
  // only the summary counts update.
  let _opTimer = null;
  function scheduleOwnersPanelRender() {
    if (_opTimer) return;
    _opTimer = setTimeout(() => {
      _opTimer = null;
      renderOwnersPanel();
    }, 1500);
  }

  function ownerStatsInView() {
    const agg = new Map(); // owner KEY → { display, count, area }
    if (!currentTransform || currentTransform.mppX > MAX_MPP_FOR_LABELS) return agg;
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return agg;
    const bb = viewportGeoBbox(currentTransform, viewport.getBoundingClientRect());
    for (const [, info] of parcelsInGeoBbox(bb)) {
      if (!info.owners || info.owners.length === 0) continue;
      // Group this parcel's owners by canonical key first, so a person
      // listed twice under different spellings counts the parcel once
      // (with their shares summed).
      const keys = ownerKeysOf(info);
      const perParcel = new Map(); // key → { display, share }
      for (let i = 0; i < info.owners.length; i++) {
        const o = info.owners[i];
        const k = keys[i];
        let e = perParcel.get(k);
        if (!e) { e = { display: o, share: 0 }; perParcel.set(k, e); }
        // Area is share-weighted: a 1/8 owner of a 2 ha parcel is
        // credited 0.25 ha, not 2 ha.
        e.share += ownerShareOf(info, o);
      }
      for (const [k, e] of perParcel) {
        let s = agg.get(k);
        if (!s) { s = { display: e.display, count: 0, area: 0 }; agg.set(k, s); }
        s.count++;
        s.area += (info.areaM2 || 0) * Math.min(1, e.share);
      }
    }
    return agg;
  }

  // Session-total scanned area — Σ areaM2 over every parcel whose owners
  // were retrieved this session, wherever it is on the map. Incremented
  // exactly once per parcel (on the null→known owner transition); shown
  // in the always-visible #katica-stat chip.
  let sessionScannedArea = 0;
  function bumpScannedArea(m2) {
    sessionScannedArea += m2 || 0;
    updateScanStat();
  }
  function updateScanStat() {
    const el = document.getElementById('katica-stat');
    if (el) el.textContent = `Pregledano: ${fmtArea(sessionScannedArea)}`;
  }

  function fmtArea(m2) {
    return m2 >= 10000 ? (m2 / 10000).toFixed(1) + ' ha' : Math.round(m2) + ' m²';
  }

  const OWNERS_PANEL_MAX_ROWS = 30;
  // Safety ceiling for "prikaži sve" — the panel re-renders ~every 1.5 s
  // during scans, so an unbounded list could get expensive.
  const OWNERS_PANEL_HARD_CAP = 1000;
  // Flipped by clicking "…i još X" — the full (scrollable) list stays
  // revealed for the rest of the session.
  let ownersPanelShowAll = false;
  function renderOwnersPanel() {
    const panel = document.getElementById('katica-owners-panel');
    const list = panel && panel.querySelector('.katica-op-list');
    if (!list) return;
    // Highlighted/excluded counts: footer when expanded, compact header
    // summary while collapsed. (Scanned area lives in the strip's
    // always-visible #katica-stat chip.)
    const counts = `Istaknuti: ${highlightedOwners.size} · Skriveni: ${excludedOwners.size}`;
    const summary = panel.querySelector('.katica-op-summary');
    if (summary) summary.textContent = counts;
    const foot = panel.querySelector('.katica-op-foot');
    if (foot) foot.textContent = counts;
    if (ownersPanelCollapsed) return; // list hidden — skip the rebuild
    const rows = [...ownerStatsInView()].filter(([key]) => !excludedOwners.has(key));
    rows.sort((a, b) => ownersSortMode === 'area'
      ? b[1].area - a[1].area
      : b[1].count - a[1].count);
    const scroll = list.scrollTop;
    list.innerHTML = '';
    if (rows.length === 0 && excludedOwners.size === 0) {
      const empty = document.createElement('div');
      empty.className = 'katica-op-empty';
      empty.textContent = currentTransform && currentTransform.mppX > MAX_MPP_FOR_LABELS
        ? 'Približite kartu za rangiranje vlasnika.'
        : 'Još nema podataka o vlasnicima — pokrenite „Prikaži vlasnike”.';
      list.appendChild(empty);
      return;
    }
    const rowCap = ownersPanelShowAll ? OWNERS_PANEL_HARD_CAP : OWNERS_PANEL_MAX_ROWS;
    for (const [key, s] of rows.slice(0, rowCap)) {
      const row = document.createElement('label');
      row.className = 'katica-op-row';
      const ck = document.createElement('input');
      ck.type = 'checkbox';
      ck.checked = highlightedOwners.has(key);
      ck.addEventListener('change', () => toggleOwnerHighlight(key, ck.checked));
      row.appendChild(ck);
      const nm = document.createElement('span');
      nm.className = 'katica-op-name';
      nm.textContent = s.display;
      nm.title = s.display;
      const hl = highlightedOwners.get(key);
      if (hl) nm.style.color = `hsl(${hl.hue}, 75%, 35%)`;
      row.appendChild(nm);
      const st = document.createElement('span');
      st.className = 'katica-op-stats';
      st.textContent = `${s.count} · ${fmtArea(s.area)}`;
      st.title = `${s.count} čestica; površina ponderirana udjelom vlasništva`;
      row.appendChild(st);
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'katica-op-x';
      x.textContent = '✕';
      x.title = 'Isključi iz rangiranja';
      x.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        excludeOwner(key, s.display);
      });
      row.appendChild(x);
      list.appendChild(row);
    }
    if (rows.length > rowCap) {
      if (ownersPanelShowAll) {
        // Past the hard cap — nothing more to reveal, just say so.
        const more = document.createElement('div');
        more.className = 'katica-op-empty';
        more.textContent = `…i još ${rows.length - rowCap}`;
        list.appendChild(more);
      } else {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'katica-op-more';
        more.textContent = `…i još ${rows.length - rowCap} — prikaži sve`;
        more.addEventListener('click', () => {
          ownersPanelShowAll = true;
          renderOwnersPanel();
        });
        list.appendChild(more);
      }
    }
    if (excludedOwners.size) {
      const exHead = document.createElement('div');
      exHead.className = 'katica-op-exhead';
      exHead.textContent = `Isključeni (${excludedOwners.size})`;
      list.appendChild(exHead);
      for (const [key, display] of excludedOwners) {
        const row = document.createElement('div');
        row.className = 'katica-op-row katica-op-row--ex';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'katica-op-x';
        back.textContent = '+';
        back.title = 'Vrati u rangiranje';
        back.addEventListener('click', () => restoreOwner(key));
        row.appendChild(back);
        const nm = document.createElement('span');
        nm.className = 'katica-op-name';
        nm.textContent = display;
        nm.title = display;
        row.appendChild(nm);
        list.appendChild(row);
      }
    }
    list.scrollTop = scroll;
  }

  function excludeOwner(key, display) {
    excludedOwners.set(key, display);
    // Dropping an owner also drops their highlight — an excluded owner
    // shouldn't keep painting the map.
    if (highlightedOwners.has(key)) toggleOwnerHighlight(key, false);
    else renderOwnersPanel();
  }
  function restoreOwner(key) {
    excludedOwners.delete(key);
    renderOwnersPanel();
  }

  function toggleOwnerHighlight(key, on) {
    if (on) {
      if (!highlightedOwners.has(key)) {
        highlightedOwners.set(key, { hue: OWNER_HUES[ownerHueNext++ % OWNER_HUES.length] });
      }
    } else {
      highlightedOwners.delete(key);
    }
    applyMatchToAllLabels();
    renderMatchOutlines();
    // Highlighted owners bypass the declutter — reconcile membership.
    scheduleRenderCached();
    renderOwnersPanel(); // recolour the toggled row
  }

  async function onRedrawClick() {
    // Manual reset: stop any pending settle and force a verified reanchor.
    // If a discovery scan or reanchor is already in flight, just paintAll
    // — taking another reanchor would race against it.
    stopSettleWatch();
    if (scanning || reanchorBusy) {
      restoreLabelOpacity();
      paintAll();
      return;
    }
    if (!currentTransform) {
      // No transform yet — kick a fresh discovery scan instead.
      void runScan('manual-redraw');
      return;
    }
    // Give stuck "…" labels another shot. Reset fetchAttempts for any
    // in-viewport parcel whose owners are still null so the retry loop
    // in renderCachedLabels picks them up on the next paint.
    const viewport = document.querySelector('.ol-viewport');
    if (viewport) {
      const r = viewport.getBoundingClientRect();
      const bb = viewportGeoBbox(currentTransform, r);
      let reset = 0;
      for (const [, info] of parcelsInGeoBbox(bb)) {
        if (info.owners == null && (info.fetchAttempts || 0) >= OWNER_FETCH_MAX_ATTEMPTS) {
          info.fetchAttempts = 0;
          reset++;
        }
      }
      if (reset > 0) log(`redraw: reset fetchAttempts for ${reset} stuck parcels`);
    }
    hideLabelsForGlide();
    void runVerifiedReanchor();
  }

  function onClearClick() {
    if (scanning) { scanAbort = true; abortPageScan(); } // stop an in-flight scan too
    cache.clear();
    tileIdx.clear();
    clearLabels();
    clearOutlines();
    sessionScannedArea = 0;
    updateScanStat();
    renderOwnersPanel();
    // Clean slate: back to the opt-in state.
    ownersShown = false;
    applyOwnersShown();
    log('cache cleared');
  }

  // -- 4d. Search / highlight ------------------------------------------
  // The search box recolors labels whose owners contain the typed
  // substring, and draws polygon outlines for the matching parcels on
  // an SVG layer pinned inside .ol-viewport. The match is
  // case-insensitive and folds Croatian diacritics so typing "ivic"
  // matches "Ivić" etc.
  let searchQuery = '';
  function normalizeForMatch(s) {
    if (!s) return '';
    return s.toLowerCase()
      .replace(/[đ]/g, 'd').replace(/[ć]/g, 'c').replace(/[č]/g, 'c')
      .replace(/[š]/g, 's').replace(/[ž]/g, 'z');
  }
  function ownerMatchesQuery(owners, q) {
    if (!q || !owners || owners.length === 0) return false;
    for (const o of owners) {
      if (normalizeForMatch(o).includes(q)) return true;
    }
    return false;
  }
  // Same, but caching the normalised owner string on the cache record —
  // re-normalising every owner name on every repaint made searching a
  // dense view O(parcels × strings) per frame. The identity check on
  // `owners` invalidates the cache when a fetch replaces the array.
  function ownerMatchesInfo(info, q) {
    if (!q || !info.owners || info.owners.length === 0) return false;
    if (info.ownersNormOf !== info.owners) {
      info.ownersNorm = info.owners.map(normalizeForMatch).join('\n');
      info.ownersNormOf = info.owners;
    }
    return info.ownersNorm.includes(q);
  }

  // Apply the search-match + per-owner highlights to a label. Search wins
  // on conflict — its yellow is the stronger "you asked for this" signal.
  function applyHighlightToLabel(rec) {
    const info = cache.get(rec.cesticaId);
    if (!info) return;
    const searchMatch = ownerMatchesInfo(info, searchQuery);
    rec.el.classList.toggle('katica-label--match', !!searchMatch);
    const hl = searchMatch ? null : ownerHighlightFor(info);
    rec.el.classList.toggle('katica-label--owner', !!hl);
    rec.el.style.background = hl ? `hsl(${hl.hue}, 85%, 86%)` : '';
    rec.el.style.borderColor = hl ? `hsl(${hl.hue}, 75%, 40%)` : '';
  }
  // Backwards-compat alias for existing call sites.
  const applyMatchToLabel = applyHighlightToLabel;
  function applyMatchToAllLabels() {
    for (const rec of labels) applyHighlightToLabel(rec);
  }
  function onSearchInput(e) {
    // Trim so a stray leading/trailing space — or an all-whitespace query
    // — doesn't substring-match every multi-word owner name.
    searchQuery = normalizeForMatch(e.target.value).trim();
    applyMatchToAllLabels();
    renderMatchOutlines();
    // Matching parcels bypass the declutter — reconcile so any that were
    // decluttered out get their labels placed (and vice versa on clear).
    scheduleRenderCached();
  }

  function ensureOutlineLayer() {
    let svg = document.getElementById('katica-outlines');
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return null;
    if (!svg || svg.parentElement !== viewport) {
      if (svg) svg.remove();
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = 'katica-outlines';
      viewport.appendChild(svg);
    }
    return svg;
  }
  function clearOutlines() {
    const svg = document.getElementById('katica-outlines');
    if (svg) svg.innerHTML = '';
  }
  // Redraw polygon outlines for every viewport-intersecting parcel whose
  // owners match the current search query.
  function renderMatchOutlines() {
    const svg = ensureOutlineLayer();
    if (!svg) return;
    svg.innerHTML = '';
    if (!currentTransform) return;
    if (currentTransform.mppX > MAX_MPP_FOR_LABELS) return;
    if (!searchQuery && highlightedOwners.size === 0) return;
    const viewport = svg.parentElement;
    const r = viewport.getBoundingClientRect();
    // Draw in the ANCHOR frame (like labels) so the page-world mirror
    // matrix keeps outlines glued to the map between full repaints.
    const t = anchorTransform || currentTransform;
    const bb = viewportGeoBbox(t, r);
    let drawn = 0;
    let truncated = false;
    for (const [, info] of parcelsInGeoBbox(bb)) {
      if (!info.polygonGeo) continue;
      let cls = null;
      let hl = null;
      if (searchQuery && ownerMatchesInfo(info, searchQuery)) cls = 'katica-outline--search';
      else if ((hl = ownerHighlightFor(info))) cls = 'katica-outline--owner';
      if (!cls) continue;
      if (drawn >= MAX_SEARCH_OUTLINES) { truncated = true; break; }
      const pts = [];
      for (const [e, n] of info.polygonGeo) {
        const px = geoToPx(t, e, n);
        pts.push((px.x - r.left).toFixed(1) + ',' + (px.y - r.top).toFixed(1));
      }
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      poly.setAttribute('points', pts.join(' '));
      poly.setAttribute('class', cls);
      if (hl) {
        poly.style.stroke = `hsl(${hl.hue}, 75%, 42%)`;
        poly.style.fill = `hsla(${hl.hue}, 85%, 55%, 0.16)`;
      }
      svg.appendChild(poly);
      drawn++;
    }
    if (drawn > 0) {
      log(`renderMatchOutlines: ${drawn} matching parcels${truncated ? ' (outline cap hit)' : ''}`);
    }
  }
  // Coalesce outline repaints. During a scan, placeLabel/updateLabel can
  // fire hundreds of times; calling renderMatchOutlines on each rebuilds
  // the whole SVG every time (O(n²) and janky). rAF-batching collapses a
  // burst into a single repaint on the next frame.
  let _outlineRaf = 0;
  function scheduleOutlineRender() {
    if (_outlineRaf) return;
    _outlineRaf = requestAnimationFrame(() => { _outlineRaf = 0; renderMatchOutlines(); });
  }

  function ensureLabelLayer() {
    let layer = document.getElementById('katica-labels');
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return null;
    if (!layer || layer.parentElement !== viewport) {
      if (layer) layer.remove();
      layer = document.createElement('div');
      layer.id = 'katica-labels';
      layer.style.display = ownersShown ? '' : 'none';
      viewport.appendChild(layer);
    }
    return layer;
  }

  // -- Hover tooltip (labels are pointer-transparent) ----------------------
  // Labels have pointer-events:none so every REAL click and drag reaches
  // the map canvas natively — the app's parcel panel, its click-away
  // dismiss and OL's gesture handling behave exactly as without the
  // extension. (An earlier version forwarded label clicks as a synthetic
  // canvas sequence; the extra sequence raced the panel's open/dismiss
  // logic and wedged it.) Hover feedback is reimplemented by hit-testing:
  // a class flip makes labels hit-testable for a single elementFromPoint
  // call, then off again — no events are routed to them.
  let _hoverEl = null;
  let _hoverRaf = 0;
  let _tipEl = null;
  function ensureTip() {
    if (_tipEl && _tipEl.isConnected) return _tipEl;
    _tipEl = document.createElement('div');
    _tipEl.id = 'katica-tip';
    document.body.appendChild(_tipEl);
    return _tipEl;
  }
  function hideTip() {
    if (_hoverEl) { _hoverEl.classList.remove('katica-label--hover'); _hoverEl = null; }
    if (_tipEl) _tipEl.style.display = 'none';
  }
  function labelElAt(x, y) {
    const layer = document.getElementById('katica-labels');
    if (!layer || !ownersShown) return null;
    layer.classList.add('katica-labels--hittest');
    let el = null;
    try { el = document.elementFromPoint(x, y); } catch (_) {}
    layer.classList.remove('katica-labels--hittest');
    return el && el.classList && el.classList.contains('katica-label') ? el : null;
  }
  function onHoverMove(e) {
    if (!e.isTrusted || _hoverRaf) return;
    const x = e.clientX;
    const y = e.clientY;
    _hoverRaf = requestAnimationFrame(() => {
      _hoverRaf = 0;
      if (dragging || activePointers > 0) { hideTip(); return; }
      const el = labelElAt(x, y);
      if (el !== _hoverEl) {
        hideTip();
        if (el && el.dataset.tip) {
          _hoverEl = el;
          el.classList.add('katica-label--hover');
          const tip = ensureTip();
          tip.textContent = el.dataset.tip;
          tip.style.display = 'block';
        }
      }
      if (_hoverEl && _tipEl && _tipEl.style.display !== 'none') {
        _tipEl.style.left = Math.min(x + 14, window.innerWidth - _tipEl.offsetWidth - 8) + 'px';
        _tipEl.style.top = Math.min(y + 18, window.innerHeight - _tipEl.offsetHeight - 8) + 'px';
      }
    });
  }

  // Labels are GEO-ANCHORED: each rec stores only its cesticaId. The
  // on-screen position is derived freshly from currentTransform +
  // cache[cesticaId].labelPtGeo on every paint. This way the transform
  // is the single source of truth — there are no stored screen
  // coordinates to drift out of sync.
  const labels = []; // [{ el, cesticaId }]
  const labelByCesticaId = new Map(); // fast lookup for de-dup + updates

  // The transform the label/outline DOM is currently painted at. Full
  // repaints stamp it onto #katica-labels as data-katica-anchor and drop
  // any layer-level mirror matrix — the DOM then IS the anchor. Between
  // repaints, page.js maps the stamped anchor to the live view every
  // rendered frame with a layer-level CSS matrix (see applyMirror in
  // page.js), which is what keeps labels glued to the map during drags,
  // kinetic glides and zoom animations.
  let anchorTransform = null;
  function stampAnchor(layer, t) {
    anchorTransform = t;
    layer.dataset.katicaAnchor = `${t.px} ${t.py} ${t.gx} ${t.gy} ${t.mppX} ${t.mppY}`;
    // Frame-driven mode kills per-label transitions (see overlay.css) —
    // re-applied here because ensureLabelLayer may recreate the layer.
    if (frameEverSeen) layer.classList.add('katica-labels--live');
    setOverlayTransform('');
  }

  // Position one label using the live transform + viewport rect.
  // Cheap; safe to call repeatedly.
  function paintLabel(rec, transform, vpRect) {
    if (!transform || !vpRect) return;
    const info = cache.get(rec.cesticaId);
    if (!info || !info.labelPtGeo) return;
    const px = geoToPx(transform, info.labelPtGeo[0], info.labelPtGeo[1]);
    const x = px.x - vpRect.left;
    const y = px.y - vpRect.top;
    rec.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }
  function paintAll() {
    if (!currentTransform) return;
    const layer = document.getElementById('katica-labels');
    if (!layer) return;
    const viewport = layer.parentElement;
    if (!viewport) return;
    stampAnchor(layer, currentTransform);
    const r = viewport.getBoundingClientRect();
    for (const rec of labels) paintLabel(rec, currentTransform, r);
    // Outline coordinates are geo-derived too, so they shift in lockstep
    // with labels — repaint them here.
    renderMatchOutlines();
  }

  // Batched post-placement transition re-enable: one rAF for the whole
  // burst instead of one callback per label (placing hundreds of labels
  // used to queue hundreds of rAF callbacks).
  let _transClearEls = [];
  let _transClearRaf = 0;
  function queueTransitionClear(el) {
    _transClearEls.push(el);
    if (_transClearRaf) return;
    _transClearRaf = requestAnimationFrame(() => {
      _transClearRaf = 0;
      for (const e of _transClearEls) e.style.transition = '';
      _transClearEls = [];
    });
  }

  // Create a label DOM node for a cached parcel and paint it. Returns
  // null if the parcel isn't in the cache or labels are disabled at the
  // current zoom. vpRect is optional (avoids per-label layout reads when
  // placing a batch).
  function placeLabel(cesticaId, vpRect) {
    if (!currentTransform || currentTransform.mppX > MAX_MPP_FOR_LABELS) return null;
    if (labelByCesticaId.has(cesticaId)) return labelByCesticaId.get(cesticaId);
    const layer = ensureLabelLayer();
    if (!layer) return null;
    const info = cache.get(cesticaId);
    if (!info || !info.labelPtGeo) return null;
    const el = document.createElement('div');
    el.className = 'katica-label' + (ownerMuted(info.owners) ? ' katica-label--muted' : '');
    el.textContent = ownerText(info.owners);
    el.dataset.tip = labelTitleFor(info);
    el.dataset.cesticaid = String(cesticaId);
    // Place instantly (no transition) so the label doesn't glide in from the
    // layer origin; re-enable the CSS transition next frame so later
    // repositions animate smoothly.
    el.style.transition = 'none';
    layer.appendChild(el);
    const rec = { el, cesticaId };
    labels.push(rec);
    labelByCesticaId.set(cesticaId, rec);
    // Paint in the ANCHOR frame, not the live one: the layer-level mirror
    // matrix maps anchor→live, so a label painted mid-motion still lands
    // exactly on its parcel.
    paintLabel(rec, anchorTransform || currentTransform,
      vpRect || layer.parentElement.getBoundingClientRect());
    queueTransitionClear(el);
    if (searchQuery || highlightedOwners.size) {
      applyMatchToLabel(rec);
      // Refresh outline overlay so newly-streamed matching parcels get
      // their polygon outlined. Batched so a scan burst is one repaint.
      scheduleOutlineRender();
    }
    return rec;
  }
  function clearLabels() {
    const layer = document.getElementById('katica-labels');
    if (layer) {
      layer.innerHTML = '';
      // Discard the anchor stamp and any layer-level mirror matrix so
      // freshly placed labels render at their geo-derived positions, not
      // stacked on top of a stale transform.
      delete layer.dataset.katicaAnchor;
      layer.style.transform = '';
    }
    anchorTransform = null;
    const outlineLayer = document.getElementById('katica-outlines');
    if (outlineLayer) outlineLayer.style.transform = '';
    labels.length = 0;
    labelByCesticaId.clear();
    hideTip();
    // Outlines live in lockstep with labels; if the label set is being
    // rebuilt, the outline set must be too.
    clearOutlines();
  }

  // Reconcile the label set to the current viewport: add newly-visible
  // parcels, drop scrolled-off ones, reposition the rest. Deliberately
  // does NOT clear-then-rebuild — a full wipe made labels visibly blink
  // ("disappear and redraw") on every zoom/reanchor. Used after zoom
  // and pan-settle.
  function renderCachedLabels(transform) {
    if (!transform) return;
    if (transform.mppX > MAX_MPP_FOR_LABELS) { clearLabels(); return; }
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return;
    const r = viewport.getBoundingClientRect();
    const margin = 50 * transform.mppX;
    const bb = viewportGeoBbox(transform, r);
    const queryBbox = [bb[0] - margin, bb[1] - margin, bb[2] + margin, bb[3] + margin];

    // DECLUTTER, single O(n) pass (a global sort of every in-view parcel
    // per tick froze dense city views): bucket label anchors on a
    // geo-aligned grid roughly one label footprint in size, keep the
    // biggest parcel per bucket, then cap the winners at MAX_LABELS.
    // Geo-aligned buckets keep the selection stable while panning.
    // Search matches bypass both bucket and cap so a queried owner's
    // parcels always label up.
    const cellW = LABEL_CELL_W_PX * transform.mppX;
    const cellH = LABEL_CELL_H_PX * transform.mppY;
    const bucketBest = new Map(); // packed cell key → [cesticaId, info]
    const matchIds = [];
    const nullOwnerIds = [];
    const NULL_OWNER_SCAN_CAP = MAX_BACKGROUND_OWNER_FETCHES + MAX_LABELS;
    let inView = 0;
    for (const [cesticaId, info] of parcelsInGeoBbox(queryBbox)) {
      inView++;
      if (info.owners == null && nullOwnerIds.length < NULL_OWNER_SCAN_CAP) {
        nullOwnerIds.push(cesticaId);
      }
      if (!info.labelPtGeo) continue;
      // Search matches and ticked owners bypass bucket + cap so their
      // parcels always label up.
      if ((searchQuery && ownerMatchesInfo(info, searchQuery)) ||
          (highlightedOwners.size && ownerHighlightFor(info))) {
        matchIds.push(cesticaId);
        continue;
      }
      // Pack the 2D cell index into one number (cell indices stay far
      // below 2^21 for EPSG:3765 at any labelled zoom).
      const bk = Math.floor(info.labelPtGeo[0] / cellW) * 2097152 + Math.floor(info.labelPtGeo[1] / cellH);
      const cur = bucketBest.get(bk);
      if (!cur || (info.areaGeo || 0) > (cur[1].areaGeo || 0)) bucketBest.set(bk, [cesticaId, info]);
    }
    const winners = [...bucketBest.values()];
    winners.sort((a, b) => (b[1].areaGeo || 0) - (a[1].areaGeo || 0)); // winners only — bounded by bucket count
    const target = new Set(matchIds);
    for (let i = 0; i < winners.length && i < MAX_LABELS; i++) target.add(winners[i][0]);

    // Owner fetches: displayed labels go on the priority queue; a bounded
    // number of undisplayed in-view parcels trickle in behind them (their
    // owners make search work even when their label is decluttered out).
    let retries = 0;
    let background = 0;
    for (const cesticaId of target) {
      const info = cache.get(cesticaId);
      if (info && info.owners == null) {
        fetchOwnersForCache(cesticaId, true);
        retries++;
      }
    }
    for (const cesticaId of nullOwnerIds) {
      if (target.has(cesticaId)) continue;
      if (background >= MAX_BACKGROUND_OWNER_FETCHES) break;
      background++;
      fetchOwnersForCache(cesticaId, false);
      retries++;
    }

    // Reconcile the DOM to the target set.
    let added = 0;
    for (const cesticaId of target) {
      if (!labelByCesticaId.has(cesticaId) && placeLabel(cesticaId, r)) added++;
    }
    let dropped = 0;
    if (labels.length) {
      const keep = [];
      for (const rec of labels) {
        if (target.has(rec.cesticaId)) { keep.push(rec); continue; }
        rec.el.remove();
        labelByCesticaId.delete(rec.cesticaId);
        dropped++;
      }
      if (dropped) {
        labels.length = 0;
        for (const rec of keep) labels.push(rec);
      }
    }
    // paintAll re-stamps the anchor (dropping any stale layer-level
    // mirror matrix) and repositions every surviving label at its exact
    // geo-derived spot.
    paintAll();
    scheduleOwnersPanelRender();
    if (added > 0 || dropped > 0 || retries > 0) {
      log(`renderCachedLabels: +${added}/-${dropped}, ${labels.length} shown of ${inView} in view, ${retries} owner fetches`);
    }
  }

  // Update a label's text/title/muted-state after its owners arrive.
  // Position is unaffected (driven by labelPtGeo in cache, which doesn't
  // change with owners).
  function updateLabelForCesticaId(cesticaId, info) {
    const rec = labelByCesticaId.get(cesticaId);
    if (!rec) return;
    rec.el.textContent = ownerText(info.owners);
    if (ownerMuted(info.owners)) rec.el.classList.add('katica-label--muted');
    else rec.el.classList.remove('katica-label--muted');
    rec.el.dataset.tip = labelTitleFor(info);
    if (searchQuery || highlightedOwners.size) {
      applyMatchToLabel(rec);
      // The new owners might newly-match the query / a ticked owner →
      // repaint the outline layer (batched) to add this parcel's polygon.
      scheduleOutlineRender();
    }
  }

  // -- 4a. Per-frame following via the page-world compositor hook --------
  // page.js watches OL composite each WMS buffer into the visible canvas
  // (once per rendered frame — drag, kinetic glide, animated zoom, pinch)
  // and (a) mirrors the anchor→live delta onto the label/outline layers
  // as a CSS matrix in the same visual frame, and (b) posts the derived
  // transform here. While frames flow they are the single source of
  // truth: every legacy corrector below (pointer-delta shift, settle
  // watch, synthetic reanchor clicks, GetMap URL observer) stands down,
  // which also stops the OSS side panel popping open on reanchor clicks.
  let lastFrameAt = 0;
  let frameEverSeen = false;

  // renderCachedLabels does DOM add/drop + owner-fetch retries — too
  // heavy per frame. Throttled here; between runs the page-world mirror
  // keeps everything already painted glued to the map.
  const RENDER_CACHED_THROTTLE_MS = 250;
  let _rcTimer = null;
  let _rcLast = 0;
  let _rcWait = RENDER_CACHED_THROTTLE_MS;
  function scheduleRenderCached() {
    if (_rcTimer) return;
    const wait = Math.max(0, _rcLast + _rcWait - performance.now());
    _rcTimer = setTimeout(() => {
      _rcTimer = null;
      _rcLast = performance.now();
      if (!currentTransform) return;
      const t0 = performance.now();
      renderCachedLabels(currentTransform);
      // Back off on dense views so reconciliation can never eat the
      // frame budget: a pass that took Nms won't rerun for ~8Nms.
      _rcWait = Math.min(1000, Math.max(RENDER_CACHED_THROTTLE_MS, (performance.now() - t0) * 8));
    }, wait);
  }

  function onFrameTransform(t) {
    lastFrameAt = performance.now();
    if (!frameEverSeen) {
      frameEverSeen = true;
      log(`frame hook live (mpp=${t.mppX.toFixed(3)}) — per-frame map following on`);
    }
    // A frame is ground truth: cancel whatever the legacy paths queued.
    if (reanchorTimer) { clearTimeout(reanchorTimer); reanchorTimer = null; }
    if (wheelFallbackTimer) { clearTimeout(wheelFallbackTimer); wheelFallbackTimer = null; }
    stopSettleWatch();
    if (labelsHiddenForGlide) restoreLabelOpacity();
    currentTransform = t;
    if (t.mppX > MAX_MPP_FOR_LABELS) {
      // Past the zoom gate: labels off. renderCachedLabels repopulates
      // them once a frame under the gate arrives.
      if (labels.length) clearLabels();
      return;
    }
    scheduleRenderCached();
  }

  // -- 4b. Pan/zoom following (legacy fallback) ---------------------------
  // Everything below is only load-bearing when the compositor hook never
  // fired (frameEverSeen === false) — e.g. if the site switched to a
  // renderer that doesn't drawImage GetMap tiles.
  // currentTransform holds the live geo↔pixel relationship. It's set the
  // first time scanVisible (or any path) lands a successful synthetic
  // click. Pan updates it by shifting (px, py); zoom invalidates the
  // resolution and so triggers a re-anchor click.
  //
  // Pan: pointer tracking applies a layer-level CSS translate live; on
  // pointerup we shift currentTransform.px/py by the pan delta and
  // paintAll() recomputes each label's screen position off the new
  // transform.
  // Zoom: fade labels, debounce, re-anchor with one synthetic click,
  // then renderCachedLabels() rebuilds the visible label set from cache
  // using the new transform. If re-anchor fails (no parcel under any
  // candidate), the old labels are cleared rather than left at stale
  // positions.

  let currentTransform = null;
  let dragging = false;
  let dragStartX = 0, dragStartY = 0;
  let activePointers = 0;
  let pinchPending = false;

  function setOverlayTransform(transform) {
    const labelLayer = document.getElementById('katica-labels');
    const outlineLayer = document.getElementById('katica-outlines');
    // Apply the live drag translate to both layers so the search-match
    // outlines move in lockstep with their labels instead of staying
    // frozen at pre-drag positions.
    if (labelLayer) labelLayer.style.transform = transform;
    if (outlineLayer) outlineLayer.style.transform = transform;
  }

  // -- 4c. Motion detection & settle ------------------------------------
  // After pointerup with significant drag, OL keeps the map gliding via
  // kinetic inertia. Tracking the glide live turned out to be either
  // impossible (canvas tainted by cross-origin WMS tiles, getImageData
  // throws) or unreliable (SAD on antialised tiles produces spurious
  // minima). So we follow the user's lead:
  //
  //   1. Hide labels + outlines the moment motion is detected.
  //   2. Detect motion via multiple parallel signals so it works even
  //      when any one is blind:
  //        (a) MutationObserver on .ol-viewport's subtree — fires on
  //            DOM updates OL makes during render (style/attribute
  //            changes on layer elements).
  //        (b) PerformanceObserver of `resource` entries — catches
  //            every tile/GFI image load as a motion indicator.
  //        (c) Canvas-pixel hash polled per animation frame (works
  //            only on non-tainted, non-WebGL canvases).
  //   3. When NO signal has fired for SETTLE_STABLE_MS, the map is
  //      still → fire a reanchor. The synthetic click + GFI gives us
  //      geo-exact view bounds, so labels render at exact positions.
  //   4. If no motion is ever detected (slow pan with no kinetic),
  //      labels were never hidden — pointerup-shift was accurate, just
  //      schedule a discovery scan.

  const SETTLE_STABLE_MS = 300;
  const SETTLE_MAX_WAIT_MS = 5000;
  // Verification: after settle is detected we re-fire the reanchor up to
  // SETTLE_VERIFY_ATTEMPTS times with SETTLE_VERIFY_GAP_MS between, and
  // only accept the result once two consecutive clicks return the same
  // geo centre (within SETTLE_VERIFY_TOL_M metres). Catches the common
  // case where the initial canvas/DOM activity quieted briefly but the
  // map is still drifting from kinetic inertia.
  const SETTLE_VERIFY_ATTEMPTS = 5;
  const SETTLE_VERIFY_GAP_MS = 250;
  const SETTLE_VERIFY_TOL_M = 1.0;
  // Bumped on every stopSettleWatch / startSettleWatch so any in-flight
  // verify loop can tell it has been superseded by a newer gesture and
  // bail before applying its (now stale) transform.
  let settleGen = 0;
  let settleRaf = null;
  let motionDomObs = null;
  let motionPerfObs = null;
  let lastMotionTime = 0;
  let lastCanvasHash = null;
  let labelsHiddenForGlide = false;

  function sampleCanvasHash() {
    const c = document.querySelector('.ol-viewport canvas');
    if (!c || !c.width || !c.height) return null;
    let ctx;
    try { ctx = c.getContext('2d', { willReadFrequently: true }); }
    catch (_) { return null; }
    if (!ctx) return null;
    try {
      const sz = 48;
      const x = Math.max(0, Math.floor((c.width - sz) / 2));
      const y = Math.max(0, Math.floor((c.height - sz) / 2));
      const data = ctx.getImageData(x, y, sz, sz).data;
      let h = 2166136261 >>> 0; // FNV-1a
      for (let i = 0; i < data.length; i += 13) {
        h ^= data[i];
        h = Math.imul(h, 16777619);
      }
      return h >>> 0;
    } catch (_) { return null; }
  }

  function noteMotion() {
    lastMotionTime = performance.now();
  }

  function hideLabelsForGlide() {
    const labelLayer = document.getElementById('katica-labels');
    const outlineLayer = document.getElementById('katica-outlines');
    // visibility:hidden (not opacity:0) so the user has no chance of
    // seeing stale labels during glide. The label/outline DOM is kept,
    // so reanchor's renderCachedLabels can simply repaint positions and
    // restore visibility.
    if (labelLayer) labelLayer.style.visibility = 'hidden';
    if (outlineLayer) outlineLayer.style.visibility = 'hidden';
    labelsHiddenForGlide = true;
  }

  function restoreLabelOpacity() {
    const labelLayer = document.getElementById('katica-labels');
    const outlineLayer = document.getElementById('katica-outlines');
    if (labelLayer) {
      labelLayer.style.visibility = '';
      labelLayer.style.opacity = '';
    }
    if (outlineLayer) {
      outlineLayer.style.visibility = '';
      outlineLayer.style.opacity = '';
    }
    labelsHiddenForGlide = false;
  }

  function startMotionDetection() {
    stopMotionDetection();
    lastMotionTime = performance.now();
    const viewport = document.querySelector('.ol-viewport');
    if (viewport) {
      motionDomObs = new MutationObserver((muts) => {
        // Ignore mutations on our own overlay nodes — placing/painting
        // labels shouldn't count as map motion.
        for (const m of muts) {
          let n = m.target;
          let isOurs = false;
          while (n && n !== viewport) {
            if (n.id && typeof n.id === 'string' && n.id.startsWith('katica-')) {
              isOurs = true; break;
            }
            n = n.parentElement;
          }
          if (!isOurs) { noteMotion(); return; }
        }
      });
      motionDomObs.observe(viewport, {
        attributes: true,
        childList: true,
        subtree: true,
      });
    }
    try {
      motionPerfObs = new PerformanceObserver((entries) => {
        for (const e of entries.getEntries()) {
          if (/(\/wms|GetMap|GetFeatureInfo|\/tile)/i.test(e.name)) {
            noteMotion();
            return;
          }
        }
      });
      motionPerfObs.observe({ entryTypes: ['resource'], buffered: false });
    } catch (_) {}
    lastCanvasHash = sampleCanvasHash();
  }

  function stopMotionDetection() {
    if (motionDomObs) { motionDomObs.disconnect(); motionDomObs = null; }
    if (motionPerfObs) { motionPerfObs.disconnect(); motionPerfObs = null; }
  }

  function startSettleWatch() {
    stopSettleWatch();
    // Do NOT hide labels for a pan. They're geo-anchored and the pointer-up
    // shift already put them at (approximately) the right place, so they
    // stay visible while we wait for the map to settle. Hiding here made
    // them vanish on every release — and if the settle dragged out because
    // the site was busy loading tiles, sometimes not come back. When the
    // reanchor lands, renderCachedLabels repaints them at exact positions;
    // until then a small transient offset is far better than a blank map.
    startMotionDetection();
    const start = performance.now();

    const tick = (now) => {
      if (!settleRaf) return;
      // Canvas-hash polling — fires noteMotion if the central canvas
      // pixels changed since last frame. Silent on tainted/WebGL
      // canvases (the DOM / tile-load observers still cover those).
      const h = sampleCanvasHash();
      if (h != null && lastCanvasHash != null && h !== lastCanvasHash) {
        noteMotion();
      }
      if (h != null) lastCanvasHash = h;

      const stable = (now - lastMotionTime) > SETTLE_STABLE_MS;
      const elapsed = now - start;

      if (stable && elapsed > SETTLE_STABLE_MS) {
        // Map appears still → run the verification loop. We don't trust
        // a single reanchor here because the canvas/DOM activity may
        // have briefly quieted while the map still drifts a few pixels
        // from kinetic inertia.
        settleRaf = null;
        stopMotionDetection();
        runVerifiedReanchor();
        return;
      }
      if (elapsed > SETTLE_MAX_WAIT_MS) {
        settleRaf = null;
        stopMotionDetection();
        runVerifiedReanchor();
        return;
      }
      settleRaf = requestAnimationFrame(tick);
    };
    settleRaf = requestAnimationFrame(tick);
  }

  // Drives the verified-reanchor flow with the same busy/scanning gates
  // and side-effects as scheduleReanchor (renderCachedLabels, autoScan,
  // opacity restore). Used by the settle watch in place of scheduleReanchor.
  // The settleGen check at each yield point lets a newer gesture cancel
  // a verify loop in flight; the stale transform is then discarded.
  async function runVerifiedReanchor() {
    if (reanchorBusy || scanning) {
      restoreLabelOpacity();
      return;
    }
    if (frameEverSeen) {
      // Compositor frames already hold the exact transform — no clicks
      // needed. (Still reachable via the Redraw button.)
      restoreLabelOpacity();
      if (currentTransform) renderCachedLabels(currentTransform);
      scheduleAutoScan(400);
      return;
    }
    // If the app's own tiles already gave us a fresh exact transform, use
    // it — no need to burn synthetic clicks (and no drift/flicker).
    if (latestGetMap && (performance.now() - latestGetMap.at) < 2500) {
      const gm = getMapTransform();
      if (gm) {
        currentTransform = gm;
        lastAppliedGetMapAt = latestGetMap.at;
        renderCachedLabels(gm);
        restoreLabelOpacity();
        scheduleAutoScan(400);
        return;
      }
    }
    if (reanchorTimer) { clearTimeout(reanchorTimer); reanchorTimer = null; }
    const myGen = settleGen;
    reanchorBusy = true;
    try {
      let prev = null;
      let latest = null;
      for (let i = 0; i < SETTLE_VERIFY_ATTEMPTS; i++) {
        if (myGen !== settleGen) {
          log('verify reanchor aborted by newer gesture');
          return;
        }
        const t = await reanchor();
        if (myGen !== settleGen) {
          log('verify reanchor aborted by newer gesture (post-click)');
          return;
        }
        if (!t) {
          // reanchor() already tried all 5 candidate click points and
          // none returned a parcel. Repeating from scratch would burn
          // another ~5×3 s timeout cycle. Bail unless this is the very
          // first attempt and the map might still be settling onto land.
          if (i === 0) {
            prev = null;
            await new Promise((r) => setTimeout(r, SETTLE_VERIFY_GAP_MS));
            continue;
          }
          log('verify reanchor: no parcel under any candidate, bailing');
          break;
        }
        latest = t;
        if (prev) {
          const dGx = Math.abs(t.gx - prev.gx);
          const dGy = Math.abs(t.gy - prev.gy);
          const dRes = Math.abs(t.mppX - prev.mppX);
          if (dGx < SETTLE_VERIFY_TOL_M && dGy < SETTLE_VERIFY_TOL_M && dRes < 0.001) {
            log(`verify reanchor: locked after ${i + 1} clicks (drift ${dGx.toFixed(2)}m,${dGy.toFixed(2)}m)`);
            currentTransform = t;
            renderCachedLabels(t);
            scheduleAutoScan(400);
            return;
          }
          log(`verify reanchor: still drifting after click ${i + 1}: ${dGx.toFixed(2)}m,${dGy.toFixed(2)}m`);
        }
        prev = t;
        if (i < SETTLE_VERIFY_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, SETTLE_VERIFY_GAP_MS));
        }
      }
      if (myGen !== settleGen) return;
      // Ran out of attempts without two consecutive agreeing clicks.
      // The latest one is our best estimate.
      if (latest) {
        log('verify reanchor: max attempts reached, using latest transform');
        currentTransform = latest;
        renderCachedLabels(latest);
      } else {
        log('verify reanchor: every click missed, keeping existing labels');
      }
      scheduleAutoScan(400);
    } finally {
      reanchorBusy = false;
      if (myGen === settleGen) restoreLabelOpacity();
    }
  }

  function stopSettleWatch() {
    settleGen++;
    if (settleRaf) { cancelAnimationFrame(settleRaf); settleRaf = null; }
    stopMotionDetection();
  }

  function onPointerDown(e) {
    if (!e.isTrusted) return; // ignore our own synthetic scan clicks
    if (window.__katicaDisable) return; // debug-only quiet mode
    // A new gesture starts → abandon any in-flight settle watch and
    // restore visibility. The drag is a controlled motion (we'll
    // translate the layer to follow the pointer) so labels should be
    // visible during the drag.
    stopSettleWatch();
    restoreLabelOpacity();
    activePointers++;
    if (activePointers > 1) {
      // Pinch in progress — abandon any current drag and remember to
      // re-anchor once both fingers come up.
      pinchPending = true;
      dragging = false;
      return;
    }
    if (!e.isPrimary || e.button !== 0) return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
  }

  function onPointerMove(e) {
    if (!dragging || !e.isTrusted || !e.isPrimary) return;
    if (activePointers > 1) return;
    // With the compositor hook live, OL repaints per pointermove and the
    // page-world mirror moves the layers in the same visual frame — a
    // manual translate here would double-shift.
    if (frameEverSeen) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    setOverlayTransform(`translate(${dx}px, ${dy}px)`);
  }

  function onPointerUp(e) {
    if (!e.isTrusted) return;
    if (window.__katicaDisable) return;
    // Possible parcel click → give the app's side-panel request chain
    // first call on the connection pool.
    if (e.target && e.target.closest && e.target.closest('.ol-viewport')) {
      pauseOwnerPumpForClick();
    }
    activePointers = Math.max(0, activePointers - 1);
    if (pinchPending) {
      if (activePointers === 0) {
        pinchPending = false;
        if (frameEverSeen) {
          // Compositor frames tracked the pinch (scale included); just
          // reconcile membership and rescan the new view.
          scheduleRenderCached();
          scheduleAutoScan(600);
          return;
        }
        // Same reason as onWheel: pinch zoom changes scale, so the
        // current transform is stale. Invalidate so we don't paint
        // labels with the wrong mpp.
        currentTransform = null;
        hideLabelsForGlide();
        scheduleReanchor(200);
      }
      return;
    }
    if (!dragging) return;
    if (!e.isPrimary) return;
    dragging = false;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (frameEverSeen) {
      // Frames repositioned labels throughout the drag and keep tracking
      // any kinetic glide; just reconcile membership and schedule
      // discovery of the newly revealed area.
      scheduleRenderCached();
      if (Math.hypot(dx, dy) > 8) scheduleAutoScan(1200);
      return;
    }
    setOverlayTransform('');
    // Shift the transform so subsequent geo→px stays correct after pan,
    // then repaint every label off the updated transform. With labels
    // geo-anchored the repaint is the single source of truth — no
    // separate "shift screen coords" pass that could drift.
    if (currentTransform) {
      currentTransform.px += dx;
      currentTransform.py += dy;
    }
    paintAll();
    // Pan moved the view → OL may keep gliding from inertia. We can't
    // reliably know where the map is mid-glide, so hide labels as soon
    // as we see any motion, and reanchor once everything's still for
    // SETTLE_STABLE_MS. The reanchor gives us geo-exact positions via
    // GFI, so labels reappear precisely where they belong.
    if (Math.hypot(dx, dy) > 8) {
      startSettleWatch();
      scheduleAutoScan(1500);
    }
  }

  let wheelFallbackTimer = null;
  function onWheel() {
    if (window.__katicaDisable) return;
    stopSettleWatch();
    if (cache.size === 0) return;
    if (frameEverSeen) {
      // Compositor frames track the zoom animation exactly (zoom gate
      // included); just schedule discovery for the new view.
      scheduleAutoScan(600);
      return;
    }
    // Zoom changes scale. The app fires a fresh GetMap on zoom, and the
    // GetMap observer rescales labels in place the moment it lands — so we
    // DON'T hide/blank them (that was the "labels vanish on zoom" bug).
    // Labels sit at the old scale for the brief moment until the new tile
    // request arrives, then snap to the correct scale. Fall back to the
    // synthetic reanchor only if no fresh GetMap shows up promptly (e.g.
    // GetMap capture is unavailable on this page).
    const seenAt = latestGetMap ? latestGetMap.at : 0;
    scheduleAutoScan(600);
    if (wheelFallbackTimer) clearTimeout(wheelFallbackTimer);
    wheelFallbackTimer = setTimeout(() => {
      wheelFallbackTimer = null;
      if (!latestGetMap || latestGetMap.at <= seenAt) {
        // No fresh tile transform arrived. Correct via a synthetic click,
        // but DON'T hide/blank — keep labels at their old scale meanwhile
        // (better than a blank map); the reanchor reconciles them.
        scheduleReanchor(50, false);
      }
    }, 700);
  }

  let reanchorTimer = null;
  let reanchorBusy = false;
  // clearOnFailure controls what happens if the reanchor click yields no
  // parcel. Most callers pass `true` because their reanchor was needed
  // to correct positions invalidated by zoom or resize. The pan-settle
  // caller passes `false`: existing labels are already approximately
  // right (from the pointerup shift), so blanking them on transient
  // reanchor failure is worse than keeping slightly-stale positions.
  function scheduleReanchor(delay, clearOnFailure = true, attempt = 0) {
    if (reanchorTimer) clearTimeout(reanchorTimer);
    reanchorTimer = setTimeout(async () => {
      reanchorTimer = null;
      if (reanchorBusy || scanning) {
        // We can't reanchor right now (a scan or another reanchor holds
        // the click path). KEEP the current labels on screen — clearing
        // them here made labels vanish mid-scan on every zoom (they only
        // came back after the scan drained and a reanchor landed).
        // Slightly-stale positions beat a blank map; restore visibility
        // and RETRY — an in-flight scan will also repopulate labels.
        restoreLabelOpacity();
        if (attempt < 10) scheduleReanchor(Math.min(delay + 200, 1200), clearOnFailure, attempt + 1);
        return;
      }
      reanchorBusy = true;
      try {
        const t = await reanchor();
        if (t) {
          currentTransform = t;
          renderCachedLabels(t);
        } else if (clearOnFailure) {
          clearLabels();
        } else {
          log('reanchor failed; keeping existing labels at approximate positions');
        }
        scheduleAutoScan(400);
      } finally {
        reanchorBusy = false;
        restoreLabelOpacity();
      }
    }, delay);
  }

  // -- GetMap transform source -----------------------------------------
  // The host app fires WMS GetMap tile requests on every view change; each
  // URL carries the exact view BBOX + WIDTH/HEIGHT in EPSG:3765. Verified
  // live: the BBOX centre equals the geo coordinate at the viewport centre
  // and mpp == BBOXwidth/WIDTH, so we can read the true transform straight
  // from the app's own traffic — no synthetic clicks, so labels stay glued
  // to the map through pan, kinetic glide, and zoom. Falls back to the
  // click-based reanchor whenever no GetMap has been captured.
  let latestGetMap = null;        // { emin,nmin,emax,nmax, w, h, at }
  let lastAppliedGetMapAt = 0;
  let getMapApplyRaf = 0;
  let getMapObs = null;
  let getMapLoggedMpp = 0;

  function parseGetMapUrl(url) {
    if (!/[?&]REQUEST=GetMap/i.test(url)) return null;
    let q;
    try { q = new URL(url).searchParams; } catch (_) { return null; }
    const crs = q.get('CRS') || q.get('SRS') || '';
    if (crs && !/3765/.test(crs)) return null; // only our projection
    const bbox = (q.get('BBOX') || '').split(',').map(Number);
    const w = parseInt(q.get('WIDTH') || '0', 10);
    const h = parseInt(q.get('HEIGHT') || '0', 10);
    if (bbox.length !== 4 || bbox.some((n) => !isFinite(n)) || !w || !h) return null;
    const [emin, nmin, emax, nmax] = bbox;
    if (!(emax > emin) || !(nmax > nmin)) return null;
    return { emin, nmin, emax, nmax, w, h };
  }
  function noteGetMap(url, startTime) {
    const g = parseGetMapUrl(url);
    if (!g) return;
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return;
    // Ignore small overview/locator maps; the main map image spans the
    // viewport (ratio ≥ 1).
    if (g.w < viewport.clientWidth * 0.5) return;
    // Order by REQUEST start, not load completion — during a rapid zoom the
    // freshest view is whichever tile was requested last, even if an older
    // one finishes downloading after it.
    const at = (typeof startTime === 'number' && startTime > 0) ? startTime : performance.now();
    if (latestGetMap && at <= latestGetMap.at) return;
    latestGetMap = Object.assign(g, { at });
    scheduleGetMapApply();
  }
  function getMapTransform() {
    if (!latestGetMap) return null;
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return null;
    const r = viewport.getBoundingClientRect();
    const g = latestGetMap;
    return {
      px: r.left + r.width / 2,
      py: r.top + r.height / 2,
      gx: (g.emin + g.emax) / 2,
      gy: (g.nmin + g.nmax) / 2,
      mppX: (g.emax - g.emin) / g.w,
      mppY: (g.nmax - g.nmin) / g.h,
    };
  }
  // Apply the freshest GetMap-derived transform, repositioning labels in
  // place. Skipped while the user drags (the overlay is pointer-translated)
  // or a synthetic reanchor is mid-flight, so nothing fights.
  function scheduleGetMapApply() {
    if (getMapApplyRaf) return;
    getMapApplyRaf = requestAnimationFrame(() => {
      getMapApplyRaf = 0;
      // The compositor hook derives the same transform from the same
      // tiles, but per rendered frame — strictly better. Stand down.
      if (frameEverSeen) return;
      if (dragging || activePointers > 0 || reanchorBusy) return;
      if (!latestGetMap || latestGetMap.at <= lastAppliedGetMapAt) return;
      const t = getMapTransform();
      if (!t) return;
      lastAppliedGetMapAt = latestGetMap.at;
      currentTransform = t;
      restoreLabelOpacity();
      // Log on activation and on significant zoom changes (once per level),
      // so it's visible the transform is tracking the map's own tiles.
      if (!getMapLoggedMpp || Math.abs(t.mppX - getMapLoggedMpp) > getMapLoggedMpp * 0.2) {
        getMapLoggedMpp = t.mppX;
        log(`getmap: transform from map tiles, mpp=${t.mppX.toFixed(3)}`);
      }
      if (t.mppX > MAX_MPP_FOR_LABELS) { clearLabels(); return; }
      paintAll();
    });
  }
  function startGetMapObserver() {
    if (getMapObs) return;
    try {
      getMapObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (/GetMap/i.test(e.name)) noteGetMap(e.name, e.startTime);
        }
      });
      // `buffered` only works with the singular `type` form — with
      // `entryTypes` it is silently ignored and tiles loaded before the
      // observer started (i.e. during app boot) would be missed.
      getMapObs.observe({ type: 'resource', buffered: true });
    } catch (_) {}
  }

  // Auto-scan after pan/zoom settles. Debounced so rapid moves coalesce
  // into one scan. Skipped if a scan is already running.
  let autoScanTimer = null;
  function scheduleAutoScan(delay) {
    // The user hasn't opted in (or has hidden owners with no highlights
    // active) — never scan by itself.
    if (!ownersShown && highlightedOwners.size === 0) return;
    log(`scheduleAutoScan(${delay}) — scanning=${scanning}`);
    if (autoScanTimer) clearTimeout(autoScanTimer);
    autoScanTimer = setTimeout(() => {
      autoScanTimer = null;
      if (scanning) {
        // A scan is still draining. Dropping the request here left the
        // freshly revealed area unscanned until the NEXT gesture — the
        // "labels hang after a pan/zoom until I move again" bug. Re-arm
        // instead; the retry chain ends as soon as a slot is free.
        log('auto-scan deferred: scan in progress, retrying in 1s');
        scheduleAutoScan(1000);
        return;
      }
      void runScan('auto');
    }, delay);
  }

  // Completed-scan counter, mirrored onto the button as data attributes
  // (data-scanning / data-scans) so the offline harness — which runs in
  // the page world and can't see this scope — has a race-free completion
  // signal now that the resting button text no longer changes per scan.
  let _scansDone = 0;
  function noteScanStart(btn) {
    if (!btn) return;
    btn.dataset.scanning = '1';
    btn.classList.add('katica-btn--active');
  }
  function noteScanEnd(btn) {
    if (!btn) return;
    delete btn.dataset.scanning;
    btn.dataset.scans = String(++_scansDone);
    btn.classList.remove('katica-btn--active');
    // Informative terminal texts (errors, zoom gate, anchor failure)
    // stay visible; anything else reverts to the resting toggle text.
    if (!/^(Greška|Približite|Sidrenje nije)/.test(btn.textContent)) applyOwnersShown();
  }

  async function runScan(reason) {
    if (scanning) return;
    scanning = true;
    scanAbort = false;
    log(`runScan(${reason}) starting; cache size = ${cache.size}, transform = ${currentTransform ? 'yes' : 'no'}`);
    const btn = document.getElementById('katica-btn');
    noteScanStart(btn);
    try {
      if (currentTransform) renderCachedLabels(currentTransform);
      await scanVisible();
    } catch (e) {
      log('scan failed', reason, e);
    } finally {
      scanning = false;
      noteScanEnd(btn);
    }
  }

  // Fire one synthetic click into the viewport and return a fresh
  // pixel↔geo transform built from the GFI BBOX. Tries five candidate
  // points (centre + quadrant centres) in case the centre lands on a
  // road or water and misses.
  async function reanchor() {
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return null;
    log('reanchor: firing synthetic click(s) to re-derive the transform');
    const r = viewport.getBoundingClientRect();
    const w = r.width, h = r.height;
    const candidates = [
      [r.left + w / 2,       r.top + h / 2],
      [r.left + w / 2,       r.top + h / 3],
      [r.left + w / 2,       r.top + 2 * h / 3],
      [r.left + w / 3,       r.top + h / 2],
      [r.left + 2 * w / 3,   r.top + h / 2],
    ];
    for (const [cx, cy] of candidates) {
      let reply;
      try {
        reply = await call('simulateClick', { x: Math.round(cx), y: Math.round(cy), timeoutMs: 3000 }, 4000);
      } catch (_) { continue; }
      const d = reply && reply.data;
      if (!d || d.miss || !d.gfi) continue;
      // Opportunistically cache the anchor parcel too. Only trust its
      // owners if the click actually resolved them (d.ok); a partial/
      // timed-out click yields no owners, so cache null (→ "…") and let
      // the scan's owner-fetch fill it in, rather than baking in a wrong
      // "—" that the scan would then skip as already-cached.
      if (d.cesticaId && !cache.has(d.cesticaId)) {
        cacheSet(d.cesticaId, {
          owners: d.ok ? (d.owners || []) : null,
          ownersSource: d.ok ? d.ownersSource : undefined,
          ownerShares: d.ok ? (d.ownerShares || null) : null,
          broj: d.broj,
          povrsina: d.povrsina,
          polygonGeo: d.polygonGeo,
          fetchedAt: d.ok ? Date.now() : undefined,
        });
        if (d.ok) {
          const inf = cache.get(d.cesticaId);
          if (inf) bumpScannedArea(inf.areaM2);
        }
      }
      return buildTransform(Math.round(cx), Math.round(cy), d.gfi);
    }
    return null;
  }

  function ensurePanFollow() {
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport || viewport.__katicaBound) return;
    viewport.__katicaBound = true;
    viewport.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    viewport.addEventListener('wheel', onWheel, { capture: true, passive: true });
    // Hover tooltip for pointer-transparent labels.
    viewport.addEventListener('pointermove', onHoverMove, { passive: true });
    viewport.addEventListener('pointerleave', hideTip);
    // Viewport size changes (sidebar open/close, window resize) shift
    // the geo/screen relationship in ways we can't compute from the
    // delta alone. Just throw away the labels and re-anchor.
    let lastW = viewport.clientWidth, lastH = viewport.clientHeight;
    const ro = new ResizeObserver(() => {
      if (window.__katicaDisable) return;
      const w = viewport.clientWidth, h = viewport.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w; lastH = h;
      if (frameEverSeen) {
        // OL re-renders after a resize; the next compositor frame carries
        // the corrected mapping. Reconcile now, but delay the rescan well
        // past the resize: the most common resize is the app's own side
        // panel opening, and an immediate probe burst competed with the
        // panel's own data requests for the connection pool.
        scheduleRenderCached();
        scheduleAutoScan(3500);
        return;
      }
      // Viewport rect changed → geo↔pixel mapping is stale. Invalidate
      // so nothing tries to use it before the resize-reanchor lands a
      // fresh transform.
      currentTransform = null;
      clearLabels();
      scheduleReanchor(150);
    });
    ro.observe(viewport);
    // Page scroll moves the viewport on screen but the world inside
    // doesn't move relative to the viewport, so labels (which live
    // inside the viewport) stay correctly placed. No action needed
    // unless we discover otherwise.
    log('pan/zoom follow armed (pointer tracker + resize observer)');
  }

  // owners = null  → not fetched yet ("loading")
  // owners = []    → fetched, empty (state-owned / unregistered → "—")
  // owners = […]   → one or more names
  function ownerText(owners) {
    if (owners == null) return '…';
    if (owners.length === 0) return '—';
    if (owners.length === 1) return owners[0];
    return `${owners[0]} +${owners.length - 1}`;
  }
  function ownerMuted(owners) {
    return owners == null || owners.length === 0;
  }

  // -- 5. Grid scan -------------------------------------------------------
  // Cache layout
  //   cache: Map<cesticaId, info>
  //     info = { owners, ownersSource, broj, polygonGeo, labelPtGeo,
  //              bboxGeo: [emin, nmin, emax, nmax], fetchedAt }
  //   tileIdx: Map<tileKey, Set<cesticaId>> — spatial index for O(1)
  //     viewport queries instead of scanning the whole cache.
  // Session-only BY DESIGN: rebuilt by scans each session, never persisted.
  const cache = new Map();
  const tileIdx = new Map();
  let scanning = false;
  // Set when the user clicks the primary button during a scan to request
  // a cancel. scanVisible checks it at each stage so a second click stops
  // the scan instead of the old behaviour (flip scanning=false, which let
  // a concurrent scan start while the first was still running).
  let scanAbort = false;
  // scanId of the wfsLoad currently running in page.js, so a cancel can
  // actually stop its probe workers (not just ignore their results).
  let currentScanId = null;
  function abortPageScan() {
    if (currentScanId == null) return;
    window.postMessage({ source: 'katica-cs', type: 'wfsAbort', scanId: currentScanId }, '*');
  }

  function tileKey(tx, ty) { return tx + '|' + ty; }
  function bboxOfRing(ring) {
    let emin = Infinity, nmin = Infinity, emax = -Infinity, nmax = -Infinity;
    for (const [e, n] of ring) {
      if (e < emin) emin = e;
      if (n < nmin) nmin = n;
      if (e > emax) emax = e;
      if (n > nmax) nmax = n;
    }
    return [emin, nmin, emax, nmax];
  }
  function indexParcel(cesticaId, info) {
    const bb = info.bboxGeo;
    if (!bb) return;
    const tx0 = Math.floor(bb[0] / TILE_SIZE_M);
    const ty0 = Math.floor(bb[1] / TILE_SIZE_M);
    const tx1 = Math.floor(bb[2] / TILE_SIZE_M);
    const ty1 = Math.floor(bb[3] / TILE_SIZE_M);
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) {
        const k = tileKey(tx, ty);
        let set = tileIdx.get(k);
        if (!set) { set = new Set(); tileIdx.set(k, set); }
        set.add(cesticaId);
      }
    }
  }
  // Iterate parcels whose bbox plausibly intersects the given geo bbox.
  // `seen` dedupes across overlapping tiles. Caller still does an exact
  // bbox-vs-bbox overlap test (cheap) and an inside-viewport check.
  function* parcelsInGeoBbox(geoBbox) {
    const [emin, nmin, emax, nmax] = geoBbox;
    const tx0 = Math.floor(emin / TILE_SIZE_M);
    const ty0 = Math.floor(nmin / TILE_SIZE_M);
    const tx1 = Math.floor(emax / TILE_SIZE_M);
    const ty1 = Math.floor(nmax / TILE_SIZE_M);
    const seen = new Set();
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) {
        const set = tileIdx.get(tileKey(tx, ty));
        if (!set) continue;
        for (const id of set) {
          if (seen.has(id)) continue;
          seen.add(id);
          const info = cache.get(id);
          if (!info) continue;
          const bb = info.bboxGeo;
          if (!bb) continue;
          if (bb[2] < emin || bb[0] > emax || bb[3] < nmin || bb[1] > nmax) continue;
          yield [id, info];
        }
      }
    }
  }
  // Is geo point (e, n) inside any cached parcel polygon? Single-tile
  // lookup + point-in-polygon against the few bbox hits. Used to
  // pre-filter scan probes — testing each probe against EVERY viewport
  // polygon (the old skip-poly handoff to page.js) was O(probes×parcels)
  // and froze the tab on dense city views.
  function cachedParcelCovers(e, n) {
    const set = tileIdx.get(tileKey(Math.floor(e / TILE_SIZE_M), Math.floor(n / TILE_SIZE_M)));
    if (!set) return false;
    for (const id of set) {
      const info = cache.get(id);
      if (!info || !info.bboxGeo || !info.polygonGeo) continue;
      const bb = info.bboxGeo;
      if (e < bb[0] || e > bb[2] || n < bb[1] || n > bb[3]) continue;
      if (pointInPolygon(e, n, info.polygonGeo)) return true;
    }
    return false;
  }

  // Shoelace ring area in m². Local frame (see poleOfInaccessibility) to
  // dodge catastrophic cancellation on ~1e6-scale EPSG:3765 coordinates.
  function ringAreaM2(ring) {
    if (!ring || ring.length < 3) return 0;
    const [x0, y0] = ring[0];
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const [ax, ay] = ring[i];
      const [bx, by] = ring[(i + 1) % ring.length];
      a += (ax - x0) * (by - y0) - (bx - x0) * (ay - y0);
    }
    return Math.abs(a / 2);
  }

  // Hydrate derived fields (bboxGeo, labelPtGeo) for a freshly-discovered
  // or freshly-loaded parcel. Idempotent.
  function hydrateInfo(info) {
    if (!info.polygonGeo) return info;
    if (!info.bboxGeo) info.bboxGeo = bboxOfRing(info.polygonGeo);
    if (!info.labelPtGeo) info.labelPtGeo = poleOfInaccessibility(info.polygonGeo);
    if (!info.areaGeo) {
      // bbox area (m²) — cheap declutter priority; big parcels win buckets.
      const bb = info.bboxGeo;
      info.areaGeo = (bb[2] - bb[0]) * (bb[3] - bb[1]);
    }
    if (!info.areaM2) {
      // True area for the owners-panel ranking: the WMS attribute when
      // the probe carried one, else the polygon's own (shoelace) area.
      const pv = Number(info.povrsina);
      info.areaM2 = pv > 0 ? pv : ringAreaM2(info.polygonGeo);
    }
    return info;
  }
  function cacheSet(cesticaId, info) {
    hydrateInfo(info);
    cache.set(cesticaId, info);
    indexParcel(cesticaId, info);
  }

  // Direct-API scan:
  //   1. Ensure we have a transform (one synthetic click if not).
  //   2. Adaptive pixel grid → geo points → WMS GetFeatureInfo probes.
  //      page.js streams each discovered parcel back as it's found.
  //   3. Per-parcel: place a placeholder label immediately and enqueue
  //      an owner fetch on the owner-fetch semaphore.
  //   4. Wait for discovery + all enqueued owner fetches to drain.

  function viewportGeoBbox(transform, rect) {
    const left   = transform.gx + (rect.left   - transform.px) * transform.mppX;
    const right  = transform.gx + (rect.right  - transform.px) * transform.mppX;
    const top    = transform.gy - (rect.top    - transform.py) * transform.mppY;
    const bottom = transform.gy - (rect.bottom - transform.py) * transform.mppY;
    return [
      Math.min(left, right),
      Math.min(top, bottom),
      Math.max(left, right),
      Math.max(top, bottom),
    ];
  }

  // Owner-fetch semaphore. fetchOwnersForCache(cesticaId) enqueues a
  // fetch; at most OWNER_FETCH_CONCURRENCY run at once. The semaphore
  // also dedupes — re-calling with a cesticaId that's already in flight
  // or queued is a no-op.
  //
  // Error policy: a failed fetch leaves owners=null (not []) so the
  // label keeps showing "…" rather than "—". The latter is reserved for
  // legitimately empty parcels (state-owned, no upisane osobe). Each
  // parcel gets up to OWNER_FETCH_MAX_ATTEMPTS tries per session before
  // giving up — beyond that, owners=null still renders as "…" but no
  // automatic retry will fire.
  const OWNER_FETCH_MAX_ATTEMPTS = 5;
  let _activeOwnerFetches = 0;
  // Two-tier queue: parcels whose label is on screen fetch first, the
  // rest (decluttered-out / discovery backlog) trickle in behind. An
  // entry can sit in both arrays after a priority bump; `taken` makes the
  // stale copy a no-op.
  const _ownerFetchHi = [];
  const _ownerFetchLo = [];
  const _queuedOwnerFetches = new Map(); // cesticaId → entry (not yet dispatched)
  const _pendingOwnerFetches = new Set(); // queued or in-flight

  function _takeOwnerFetchEntry() {
    while (_ownerFetchHi.length) {
      const e = _ownerFetchHi.shift();
      if (!e.taken) return e;
    }
    while (_ownerFetchLo.length) {
      const e = _ownerFetchLo.shift();
      if (!e.taken) return e;
    }
    return null;
  }
  // Yield the app-origin connection pool while the user's own click chain
  // (parcel-info + lr-unit feeding the side panel) is in flight — the
  // WMS-side twin of this lives in page.js (CLICK_YIELD_MS). In-flight
  // fetches finish on their own timeouts; only NEW dispatches are held.
  const OWNER_PUMP_YIELD_MS = 5000;
  let _ownerPumpPausedUntil = 0;
  let _ownerPumpResumeTimer = null;
  function pauseOwnerPumpForClick() {
    _ownerPumpPausedUntil = performance.now() + OWNER_PUMP_YIELD_MS;
  }
  function pumpOwnerFetches() {
    const pauseLeft = _ownerPumpPausedUntil - performance.now();
    if (pauseLeft > 0) {
      if (!_ownerPumpResumeTimer) {
        _ownerPumpResumeTimer = setTimeout(() => {
          _ownerPumpResumeTimer = null;
          pumpOwnerFetches();
        }, pauseLeft + 50);
      }
      return;
    }
    while (_activeOwnerFetches < OWNER_FETCH_CONCURRENCY) {
      const entry = _takeOwnerFetchEntry();
      if (!entry) return;
      entry.taken = true;
      _queuedOwnerFetches.delete(entry.cesticaId);
      _activeOwnerFetches++;
      entry.job().finally(() => {
        _activeOwnerFetches--;
        pumpOwnerFetches();
      });
    }
  }
  function fetchOwnersForCache(cesticaId, priority = false) {
    if (_pendingOwnerFetches.has(cesticaId)) {
      // Already queued or in flight. If it's still waiting in the low
      // queue and its label is now displayed, bump it to the front.
      const entry = _queuedOwnerFetches.get(cesticaId);
      if (priority && entry && !entry.taken && !entry.hi) {
        entry.hi = true;
        _ownerFetchHi.push(entry);
      }
      return Promise.resolve();
    }
    const info = cache.get(cesticaId);
    if (!info) return Promise.resolve();
    if ((info.fetchAttempts || 0) >= OWNER_FETCH_MAX_ATTEMPTS) return Promise.resolve();
    info.fetchAttempts = (info.fetchAttempts || 0) + 1;
    _pendingOwnerFetches.add(cesticaId);
    return new Promise((resolve) => {
      const entry = { cesticaId, hi: !!priority, taken: false };
      entry.job = async () => {
        try {
          const reply = await call('fetchOwners', { parcelId: cesticaId }, 12000);
          const d = reply && reply.data;
          const cur = cache.get(cesticaId);
          if (!cur) return;
          if (d && d.ok) {
            const firstFetch = cur.owners == null;
            cur.owners = d.owners || [];
            cur.ownersSource = d.ownersSource;
            cur.ownerShares = d.ownerShares || null;
            cur.fetchedAt = Date.now();
            if (firstFetch) bumpScannedArea(cur.areaM2);
            updateLabelForCesticaId(cesticaId, cur);
            // updateLabelForCesticaId only repaints when the parcel has a
            // label. If these owners match the search or a ticked owner,
            // repaint outlines and reconcile regardless — otherwise
            // highlights for decluttered-out / freshly panned-in parcels
            // only appeared on the next map motion.
            if ((searchQuery && ownerMatchesInfo(cur, searchQuery)) || ownerHighlightFor(cur)) {
              scheduleOutlineRender();
              scheduleRenderCached();
            }
          } else {
            // Server returned not-ok — treat as transient. Leave
            // owners=null so a later viewport pass can retry.
            cur.ownersSource = 'error';
            cur.fetchedAt = Date.now();
            updateLabelForCesticaId(cesticaId, cur);
          }
        } catch (e) {
          log('fetchOwners failed', cesticaId, e);
          const cur = cache.get(cesticaId);
          if (cur) {
            cur.ownersSource = 'error';
            cur.fetchedAt = Date.now();
            updateLabelForCesticaId(cesticaId, cur);
          }
        } finally {
          _pendingOwnerFetches.delete(cesticaId);
          resolve();
        }
      };
      _queuedOwnerFetches.set(cesticaId, entry);
      (entry.hi ? _ownerFetchHi : _ownerFetchLo).push(entry);
      pumpOwnerFetches();
    });
  }

  let _nextScanId = 1;
  // opts.thorough = skip the skip-polygon optimisation. The fast path
  // (auto-scan triggered by pan/zoom) builds a list of polygons we've
  // already cached and tells page.js to ignore grid probes that fall
  // inside any of them. That saves HTTP requests but can lose thin
  // parcels neighbouring wide ones (the wide polygon's edges may
  // imprecisely overlap the thin one). User-initiated Show-owners
  // clicks pass thorough=true so the full grid fires, picking up any
  // parcels missed by previous scans.
  async function scanVisible(opts = {}) {
    const { thorough = false } = opts;
    const viewport = document.querySelector('.ol-viewport');
    if (!viewport) return;
    const r = viewport.getBoundingClientRect();
    const btn = document.getElementById('katica-btn');

    // 1. Bootstrap the transform if we don't have one. Prefer the passive
    // sources — a compositor frame (sets currentTransform directly) or a
    // captured GetMap tile — and give them a short grace period before
    // resorting to a synthetic click (which pops the OSS side panel).
    if (!currentTransform) {
      let gm = getMapTransform();
      if (!gm) {
        btn.textContent = 'Sidrenje…';
        for (let i = 0; i < 15 && !currentTransform; i++) {
          await sleep(100);
          gm = getMapTransform();
          if (gm) break;
        }
      }
      if (!currentTransform) {
        if (gm) {
          currentTransform = gm;
          lastAppliedGetMapAt = latestGetMap.at;
        } else {
          btn.textContent = 'Sidrenje…';
          const t = await reanchor();
          if (!t) { btn.textContent = 'Sidrenje nije uspjelo — pomaknite kartu na česticu'; return; }
          currentTransform = t;
        }
      }
    }

    // Zoom gate. Past this resolution there are too many tiny parcels to
    // usefully label, and any discovery scan would burn server time on
    // content the user can't read.
    if (currentTransform.mppX > MAX_MPP_FOR_LABELS) {
      btn.textContent = 'Približite za prikaz vlasnika';
      return;
    }

    // 2. Adaptive grid: aim for TARGET_GRID_PROBES probes regardless of
    // viewport size. On a 1080p screen at the zoom-gate limit this is
    // ~40 px spacing; on a 4K screen, ~60 px. Floor at 30 px so we don't
    // step over small urban parcels at deep zoom.
    btn.textContent = 'Učitavanje čestica…';
    const bbox = viewportGeoBbox(currentTransform, r);
    const spacingPx = Math.max(30, Math.sqrt((r.width * r.height) / TARGET_GRID_PROBES));
    const gridGeoPoints = [];
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    let iy = 0;
    for (let py = r.top + spacingPx / 2; py < r.bottom; py += spacingPx, iy++) {
      let ix = 0;
      for (let px = r.left + spacingPx / 2; px < r.right; px += spacingPx, ix++) {
        const [e, n] = pxToGeo(currentTransform, px, py);
        const dx = px - cx, dy = py - cy;
        // Probe order = (coarse-to-fine pass, then distance from centre).
        // Early hits register their polygons with the in-scan skip filter
        // before their neighbours fire, which prunes most same-parcel
        // probes; centre-out means labels appear where the user looks
        // first. Row-major order wasted both properties.
        const pass =
          ix % 4 === 0 && iy % 4 === 0 ? 0 :
          ix % 2 === 0 && iy % 2 === 0 ? 1 :
          (ix + iy) % 2 === 0 ? 2 : 3;
        gridGeoPoints.push({ e, n, sortKey: pass * 1e10 + dx * dx + dy * dy });
      }
    }
    gridGeoPoints.sort((a, b) => a.sortKey - b.sortKey);
    // Pre-filter probes covered by cached parcels HERE, via the spatial
    // tile index (O(1) per probe). Thorough mode probes everything so
    // parcels missed by earlier scans get rediscovered. page.js keeps its
    // own cell index for polygons discovered mid-scan.
    const probes = thorough
      ? gridGeoPoints
      : gridGeoPoints.filter((p) => !cachedParcelCovers(p.e, p.n));
    log(`scan${thorough ? ' (thorough)' : ''}: ${probes.length}/${gridGeoPoints.length} probes @ ${spacingPx.toFixed(1)}px after cache pre-filter`);

    // 3. Subscribe to streamed parcel discoveries. Each one is added to
    // the cache, a placeholder label placed, and an owner fetch queued.
    const scanId = _nextScanId++;
    currentScanId = scanId;
    let streamedCount = 0;
    const ownerPromises = [];
    const onProgress = (e) => {
      if (e.source !== window) return;
      const m = e.data;
      if (!m || m.source !== 'katica-page') return;
      if (m.type !== 'wfsLoad:parcel' || m.scanId !== scanId) return;
      if (scanAbort) return; // cancelled — stop placing new labels
      const p = m.parcel;
      if (!p || !p.cesticaId || cache.has(p.cesticaId)) return;
      cacheSet(p.cesticaId, {
        owners: null,
        broj: p.broj,
        povrsina: p.povrsina,
        polygonGeo: p.polygonGeo,
      });
      // Labels appear via the throttled declutter-aware reconcile rather
      // than one unbounded placeLabel per streamed parcel.
      scheduleRenderCached();
      ownerPromises.push(fetchOwnersForCache(p.cesticaId));
      streamedCount++;
      btn.textContent = `Pronađeno ${streamedCount}…`;
    };
    window.addEventListener('message', onProgress);

    // Scan budget scales with the probe count: at 5-way concurrency a slow
    // server can legitimately need more than the old fixed 180 s (that
    // constant dated from 24-way concurrency).
    const scanBudgetMs = Math.min(300000, 30000 + (probes.length / WFS_CONCURRENCY) * 3000);
    let wfsReply;
    try {
      wfsReply = await call('wfsLoad', {
        bbox,
        viewportPxW: r.width,
        viewportPxH: r.height,
        gridGeoPoints: probes,
        mppX: currentTransform.mppX,
        mppY: currentTransform.mppY,
        concurrency: WFS_CONCURRENCY,
        scanId,
        thorough,
      }, scanBudgetMs);
    } catch (e) {
      window.removeEventListener('message', onProgress);
      // Tell page.js to stop its probe workers. Without this they kept
      // firing after a budget timeout, and the next scan stacked 5 more
      // on top — enough hung/queued requests to pin all 6 of Chrome's
      // per-host connections and starve the map's own tile loads (the
      // "map stops loading until refresh" freeze).
      abortPageScan();
      btn.textContent = `Greška: ${e.message}`;
      return;
    }
    window.removeEventListener('message', onProgress);
    if (scanAbort) return; // noteScanEnd restores the resting toggle text

    const wfs = wfsReply && wfsReply.data;
    if (!wfs || !wfs.ok) {
      btn.textContent = `Greška: ${(wfs && wfs.error) || 'nema podataka'}`;
      return;
    }
    log(`scan: ${streamedCount} new parcels, ${cache.size} total in cache`);

    // 4. Wait for the owner fetches kicked off during streaming to drain.
    // (Fetches already enqueued keep filling labels in the background even
    // if we stop waiting here.)
    if (ownerPromises.length === 0) return;
    let done = 0;
    const total = ownerPromises.length;
    btn.textContent = `Vlasnici 0/${total}`;
    for (const p of ownerPromises) {
      p.then(() => {
        done++;
        btn.textContent = `Vlasnici ${done}/${total}`;
      });
    }
    await Promise.all(ownerPromises);
  }

  async function onButtonClick() {
    const btn = document.getElementById('katica-btn');
    if (scanning) {
      // Second click during a scan = cancel request. Keep scanning=true
      // so no concurrent scan can start; scanVisible sees scanAbort and
      // unwinds, resetting the button. abortPageScan stops the probe
      // workers in page.js so requests actually cease.
      scanAbort = true;
      abortPageScan();
      if (btn) { btn.textContent = 'Zaustavljanje…'; btn.title = ''; }
      return;
    }
    if (ownersShown) {
      // Toggle OFF: hide the labels. Ticked-owner highlights stay on the
      // outline layer, and no data is lost — toggling back on re-shows
      // instantly and refreshes with a scan.
      ownersShown = false;
      applyOwnersShown();
      return;
    }
    // Toggle ON: show labels and run a thorough scan. Reset fetchAttempts
    // on any in-viewport parcel whose owners are still null so the retry
    // path picks them up, and probe the full grid (no skip-polys) so any
    // parcels missed by past scans get rediscovered.
    ownersShown = true;
    applyOwnersShown();
    scanAbort = false;
    if (currentTransform) {
      const viewport = document.querySelector('.ol-viewport');
      if (viewport) {
        const r = viewport.getBoundingClientRect();
        const bb = viewportGeoBbox(currentTransform, r);
        for (const [, info] of parcelsInGeoBbox(bb)) {
          if (info.owners == null) info.fetchAttempts = 0;
        }
      }
    }
    scanning = true;
    noteScanStart(btn);
    btn.title = 'Pretraživanje u tijeku… kliknite za prekid';
    try {
      if (currentTransform) renderCachedLabels(currentTransform);
      await scanVisible({ thorough: true });
    } catch (e) {
      log('scan failed', e);
      btn.textContent = `Greška: ${e.message}`;
    } finally {
      scanning = false;
      btn.title = SCAN_BTN_TITLE;
      noteScanEnd(btn);
    }
  }

  // -- 6. Wait for the OL viewport before showing the UI ----------------
  const ready = setInterval(() => {
    if (document.querySelector('.ol-viewport .ol-layer')) {
      clearInterval(ready);
      ensureUI();
      ensurePanFollow();
      startGetMapObserver();
      // Read-only introspection hook for debugging / harnesses.
      window.__katicaDebug = () => ({
        transform: currentTransform && { ...currentTransform },
        anchor: anchorTransform && { ...anchorTransform },
        getmap: latestGetMap && { ...latestGetMap },
        frames: { everSeen: frameEverSeen, msSinceLast: frameEverSeen ? Math.round(performance.now() - lastFrameAt) : null },
        labels: labels.length,
      });
      log('UI mounted');
    }
  }, 500);
})();
