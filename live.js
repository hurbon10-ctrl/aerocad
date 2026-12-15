/* ══════════════════════════════════════════════════════════════════════════
   AERO CAD — LIVE 항적 레이어
   --------------------------------------------------------------------------
   · aerocad(작도) 와는 지도 인스턴스·입력·키보드·캔버스를 완전히 분리한다.
   · LIVE 를 켜면 이 레이어가 화면 전체를 덮고, 끄면 DOM 만 숨겨져
     작도 화면이 켜기 전 상태(중심·배율·작도 데이터) 그대로 돌아온다.
   · 데이터 경로 3단계:
       1) 같은 폴더 로컬 서버(api/health) → 실제 실시간(adsb.lol·OpenSky 프록시)
       2) data/traffic.json         → GitHub Actions 가 10분마다 갱신하는 실측 스냅샷
       3) 내장 샘플                  → 위 둘 다 안 될 때(이유를 한국어로 표시)
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var R_NM = 3440.065;
  var D2R = Math.PI / 180;

  var CFG = {
    home: { lat: 37.45, lon: 126.45, zoom: 8 },
    localZoomMin: 7,          // 이 배율 이상이면 250 NM 지역 조회
    localRefreshMs: 12000,
    globalRefreshMs: 120000,
    snapRefreshMs: 300000,
    tileNm: 250,
    tileStepNm: 200,
    tileMax: 9,
    expireLocalS: 90,
    expireGlobalS: 420,
    expireSnapS: 900,
    listMax: 80
  };

  var COL = {
    ground: '#94a3b8', unknown: '#7c8b9a', low: '#f87171',
    mid: '#fbbf24', high: '#a3e635', vhigh: '#38bdf8'
  };

  var S = {
    on: false, map: null, canvas: null, ctx: null, dpr: 1,
    acs: new Map(), sel: null,
    src: 'none',                    // server | snapshot | sample
    view: 'local',
    paused: false, busy: false, booted: false,
    lastData: 0, lastErr: '', error: '',
    timer: null, raf: 0,
    filter: { minAlt: 0, hideGnd: true, q: '' },
    hit: [],
    sample: null
  };

  /* ────────────────────────────── 유틸 ────────────────────────────── */
  function num(v) { if (v === null || v === undefined || v === '') return null; var n = +v; return isFinite(n) ? n : null; }
  function gcDist(a1, o1, a2, o2) {
    var f1 = a1 * D2R, f2 = a2 * D2R, dl = (o2 - o1) * D2R, df = f2 - f1;
    var h = Math.sin(df / 2) * Math.sin(df / 2) + Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function gcBrg(a1, o1, a2, o2) {
    var f1 = a1 * D2R, f2 = a2 * D2R, dl = (o2 - o1) * D2R;
    var y = Math.sin(dl) * Math.cos(f2);
    var x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
    return (Math.atan2(y, x) / D2R + 360) % 360;
  }
  function altShort(ft) {
    if (ft == null) return '—';
    if (ft < 1000) return Math.round(ft) + 'ft';
    return (ft / 1000).toFixed(ft < 10000 ? 1 : 0) + '천ft';
  }
  function fmtAlt(ft) { return ft == null ? '—' : Math.round(ft).toLocaleString() + ' ft'; }
  function fmtGs(k) { return k == null ? '—' : Math.round(k) + ' kt'; }
  function fmtSec(s) { return s >= 90 ? Math.round(s / 60) + '분 전' : Math.round(s) + '초 전'; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }

  function fetchJSON(url, ms) {
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 9000);
    return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) { clearTimeout(t); return j; },
        function (e) { clearTimeout(t); throw e; });
  }

  /* ────────────────────────────── 데이터 정규화 ────────────────────────── */
  // adsb.lol / adsb.fi 계열  { ac: [...] }  또는  { aircraft: [...] }
  function normLol(payload) {
    var now = Date.now() / 1000, out = [];
    var list = (payload && (payload.ac || payload.aircraft)) || [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i]; if (!a) continue;
      var lat = num(a.lat), lon = num(a.lon);
      if (lat == null || lon == null) continue;
      var alt = num(a.alt_baro); if (alt == null) alt = num(a.alt_geom);
      var gnd = (a.alt_baro === 'ground') || (a.ground === true);
      var trk = num(a.track); if (trk == null) trk = num(a.calc_track);
      var seen = num(a.seen); if (seen == null) seen = 0;
      out.push({
        h: String(a.hex || a.modeS || '').toLowerCase(), c: String(a.flight || a.callsign || '').trim(),
        y: lat, x: lon, a: gnd ? 0 : alt, s: num(a.gs), t: trk,
        m: String(a.t || a.type || '').trim(), r: String(a.r || a.reg || '').trim(),
        g: gnd ? 1 : 0, k: now - seen
      });
    }
    return out;
  }
  // OpenSky  { time, states: [[...]] }
  function normOpenSky(payload) {
    var now = Date.now() / 1000, out = [];
    var list = (payload && payload.states) || [];
    var base = num(payload && payload.time) || now;
    for (var i = 0; i < list.length; i++) {
      var s = list[i]; if (!s || s.length < 11) continue;
      var lat = num(s[6]), lon = num(s[5]);
      if (lat == null || lon == null) continue;
      var w = num(s[8]), altM = num(s[13]);
      if (altM == null) altM = num(s[7]);
      var tpos = num(s[3]); if (tpos == null) tpos = num(s[4]); if (tpos == null) tpos = base;
      out.push({
        h: String(s[0] || '').toLowerCase(), c: String(s[1] || '').trim(),
        y: lat, x: lon, a: (w === true) ? 0 : (altM == null ? null : altM * 3.28084),
        s: num(s[9]) == null ? null : num(s[9]) * 1.94384, t: num(s[10]),
        m: '', r: String(s[2] || '').trim(), g: w === true ? 1 : 0, k: tpos
      });
    }
    return out;
  }

  function ingest(rows, src) {
    var now = Date.now() / 1000, n = 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r.h || r.h.length < 4) continue;
      var prev = S.acs.get(r.h);
      // 신선한 데이터를 오래된 스냅샷이 덮어쓰지 않게
      if (prev && prev.src !== 'sample' && prev.k > r.k && prev.src === r.src) continue;
      if (prev && prev.src === 'sample' && src !== 'sample') { /* 실제 데이터가 오면 교체 */ }
      if (prev && prev.src !== 'sample' && src === 'snapshot' && prev.src === 'server' && prev.k >= r.k) continue;
      r.src = src; S.acs.set(r.h, r); n++;
    }
    S.lastData = now;
    return n;
  }

  function sweep() {
    var now = Date.now() / 1000, z = S.map ? S.map.getZoom() : 8;
    var close = z >= CFG.localZoomMin;
    S.acs.forEach(function (a, hex) {
      if (a.src === 'snapshot') return;                 // 스냅샷은 고정 세트 — 지연으로 비우지 않는다
      var ttl = a.src === 'server' ? (close ? CFG.expireLocalS : CFG.expireGlobalS) : 60;
      if (now - a.k > ttl) S.acs.delete(hex);
    });
  }

  /* ────────────────────────────── 지도 ────────────────────────────── */
  function initMap() {
    var start = CFG.home, zoom = CFG.home.zoom;
    try {
      if (window.__aeroCAD && window.__aeroCAD.map) {
        var c = window.__aeroCAD.map.getCenter();
        start = { lat: c.lat, lon: c.lng };
        zoom = Math.max(3, Math.min(11, Math.round(window.__aeroCAD.map.getZoom()) - 1));
      }
    } catch (e) { /* 기본값 */ }

    S.map = L.map('liveMap', {
      zoomControl: false, attributionControl: true, minZoom: 2, maxZoom: 15,
      worldCopyJump: true, preferCanvas: false
    }).setView([start.lat, start.lon], zoom);
    L.control.zoom({ position: 'topleft' }).addTo(S.map);

    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 16, attribution: 'Basemap © Esri · ADS-B adsb.lol / OpenSky'
    }).addTo(S.map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 16, opacity: 0.85
    }).addTo(S.map);

    S.canvas = $('liveCanvas');
    S.ctx = S.canvas.getContext('2d');
    resizeCanvas();
    S.map.on('resize', resizeCanvas);
    S.map.on('moveend zoomend', function () { layoutList(); });
    window.addEventListener('resize', resizeCanvas);

    S.map.on('click', function (e) { pickAt(e.containerPoint); });
    document.addEventListener('keydown', function (e) {
      if (!S.on) return;
      if (e.key === 'Escape') { S.sel = null; renderDetail(); layoutList(); }
    });

    requestAnimationFrame(frame);
    S.booted = true;
  }

  function resizeCanvas() {
    if (!S.canvas || !S.map) return;
    var dpr = window.devicePixelRatio || 1;
    var size = S.map.getSize();
    S.dpr = dpr;
    S.canvas.width = Math.round(size.x * dpr);
    S.canvas.height = Math.round(size.y * dpr);
    S.canvas.style.width = size.x + 'px';
    S.canvas.style.height = size.y + 'px';
    S.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function posNow(a, nowSec) {
    if (a.s == null || a.t == null || !a.s) return [a.y, a.x];
    var dt = Math.min(240, Math.max(0, nowSec - a.k));
    if (dt < 0.5) return [a.y, a.x];
    var km = a.s * 1.852 * dt / 3600;
    var rad = a.t * D2R;
    var dLat = km * Math.cos(rad) / 111.32;
    var cosLat = Math.cos(a.y * D2R);
    var dLon = Math.abs(cosLat) < 0.02 ? 0 : km * Math.sin(rad) / (111.32 * cosLat);
    var lon = a.x + dLon;
    if (lon > 180) lon -= 360; if (lon < -180) lon += 360;
    return [a.y + dLat, lon];
  }

  function altColor(a) {
    if (a == null || isNaN(a)) return COL.unknown;
    if (a <= 100) return COL.ground;
    if (a < 5000) return COL.low;
    if (a < 15000) return COL.mid;
    if (a < 28000) return COL.high;
    return COL.vhigh;
  }

  var placedRef = [];
  var lastFrame = 0;
  function frame(t) {
    requestAnimationFrame(frame);
    if (!S.on || !S.map) return;
    var fps = S.map.getZoom() >= CFG.localZoomMin ? 24 : 10;
    if (t - lastFrame < 1000 / fps) return;
    lastFrame = t;
    draw();
  }

  // 저배율에서는 화면 칸당 1대만 그려 수천 대도 끊기지 않게 한다.
  function draw() {
    var ctx = S.ctx, size = S.map.getSize();
    ctx.clearRect(0, 0, size.x, size.y);

    var nowSec = Date.now() / 1000, zoom = S.map.getZoom();
    var bounds = S.map.getBounds().pad(0.2);
    var tri = Math.max(4, Math.min(10, 3.6 + (zoom - 4) * 1.05));
    var cell = zoom < 5 ? 74 : zoom < 6 ? 56 : zoom < 7 ? 34 : 0;   // 칸 병합
    var cells = cell ? new Set() : null;
    var showLabel = zoom >= 8;
    var placed = [];
    placedRef = placed;
    var labels = 0, drawn = 0;
    S.hit = [];

    var minAlt = S.filter.minAlt || 0;
    S.acs.forEach(function (a) {
      var p = posNow(a, nowSec);
      if (!bounds.contains(L.latLng(p[0], p[1]))) return;
      if (a.a != null && a.a < minAlt) return;
      if (S.filter.hideGnd && a.g) return;

      var pt = S.map.latLngToContainerPoint(L.latLng(p[0], p[1]));
      if (pt.x < -30 || pt.y < -30 || pt.x > size.x + 30 || pt.y > size.y + 30) return;

      if (cells) {
        var key = Math.floor(pt.x / cell) + ',' + Math.floor(pt.y / cell);
        if (cells.has(key)) return;
        cells.add(key);
      }

      var col = altColor(a.a);
      var age = nowSec - a.k;
      var alpha = a.src === 'snapshot' ? 0.92 : (age < 25 ? 1 : 0.55);

      if (a === S.sel) {
        ctx.save(); ctx.beginPath(); ctx.arc(pt.x, pt.y, tri + 5, 0, Math.PI * 2);
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.6; ctx.stroke(); ctx.restore();
      }

      ctx.save();
      ctx.translate(pt.x, pt.y);
      ctx.globalAlpha = alpha;
      if (a.t != null) ctx.rotate(a.t * D2R);
      ctx.beginPath();
      ctx.moveTo(0, -tri);
      ctx.lineTo(tri * 0.66, tri * 0.74);
      ctx.lineTo(0, tri * 0.34);
      ctx.lineTo(-tri * 0.66, tri * 0.74);
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      if (tri >= 7) { ctx.strokeStyle = 'rgba(0,0,0,.45)'; ctx.lineWidth = 0.8; ctx.stroke(); }
      ctx.restore();

      drawn++;
      if (drawn <= 5000) S.hit.push({ a: a, x: pt.x, y: pt.y, r: tri + 5 });

      if (showLabel && labels < 140 && a.c) {
        var lx = pt.x + tri + 4, ly = pt.y + 3;
        var lw = a.c.length * 6.1 + 4, lh = 11;
        if (!labelHits(lx - 2, ly - lh, lx + lw, ly + 2)) {
          placed.push([lx - 2, ly - lh, lx + lw, ly + 2]);
          labels++;
          ctx.save();
          ctx.globalAlpha = 0.9;
          ctx.fillStyle = '#c7d7e6';
          ctx.font = '10px ui-monospace,SFMono-Regular,Consolas,monospace';
          ctx.fillText(a.c, lx, ly);
          ctx.restore();
        }
      }
    });

    setCount(drawn);
  }

  // 라벨끼리 겹치지 않게 하는 간단한 충돌 검사
  function labelHits(x1, y1, x2, y2) {
    for (var i = 0; i < placedRef.length; i++) {
      var r = placedRef[i];
      if (x1 < r[2] && x2 > r[0] && y1 < r[3] && y2 > r[1]) return true;
    }
    return false;
  }

  function pickAt(cp) {
    var best = null, bd = 14 * 14;
    for (var i = 0; i < S.hit.length; i++) {
      var h = S.hit[i], d = (h.x - cp.x) * (h.x - cp.x) + (h.y - cp.y) * (h.y - cp.y);
      if (d < bd) { bd = d; best = h.a; }
    }
    S.sel = best;
    renderDetail(); layoutList();
    if (best) {
      var p = posNow(best, Date.now() / 1000);
      S.map.panTo([p[0], p[1]], { animate: true, duration: 0.4 });
    }
  }

  /* ────────────────────────────── 필터/목록 ────────────────────────── */
  function pass(a) {
    if (S.filter.hideGnd && a.g) return false;
    if (a.a != null && a.a < S.filter.minAlt) return false;
    var q = S.filter.q;
    if (q) {
      var hay = (a.c || '') + ' ' + (a.r || '') + ' ' + (a.h || '') + ' ' + (a.m || '');
      if (hay.toUpperCase().indexOf(q) < 0) return false;
    }
    return true;
  }

  function listSorted() {
    var c = S.map ? S.map.getCenter() : { lat: CFG.home.lat, lng: CFG.home.lon };
    var out = [];
    S.acs.forEach(function (a) { if (pass(a)) { a._d = gcDist(c.lat, c.lng, a.y, a.x); out.push(a); } });
    out.sort(function (x, y) { return x._d - y._d; });
    return out;
  }

  var listSig = '';
  function layoutList(force) {
    if (!S.on) return;
    var arr = listSorted();
    var head = arr.slice(0, CFG.listMax);
    var sig = S.filter.q + '|' + S.filter.minAlt + '|' + S.filter.hideGnd + '|' + (S.sel ? S.sel.h : '') + '|' +
      head.map(function (a) { return a.h + ':' + Math.round(a.a || 0); }).join(',');
    if (!force && sig === listSig) return;
    listSig = sig;

    var ul = $('lpList');
    if (!head.length) {
      ul.innerHTML = '<li class="empty">' + (S.acs.size
        ? '필터에 맞는 항공기가 없습니다.<br>고도 필터나 검색어를 조정해 보세요.'
        : '아직 수신된 항공기가 없습니다.<br>지도를 움직이거나 새로고침을 눌러 주세요.') + '</li>';
      return;
    }
    var now = Date.now() / 1000, html = '';
    for (var i = 0; i < head.length; i++) {
      var a = head[i];
      var cs = a.c || a.r || a.h.toUpperCase();
      html += '<li data-h="' + esc(a.h) + '"' + (S.sel && S.sel.h === a.h ? ' class="sel"' : '') + '>' +
        '<span class="bar" style="background:' + altColor(a.a) + '"></span>' +
        '<span class="cs">' + esc(cs) + '</span>' +
        '<span class="meta"><b>' + altShort(a.a) + '</b><br>' +
        Math.round(a._d) + ' NM</span></li>';
    }
    ul.innerHTML = html;
    Array.prototype.forEach.call(ul.querySelectorAll('li[data-h]'), function (li) {
      li.onclick = function () {
        var a = S.acs.get(li.getAttribute('data-h'));
        if (!a) return;
        S.sel = a; renderDetail(); layoutList(true);
        var p = posNow(a, Date.now() / 1000);
        S.map.flyTo([p[0], p[1]], Math.max(S.map.getZoom(), 8), { duration: 0.8 });
      };
    });
  }

  function renderDetail() {
    var box = $('lpDetail'), a = S.sel;
    if (!a) { box.className = ''; box.innerHTML = ''; return; }
    var now = Date.now() / 1000, p = posNow(a, now);
    var c = S.map.getCenter();
    var d = gcDist(c.lat, c.lng, p[0], p[1]), b = gcBrg(c.lat, c.lng, p[0], p[1]);
    box.className = 'show';
    box.innerHTML =
      '<div class="cs">' + esc(a.c || '(편명 없음)') + ' <small>' + esc(a.m || '') + (a.r ? ' · ' + esc(a.r) : '') + '</small></div>' +
      '<div class="grid">' +
      '<div><i>고도</i><b>' + (a.g ? '지상' : fmtAlt(a.a)) + '</b></div>' +
      '<div><i>속도</i><b>' + fmtGs(a.s) + '</b></div>' +
      '<div><i>방향</i><b>' + (a.t == null ? '—' : Math.round(a.t) + '°') + '</b></div>' +
      '<div><i>거리</i><b>' + Math.round(d) + ' NM</b></div>' +
      '<div><i>방위</i><b>' + Math.round(b) + '°</b></div>' +
      '<div><i>갱신</i><b>' + fmtSec(Math.max(0, now - a.k)) + '</b></div>' +
      '<div style="grid-column:1/3"><i>위치</i><b>' + p[0].toFixed(3) + ', ' + p[1].toFixed(3) + '</b></div>' +
      '</div>' +
      '<div class="acts"><button id="lpFollow">중앙 고정</button><button id="lpClose">선택 해제</button></div>';
    $('lpClose').onclick = function () { S.sel = null; renderDetail(); layoutList(true); };
    $('lpFollow').onclick = function () {
      var q = posNow(a, Date.now() / 1000);
      S.map.setView([q[0], q[1]], Math.max(S.map.getZoom(), 9));
    };
  }

  function setCount(n) { var el = $('lpCount'); if (el) el.textContent = n.toLocaleString() + ' 대'; }

  /* ────────────────────────────── 상태 표시 ────────────────────────── */
  function setStatus(text, cls) {
    $('lpMode').textContent = text;
    $('lpStatus').querySelector('.dot').className = 'dot' + (cls ? ' ' + cls : '');
  }
  function setBanner(html) {
    var b = $('lpBanner');
    if (!html) { b.className = ''; b.innerHTML = ''; return; }
    b.innerHTML = html; b.className = 'show';
    var x = b.querySelector('.lp-x');
    if (x) x.onclick = function () { b.className = ''; };
  }

  function refreshAge() {
    if (!S.on) return;
    var el = $('lpAge');
    if (S.src === 'snapshot' && S.dataTs) {
      var s0 = Math.round(Date.now() / 1000 - S.dataTs);
      el.textContent = '관측 ' + (s0 < 90 ? s0 + '초 전' : Math.round(s0 / 60) + '분 전');
      return;
    }
    if (!S.lastData) { el.textContent = ''; return; }
    var s = Math.round((Date.now() - S.lastData * 1000) / 1000);
    el.textContent = s < 5 ? '방금' : fmtSec(s);
  }

  function label() {
    if (S.src === 'server') setStatus(S.view === 'local' ? '지역 실시간 · 12초 갱신' : '전세계 · 2분 갱신', '');
    else if (S.src === 'snapshot') setStatus('정적 스냅샷 · 10분마다 갱신', 'wait');
    else if (S.src === 'sample') setStatus('샘플 데이터 (실시간 아님)', 'err');
    else setStatus('연결 확인 중…', 'wait');
  }

  /* ────────────────────────────── 수집 ────────────────────────────── */
  function planTiles() {
    var b = S.map.getBounds();
    var north = b.getNorth(), south = b.getSouth(), east = b.getEast(), west = b.getWest();
    var latSpan = north - south, lonSpan = Math.max(0, east - west);
    var midLat = (north + south) / 2;
    var stepLat = CFG.tileStepNm / 60;                          // 1 NM ≈ 1/60 도
    var cosLat = Math.max(0.18, Math.cos(midLat * D2R));
    var stepLon = CFG.tileStepNm / (60 * cosLat);
    var rows = Math.max(1, Math.ceil(latSpan / stepLat) + 1);
    var cols = Math.max(1, Math.ceil(lonSpan / stepLon) + 1);
    if (latSpan > 60 || lonSpan > 90 || rows * cols > CFG.tileMax) return null;
    var out = [], startLat = south + stepLat / 2, startLon = west + stepLon / 2;
    for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
      var lat = startLat + r * stepLat, lon = startLon + c * stepLon;
      if (lat > 84 || lat < -84) continue;
      lon = ((lon + 540) % 360) - 180;
      out.push([lat, lon]);
    }
    return out;
  }

  function series(tasks, limit) {   // 동시 요청 수 제한
    var i = 0, out = [];
    function next() {
      if (i >= tasks.length) return Promise.resolve(out);
      var k = i++;
      return tasks[k]().then(function (r) { out[k] = r; return next(); },
        function () { out[k] = null; return next(); });
    }
    var runners = [];
    for (var j = 0; j < Math.min(limit, tasks.length); j++) runners.push(next());
    return Promise.all(runners).then(function () { return out; });
  }

  function pollServer() {
    var z = S.map.getZoom();
    if (z >= CFG.localZoomMin) {
      var pts = planTiles();
      if (!pts) return pollGlobal();
      S.view = 'local';
      var tasks = pts.map(function (p) {
        return function () {
          return fetchJSON('api/point?lat=' + p[0].toFixed(3) + '&lon=' + p[1].toFixed(3) + '&r=' + CFG.tileNm, 12000)
            .then(normLol);
        };
      });
      return series(tasks, 4).then(function (res) {
        var n = 0;
        res.forEach(function (rows) { if (rows) n += ingest(rows, 'server'); });
        if (!n && !S.acs.size) S.error = '이 지역 상공의 항공기가 없습니다. 지도를 움직여 보세요.';
        else S.error = '';
      });
    }
    return pollGlobal();
  }

  function pollGlobal() {
    S.view = 'wide';
    return fetchJSON('api/global', 30000).then(function (d) {
      ingest(normOpenSky(d), 'server');
      if (!S.acs.size) S.error = '전세계 데이터가 비어 있습니다. 잠시 후 다시 시도합니다.';
      else S.error = '';
    });
  }

  function pollSnapshot() {
    return fetchJSON('data/traffic.json?v=' + Date.now(), 20000).then(function (d) {
      var ts = num(d.ts) || (Date.now() / 1000);
      var rows = [];
      (d.ac || []).forEach(function (r) {
        if (!r || r.length < 5) return;
        rows.push({
          h: String(r[0] || '').toLowerCase(), c: String(r[1] || '').trim(), y: +r[2], x: +r[3],
          a: r[4] == null ? null : +r[4], s: r[5] == null ? null : +r[5],
          t: r[6] == null ? null : +r[6], m: String(r[7] || ''), r: String(r[8] || ''),
          g: (r[4] === 0 && r[9] === 1) ? 1 : 0, k: ts
        });
      });
      if (!rows.length) throw new Error('빈 스냅샷');
      ingest(rows, 'snapshot');
      S.dataTs = ts;
      S.error = '';
      setBanner('<b>정적 스냅샷</b> · 10분마다 갱신 중 — GitHub Pages 는 ADS-B API 를 직접 부를 수 없어(CORS) ' +
        '받아 둔 <b>실측 위치</b>를 기체 속도·방향으로 외삽합니다. 5초 실시간은 <b>실행하기</b> 파일(로컬 서버)로.' +
        '<button class="lp-x" title="닫기">×</button>');
    });
  }

  /* ────────────────────────────── 샘플 데이터 ────────────────────── */
  function makeSample() {
    var out = [], seeds = ['KAL', 'AAR', 'JJA', 'TWB', 'ANA', 'JAL', 'CES', 'CSN', 'CPA', 'SIA', 'UAE', 'FDX', 'UPS', 'GTI'];
    var types = ['B738', 'A320', 'B789', 'A333', 'B77W', 'A21N', 'B744', 'A359', 'B38M', 'E190'];
    var rnd = 1234567;
    function r() { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff; }
    for (var i = 0; i < 220; i++) {
      var lat = 33 + r() * 9, lon = 124 + r() * 8;
      out.push({
        h: 's' + i.toString(16), c: seeds[Math.floor(r() * seeds.length)] + (100 + Math.floor(r() * 899)),
        y: lat, x: lon, a: Math.round((3 + r() * 38)) * 1000, s: 380 + r() * 140,
        t: r() * 360, m: types[Math.floor(r() * types.length)], r: '', g: 0, k: Date.now() / 1000
      });
    }
    return out;
  }

  function sampleTick() {
    var now = Date.now() / 1000;
    if (!S.sample) S.sample = makeSample();
    S.sample.forEach(function (a) {
      var dt = Math.max(0, now - a.k);
      if (dt > 2) {
        var km = a.s * 1.852 * dt / 3600, rad = a.t * D2R;
        a.y += km * Math.cos(rad) / 111.32;
        a.x += km * Math.sin(rad) / (111.32 * Math.cos(a.y * D2R));
        if (a.y > 43 || a.y < 32) a.t = (180 - a.t + 360) % 360;
        if (a.x > 133 || a.x < 123) a.t = (360 - a.t) % 360;
        a.k = now;
      }
      if (a.c && Math.random() < 0.002) a.c = null;
    });
    S.acs.forEach(function (a) { if (a.src !== 'sample') S.sample.push(a), S.acs.delete(a.h); });
    S.sample.forEach(function (a) { a.src = 'sample'; S.acs.set(a.h, a); });
    S.lastData = now;
  }

  /* ────────────────────────────── 폴링 루프 ────────────────────────── */
  function poll(manual) {
    if (S.busy || S.paused || !S.on) return Promise.resolve();
    S.busy = true;
    var p;
    if (S.src === 'server') p = pollServer();
    else if (S.src === 'snapshot') p = pollSnapshot();
    else { sampleTick(); p = Promise.resolve(); }

    return p.then(function () {
      if (S.src === 'sample') setBanner('<b>샘플 데이터로 표시 중</b> — 실시간 데이터를 받지 못했습니다. ' +
        'GitHub Pages 같은 정적 호스팅에서는 ADS-B API 의 CORS 정책 때문에 브라우저가 직접 자료를 받을 수 없습니다. ' +
        '같은 폴더의 <b>실행하기(윈도우).bat</b> 또는 <b>실행하기(맥).command</b> 로 로컬 서버를 켜면 실제 항적이 5초마다 갱신됩니다.');
      label(); refreshAge(); layoutList(true); renderDetail();
    }, function (e) {
      S.error = (e && e.message) || '요청 실패';
      if (S.src === 'server') {
        setBanner('<b>로컬 프록시 응답 없음</b> — 서버가 꺼졌거나 막혔습니다. 실행 파일로 서버를 다시 켜 주세요. (' + esc(S.error) + ')');
        setStatus('연결 실패 · 재시도', 'err');
      }
    }).then(function () { S.busy = false; });
  }

  function loop() {
    if (!S.on) return;
    clearTimeout(S.timer);
    var ms = S.src === 'server' ? (S.view === 'local' ? CFG.localRefreshMs : CFG.globalRefreshMs)
      : S.src === 'snapshot' ? CFG.snapRefreshMs : 2000;
    S.timer = setTimeout(function () {
      poll(false).then(function () { loop(); });
    }, ms);
  }

  /* ────────────────────────────── 부팅/토글 ────────────────────────── */
  // 로컬 서버가 있을 수 있는 곳에서만 health 를 찔러 본다(공개 사이트에서 콘솔 404 방지)
  function couldBeLocal() {
    var h = (location.hostname || '').toLowerCase();
    if (location.protocol === 'file:') return true;
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
    if (/^127\./.test(h) || /\.local$/.test(h)) return true;
    return false;
  }

  function detectSource() {
    if (!couldBeLocal()) {
      return fetchJSON('data/traffic.json', 8000).then(function (d) {
        if (d && d.ac && d.ac.length) { S.src = 'snapshot'; return true; }
        throw new Error('empty');
      }, function () { return false; }).then(function (ok) {
        if (ok) return true;
        S.src = 'sample';
        return false;
      });
    }
    return fetchJSON('api/health', 2500).then(function (j) {
      if (j && j.ok) { S.src = 'server'; return true; }
      throw new Error('no server');
    }, function () { return false; }).then(function (ok) {
      if (ok) return true;
      // 2) 실측 스냅샷
      return fetchJSON('data/traffic.json', 6000).then(function (d) {
        if (d && d.ac && d.ac.length) { S.src = 'snapshot'; return true; }
        throw new Error('empty');
      }, function () { return false; }).then(function (ok2) {
        if (ok2) return true;
        S.src = 'sample';                 // 3) 내장 샘플
        return false;
      });
    });
  }

  function startLive() {
    if (!S.booted) initMap();
    S.map.invalidateSize();
    resizeCanvas();
    setStatus('연결 확인 중…', 'wait');
    detectSource().then(function () {
      label();
      return poll(true);
    }).then(function () {
      loop();
      layoutList(true);
      refreshAge();
    });
  }

  function stopLive() {
    clearTimeout(S.timer);
    S.timer = null;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.hit = [];
    if (S.ctx && S.map) {
      var sz = S.map.getSize();
      S.ctx.clearRect(0, 0, sz.x, sz.y);
    }
  }

  function toggle(on) {
    on = (on === undefined) ? !S.on : !!on;
    if (on === S.on) return S.on;
    S.on = on;
    window.__liveOn = on;                       // aerocad 키보드 가드
    document.body.classList.toggle('live-on', on);
    var layer = $('liveLayer');
    if (layer) layer.setAttribute('aria-hidden', on ? 'false' : 'true');
    if (on) { startLive(); }
    else {
      stopLive();
      // 작도 화면은 지도 인스턴스를 그대로 두었으므로 상태 복원이 필요 없다.
      try { if (window.__aeroCAD && window.__aeroCAD.map) window.__aeroCAD.map.invalidateSize({ pan: false }); } catch (e) { }
    }
    var btn = $('liveToggle');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    return S.on;
  }

  /* ────────────────────────────── UI 연결 ────────────────────────── */
  function bind() {
    // 상단바 높이를 재서 작도 툴바/정보패널이 그 아래에 오게 한다(작은 화면에서 줄바꿈될 때)
    function syncTopbar() {
      var tb = document.querySelector('#topbar');
      if (!tb) return;
      var h = Math.round(tb.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty('--tb-h', h + 'px');
    }
    setTimeout(syncTopbar, 0);
    setTimeout(syncTopbar, 400);
    window.addEventListener('resize', syncTopbar);
    if (window.ResizeObserver) new ResizeObserver(syncTopbar).observe(document.querySelector('#topbar'));

    $('liveToggle').onclick = function () { toggle(); };

    $('lpAlt').oninput = function () {
      S.filter.minAlt = +this.value;
      $('lpAltVal').textContent = this.value === '0' ? '전체' : (+this.value / 1000) + '천ft↑';
      layoutList(true);
    };
    $('lpHideGnd').onchange = function () { S.filter.hideGnd = this.checked; layoutList(true); };
    $('lpSearch').oninput = function () { S.filter.q = this.value.trim().toUpperCase(); layoutList(true); };
    $('lpRefresh').onclick = function () { poll(true).then(function () { layoutList(true); }); };
    $('lpChart').onclick = function () {
      if (!window.__aeroCAD || !window.__aeroCAD.map) return;
      var c = window.__aeroCAD.map.getCenter();
      S.map.setView([c.lat, c.lng], Math.max(3, Math.min(11, Math.round(window.__aeroCAD.map.getZoom()) - 1)));
    };
    $('lpClear').onclick = function () {
      S.acs.clear(); S.sel = null;
      if (S.ctx) { var sz = S.map.getSize(); S.ctx.clearRect(0, 0, sz.x, sz.y); }
      renderDetail(); layoutList(true); setCount(0);
    };
    $('lpCollapse').onclick = function () {
      var p = $('livePanel');
      p.classList.toggle('mini');
      this.textContent = p.classList.contains('mini') ? '+' : '–';
    };
    setInterval(refreshAge, 1000);
  }

  // 작도 상태가 있는지 확인용(테스트/디버그)
  window.__live = {
    toggle: toggle,
    isOn: function () { return S.on; },
    state: function () {
      return { on: S.on, src: S.src, view: S.view, count: S.acs.size, sel: S.sel && S.sel.c, err: S.error };
    },
    _S: S
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
