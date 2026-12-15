#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AERO CAD — LIVE 로컬 서버
------------------------------------------------------------
브라우저는 공개 ADS-B API(adsb.lol, OpenSky)를 직접 부를 수 없습니다(CORS 차단).
이 서버가 대신 받아와 같은 주소로 넘겨주기만 합니다. 페이지 자체도 이 폴더에서 서빙합니다.

실행:  python3 server.py         (윈도우: 실행하기(윈도우).bat / 맥: 실행하기(맥).command)
종료:  Ctrl + C
포트:  기본 8780 (다르면 자동으로 빈 포트 사용, AEROCAD_PORT 로 고정 가능)
"""

import json
import os
import socket
import threading
import time
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("AEROCAD_PORT", "8780"))
UA = "AeroCAD-LIVE/1.0 (personal chart tool)"
UPSTREAM_TIMEOUT = 18

_lock = threading.Lock()
_cache = {}
_cache_lock = threading.Lock()
_last = [0.0]


def _cache_get(key, ttl):
    now = time.time()
    with _cache_lock:
        row = _cache.get(key)
        if row and now - row[0] < ttl:
            return row[1]
    return None


def _cache_put(key, value):
    with _cache_lock:
        _cache[key] = (time.time(), value)


def _text(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as r:
        return r.read().decode("utf-8", "replace")


def _throttle():
    """공개 API 예절: 호출 간 최소 0.5초."""
    with _lock:
        dt = time.time() - _last[0]
        if dt < 0.5:
            time.sleep(0.5 - dt)
        _last[0] = time.time()


def get_point(lat, lon, radius):
    key = "p:%.2f:%.2f:%d" % (lat, lon, radius)
    hit = _cache_get(key, 8)
    if hit:
        return hit
    last_err = None
    for url in (
        "https://api.adsb.lol/v2/point/%.4f/%.4f/%d" % (lat, lon, radius),
        "https://opendata.adsb.fi/api/v2/lat/%.4f/lon/%.4f/dist/%d" % (lat, lon, radius),
    ):
        try:
            _throttle()
            body = _text(url)
            json.loads(body)  # 유효성 확인
            _cache_put(key, body)
            return body
        except Exception as e:  # noqa: BLE001
            last_err = e
    raise RuntimeError("상류 피드 응답 없음: %s" % last_err)


def get_global():
    key = "g"
    hit = _cache_get(key, 90)
    if hit:
        return hit
    _throttle()
    body = _text("https://opensky-network.org/api/states/all")
    json.loads(body)
    _cache_put(key, body)
    return body


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE, **kwargs)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send(self, body, code=200, ctype="application/json; charset=utf-8"):
        raw = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            return self._send(json.dumps({"ok": True, "server": "python", "mode": "local-proxy"}))

        if path == "/api/point":
            try:
                lat = float(qs.get("lat", ["0"])[0])
                lon = float(qs.get("lon", ["0"])[0])
                r = float(qs.get("r", ["250"])[0])
            except ValueError:
                return self._send(json.dumps({"error": "bad params"}), 400)
            try:
                return self._send(get_point(lat, lon, r))
            except Exception as e:  # noqa: BLE001
                return self._send(json.dumps({"error": str(e)}), 502)

        if path == "/api/global":
            try:
                return self._send(get_global())
            except Exception as e:  # noqa: BLE001
                return self._send(json.dumps({"error": str(e)}), 502)

        return super().do_GET()


def _free_port(start):
    for p in range(start, start + 40):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    return start


def main():
    port = _free_port(PORT)
    url = "http://127.0.0.1:%d/" % port
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("=" * 52)
    print(" AERO CAD 실행 중 : %s" % url)
    print(" LIVE 토글을 켜면 실제 항적이 표시됩니다.")
    print(" 이 창을 닫으면 서버가 꺼집니다.")
    print("=" * 52)
    try:
        webbrowser.open(url)
    except Exception:  # noqa: BLE001
        pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n종료합니다.")
        srv.shutdown()


if __name__ == "__main__":
    main()
