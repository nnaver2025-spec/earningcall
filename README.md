# Earnings Call Research MVP

미국 상장사 티커를 검색해 분기별 어닝콜 transcript를 불러오고, 정해진 리서치 스키마, 점수 규칙, 한국어 템플릿으로 요약 리포트를 생성하는 로컬 MVP입니다.

## 실행

```powershell
npm start
```

브라우저에서 `http://127.0.0.1:5177`을 엽니다.

## Gemini로 실제 분석 사용

OpenAI 키를 남겨둔 상태에서도 Gemini를 우선 사용할 수 있습니다.

방법 1: `.env` 파일 사용

```powershell
Copy-Item .env.example .env
notepad .env
npm start
```

`.env`에는 이렇게 넣습니다.

```text
LLM_PROVIDER=gemini
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL=gemini-2.5-flash
```

방법 2: PowerShell 환경변수 사용

```powershell
$env:GEMINI_API_KEY="your_gemini_api_key_here"
$env:GEMINI_MODEL="gemini-2.5-flash"
$env:LLM_PROVIDER="gemini"
npm start
```

이미 서버가 켜져 있었다면 끄고 다시 실행해야 새 키가 반영됩니다.

`LLM_PROVIDER=auto`이면 `GEMINI_API_KEY`가 있을 때 Gemini를 먼저 쓰고, 없으면 OpenAI를 사용합니다.

## OpenAI로 사용

```powershell
$env:OPENAI_API_KEY="your_openai_api_key_here"
$env:OPENAI_MODEL="gpt-4.1-mini"
$env:LLM_PROVIDER="openai"
npm start
```

키가 없으면 데모 모드로 실행되어 화면과 템플릿만 확인할 수 있습니다.

## 현재 데이터 흐름

- 미국 상장 티커 검색: `GET /api/symbols?q=apple`
  - Nasdaq Trader `nasdaqlisted.txt`, `otherlisted.txt`를 받아 24시간 캐시
  - 검색 결과에는 거래소, ETF 여부, transcript 보유 여부가 표시됨
- 티커 검색: `GET /api/transcripts?ticker=AAPL`
- 원문 수집: StockAnalysis 공개 transcript 페이지
- 분석 실행: `POST /api/analyze-event`
- 리포트 구성: 한 줄 결론, 실적 vs 컨센서스, 가이던스 변화, 경영진 톤, 핵심 KPI, Q&A 압박 포인트, 전분기 변화, 주가 반응 원인, 다음 분기 체크포인트, 퀄리티 점수

프로덕션 서비스로 배포하려면 transcript 제공처의 약관과 재배포/상업 이용 라이선스를 별도로 확인해야 합니다.
