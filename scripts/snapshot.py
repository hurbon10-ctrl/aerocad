#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AERO CAD — 정적 배포용 항적 스냅샷 생성기
------------------------------------------------------------
GitHub Pages 는 서버가 없어 브라우저가 ADS-B API 를 직접 부를 수 없다(CORS).
그래서 GitHub Actions 가 10분마다 이 스크립트를 돌려 실측 위치를 data/traffic.json 으로
저장하고, 페이지는 같은 주소의 이 파일을 읽는다(같은 출처 → CORS 통과).

  python3 scripts/snapshot.py        # 로컬에서 직접 돌려도 된다

데이터: OpenSky 전체 + adsb.lol 지역 타일(한국/동북아 밀도 보강)
출력:   data/traffic.json  {"ts":..., "ac":[[hex,call,lat,lon,alt,gs,trk,type,reg,ground],...]}
"""

import json
import os
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "data", "traffic.json")
UA = "AeroCAD-LIVE-snapshot/1.0"
TIMEOUT = 30

# 지역 밀도 보강 타일 (위도, 경도) — 250 NM 반경
TILES = [
    (37.45, 126.45),   # 수도권
    (35.9, 128.6),     # 대구/부산
    (35.1, 126.8),     # 광주
    (33.5, 126.5),     # 제주
    (34.7, 135.5),     # 오사카
    (35.7, 139.7),     # 도쿄
    (31.2, 121.5),     # 상하이
]


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def num(v):
    if v is None or v == "":
        return None
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def from_opensky(payload, now):
    out = {}
    base = num(payload.get("time")) or now
    for s in payload.get("states") or []:
        if not s or len(s) < 11:
            continue
        lat, lon = num(s[6]), num(s[5])
        if lat is None or lon is None:
            continue
        alt_m = num(s[13])
        if alt_m is None:
            alt_m = num(s[7])
        ground = 1 if s[8] is True else 0
        gs = num(s[9])
        hexid = str(s[0] or "").strip().lower()
        if not hexid:
            continue
        out[hexid] = [
            hexid, str(s[1] or "").strip(), round(lat, 4), round(lon, 4),
            0 if ground else (None if alt_m is None else int(round(alt_m * 3.28084 / 25.0) * 25)),
            None if gs is None else int(round(gs * 1.94384)), None if num(s[10]) is None else int(round(num(s[10]))),
            "", str(s[2] or "").strip(), ground,
        ]
    return out


def from_adsblol(payload):
    out = {}
    for a in payload.get("ac") or []:
        hexid = str(a.get("hex") or "").strip().lower()
        lat, lon = num(a.get("lat")), num(a.get("lon"))
        if not hexid or lat is None or lon is None:
            continue
        alt = num(a.get("alt_baro"))
        if alt is None:
            alt = num(a.get("alt_geom"))
        ground = 1 if (a.get("alt_baro") == "ground" or a.get("ground") is True) else 0
        trk = num(a.get("track"))
        if trk is None:
            trk = num(a.get("calc_track"))
        gs = num(a.get("gs"))
        out[hexid] = [
            hexid, str(a.get("flight") or a.get("callsign") or "").strip(),
            round(lat, 4), round(lon, 4),
            0 if ground else (None if alt is None else int(round(alt / 25.0) * 25)),
            None if gs is None else int(round(gs)), None if trk is None else int(round(trk)),
            str(a.get("t") or "").strip(), str(a.get("r") or "").strip(), ground,
        ]
    return out


def main():
    now = time.time()
    rows = {}
    notes = []

    try:
        sky = from_opensky(fetch("https://opensky-network.org/api/states/all"), now)
        rows.update(sky)
        notes.append("opensky=%d" % len(sky))
    except Exception as e:  # noqa: BLE001
        notes.append("opensky 실패(%s)" % e)

    local = 0
    for lat, lon in TILES:
        try:
            part = from_adsblol(fetch("https://api.adsb.lol/v2/point/%.3f/%.3f/250" % (lat, lon)))
            # adsb.lol 이 더 촘촘하고 최신 → 덮어쓴다
            for k, v in part.items():
                if v[2] is not None and v[3] is not None:
                    rows[k] = v
            local += len(part)
        except Exception as e:  # noqa: BLE001
            notes.append("adsb.lol(%0.1f,%0.1f) 실패(%s)" % (lat, lon, e))
        time.sleep(0.4)

    ac = list(rows.values())
    ac.sort(key=lambda r: r[0])
    payload = {
        "ts": int(now),
        "src": "opensky+adsb.lol",
        "note": ", ".join(notes),
        "count": len(ac),
        "ac": ac,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    tmp = OUT + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, OUT)
    size = os.path.getsize(OUT)
    print("saved %s — %d aircraft, %.1f KB, %s" % (OUT, len(ac), size / 1024.0, ", ".join(notes)))
    if len(ac) < 50:
        print("경고: 수집된 기체가 너무 적습니다.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
