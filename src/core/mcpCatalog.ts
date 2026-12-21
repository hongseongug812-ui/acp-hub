import * as fs from "node:fs";
import * as path from "node:path";
import type { SharedMcpServer } from "./types.js";

export type McpPresetCategory = "mac" | "browser" | "dev" | "docs" | "memory";

export interface McpPresetDef {
  id: string;
  name: string;
  repo: string;
  repoUrl: string;
  category: McpPresetCategory;
  badge: string;
  description: string;
  examples: string[];
  command: string;
  args: string[];
  requiresBin: string;
  installHint?: string;
  macOnly?: boolean;
  recommended?: boolean;
}

export interface McpPresetStatus extends McpPresetDef {
  enabled: boolean;
  binAvailable: boolean;
  ready: boolean;
}

/**
 * GitHub에서 검증된 개인 비서용 핵심 오픈소스 MCP 서버 카탈로그.
 * 켜면 개인 프로젝트(zone="personal")의 모든 에이전트(Claude·Codex·Antigravity·Kiro)에 자동 주입된다.
 */
export const GITHUB_MCP_PRESETS: McpPresetDef[] = [
  {
    id: "apple-mcp",
    name: "Apple 앱 MCP (메모·캘린더·미리알림·연락처·Mail)",
    repo: "supermemoryai/apple-mcp",
    repoUrl: "https://github.com/supermemoryai/apple-mcp",
    category: "mac",
    badge: "macOS 일상",
    description: "Google OAuth 없이도 내 Mac의 Apple 메모·미리알림·캘린더·연락처·메일을 에이전트가 직접 조회·관리합니다.",
    examples: ["내일 오후 3시 팀 미팅 Apple 캘린더에 등록해 줘", "최근 메모에서 회의록 찾아서 정리해 줘"],
    command: "npx",
    args: ["-y", "apple-mcp"],
    requiresBin: "npx",
    macOnly: true,
    recommended: true,
  },
  {
    id: "playwright",
    name: "Playwright 브라우저 자율 조작 MCP",
    repo: "microsoft/playwright-mcp",
    repoUrl: "https://github.com/microsoft/playwright-mcp",
    category: "browser",
    badge: "웹 자동화",
    description: "Microsoft 공식 브라우저 MCP. 에이전트가 실제 웹 브라우저를 열고 접근성 스냅샷 기반으로 검색·클릭·폼 입력·가격 비교·E2E 테스트를 수행합니다.",
    examples: ["브라우저로 GitHub 트렌딩 열어서 오늘 AI 레포 5개 비교해 줘", "내 로컬 웹앱 버튼 클릭 흐름 테스트해 줘"],
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    requiresBin: "npx",
    recommended: true,
  },
  {
    id: "context7",
    name: "Context7 최신 공식 문서 MCP",
    repo: "upstash/context7-mcp",
    repoUrl: "https://github.com/upstash/context7-mcp",
    category: "dev",
    badge: "코딩 필수",
    description: "React·Next.js·Electron·TypeScript 등 최신 라이브러리 공식 문서를 실시간 주입해 구버전 API 오류를 없앱니다.",
    examples: ["최신 Electron 45 기준으로 context7 문서 확인해서 구현해 줘", "Next.js App Router 최신 공식 패턴으로 리팩터링해 줘"],
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@latest"],
    requiresBin: "npx",
    recommended: true,
  },
  {
    id: "macos-automator",
    name: "macOS Automator (AppleScript · JXA)",
    repo: "steipete/macos-automator-mcp",
    repoUrl: "https://github.com/steipete/macos-automator-mcp",
    category: "mac",
    badge: "고급 Mac 제어",
    description: "AppleScript와 JXA 스크립트를 통해 창 배치, Finder 정리, Keynote/Mail/Music 등 Mac 전역 자동화를 실행합니다.",
    examples: ["열려 있는 창들을 좌우 분할로 깔끔하게 정리해 줘", "다운로드 폴더에서 PDF만 모아 정리해 줘"],
    command: "npx",
    args: ["-y", "--package", "@steipete/macos-automator-mcp", "macos-automator-mcp"],
    requiresBin: "npx",
    macOnly: true,
  },
  {
    id: "web-fetch",
    name: "Web Fetch 마크다운 수집 MCP",
    repo: "zcaceres/fetch-mcp",
    repoUrl: "https://github.com/zcaceres/fetch-mcp",
    category: "browser",
    badge: "웹 리서치",
    description: "웹 문서·기술 블로그·API 스펙 URL을 깔끔한 마크다운으로 변환해 에이전트 컨텍스트에 바로 공급합니다.",
    examples: ["이 기술 블로그 글 본문 읽고 핵심 아키텍처만 요약해 줘"],
    command: "npx",
    args: ["-y", "mcp-fetch-server"],
    requiresBin: "npx",
    recommended: true,
  },
  {
    id: "memory-graph",
    name: "Knowledge Graph 장기 기억 MCP",
    repo: "modelcontextprotocol/servers",
    repoUrl: "https://github.com/modelcontextprotocol/servers",
    category: "memory",
    badge: "지식 그래프",
    description: "Anthropic 공식 엔티티-관계 지식 그래프 서버. 사람·프로젝트·선호·관계를 구조화해 모든 에이전트가 공유합니다.",
    examples: ["내 팀원 역할과 진행 중인 프로젝트 관계를 지식 그래프에 기록해 줘"],
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    requiresBin: "npx",
  },
  {
    id: "sequential-thinking",
    name: "Sequential Thinking 단계별 추론 MCP",
    repo: "modelcontextprotocol/servers",
    repoUrl: "https://github.com/modelcontextprotocol/servers",
    category: "dev",
    badge: "심층 추론",
    description: "복잡한 설계·디버깅·기획 문제를 구조화된 사고 단계로 분해·검증하며 해결하는 공식 추론 MCP 서버입니다.",
    examples: ["이 복잡한 아키텍처 트레이드오프를 단계별로 검증해서 설계해 줘"],
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    requiresBin: "npx",
  },
  {
    id: "markitdown",
    name: "Microsoft MarkItDown 문서 변환 MCP",
    repo: "microsoft/markitdown",
    repoUrl: "https://github.com/microsoft/markitdown",
    category: "docs",
    badge: "문서 변환",
    description: "PDF·PPT·Word·Excel을 마크다운으로 변환하는 Microsoft 공식 MCP (참고: ACP Hub 내장 문서 인박스는 uvx 없이도 바로 동작합니다).",
    examples: ["이 PPTX/PDF 문서를 마크다운으로 변환해서 분석해 줘"],
    command: "uvx",
    args: ["markitdown-mcp"],
    requiresBin: "uvx",
    installHint: "brew install uv (설치 없이도 내장 문서 인박스 사용 가능)",
  },
  {
    id: "screenpipe",
    name: "Screenpipe 화면·오디오 영구 기억 MCP",
    repo: "screenpipe/screenpipe",
    repoUrl: "https://github.com/screenpipe/screenpipe",
    category: "memory",
    badge: "화면 기억",
    description: "로컬 화면 OCR과 오디오 기록을 검색하는 Rewind 대안 오픈소스. '아까 내가 봤던 에러/영상 뭐였지?'를 기억합니다.",
    examples: ["방금 1시간 전에 크롬에서 봤던 라이브러리 이름 찾아줘"],
    command: "npx",
    args: ["-y", "screenpipe-mcp@latest"],
    requiresBin: "screenpipe",
    installHint: "https://screenpi.pe 또는 brew install mediar-ai/tap/screenpipe",
  },
];

