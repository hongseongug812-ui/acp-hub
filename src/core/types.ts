import type { EngineStatus } from "./localEngines.js";
import type { Model3dJob } from "./studio3d.js";
import type { BrainConfig } from "./brain.js";
import type { ProjectBlueprint } from "./builder.js";
import type { IngestedDoc } from "./docInbox.js";
import type { EvolutionConfig, EvolutionCycleLog, EvolutionStatus } from "./evolution.js";
import type { SavedLink } from "./links.js";
import type { PilotState } from "./pilot.js";
import type { HeartbeatRoutine, ProactiveConfig, ProactiveSuggestion } from "./proactive.js";
import type { AgentQuotaSnapshot } from "./quotas.js";
import type { RemoteConfig } from "./remote.js";
import type { SecurityConfig } from "./security.js";
import type { VoiceConfig } from "./voice.js";

export type Decision = "allow" | "ask" | "deny";

export interface AgentDef {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * 세션 시작 직후 강제할 에이전트 권한 모드 (session/set_mode).
   * 에이전트가 자체 판단으로 도구를 실행하는 모드(auto, bypassPermissions 등)면
   * 허브 승인 게이트를 거치지 않으므로, 매번 권한을 묻는 모드를 지정해야 한다.
   */
  sessionMode?: string;
}

export interface ProjectDef {
  id: string;
  name: string;
  root: string;
  defaultAgent: string;
  /** 프로젝트 규칙·스택·주의사항. 세션 시작 시 systemPrompt로 주입 */
  profile: string;
  /** 회사 등 격리 영역. 다른 프로젝트의 결정 로그·메모리를 주입하지 않음 */
  zone: "personal" | "work";
}

export interface PolicyConfig {
  /** 프로젝트 루트 안 파일 읽기 */
  readInside: Decision;
  /** 프로젝트 루트 밖 파일 읽기 */
  readOutside: Decision;
  /** 파일 쓰기 (루트 안). 루트 밖 쓰기는 항상 deny */
  write: Decision;
  /** 명령 실행 기본값 */
  execute: Decision;
  /** 자동 승인할 명령 (정규식). 셸 메타문자가 있으면 ask로 내려감 */
  autoApproveCommands: string[];
  /** 자동 승인 패턴에 맞아도 사람 확인으로 내릴 명령 (정규식). 파일을 쓰거나 외부 프로그램을 실행하는 인자 */
  autoApproveExclude: string[];
  /** 무조건 차단할 명령 (정규식) */
  denyCommands: string[];
  /** 접근 차단 경로 패턴 (basename 글롭 또는 '/'로 끝나는 디렉터리 이름) */
  denyPaths: string[];
  /** 승인 대기 타임아웃(초). 초과 시 거부 */
  approvalTimeoutSec: number;
}

export interface BudgetConfig {
  /** 하루 총 비용 한도 (USD). 0이면 무제한 */
  dailyUsd: number;
  /** 세션당 비용 한도 (USD). 0이면 무제한 */
  sessionUsd: number;
  /** 프롬프트 한 턴 최대 시간(분) */
  maxTurnMinutes: number;
}

export interface LoopGuardConfig {
  /** 같은 도구 호출(종류+입력)이 한 턴에서 이 횟수 이상 반복되면 중단 */
  maxRepeat: number;
  /** 한 턴의 도구 호출 총량 한도 */
  maxToolCallsPerTurn: number;
}

export interface BriefingConfig {
  enabled: boolean;
  /** HH:MM (로컬 시간) */
  time: string;
  /** 선택: Slack Incoming Webhook URL */
  slackWebhookUrl?: string;
}

export interface CouncilConfig {
  /** 회의 참석 에이전트 id. 실행에 실패한 에이전트는 빠지고 회의는 계속된다 */
  agents: string[];
  /** 합의안을 정리하는 사회자 에이전트 id */
  moderator: string;
  /** 토론 라운드 수 (제안 1회 + 상호 비판 n-1회) */
  rounds: number;
  /** 실행 후 교차 검토에서 문제가 나오면 고치는 횟수 */
  fixRounds: number;
}

/** ACP session/new의 mcpServers 항목과 같은 형식 */
export type SharedMcpServer =
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };

export interface IntegrationsConfig {
  /** 옵시디언 볼트 폴더를 파일 MCP로 연결 (노트 읽기·검색·작성). vaultPath가 비면 자동 감지 */
  obsidian: { enabled: boolean; vaultPath: string };
  /**
   * Gmail·Drive·Calendar·Docs·Sheets (workspace-mcp, uvx로 실행).
   * Google Cloud에서 만든 OAuth 클라이언트 ID/시크릿이 있어야 켜진다.
   */
  google: { enabled: boolean; clientId: string; clientSecret: string; tools: string };
}

export interface HubConfig {
  configVersion?: number;
  userProfile: string;
  /**
   * ask: 정책대로 묻는다.
   * project-auto: git 체크포인트가 만들어진 턴에서 프로젝트 안 쓰기·명령·삭제를 묻지 않는다.
   *   차단 목록, 프로젝트 밖 경로, 네트워크, 분류 불가 도구는 그대로 정책을 따른다.
   */
  autonomy: "ask" | "project-auto";
  /** 개인 프로젝트 세션에 공통으로 붙일 MCP 서버 (예: Tripo 3D) */
  sharedMcpServers: SharedMcpServer[];
  /** 원클릭 GitHub MCP 도구함 프리셋 ON/OFF 맵 (id → enabled) */
  mcpPresets: Record<string, boolean>;
  /** 내장 연동. 켜면 개인 프로젝트 세션의 에이전트에게 MCP 도구로 붙는다 */
  integrations: IntegrationsConfig;
  council: CouncilConfig;
  agents: AgentDef[];
  projects: ProjectDef[];
  policy: PolicyConfig;
  budget: BudgetConfig;
  loopGuard: LoopGuardConfig;
  checkpoint: { enabled: boolean };
  briefing: BriefingConfig;
  security: SecurityConfig;
  brain: BrainConfig;
  voice: VoiceConfig;
  remote: RemoteConfig;
  evolution: EvolutionConfig;
  proactive: ProactiveConfig;
  engines: EnginesConfig;
}

