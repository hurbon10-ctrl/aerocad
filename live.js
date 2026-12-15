/* ══════════════════════════════════════════════════════════════════════════
   AERO CAD — LIVE 항적 레이어
   --------------------------------------------------------------------------
   · 지도는 에어로캐드의 것을 그대로 쓴다(인스턴스 하나). 항적은 그 위 캔버스 레이어.
   · 작도와 동시 사용: 휠·드래그는 같은 지도가 공유하고, 클릭만 나눈다.
     (선택 도구일 때 기체를 클릭하면 기체 선택, 그 외에는 작도로 그대로 전달)
   · UI 는 기존 실시간_항공기_추적기 그대로(검색·고도필터·목록·상세·범례·상태표시).
   · 데이터 3단계: 로컬 서버(실시간) → data/traffic.json(10분 스냅샷) → 내장 샘플.
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var PLANE_PATH = 'M12 2.4 L13.5 2.4 L14.1 9.3 L21.3 13.5 L21.3 15.7 L14 13.7 L13.9 18.4 L16.5 20.3 L16.5 21.7 L12 20.4 L7.5 21.7 L7.5 20.3 L10.1 18.4 L10 13.7 L2.7 15.7 L2.7 13.5 L9.9 9.3 Z';

  var COLORS = {
    ground: '#94a3b8', unknown: '#64748b', low: '#fb7185',
    mid: '#fbbf24', high: '#a3e635', vhigh: '#38bdf8'
  };

  // 서버리스 프록시 주소(예: 'https://xxxx.vip.gensparksite.com'). 비어 있으면 로컬 서버/스냅샷만 사용.
  var PROXY = String(window.AEROCAD_PROXY || '').replace(/\/+$/, '');

  var CFG = {
    localZoomMin: 7,        // 이 배율 이상이면 지역(250 nm) 조회
    minRadius: 40, maxRadius: 250,
    wideRefreshMs: 120000,
    snapshotRefreshMs: 300000,
    lostAfter: 60,          // 초
    snapActiveSec: 86400,   // 스냅샷이 오래돼도 지도가 비지 않게(관측 시각은 화면에 표시)
    trailMaxPts: 40,
    trailKeepMs: 6 * 60 * 1000,
    listMax: 120
  };

  var S = {
    on: false, booted: false,
    ac: new Map(), trails: new Map(),
    sel: null, hover: null, follow: false,
    filter: { q: '', min: 0, max: 45000, hideGnd: true, hideNoAlt: false, trails: true },
    sort: 'dist',
    mode: 'init',            // init | live | sample | error
    src: 'none',             // server | snapshot | sample
    view: 'local',
    paused: false, busy: false,
    lastUpdate: 0, lastPollAt: 0, nextAt: 0, pollSec: 5,
    canvas: null, ctx: null, dpr: 1, hit: [], placed: [],
    timer: null, raf: 0, lastFrame: 0,
    sample: null, snapTs: 0
  };

  var map = null;

  /* ────────────────────────────── 유틸 ────────────────────────────── */
  var rad = Math.PI / 180;
  function distNm(lat1, lon1, lat2, lon2) {
    var f1 = lat1 * rad, f2 = lat2 * rad, df = f2 - f1, dl = (lon2 - lon1) * rad;
    var h = Math.sin(df / 2) * Math.sin(df / 2) + Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function fmtInt(n) { return n == null ? '—' : Math.round(n).toLocaleString(); }
  function fmtAlt(a) { return a == null ? '—' : fmtInt(a) + ' ft'; }
  function fmtGs(g) { return g == null ? '—' : Math.round(g) + ' kt'; }
  function fmtTrk(t) { return t == null ? '—' : Math.round(t) + '°'; }
  function fmtVr(v) {
    if (v == null) return '—';
    if (Math.abs(v) < 100) return '수평';
    return (v > 0 ? '상승 ' : '하강 ') + fmtInt(Math.abs(v)) + ' ft/m';
  }
  function pad5(n) { return n == null ? '—' : n.toFixed(5); }
  function colorFor(a) {
    if (a == null) return COLORS.unknown;
    if (a.gnd) return COLORS.ground;
    var alt = a.alt;
    if (alt == null) return COLORS.unknown;
    if (alt < 10000) return COLORS.low;
    if (alt < 20000) return COLORS.mid;
    if (alt < 30000) return COLORS.high;
    return COLORS.vhigh;
  }
  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = +v; return isFinite(n) ? n : null;
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function fetchJSON(url, ms) {
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 12000);
    return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) { clearTimeout(t); return j; },
        function (e) { clearTimeout(t); throw e; });
  }

  /* ────────────────────────────── 데이터 정규화 ────────────────────── */
  function fromAdsbLol(payload, now) {
    var out = [], list = (payload && (payload.ac || payload.aircraft)) || [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i]; if (!a) continue;
      var lat = num(a.lat), lon = num(a.lon);
      if (lat == null || lon == null) continue;
      var hex = String(a.hex || a.modeS || '').toLowerCase();
      if (!hex) continue;
      var gnd = (a.alt_baro === 'ground') || a.ground === true;
      var alt = num(a.alt_baro); if (alt == null) alt = num(a.alt_geom);
      var trk = num(a.track); if (trk == null) trk = num(a.calc_track);
      var seen = num(a.seen) || 0;
      out.push({
        hex: hex, cs: String(a.flight || a.callsign || '').trim(), reg: String(a.r || a.reg || '').trim(),
        type: String(a.t || a.type || '').trim(), desc: '',
        alt: gnd ? 0 : alt, gnd: gnd, gs: num(a.gs), trk: trk, vr: num(a.baro_rate), sq: String(a.squawk || ''),
        lat: lat, lon: lon, ts: now - seen
      });
    }
    return out;
  }
  function fromOpenSky(payload, now) {
    var out = [], list = (payload && payload.states) || [];
    var base = num(payload && payload.time) || now;
    for (var i = 0; i < list.length; i++) {
      var s = list[i]; if (!s || s.length < 11) continue;
      var lat = num(s[6]), lon = num(s[5]);
      if (lat == null || lon == null) continue;
      var hex = String(s[0] || '').toLowerCase(); if (!hex) continue;
      var gnd = s[8] === true, altM = num(s[13]); if (altM == null) altM = num(s[7]);
      var tpos = num(s[3]); if (tpos == null) tpos = num(s[4]); if (tpos == null) tpos = base;
      out.push({
        hex: hex, cs: String(s[1] || '').trim(), reg: String(s[2] || '').trim(), type: '', desc: '',
        alt: gnd ? 0 : (altM == null ? null : altM * 3.28084), gnd: gnd,
        gs: num(s[9]) == null ? null : num(s[9]) * 1.94384, trk: num(s[10]),
        vr: num(s[11]) == null ? null : num(s[11]) * 196.85, sq: String(s[14] || ''),
        lat: lat, lon: lon, ts: tpos
      });
    }
    return out;
  }

  function ingest(rows, src) {
    var now = Date.now() / 1000, n = 0;
    rows.forEach(function (r) {
      var prev = S.ac.get(r.hex);
      if (prev && prev.ts > r.ts + 0.5) return;            // 더 새로운 자료를 오래된 것으로 덮지 않음
      r.src = src;
      r._lat = r.lat; r._lon = r.lon; r._ts = r.ts;
      S.ac.set(r.hex, r);
      addTrail(r);
      n++;
    });
    S.lastUpdate = Date.now();
    S.lastPollAt = Date.now();
    return n;
  }

  function addTrail(r) {
    if (!S.filter.trails) return;
    var arr = S.trails.get(r.hex);
    if (!arr) { arr = []; S.trails.set(r.hex, arr); }
    var last = arr[arr.length - 1];
    if (!last || distNm(last.lat, last.lon, r.lat, r.lon) > 0.15) {
      arr.push({ lat: r.lat, lon: r.lon, t: r.ts });
      if (arr.length > CFG.trailMaxPts) arr.shift();
    }
  }

  function activeTtl() { return S.src === 'snapshot' ? CFG.snapActiveSec : CFG.lostAfter; }
  function isActive(a) { return (Date.now() / 1000 - a._ts) <= activeTtl(); }

  function sweep() {
    var now = Date.now() / 1000, ttl = activeTtl();
    S.ac.forEach(function (a, hex) { if (now - a._ts > ttl) S.ac.delete(hex); });
    var keep = CFG.trailKeepMs / 1000;
    S.trails.forEach(function (arr, hex) {
      if (!S.ac.has(hex)) { S.trails.delete(hex); return; }
      while (arr.length && now - arr[0].t > keep) arr.shift();
      if (!arr.length) S.trails.delete(hex);
    });
  }

  function posNow(a) {
    if (a.gs == null || a.trk == null || !a.gs) return [a._lat, a._lon];
    var dt = Math.min(300, Math.max(0, Date.now() / 1000 - a._ts));
    if (dt < 0.6) return [a._lat, a._lon];
    var km = a.gs * 1.852 * dt / 3600, t = a.trk * rad;
    var dLat = km * Math.cos(t) / 111.32;
    var cosLat = Math.cos(a._lat * rad);
    var dLon = Math.abs(cosLat) < 0.02 ? 0 : km * Math.sin(t) / (111.32 * cosLat);
    var lon = a._lon + dLon;
    if (lon > 180) lon -= 360; if (lon < -180) lon += 360;
    return [a._lat + dLat, lon];
  }

  /* ────────────────────────────── 화면(캔버스) ────────────────────── */
  function initCanvas() {
    if (S.canvas) return;
    var el = $('liveCanvas');
    var host = $('map');
    if (host && el.parentNode !== host) host.appendChild(el);
    S.canvas = el;
    S.ctx = el.getContext('2d');
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);
    map.on('resize', resizeCanvas);
  }

  function resizeCanvas() {
    if (!S.canvas || !map) return;
    var dpr = window.devicePixelRatio || 1;
    var size = map.getSize();
    S.dpr = dpr;
    S.canvas.width = Math.round(size.x * dpr);
    S.canvas.height = Math.round(size.y * dpr);
    S.canvas.style.width = size.x + 'px';
    S.canvas.style.height = size.y + 'px';
    S.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function iconScale() {
    var z = map.getZoom();
    return z <= 4 ? 0.62 : z <= 6 ? 0.8 : z <= 8 ? 0.92 : 1;
  }

  function passesFilter(a) {
    var f = S.filter;
    if (f.hideGnd && a.gnd) return false;
    if (f.hideNoAlt && a.alt == null) return false;
    if (a.alt != null) {
      if (a.alt < f.min || a.alt > f.max) return false;
    } else if (f.max < 45000) return false;
    if (f.q) {
      var hay = ((a.cs || '') + ' ' + (a.reg || '') + ' ' + a.hex + ' ' + (a.type || '')).toUpperCase();
      if (hay.indexOf(f.q) < 0) return false;
    }
    return true;
  }

  function draw() {
    var ctx = S.ctx;
    if (!ctx || !map) return;
    var size = map.getSize();
    ctx.clearRect(0, 0, size.x, size.y);

    var now = Date.now() / 1000, zoom = map.getZoom();
    var bounds = map.getBounds().pad(0.25);
    var iscale = iconScale();
    var tri = 22 * iscale / 24;                 // 24 단위 path 를 22px 상자에
    var cell = zoom <= 3 ? 14 : zoom <= 4 ? 10 : zoom <= 5 ? 7 : zoom <= 6 ? 5 : 0;
    var cells = cell ? new Set() : null;
    S.hit = [];
    S.placed = [];

    if (S.filter.trails) drawTrails(ctx, now, zoom);

    var visible = 0, drawn = 0;

    S.ac.forEach(function (a) {
      if (!passesFilter(a) || !isActive(a)) return;
      var p = posNow(a);
      if (!bounds.contains(L.latLng(p[0], p[1]))) return;

      var pt = map.latLngToContainerPoint(L.latLng(p[0], p[1]));
      if (pt.x < -40 || pt.y < -40 || pt.x > size.x + 40 || pt.y > size.y + 40) return;

      var col = colorFor(a);
      var isSel = S.sel === a.hex;

      if (cells && !isSel) {
        var key = Math.floor(pt.x / cell) + ',' + Math.floor(pt.y / cell);
        if (cells.has(key)) return;
        cells.add(key);
      }

      visible++;
      var age = now - a._ts;
      var alpha = S.src === 'snapshot' ? 0.95 : (age < 30 ? 1 : 0.45);

      ctx.save();
      ctx.translate(pt.x, pt.y);
      ctx.globalAlpha = alpha;

      if (a.trk != null) ctx.rotate(a.trk * rad);
      ctx.scale(tri, tri);
      var path = planePath();
      ctx.fillStyle = col;
      ctx.strokeStyle = 'rgba(2,6,23,.85)';
      ctx.lineWidth = 0.8 / tri;
      ctx.fill(path);
      ctx.stroke(path);
      ctx.restore();

      drawn++;
      S.hit.push({ hex: a.hex, x: pt.x, y: pt.y, r: Math.max(9, 11 * iscale) });

      if (isSel) drawRing(ctx, pt.x, pt.y, iscale, col);
    });

    // 선택/호버 라벨
    [S.sel, S.hover].forEach(function (hex, i) {
      if (!hex) return;
      var a = S.ac.get(hex); if (!a) return;
      var p = posNow(a);
      var pt = map.latLngToContainerPoint(L.latLng(p[0], p[1]));
      drawLabel(ctx, pt.x, pt.y, a, colorFor(a), iscale, i === 0);
    });

    S._visible = visible;
  }

  var _path = null;
  function planePath() {
    if (!_path) _path = new Path2D(PLANE_PATH);
    return _path;
  }

  function drawRing(ctx, x, y, iscale, col) {
    var t = (Date.now() % 1800) / 1800;
    ctx.save();
    ctx.globalAlpha = 0.8 * (1 - t);
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 11 * iscale + 8 + t * 9, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function drawLabel(ctx, x, y, a, col, iscale, strong) {
    var text = (a.cs || a.reg || a.hex.toUpperCase()) +
      (a.alt == null ? '' : (a.gnd ? ' · 지상' : ' · ' + Math.round(a.alt / 100) * 100 + ' ft'));
    ctx.save();
    ctx.font = '600 10.5px "Pretendard","Apple SD Gothic Neo","Malgun Gothic",system-ui,sans-serif';
    var w = ctx.measureText(text).width + 8, h = 15;
    var bx = x - w / 2, by = y + 11 * iscale + 3;
    ctx.globalAlpha = strong ? 1 : 0.92;
    ctx.fillStyle = 'rgba(6,11,22,.82)';
    roundRect(ctx, bx, by, w, h, 4); ctx.fill();
    ctx.fillStyle = '#e2e8f0';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 4, by + h / 2 + 0.5);
    ctx.restore();
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawTrails(ctx, now, zoom) {
    if (zoom < 6) return;                       // 아주 넓게 볼 때는 생략
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    S.trails.forEach(function (arr, hex) {
      if (arr.length < 2) return;
      var a = S.ac.get(hex); if (!a || !passesFilter(a)) return;
      if (hex !== S.sel && hex !== S.hover && zoom < 8) return;
      var col = colorFor(a);
      ctx.beginPath();
      var first = true;
      for (var i = 0; i < arr.length; i++) {
        var pt = map.latLngToContainerPoint(L.latLng(arr[i].lat, arr[i].lon));
        if (first) { ctx.moveTo(pt.x, pt.y); first = false; }
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.strokeStyle = col;
      ctx.globalAlpha = hex === S.sel ? 0.9 : 0.55;
      ctx.lineWidth = hex === S.sel ? 2.4 : 1.6;
      ctx.stroke();
    });
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  function frame(t) {
    requestAnimationFrame(frame);
    if (!S.on || !map) return;
    var fps = map.getZoom() >= CFG.localZoomMin ? 24 : 12;
    if (t - S.lastFrame < 1000 / fps) return;
    S.lastFrame = t;
    draw();
    if (S.follow && S.sel) {
      var a = S.ac.get(S.sel);
      if (a) map.panTo(posNow(a), { animate: true, duration: 0.6, noMoveStart: true });
    }
  }

  /* ────────────────────────────── 클릭/호버 분리 ──────────────────── */
  var downPt = null, downAt = 0;

  function pointOf(e) {
    var rect = $('map').getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function hitTest(pt) {
    var best = null, bd = 1e9;
    for (var i = 0; i < S.hit.length; i++) {
      var h = S.hit[i];
      var d = (h.x - pt.x) * (h.x - pt.x) + (h.y - pt.y) * (h.y - pt.y);
      if (d < h.r * h.r && d < bd) { bd = d; best = h.hex; }
    }
    return best;
  }
  function drawToolActive() {
    // 작도 도구가 선택 도구가 아니면 클릭은 작도가 가져간다
    var tool = (window.__aeroCAD && window.__aeroCAD.tool) || 'select';
    return tool !== 'select';
  }
  function inMap(e) {
    var host = $('map');
    return host && (e.target === host || host.contains(e.target));
  }

  function onDownCapture(e) {
    downPt = { x: e.clientX, y: e.clientY, t: Date.now() };
  }

  function onClickCapture(e) {
    if (!S.on || !map) return;
    if (!inMap(e)) return;
    if (drawToolActive()) return;                          // 작도 중 → 작도가 처리
    if (downPt && (Math.abs(e.clientX - downPt.x) > 6 || Math.abs(e.clientY - downPt.y) > 6)) return; // 드래그 후 클릭
    var t = e.target;
    if (t && t.closest && t.closest('.leaflet-marker-icon,.leaflet-tooltip,.leaflet-popup')) return;
    var hex = hitTest(pointOf(e));
    if (!hex) return;
    e.stopPropagation();
    e.preventDefault();
    select(hex, { fly: false });
  }

  function onMoveCapture(e) {
    if (!S.on || !map) return;
    if (!inMap(e) || drawToolActive()) { S.hover = null; return; }
    var hex = hitTest(pointOf(e));
    if (hex !== S.hover) {
      S.hover = hex;
      map.getContainer().style.cursor = hex ? 'pointer' : '';
    }
  }

  /* ────────────────────────────── 선택/목록/상세 ──────────────────── */
  function select(hex, opts) {
    S.sel = hex || null;
    if (!S.sel) S.follow = false;
    renderDetail(); renderList(); renderEmpty();
    if (opts && opts.fly && S.sel) {
      var a = S.ac.get(S.sel);
      if (a) { var p = posNow(a); map.flyTo([p[0], p[1]], Math.max(map.getZoom(), 8), { duration: 0.7 }); }
    }
  }

  function listFiltered() {
    var c = map.getCenter(), out = [];
    S.ac.forEach(function (a) {
      if (!passesFilter(a) || !isActive(a)) return;
      a._dist = distNm(c.lat, c.lng, a._lat, a._lon);
      out.push(a);
    });
    if (S.sort === 'alt') out.sort(function (x, y) { return (y.alt || 0) - (x.alt || 0); });
    else if (S.sort === 'cs') out.sort(function (x, y) { return (x.cs || x.reg || x.hex).localeCompare(y.cs || y.reg || y.hex); });
    else out.sort(function (x, y) { return x._dist - y._dist; });
    return out;
  }

  var lastListSig = '';
  function renderList(force) {
    var list = listFiltered();
    var sig = S.filter.q + '|' + S.filter.min + '|' + S.filter.max + '|' + S.filter.hideGnd + '|' + S.filter.hideNoAlt + '|' +
      S.sort + '|' + (S.sel || '') + '|' + list.length + '|' + (list[0] ? list[0].hex : '');
    if (!force && sig === lastListSig) return;
    lastListSig = sig;

    var ul = $('acList'), empty = $('listEmpty');
    if (!list.length) {
      ul.innerHTML = '';
      empty.classList.add('show');
      empty.textContent = S.mode === 'error' ? '데이터를 불러오지 못했습니다.' : '표시할 항공기가 없습니다.';
      return;
    }
    empty.classList.remove('show');
    var frag = document.createDocumentFragment();
    for (var i = 0; i < Math.min(list.length, CFG.listMax); i++) {
      var a = list[i];
      var li = document.createElement('li');
      li.className = S.sel === a.hex ? 'sel' : '';
      li.dataset.hex = a.hex;
      var cs = a.cs || a.reg || a.hex.toUpperCase();
      var meta = [a.type || a.desc, a.gnd ? '지상' : (a.alt != null ? fmtInt(a.alt) + ' ft' : '고도 미확인')]
        .filter(Boolean).join(' · ');
      li.innerHTML =
        '<span class="ac-dot" style="background:' + colorFor(a) + '"></span>' +
        '<span class="ac-main"><div class="ac-cs"></div><div class="ac-meta"></div></span>' +
        '<span class="ac-nums"><b>' + Math.round(a._dist) + ' nm</b><br>' + (a.gs != null ? Math.round(a.gs) + ' kt' : '—') + '</span>';
      li.querySelector('.ac-cs').textContent = cs;
      li.querySelector('.ac-meta').textContent = meta;
      li.addEventListener('click', function (h) { return function () { select(h, { fly: true }); }; }(a.hex));
      frag.appendChild(li);
    }
    ul.innerHTML = '';
    ul.appendChild(frag);
  }

  function renderDetail() {
    var box = $('detail');
    if (!S.sel) { box.hidden = true; return; }
    var a = S.ac.get(S.sel);
    if (!a) { box.hidden = true; S.sel = null; return; }
    box.hidden = false;
    var cs = a.cs || a.reg || a.hex.toUpperCase();
    $('dCs').textContent = cs;
    $('dCs').style.color = colorFor(a);
    var sub = [a.reg, a.type, a.desc].filter(Boolean);
    $('dSub').textContent = sub.length ? sub.join(' · ') : '기종 정보 없음';

    var stale = S.src !== 'snapshot' && (Date.now() / 1000 - a._ts) > CFG.lostAfter;
    var rows = [
      ['고도', a.gnd ? '지상' : fmtAlt(a.alt)],
      ['지상속도', fmtGs(a.gs)],
      ['기수(방향)', fmtTrk(a.trk)],
      ['상승·하강', fmtVr(a.vr)],
      ['스쿽', a.sq || '—'],
      ['ICAO hex', a.hex.toUpperCase()],
      ['위도', pad5(a._lat)],
      ['경도', pad5(a._lon)],
      ['마지막 수신', a._ts ? Math.max(0, Math.round(Date.now() / 1000 - a._ts)) + '초 전' : '—'],
      ['항적', (S.trails.get(a.hex) || []).length + '점'],
      ['지도 중심에서', a._dist != null ? Math.round(a._dist) + ' nm' : '—'],
      ['데이터 출처', ({server:'로컬 서버(실시간)',snapshot:'정적 스냅샷',sample:'샘플'})[a.src || S.src] || '—']
    ];
    var grid = $('dGrid');
    grid.innerHTML = '';
    rows.forEach(function (row, i) {
      var d = document.createElement('div');
      d.className = 'd-cell' + (i === 10 ? ' span2' : '');
      d.innerHTML = '<div class="k"></div><div class="v"></div>';
      d.querySelector('.k').textContent = row[0];
      d.querySelector('.v').textContent = row[1];
      grid.appendChild(d);
    });
    if (stale) {
      var d2 = document.createElement('div');
      d2.className = 'd-cell span2';
      d2.innerHTML = '<div class="k">상태</div><div class="v" style="color:#fbbf24">신호 끊김 — 마지막 위치를 표시 중</div>';
      grid.insertBefore(d2, grid.firstChild);
    }
    $('dFollow').classList.toggle('active', S.follow);
    $('dFollow').textContent = S.follow ? '따라가기 중지' : '따라가기';
  }

  function renderEmpty() {
    var el = $('emptyState');
    var list = listFiltered();
    var show = S.on && S.mode !== 'init' && list.length === 0;
    el.hidden = !show;
    if (!show) return;
    var strong = el.querySelector('strong'), p = el.querySelector('p');
    if (S.mode === 'error') {
      strong.textContent = '항공기 데이터를 불러오지 못했습니다';
      p.textContent = '잠시 후 자동으로 다시 시도합니다. 서버가 꺼져 있다면 폴더의 실행 파일로 서버를 다시 켜 주세요.';
    } else if (S.ac.size > 0) {
      strong.textContent = '필터에 맞는 항공기가 없습니다';
      p.textContent = '검색어나 고도 범위를 넓히면 더 많은 기체가 보입니다.';
    } else {
      strong.textContent = '이 지역 상공에 수신된 항공기가 없습니다';
      p.textContent = '지도를 이동하거나 축소해 보세요. 좁게 보면 250해리 안을, 넓게 보면 화면을 여러 구역으로 나눠 받고, 전세계 배율에서는 전세계 자료를 한 번에 받아옵니다.';
    }
  }

  function activeCount() {
    var n = 0;
    S.ac.forEach(function (a) { if (passesFilter(a) && isActive(a)) n++; });
    return n;
  }

  function updateCounts() {
    $('filterCount').innerHTML = '표시 <b>' + activeCount() + '</b> / 수신 ' + S.ac.size;
    renderEmpty();
  }

  /* ────────────────────────────── 상태/배너 ───────────────────────── */
  function setStatus(text, cls) {
    var dot = $('srcDot');
    if (dot) dot.className = 'dot' + (cls ? ' ' + cls : '');
    if ($('srcLabel')) $('srcLabel').textContent = text;
  }
  function setCountLabel(n) { if ($('countLabel')) $('countLabel').textContent = n.toLocaleString() + '대'; }

  function updateStatusLabel() {
    if (S.src === 'server') {
      setStatus(S.view === 'local' ? '실시간 · adsb.lol' : '실시간 · OpenSky', 'live');
      $('radiusHint').textContent = S.view === 'local' ? '반경 250 nm · 화면 범위 자동' : '전세계 · OpenSky 2분 주기';
      var sel = $('pollSel'); if (sel) sel.disabled = false;
    } else if (S.src === 'snapshot') {
      setStatus('정적 스냅샷 · 10분마다', 'sample');
      $('radiusHint').textContent = '정적 스냅샷 · 10분마다 갱신';
      var sel2 = $('pollSel'); if (sel2) { sel2.disabled = true; sel2.value = '10'; }
    } else if (S.src === 'sample') {
      setStatus('샘플 데이터', 'sample');
      $('radiusHint').textContent = '샘플 데이터 · 실시간 아님';
    } else {
      setStatus('연결 중…', '');
    }
  }

  function updateAges() {
    var u = $('updateLabel');
    if (!u) return;
    if (S.src === 'snapshot' && S.snapTs) {
      var s0 = Math.round(Date.now() / 1000 - S.snapTs);
      u.textContent = s0 < 90 ? '관측 ' + s0 + '초 전' : '관측 ' + Math.round(s0 / 60) + '분 전';
      return;
    }
    if (!S.lastUpdate) { u.textContent = '—'; return; }
    var s = Math.round((Date.now() - S.lastUpdate) / 1000);
    u.textContent = s < 3 ? '방금 갱신' : s + '초 전 갱신';
  }

  function updateRefreshBar() {
    var fill = $('refreshFill');
    if (!fill) return;
    if (S.paused || !S.nextAt) { fill.style.width = '0%'; return; }
    var span = Math.max(1000, S.nextAt - S.lastPollAt);
    var p = Math.min(1, Math.max(0, (Date.now() - S.lastPollAt) / span));
    fill.style.width = (p * 100).toFixed(1) + '%';
  }

  function showBanner(text, kind, actionLabel, actionFn) {
    var b = $('banner'), t = $('bannerText'), btn = $('bannerAction');
    if (!text) { b.hidden = true; return; }
    b.hidden = false;
    b.className = 'banner' + (kind ? ' ' + kind : '');
    t.textContent = text;
    if (actionLabel) {
      btn.hidden = false; btn.textContent = actionLabel;
      btn.onclick = function () { actionFn && actionFn(); };
    } else { btn.hidden = true; btn.onclick = null; }
  }

  var toastTimer = null;
  function toast(msg, ms) {
    var el = $('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || 2400);
  }

  /* ────────────────────────────── 수집 ────────────────────────────── */
  function viewRadiusNm() {
    var b = map.getBounds();
    var c = b.getCenter();
    var d = Math.max(
      distNm(c.lat, c.lng, b.getNorth(), c.lng),
      distNm(c.lat, c.lng, c.lat, b.getEast()) || 0
    );
    return Math.max(CFG.minRadius, Math.min(CFG.maxRadius, Math.ceil(d * 1.15)));
  }

  function api(path) { return (PROXY ? PROXY : '') + path; }

  function pollServer() {
    var z = map.getZoom();
    if (z >= CFG.localZoomMin) {
      S.view = 'local';
      var c = map.getCenter(), r = viewRadiusNm();
      return fetchJSON(api('/api/point?lat=' + c.lat.toFixed(3) + '&lon=' + c.lng.toFixed(3) + '&r=' + r), 12000)
        .then(function (d) {
          var now = Date.now() / 1000;
          ingest(fromAdsbLol(d, now), 'server');
          S.mode = 'live';
        });
    }
    S.view = 'wide';
    return fetchJSON(api('/api/global'), 35000).then(function (d) {
      var now = Date.now() / 1000;
      ingest(fromOpenSky(d, now), 'server');
      S.mode = 'live';
    });
  }

  function pollSnapshot() {
    return fetchJSON('data/traffic.json?v=' + Date.now(), 25000).then(function (d) {
      var ts = num(d.ts) || (Date.now() / 1000);
      S.snapTs = ts;
      var rows = [];
      (d.ac || []).forEach(function (r) {
        if (!r || r.length < 5) return;
        var gnd = (r[4] === 0 && r[9] === 1);
        rows.push({
          hex: String(r[0] || '').toLowerCase(), cs: String(r[1] || '').trim(),
          reg: String(r[8] || '').trim(), type: String(r[7] || '').trim(), desc: '',
          lat: +r[2], lon: +r[3], alt: gnd ? 0 : (r[4] == null ? null : +r[4]),
          gnd: gnd, gs: r[5] == null ? null : +r[5], trk: r[6] == null ? null : +r[6],
          vr: null, sq: '', ts: ts
        });
      });
      if (!rows.length) throw new Error('빈 스냅샷');
      // 스냅샷은 매번 새 세트이므로 기존 스냅샷 자료를 비우고 다시 넣는다
      S.ac.forEach(function (a, hex) { if (a.src === 'snapshot') S.ac.delete(hex); });
      ingest(rows, 'snapshot');
      S.mode = 'live';
    });
  }

  function makeSample() {
    var out = [], seeds = ['KAL', 'AAR', 'JJA', 'TWB', 'ANA', 'JAL', 'CES', 'CSN', 'CPA', 'SIA', 'UAE', 'FDX', 'UPS', 'GTI'];
    var types = ['B738', 'A320', 'B789', 'A333', 'B77W', 'A21N', 'B744', 'A359', 'B38M', 'E190'];
    var rnd = 987654321, now = Date.now() / 1000;
    function r() { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff; }
    for (var i = 0; i < 220; i++) {
      out.push({
        hex: 's' + i.toString(16), cs: seeds[Math.floor(r() * seeds.length)] + (100 + Math.floor(r() * 899)),
        reg: '', type: types[Math.floor(r() * types.length)], desc: '',
        lat: 33 + r() * 9, lon: 124 + r() * 8, alt: Math.round(3 + r() * 38) * 1000,
        gnd: false, gs: 380 + r() * 140, trk: r() * 360, vr: 0, sq: '',
        ts: now, _lat: 0, _lon: 0, _ts: now
      });
      out[out.length - 1]._lat = out[out.length - 1].lat;
      out[out.length - 1]._lon = out[out.length - 1].lon;
    }
    return out;
  }

  function sampleTick() {
    if (!S.sample) S.sample = makeSample();
    var now = Date.now() / 1000;
    S.sample.forEach(function (a) {
      var dt = Math.max(0, now - a._ts);
      if (dt > 1) {
        var km = a.gs * 1.852 * dt / 3600, t = a.trk * rad;
        a._lat += km * Math.cos(t) / 111.32;
        a._lon += km * Math.sin(t) / (111.32 * Math.cos(a._lat * rad));
        if (a._lat > 43 || a._lat < 32) a.trk = (180 - a.trk + 360) % 360;
        if (a._lon > 133 || a._lon < 123) a.trk = (360 - a.trk) % 360;
        a._ts = now; a.ts = now;
        addTrail(a);
      }
      S.ac.set(a.hex, a);
    });
    S.lastUpdate = Date.now();
  }

  function poll(manual) {
    if (!S.on || S.busy) return Promise.resolve();
    if (S.paused && !manual) return Promise.resolve();
    S.busy = true;
    var p;
    if (S.src === 'server') p = pollServer();
    else if (S.src === 'snapshot') p = pollSnapshot();
    else { sampleTick(); p = Promise.resolve(); }

    return p.then(function () {
      S.lastPollAt = Date.now();
      S.nextAt = S.lastPollAt + intervalMs();
      sweep();
      updateStatusLabel();
      renderList(true); renderDetail(); updateCounts(); setBannerForMode();
    }, function (e) {
      S.mode = 'error';
      S.lastPollAt = Date.now();
      S.nextAt = S.lastPollAt + intervalMs();
      showBanner('데이터를 받지 못했습니다 — ' + ((e && e.message) || '요청 실패') + '. 잠시 후 다시 시도합니다.',
        'bad', '다시 시도', function () { poll(true); });
      setStatus('연결 실패', 'bad');
    }).then(function () { S.busy = false; });
  }

  function intervalMs() {
    if (S.src === 'server') return (S.view === 'local' ? Math.max(3, S.pollSec) * 1000 + 2000 : CFG.wideRefreshMs);
    if (S.src === 'snapshot') return CFG.snapshotRefreshMs;
    return 2000;
  }

  function setBannerForMode() {
    if (S.src === 'snapshot') {
      showBanner('정적 스냅샷 — GitHub Pages 는 서버가 없어 ADS-B API 를 직접 부를 수 없습니다(CORS). ' +
        '10분 주기로 받아 둔 실측 위치를 기체 속도·방향으로 외삽해 표시합니다(위쪽 "관측 N분 전"이 실제 자료 시각). ' +
        '5초 실시간은 폴더의 실행 파일(로컬 서버)로 확인하세요.',
        'info', '닫기', function () { showBanner(null); });
    } else if (S.src === 'sample') {
      showBanner('실시간 데이터를 받지 못해 샘플 220대로 표시 중입니다. 폴더의 실행하기 파일로 로컬 서버를 켜면 실제 항적이 보입니다.',
        '', '다시 시도', function () { boot(); });
    } else {
      showBanner(null);
    }
  }

  function loop() {
    if (!S.on) return;
    clearTimeout(S.timer);
    var ms = intervalMs();
    S.nextAt = Date.now() + ms;
    S.timer = setTimeout(function () {
      poll(false).then(function () { loop(); });
    }, ms);
  }

  function couldBeLocal() {
    if (PROXY) return true;                      // 프록시가 있으면 어디서나 실시간
    var h = (location.hostname || '').toLowerCase();
    if (location.protocol === 'file:') return true;
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
    if (/^127\./.test(h) || /\.local$/.test(h)) return true;
    return false;
  }

  function detectSource() {
    if (!couldBeLocal()) {
      return fetchJSON('data/traffic.json', 12000).then(function (d) {
        if (d && d.ac && d.ac.length) { S.src = 'snapshot'; return true; }
        throw new Error('empty');
      }, function () { return false; }).then(function (ok) {
        if (ok) return true;
        S.src = 'sample'; return false;
      });
    }
    var healthUrl = PROXY ? api('/api/health') : 'api/health';
    return fetchJSON(healthUrl, 4000).then(function (j) {
      if (j && j.ok) { S.src = 'server'; return true; }
      throw new Error('no');
    }, function () { return false; }).then(function (ok) {
      if (ok) return true;
      return fetchJSON('data/traffic.json', 12000).then(function (d) {
        if (d && d.ac && d.ac.length) { S.src = 'snapshot'; return true; }
        throw new Error('empty');
      }, function () { return false; }).then(function (ok2) {
        if (ok2) return true;
        S.src = 'sample'; return false;
      });
    });
  }

  function boot() {
    detectSource().then(function () {
      updateStatusLabel();
      return poll(true);
    }).then(function () {
      loop();
      renderList(true); renderDetail(); updateCounts();
    });
  }

  /* ────────────────────────────── 토글 ────────────────────────────── */
  function toggle(on) {
    on = (on === undefined) ? !S.on : !!on;
    if (on === S.on) return S.on;
    S.on = on;
    document.body.classList.toggle('live-on', on);
    var layer = $('liveUI');
    if (layer) layer.setAttribute('aria-hidden', on ? 'false' : 'true');
    var status = $('liveStatus');
    if (status) status.hidden = !on;
    setTimeout(function () {
      var g = document.querySelector('#liveGroup');
      if (g) document.documentElement.style.setProperty('--lg-w', Math.round(g.getBoundingClientRect().width) + 'px');
    }, 30);
    var btn = $('liveToggle');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');

    if (on) {
      if (!S.booted) {
        initCanvas();
        wireMap();
        S.booted = true;
        requestAnimationFrame(frame);
      }
      resizeCanvas();
      boot();
    } else {
      clearTimeout(S.timer); S.timer = null; S.nextAt = 0;
      if (S.canvas && S.ctx) {
        var sz = map.getSize();
        S.ctx.clearRect(0, 0, sz.x, sz.y);
      }
      S.hover = null;
      if (map) map.getContainer().style.cursor = '';
      showBanner(null);
    }
    return S.on;
  }

  function wireMap() {
    map.on('zoomend moveend resize', function () {
      if (!S.on) return;
      renderList(true);
      updateStatusLabel();
    });
    map.on('mousemove', function () { if (S.on && !drawToolActive()) { /* hover 는 capture 에서 */ } });
  }

  /* ────────────────────────────── UI 바인딩 ──────────────────────── */
  function bind() {
    map = window.__aeroCAD && window.__aeroCAD.map;
    if (!map) return;
    initCanvas();
    wireMap();

    document.addEventListener('mousedown', onDownCapture, true);
    document.addEventListener('touchstart', function (e) {
      if (e.touches[0]) downPt = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }, true);
    document.addEventListener('click', onClickCapture, true);
    document.addEventListener('mousemove', onMoveCapture, true);

    // 상단바가 줄바꿈되면 작도 툴바/정보패널이 그 아래에 오도록 높이를 알려 준다
    function syncTopbar() {
      var tb = document.querySelector('#topbar');
      if (!tb) return;
      var h = Math.round(tb.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty('--tb-h', h + 'px');
    }
    setTimeout(syncTopbar, 0); setTimeout(syncTopbar, 400);
    window.addEventListener('resize', syncTopbar);
    if (window.ResizeObserver) new ResizeObserver(syncTopbar).observe(document.querySelector('#topbar'));

    // 상단바 오른쪽에 붙는 LIVE 상태/토글 폭을 재서 겹치지 않게 한다
    function syncLiveGroup() {
      var g = document.querySelector('#liveGroup');
      if (!g) return;
      var w = Math.round(g.getBoundingClientRect().width);
      if (w > 0) document.documentElement.style.setProperty('--lg-w', w + 'px');
      if (typeof syncTopbar === 'function') syncTopbar();
    }
    setTimeout(syncLiveGroup, 0); setTimeout(syncLiveGroup, 500);
    window.addEventListener('resize', syncLiveGroup);
    if (window.ResizeObserver) new ResizeObserver(syncLiveGroup).observe(document.querySelector('#liveGroup'));

    $('liveToggle').onclick = function () { toggle(); };

    $('search').addEventListener('input', function () {
      S.filter.q = this.value.trim().toUpperCase();
      renderList(true); updateCounts();
    });
    function readAlt() {
      var mn = +$('altMin').value, mx = +$('altMax').value;
      if (mn > mx) { var t = mn; mn = mx; mx = t; }
      S.filter.min = mn; S.filter.max = mx;
      $('altLabel').textContent = mn.toLocaleString() + ' – ' + mx.toLocaleString() + ' ft';
      renderList(true); updateCounts();
    }
    $('altMin').addEventListener('input', readAlt);
    $('altMax').addEventListener('input', readAlt);
    $('hideGround').addEventListener('change', function () { S.filter.hideGnd = this.checked; renderList(true); updateCounts(); });
    $('hideNoAlt').addEventListener('change', function () { S.filter.hideNoAlt = this.checked; renderList(true); updateCounts(); });
    $('showTrails').addEventListener('change', function () { S.filter.trails = this.checked; if (!this.checked) S.trails.clear(); });
    $('sortBy').addEventListener('change', function () { S.sort = this.value; renderList(true); });
    $('pollSel').addEventListener('change', function () {
      S.pollSec = +this.value;
      if (S.on) { clearTimeout(S.timer); loop(); }
    });
    $('btnRefresh').onclick = function () { poll(true).then(function () { toast('갱신했습니다'); }); };
    $('btnPause').onclick = function () {
      S.paused = !S.paused;
      this.classList.toggle('active', S.paused);
      this.textContent = S.paused ? '다시 시작' : '일시정지';
      if (S.paused) { clearTimeout(S.timer); S.nextAt = 0; }
      else { loop(); }
      toast(S.paused ? '자동 갱신을 멈췄습니다' : '자동 갱신을 다시 시작합니다');
    };
    $('btnReset').onclick = function () {
      S.filter = { q: '', min: 0, max: 45000, hideGnd: true, hideNoAlt: false, trails: true };
      $('search').value = ''; $('altMin').value = 0; $('altMax').value = 45000;
      $('altLabel').textContent = '0 – 45,000 ft';
      $('hideGround').checked = true; $('hideNoAlt').checked = false; $('showTrails').checked = true;
      renderList(true); updateCounts();
    };
    Array.prototype.forEach.call(document.querySelectorAll('#quickPresets .chip'), function (b) {
      b.onclick = function () {
        map.setView([+b.dataset.lat, +b.dataset.lon], +b.dataset.z);
        if (S.on) { setTimeout(function () { poll(true); }, 400); }
      };
    });
    $('presetSelect').onchange = function () {
      if (!this.value) return;
      var p = this.value.split(',').map(Number);
      map.setView([p[0], p[1]], p[2]);
      if (S.on) setTimeout(function () { poll(true); }, 400);
      this.value = '';
    };
    $('btnLocate').onclick = function () {
      if (!navigator.geolocation) { toast('이 브라우저에서는 위치를 쓸 수 없습니다'); return; }
      navigator.geolocation.getCurrentPosition(function (pos) {
        map.setView([pos.coords.latitude, pos.coords.longitude], 10);
        if (S.on) setTimeout(function () { poll(true); }, 400);
      }, function () { toast('위치를 가져오지 못했습니다'); }, { timeout: 8000 });
    };
    $('btnClearTrails').onclick = function () { S.trails.clear(); toast('항적을 지웠습니다'); };
    $('btnWiden').onclick = function () { map.setZoom(Math.max(2, map.getZoom() - 2)); if (S.on) setTimeout(function () { poll(true); }, 400); };
    $('btnHome').onclick = function () { map.setView([37.45, 126.45], 9); if (S.on) setTimeout(function () { poll(true); }, 400); };
    $('dClose').onclick = function () { select(null); };
    $('dFollow').onclick = function () {
      S.follow = !S.follow;
      this.classList.toggle('active', S.follow);
      this.textContent = S.follow ? '따라가기 중지' : '따라가기';
      toast(S.follow ? '선택한 기체를 따라갑니다' : '따라가기를 멈췄습니다');
    };
    $('dClearTrail').onclick = function () {
      if (S.sel) S.trails.delete(S.sel);
      renderDetail(); toast('이 기체의 항적을 지웠습니다');
    };
    $('bannerAction').onclick = function () { showBanner(null); };

    setInterval(function () {
      updateAges(); updateRefreshBar();
      if (S.on) { renderEmpty(); setCountLabel(activeCount()); }
    }, 1000);

    window.__live = {
      toggle: toggle,
      isOn: function () { return S.on; },
      state: function () {
        return { on: S.on, src: S.src, mode: S.mode, view: S.view, count: S.ac.size, sel: S.sel, err: '' };
      },
      _S: S,
      _map: function () { return map; }
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
