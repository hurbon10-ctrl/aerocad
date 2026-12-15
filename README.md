# AERO CAD + LIVE 항적

항공 차트 작도 웹 CAD(**AERO CAD**)에 실시간 항공기 추적(**LIVE**)을 한 화면에 붙인 사이트입니다.
작도 기능은 원본 `aerocad-v75.html` 그대로이고, 우측 상단 **LIVE** 토글을 켰을 때만 항적 화면이 나타납니다.

- 공개 사이트: https://hurbon10-ctrl.github.io/aerocad/
- 저장소: https://github.com/hurbon10-ctrl/aerocad

## 쓰는 법

| 하고 싶은 것 | 방법 |
|---|---|
| 차트 작도 | 그냥 쓰면 됩니다. 왼쪽 툴바에서 도구 선택 → 지도 클릭 (원본과 동일) |
| 항적 보기 | 우측 상단 **LIVE** 토글 클릭 |
| 작도로 복귀 | 같은 토글 다시 클릭. 지도 위치·배율·작도 데이터가 그대로 돌아옵니다 |
| 기체 상세 | 기체 클릭 또는 오른쪽 목록에서 선택 (편명·고도·속도·방위·거리) |
| 고도 필터 | 오른쪽 패널의 **고도 하한** 슬라이더 |
| 차트 위치로 | LIVE 패널의 **차트 위치** 버튼 |

LIVE 중에는 작도용 툴바·단축키·입력이 모두 잠깁니다(서로 간섭하지 않도록 화면과 입력을 분리).

## 실시간 데이터는 어디서 오나 (검증 결과)

`adsb.lol`, `OpenSky` 모두 브라우저에서 직접 호출하면 **CORS 로 막힙니다** — 실제로 응답 헤더를 확인했습니다.

| 대상 | 결과 |
|---|---|
| `api.adsb.lol` | 200 이지만 `Access-Control-Allow-Origin` 헤더 없음 → 브라우저 차단 |
| `opensky-network.org` | `Access-Control-Allow-Origin: https://opensky-network.org` (자기 도메인만) → 차단 |
| `api.airplanes.live` | CORS 는 열려 있으나 **API 키 필요**(403) |
| 공개 CORS 프록시(codetabs/allorigins/corsproxy) | 521/522/401 — 사용 불가 |
| **GitHub Actions 스냅샷** | **검증됨** — 서버에서 받아 같은 출처 파일로 제공 |

그래서 사이트는 아래 3단계로 동작합니다. 위에서부터 시도하고, 되는 것을 씁니다.

1. **로컬 서버 모드 (진짜 실시간)** — 같은 폴더의 실행 파일로 서버를 켜면 `/api/point`(adsb.lol, 250 NM)·`/api/global`(OpenSky)을 이 서버가 대신 호출합니다. 지역 화면 12초, 전세계 2분 갱신.
2. **스냅샷 모드 (공개 사이트 기본값)** — GitHub Actions 가 **10분마다** OpenSky 전체 + adsb.lol 지역 타일을 받아 `data/traffic.json` 으로 커밋합니다. 페이지는 같은 출처라 CORS 없이 읽고, 기체 위치는 속도·방향으로 외삽해 표시합니다. 하루 약 6,000대.
3. **샘플 모드** — 위 둘이 모두 안 되면(예: 파일을 직접 열었을 때) 내장 샘플 220대를 움직이며 보여주고, 패널에 이유와 해결법을 한국어로 표시합니다.

## 로컬에서 실행하기 (진짜 실시간)

폴더째 내려받은 뒤 **실행 파일을 더블클릭**하면 서버가 뜨고 브라우저가 열립니다(127.0.0.1 전용).

- 윈도우: `실행하기(윈도우).bat` — 파이썬이 있으면 `server.py`, 없으면 윈도우 기본 PowerShell(`server.ps1`)로 실행. 설치 필요 없음.
- 맥/리눅스: `실행하기(맥).command` (필요하면 `chmod +x`) — 파이썬 3 필요.
- 직접 실행: `python3 server.py` (포트 기본 8780, 사용 중이면 자동으로 다음 포트)

> `index.html` 을 파일로 직접 열면 LIVE 는 샘플 모드로 뜹니다. 실시간은 반드시 위 서버로 열어야 합니다.

## 폴더 구성

```
index.html   AERO CAD 본체 + LIVE 레이어 (작도 코드는 원본 v75)
live.js      LIVE 레이어: 지도·캔버스·추적 패널·데이터 수집
live.css     LIVE 전용 스타일 + LIVE 중 작도 UI 숨김
data/traffic.json   GitHub Actions 가 갱신하는 실측 스냅샷
scripts/snapshot.py 스냅샷 생성기 (Actions/로컬 공용)
server.py / server.ps1   로컬 프록시 + 정적 서버 (파이썬 / 윈도우 PowerShell)
실행하기(윈도우).bat / 실행하기(맥).command
.github/workflows/traffic.yml  10분마다 스냅샷 갱신
```

## 설계 메모

- **지도 인스턴스는 분리**했습니다. 같은 지도를 공유하면 작도의 클릭·더블클릭·휠·컨텍스트 메뉴와 LIVE 의 선택·이동이 같은 이벤트 버스에서 충돌하고, 작도용 SVG 렌더러와 수천 대 캔버스가 같은 pane 을 다투게 됩니다. 분리하면 LIVE 를 끌 때 작도 지도는 **크기·중심·배율이 전혀 바뀌지 않아** 복원 처리가 필요 없습니다(LIVE 레이어는 화면을 덮는 오버레이일 뿐입니다).
- 항적 렌더는 Leaflet 마커 대신 **단일 캔버스**에 그리고, 배율 7 미만에서는 화면 칸(34~74px)당 1대만 그립니다. 6,000대 전세계 화면에서 50fps 내외.
- 작도 데이터는 메모리(`features`)에 있고 LIVE 는 이를 건드리지 않습니다. 다만 원본과 같이 새로고침하면 사라지므로, 오래 쓰려면 상단 **저장**으로 JSON 을 내려받으세요.
- 원본에서 손댄 곳(작도 로직은 무수정):
  1. 상단바에 LIVE 토글 추가 + 좁은 화면에서 상단바가 줄바꿈되도록(`padding-right`) 해 잘리던 버튼 복구
  2. 키보드 핸들러 첫 줄에 `if(window.__liveOn) return;` (LIVE 중 작도 단축키 차단)
  3. 되돌리기 바에 `id="cadQuickBar"` 부여(LIVE 중 숨김) · Cloudflare beacon 스크립트 제거
  4. `window.__aeroCAD` 로 지도/작도 수를 읽기 전용 노출(검증용)