export interface EnginesConfig {
  /** Glimmer를 이만큼(분) 안 쓰면 끈다. 0이면 끄지 않는다. */
  glimmerIdleMinutes: number;
  /** 완성한 3D 모델을 저장할 폴더. 비우면 ~/ACP-Lab/3d-models */
  model3dDir: string;
}

export interface SessionMeta {
  id: string; // ACP sessionId
  projectId: string;
  agentId: string;
  title: string;
  latestRequest?: string;
  createdAt: string;
  updatedAt: string;
  costUsd: number;
  status: "idle" | "running" | "closed" | "error";
}

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

export type TranscriptEntry =
  | { t: string; type: "user"; text: string }
  | { t: string; type: "agent"; text: string }
  | { t: string; type: "thought"; text: string }
  | { t: string; type: "tool"; toolCallId: string; title: string; kind?: string; status?: string }
  | { t: string; type: "plan"; entries: PlanEntry[] }
  | { t: string; type: "system"; text: string };

export interface AuditEntry {
  t: string;
  sessionId: string;
  projectId: string;
  action: "mac" | "fs.read" | "fs.write" | "terminal" | "permission" | "checkpoint" | "restore" | "cancel" | "budget" | "loop" | "security" | "pilot" | "memory" | "voice" | "remote";
  target: string;
  decision: Decision | "approved" | "approved_session" | "rejected" | "timeout" | "cancelled" | "info";
  reason: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  projectId: string;
  kind: "mac" | "fs.read" | "fs.write" | "terminal" | "permission" | "pilot";
  summary: string;
  /** 왜 이 동작에 사용자 승인이 필요한지 자동 설명 */
  reason?: string;
  detail: string;
  /** detail 표시 방식. diff면 +/- 줄을 색으로 구분 */
  format?: "text" | "diff";
  /** '이 세션 동안 허용'을 고를 수 있는지 (같은 대상 정확히 일치할 때만 재사용) */
  grantable?: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  projectId: string;
  sha: string;
  ref: string;
  createdAt: string;
  note: string;
}

export interface DecisionLog {
  id: string;
  projectId: string;
  text: string;
  createdAt: string;
}

export interface CouncilMember {
  agentId: string;
  name: string;
  status: "joining" | "idle" | "thinking" | "working" | "absent";
  sessionId?: string;
  /** 실행 단계 세션 (실시간 발언 표시용) */
  execSessionId?: string;
  lastMessage?: string;
}

export interface CouncilTask {
  id: string;
  agentId: string;
  title: string;
  instructions: string;
  dependsOn?: string[];
  status: "pending" | "running" | "done" | "failed";
  result?: string;
}

export interface CouncilState {
  id: string;
  projectId: string;
  goal: string;
  phase: "gathering" | "proposing" | "debating" | "consensus" | "executing" | "reviewing" | "fixing" | "concluding" | "done" | "failed" | "cancelled";
  round: number;
  members: CouncilMember[];
  plan?: { summary: string; risks: string[]; kind: "work" | "answer" };
  tasks: CouncilTask[];
  review?: string;
  /** 사용자에게 전하는 최종 결론 (첫 줄 한 문장 + 근거 + 확인할 점) */
  conclusion?: string;
  /** 앞 회의에 이어서 묻는 후속 회의면 그 회의 id와 요약 */
  parent?: { id: string; goal: string; conclusion: string };
  error?: string;
  log: Array<{ t: string; agentId: string; phase: CouncilState["phase"]; text: string }>;
  createdAt: string;
  updatedAt: string;
}

export type HubEvent =
  | { type: "securityMode"; enabled: boolean }
  | { type: "session"; session: SessionMeta }
  | { type: "transcript"; sessionId: string; entry: TranscriptEntry }
  | { type: "agentChunk"; sessionId: string; text: string }
  | { type: "plan"; sessionId: string; entries: PlanEntry[] }
  | { type: "council"; council: CouncilState }
  | { type: "approval"; request: ApprovalRequest }
  | { type: "approvalResolved"; id: string; result: string }
  | { type: "audit"; entry: AuditEntry }
  | { type: "budget"; todayUsd: number; dailyUsd: number }
  | { type: "pilot"; pilot: PilotState }
  | { type: "voice"; state: "idle" | "listening" | "speaking" | "transcribing"; text?: string; progress?: number }
  | { type: "linkSaved"; link: SavedLink }
  | { type: "blueprint"; blueprint: ProjectBlueprint }
  | { type: "quotas"; quotas: AgentQuotaSnapshot[] }
  | { type: "githubUpdated" }
  | { type: "evolution"; status: EvolutionStatus; cycle?: EvolutionCycleLog }
  | { type: "proactive"; suggestion: ProactiveSuggestion | null }
  | { type: "routines"; routines: HeartbeatRoutine[] }
  | { type: "docSaved"; doc: IngestedDoc }
  | { type: "engines"; engines: EngineStatus[] }
  | { type: "models3d"; jobs: Model3dJob[] }
  | { type: "model3dFinished"; job: Model3dJob }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string };
