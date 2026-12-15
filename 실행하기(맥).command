#!/bin/bash
# AERO CAD — LIVE 로컬 서버 (맥/리눅스)
cd "$(dirname "$0")" || exit 1
if command -v python3 >/dev/null 2>&1; then
  echo "AERO CAD 서버를 시작합니다… (종료: Ctrl+C)"
  exec python3 server.py
fi
echo "파이썬 3가 없어 서버를 시작할 수 없습니다."
echo "https://www.python.org/downloads/ 에서 설치한 뒤 다시 실행해 주세요."
read -r -p "엔터를 누르면 닫힙니다…" _
