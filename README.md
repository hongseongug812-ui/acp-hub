# ACP Hub

[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Three.js](https://img.shields.io/badge/Three.js-NEXUS%203D-000000?logo=threedotjs&logoColor=white)](https://threejs.org/)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5%20Brain%20DB-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)
[![ACP / MCP](https://img.shields.io/badge/Protocol-ACP%20%2B%20MCP-7C3AED)](https://modelcontextprotocol.io/)

**ACP Hub**는 Claude Code · Codex · Antigravity · Kiro CLI 등 여러 코딩·비서 에이전트를 하나의 데스크톱 워크스페이스에서 통합 지휘하는 **개인 AI 에이전트 스튜디오**입니다.

ACP(Agent Client Protocol) 클라이언트와 MCP(Model Context Protocol) 서버를 동시에 내장하여 파일 읽기·쓰기, 터미널 실행, macOS 제어, GitHub·Google Workspace·Obsidian 연동에 **정책 · 인라인 승인 · Git 체크포인트 · 구독 잔여량 추적 · 자가 발전 뇌 DB**를 결합합니다.

---

## 핵심 기능

### 1. 멀티 에이전트 오케스트레이션 & 회의 모드 (Council)
- **통합 에이전트 실행**: Claude Code(`claude-agent-acp`), Codex(`codex-acp`), Antigravity(`agy acp`), Kiro CLI(`kiro-cli acp`)를 단일 허브에서 제어합니다.
- **5단계 협업 회의**: **제안(병렬 조사) → 토론(상호 비판) → 합의(작업 분배) → 순차 분담 실행 → `git diff` 교차 검토** 파이프라인을 자동으로 진행합니다.
- **프로젝트 빌더**: 만들고 싶은 아이디어를 입력하면 에이전트들이 아키텍처와 작업 단위로 분해해 역할별 분담 개발을 수행합니다.
- **에이전트별 구독 잔여량 모니터링**: Codex 세션 rate-limit 및 Claude 사용 이력을 파싱해 에이전트별 남은 사용량과 리셋 시각을 실시간 표시합니다.

### 2. 자가 발전 엔진 & SQLite FTS5 통합 뇌 DB
- **백그라운드 자율 수집·학습**: 앱이 켜져 있는 동안 주기적으로 AI·개발 뉴스(10+ RSS/HN/공식 블로그 소스)를 수집·카테고리 분류·요약합니다.
- **통합 지식 검색 (`evolution.sqlite`)**: Node/Electron 내장 `node:sqlite` + **FTS5 전문 검색(WAL 모드)** 으로 세션 지식, 에피소드 기억, 링크 볼트, 뉴스 아티클을 통합 색인합니다.
- **Playbook 자가 합성**: 축적된 작업·인사이트·트렌드를 로컬 LLM이 주기적으로 분석해 재사용 가능한 행동 규칙(Playbook)으로 승격하고 다음 세션 프롬프트에 주입합니다.
- **존(Zone) 격리 & MCP 노출**: `personal`과 `work` 데이터를 엄격히 격리하며, 모든 연결 에이전트에게 `brain_db_search`, `brain_db_record_insight`, `brain_evolve_now` MCP 도구를 제공합니다.

### 3. 3D NEXUS & 깃허브 스카이라인 시티
- **3D 공중섬 워크스페이스**: Three.js 기반 미래 도시 위에 5개 구역(**Forge · Council · Archive · Shield Gate · Device Link**)과 실시간 AI 드론 비행, 자유 비행 모드(`F`)를 제공합니다.
- **GitHub Skyline City**: 로그인된 GitHub 저장소가 3D 도시의 건물로 자동 생성되며, **커밋 1개당 건물이 1층씩 높아집니다**.
- **건물 클릭 편집**: 3D 건물을 클릭해 해당 저장소의 파일·README를 열람·수정하고 바로 커밋·푸시할 수 있습니다.
- **말로 지휘하기**: `"클로드 포지로 가"`, `"코덱스 디바이스 링크 가서 슬랙 열어"`, `"다들 회의하자"`처럼 자연어로 드론 이동과 작업 실행을 동시에 지시합니다.

### 4. 허브 화면과 센티넬 보안 모드
- **오브 (감성 대화 · 원탭 음성 컴패니언)**: 유동 3D 리본 구체가 커서에 반응하며, 오브를 **클릭 한 번**으로 오프라인 Whisper 음성 대화를 즉시 시작/종료하는 집중형 대화 모드입니다.
- **기능 소개**: “너 기능 뭐있어”라고 하면 에이전트 드론들이 3D 공간을 돌아다니며 기능을 설명합니다. “그만”이나 `Esc`로 멈춥니다.
- **손·얼굴 제스처**: 카메라를 켜면 검지로 가리키고 꼬집어서 누를 수 있습니다. 영상은 이 Mac 안에서만 처리합니다. 승인·삭제·커밋 버튼은 손짓으로 눌리지 않습니다. 인식 모델(12MB)은 처음 켤 때 한 번 받습니다.
- **센티넬 보안 모드**를 켜면 메뉴가 사라지고 센티넬만 나타납니다. 로봇을 클릭해 명령을 입력하세요. Mac을 조작할 때는 작은 센티넬이 작업 위치 근처로 이동합니다. `Esc` 또는 우클릭으로 관제 화면을 열고 **보안 모드 종료**를 누르면 허브로 돌아옵니다. 보안 모드 설정은 재시작 후에도 유지됩니다.
- **3D 공간 (NEXUS & GitHub 스카이라인 시티)** / **비전 (실시간 웹캠 분석 & 손바닥 발화 중단 제스처)**
- **플로팅 오브 펫 (`⌘⇧P`)**: 메인 창을 축소하면 데스크톱 위에 떠 있는 미니 오브 펫으로 전환되며, `Esc` 키로 대기/깨우기 상태를 토글합니다.

### 5. 하이브리드 로컬 브레인 · 오프라인 음성 · 비전
- **Ollama 로컬 LLM 자동 감지**: 설치된 채팅/멀티모달 모델(`gemma4:12b` 등)을 자동 탐색하고 `think: false` 및 `keep_alive` 최적화로 빠르게 응답합니다.
- **Vision Privacy Guard**: 화면·웹캠 비전 분석을 로컬 모델에서만 처리하도록 제한할 수 있습니다.
- **오프라인 Whisper STT & 한국어 TTS**: `@huggingface/transformers` 기반 로컬 음성 인식(침묵 환각 필터 포함), macOS 한국어 음성(`say -v Yuna`), 화자 성문(Voice ID)을 지원합니다.
- **Mac 제어 & 데스크톱 파일럿**: 자연어로 앱 실행/전환, URL 열기, 타이머, 클립보드, 화면 캡처, 한국어 텍스트 붙여넣기 입력을 안전하게 실행합니다.

### 6. 진짜 개인 비서화 4종 팩 (GitHub MCP · Apple 일상 앱 · 능동 루틴 · 문서 인박스)
- **원클릭 GitHub MCP 도구함 (`mcpCatalog.ts`)**: `supermemoryai/apple-mcp`, `microsoft/playwright-mcp`, `upstash/context7-mcp`, `steipete/macos-automator-mcp`, `zcaceres/fetch-mcp`, `modelcontextprotocol/servers` (Memory Graph · Sequential Thinking), `microsoft/markitdown`, `screenpipe/screenpipe`를 JSON 편집 없이 스위치 ON/OFF로 전 에이전트에 동시 장착합니다.
- **네이티브 Apple 일상 비서 (`apple.ts`)**: Google OAuth 설정 없이도 macOS **Apple 캘린더 · 미리알림 · 메모**를 자연어(`"내일 오후 3시 팀 미팅 캘린더에 잡아줘"`, `"할 일에 과제 제출 추가해 줘"`)와 MCP 도구로 즉시 제어합니다.
- **스마트 클립보드 & Heartbeat 능동 루틴 (`proactive.ts`)**: ⌘C 복사 시 링크·에러 로그·일정·영문 글을 로컬에서 판별해 원클릭 제안을 띄우고(비밀번호·API 키·OTP 자동 차단), `"매일 아침 8시 30분에 오늘 일정 브리핑해 줘"` 같은 자연어 반복 루틴을 백그라운드에서 자동 실행합니다.
- **드래그 & 드롭 문서 인박스 (`docInbox.ts`)**: PDF·PPTX·DOCX·XLSX·코드·이미지를 메인 창 또는 플로팅 펫에 끌어다 놓으면 로컬 추출 → AI 요약 → SQLite 뇌 DB · Obsidian 저장 + 문서 Q&A를 원스톱 처리합니다.

### 7. 링크 볼트 · 시각적 브리핑 · 인라인 승인 · 외부 연동
- **Threads / Instagram 링크 볼트**: 공유한 링크의 메타데이터와 본문을 크롤러 UA로 추출해 자동 요약·자료화하고 뇌 DB와 Obsidian에 적재합니다.
- **시각적 브리핑**: 수집된 뉴스, Git 활동, 세션 요약, 차트 카드를 한눈에 보는 브리핑 대시보드를 제공합니다.
- **채팅 내 인라인 승인**: 권한이 필요한 이유, 위험도 설명, 줄 단위 Unified Diff를 채팅 카드 안에 표시해 즉시 승인/거부/세션 허용할 수 있습니다.
- **외부 연동**: Obsidian 볼트 자동 연결, Google Workspace 5종(Gmail · Drive · Calendar · Docs · Sheets) OAuth PKCE 연동, GitHub(`gh CLI` / PAT) 연동, 로컬 네트워크 모바일 원격 콘솔을 지원합니다.

---

## 빠른 시작 (macOS)

### 요구 사항
- **Node.js 20+** (Electron 45 내장 Node 22+ 사용)
- **에이전트 CLI** (선택, 설치된 에이전트만 자동 활성화): Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), Kiro (`kiro-cli`)
- **선택 도구**: [Ollama](https://ollama.com/) (로컬 LLM/비전), [GitHub CLI (`gh`)](https://cli.github.com/) (3D 깃허브 스카이라인 자동 연동), `uv` (Google Workspace MCP 연동)

### 설치 및 실행

```bash
git clone https://github.com/hongseongug812-ui/acp-hub.git
cd acp-hub

# (선택) macOS 환경 점검 및 초기 빌드 스크립트
zsh scripts/setup-mac.sh

# 의존성 설치 및 실행
npm install
npm start          # esbuild 번들링 + Electron 실행
```

### 개발 및 테스트 명령어

```bash
npm run build      # 메인/프리로드/테스트/3D space.js 번들링
npm run typecheck  # TypeScript 정적 타입 검사 (tsc --noEmit)
npm test           # 목 에이전트 + SQLite FTS5 + 정책/링크/뉴스 통합 테스트 (48 tests)
npm run dist:mac   # macOS .dmg 패키징
npm run dist:win   # Windows NSIS 패키징
```

---

## 주요 단축키

| 단축키 | 동작 |
|---|---|
| `⌘⇧Space` | ACP Hub 창 열기 / 닫기 (트레이 상주) |
| `Enter` / `Shift+Enter` | 메시지 즉시 전송 / 줄바꿈 |
| `⌘K` | 명령 팔레트 |
| `1` ~ `6` | 3D NEXUS 구역 카메라 이동 |
| `F` | 3D 자유 비행 모드 (`WASD`, `Space` 상승, `Shift` 가속, `Esc` 복귀) |
| `Esc` (펫 창) | 플로팅 오브 펫 대기 / 깨우기 토글 |

---

## 프로젝트 구조

```text
acp-hub/
├── src/
│   ├── core/                 # Electron 비종속 코어 엔진 (Node 단독 테스트 가능)
│   │   ├── hub.ts            # ACP 세션·라우팅·이벤트·클라이언트 요청 허브
│   │   ├── agentProcess.ts   # 에이전트 프로세스 관리 + stdio ACP 연결
│   │   ├── council.ts        # 멀티 에이전트 5단계 협업 회의 엔진
│   │   ├── orchestrator.ts   # 작업 오케스트레이션 및 역할 라우팅
│   │   ├── builder.ts        # 아이디어 분석·분해 프로젝트 빌더
│   │   ├── evolution.ts      # 자가 발전 스케줄러 + SQLite FTS5 통합 뇌 DB
│   │   ├── brain.ts          # Ollama 하이브리드 로컬 LLM / 비전 브레인
│   │   ├── news.ts           # 개발·AI 뉴스 레이더 수집 및 카테고리 분류
│   │   ├── links.ts          # Threads · Instagram · 웹 링크 수집 및 자료화
│   │   ├── knowledge.ts      # 세션 지식 추출 및 Obsidian 볼트 동기화
│   │   ├── memory.ts         # 에피소드 메모리 저장 및 회상
│   │   ├── briefing.ts       # 시각적 일일 브리핑 생성기
│   │   ├── github.ts         # GitHub 저장소·커밋·파일 편집 (3D 스카이라인 데이터)
│   │   ├── google.ts         # Google Workspace OAuth PKCE 연동
│   │   ├── quotas.ts         # Claude / Codex 구독 잔여량 및 리셋 시각 추적
│   │   ├── voice.ts          # 오프라인 Whisper STT · 한국어 TTS · Voice ID
│   │   ├── mac.ts / macMcp.ts# macOS 제어 명령 검증 및 에이전트용 HTTP MCP 서버
│   │   ├── pilot.ts          # 화면 캡처 · GUI 클릭 · 한국어 클립보드 입력
│   │   ├── remote.ts         # 로컬 모바일 원격 제어 게이트웨이
│   │   ├── policy.ts         # 읽기/쓰기/명령 정책 엔진 (allow · ask · deny)
│   │   ├── security.ts       # 프롬프트 인젝션 방어 · 시크릿 마스킹
│   │   ├── approvals.ts      # 승인 대기열 및 세션 단위 허용 관리
│   │   ├── checkpoint.ts     # Git 스냅샷 생성 및 자동 롤백
│   │   ├── guards.ts         # 무한 루프 감지 · 비용/시간 한도 가드
│   │   └── diff.ts / store.ts / terminals.ts / config.ts / skills.ts / types.ts
│   ├── main/
│   │   ├── main.ts           # Electron 메인 프로세스, IPC(130+ 핸들러), 트레이, 펫 창
│   │   ├── preload.ts        # 안전한 ContextBridge API 노출
│   │   └── activity.ts       # 활성 앱·유휴 시간 감지
│   └── renderer/
│       └── space.ts          # Three.js 3D NEXUS + GitHub Skyline City (→ renderer/space.js)
├── renderer/                 # 프레임워크 없는 경량 프론트엔드 UI & 플로팅 펫 UI
├── scripts/                  # esbuild 빌드 및 macOS 초기 설정 스크립트
├── build/                    # macOS 앱 아이콘
└── test/                     # 목 에이전트 + E2E 통합 테스트 스위트
```

---

## 보안 및 데이터 프라이버시

센티넬은 이 Mac의 Glimmer 또는 Ollama로 대화하고 화면 분석에는 로컬 Ollama를 사용합니다. 보안 모드에서는 새 ACP 에이전트 요청과 클라우드 모델 대체 호출을 차단합니다. 모드를 바꾸면 실행 중인 Pilot을 중단합니다. 이미 전송된 에이전트 작업과 뉴스·링크·원격 연동 등의 네트워크 기능은 별도로 관리됩니다.

- **런타임 데이터 완전 분리**: 설정, OAuth 토큰, GitHub 토큰, `evolution.sqlite`, 대화 트랜스크립트, 감사 로그(`audit.jsonl`)는 프로젝트 폴더가 아닌 `~/Library/Application Support/acp-hub/hub/`에 `0600` 권한으로 저장됩니다.
- **경로·명령 차단 목록**: `.env*`, `*.pem`, `*.key`, `.ssh/`, `.aws/` 등 민감 경로와 `rm -rf`, `sudo`, `git push --force`, `curl | sh` 같은 파괴적 명령을 심볼릭 링크 해석 후 차단합니다.
- **자동 Git 체크포인트**: 자율 모드(`project-auto`)에서 턴 시작 전 Git 스냅샷을 자동 생성해 이상 변경 시 즉시 복원할 수 있습니다.
- **루프 & 예산 가드**: 동일 도구 4회 반복 또는 턴당 150회 초과 호출 시 자동 취소하며, 승인 타임아웃(300초)과 세션별 허용 해제를 지원합니다.

---

## 라이선스

Private / Personal Project — 개인 연구 및 개발용으로 제작되었습니다.
