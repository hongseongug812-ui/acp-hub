#!/bin/zsh
# ACP Hub 맥 설정: 에이전트 CLI 설치 확인, Gemini CLI 설치, 앱 의존성 설치·빌드
# 사용: cd ~/Desktop/acp-hub && zsh scripts/setup-mac.sh
set -u
cd "$(dirname "$0")/.."

ok()   { print -P "%F{green}✓%f $1"; }
warn() { print -P "%F{yellow}!%f $1"; }
fail() { print -P "%F{red}✗%f $1"; }

print "── 1. Node.js"
if ! command -v node >/dev/null; then
  fail "node가 없음. https://nodejs.org 에서 LTS 설치 후 다시 실행 (또는 brew install node)"
  exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if (( major < 20 )); then fail "Node $(node -v) — 20 이상 필요"; exit 1; fi
ok "node $(node -v)"

print "\n── 2. Antigravity CLI (Google)"
# 개인 Google 계정의 Gemini CLI 로그인은 2026-06-18에 종료됨. Google 에이전트는 Antigravity CLI(agy acp)로 쓴다.
if command -v agy >/dev/null; then
  ok "agy 설치됨"
  agy acp --help >/dev/null 2>&1 && ok "agy acp 지원 확인" || warn "이 버전 agy에 acp가 없음. Antigravity CLI를 최신으로 업데이트"
else
  warn "agy 없음 — https://antigravity.google/docs/getting-started?tab=cli 에서 Antigravity CLI 설치 후 다시 실행"
fi
command -v gemini >/dev/null && print "  (참고) Gemini CLI는 유료 Gemini API 키가 있을 때만 쓸 수 있음. 회의 기본 참석자에서는 빠짐"

print "\n── 3. 다른 에이전트"
command -v claude   >/dev/null && ok "Claude Code (claude)" || warn "claude 없음 — npm i -g @anthropic-ai/claude-code 후 claude 로그인"
command -v codex    >/dev/null && ok "Codex (codex)"       || warn "codex 없음 — npm i -g @openai/codex 후 codex 로그인 (ACP 어댑터는 허브가 npx로 실행)"
command -v kiro-cli >/dev/null && ok "Kiro (kiro-cli)"     || warn "kiro-cli 없음 — https://kiro.dev/docs/cli 에서 설치 후 kiro-cli login"

command -v uvx >/dev/null && ok "uv (Gmail·Drive 연동용)" || print "  (선택) Gmail·Drive 연동을 쓰려면: brew install uv"

print "\n── 4. 앱 의존성 설치·빌드"
npm install --no-audit --no-fund && npm run build && ok "빌드 완료" || { fail "npm install/build 실패"; exit 1; }

print "\n── 5. 로그인"
if command -v agy >/dev/null; then
  read -q "?Antigravity 로그인(agy acp --login)을 지금 할까? 이미 했으면 n (y/n) " && { print; agy acp --login; }
  print
fi

print "\n끝. 실행: npm start"
print "회의에 참석시킬 에이전트는 앱 설정의 council.agents에서 바꿀 수 있음 (설치 안 된 에이전트는 자동 불참 처리)."