export const RECOMMENDED_PRESET_IDS = GITHUB_MCP_PRESETS.filter((p) => p.recommended).map((p) => p.id);

export function hasBinaryOnPath(bin: string, envPath = process.env.PATH ?? ""): boolean {
  if (!bin) return false;
  if (path.isAbsolute(bin)) return fs.existsSync(bin);
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      /* continue */
    }
  }
  return false;
}

export function listMcpPresetStatuses(
  enabledMap: Record<string, boolean> | undefined,
  platform = process.platform,
  checkBin: (bin: string) => boolean = hasBinaryOnPath,
): McpPresetStatus[] {
  return GITHUB_MCP_PRESETS.filter((p) => !p.macOnly || platform === "darwin").map((p) => {
    const enabled = Boolean(enabledMap?.[p.id]);
    const binAvailable = checkBin(p.requiresBin) && (p.command === p.requiresBin || checkBin(p.command));
    return {
      ...p,
      enabled,
      binAvailable,
      ready: enabled && binAvailable,
    };
  });
}

export function buildPresetMcpServers(
  enabledMap: Record<string, boolean> | undefined,
  platform = process.platform,
  checkBin: (bin: string) => boolean = hasBinaryOnPath,
): SharedMcpServer[] {
  return listMcpPresetStatuses(enabledMap, platform, checkBin)
    .filter((p) => p.ready)
    .map((p) => ({
      name: `gh_${p.id.replace(/[^a-z0-9_]/gi, "_")}`,
      command: p.command,
      args: [...p.args],
      env: [],
    }));
}
