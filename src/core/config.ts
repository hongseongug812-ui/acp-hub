import * as fs from "node:fs";
import * as path from "node:path";
import type { HubConfig } from "./types.js";
import { defaultBrainConfig } from "./brain.js";
import { defaultEvolutionConfig } from "./evolution.js";
import { defaultProactiveConfig } from "./proactive.js";
import { defaultRemoteConfig } from "./remote.js";
import { defaultSecurityConfig } from "./security.js";
import { writeJsonAtomic } from "./store.js";
import { defaultVoiceConfig } from "./voice.js";

export const CONFIG_VERSION = 3;

export function defaultConfig(): HubConfig {
  return {
    configVersion: CONFIG_VERSION,
    autonomy: "project-auto",
    sharedMcpServers: [],
    mcpPresets: {},
    integrations: {
      obsidian: { enabled: true, vaultPath: "" },
      google: { enabled: false, clientId: "", clientSecret: "", tools: "gmail drive calendar docs sheets" },
    },
    council: { agents: ["claude", "codex", "antigravity", "kiro"], moderator: "claude", rounds: 2, fixRounds: 1 },
    userProfile:
      "한국어로 간결하게 답한다. 확인된 사실과 추정을 구분한다. 실행하지 않은 테스트를 통과했다고 말하지 않는다.",
    agents: [
      {
        id: "claude",
        name: "Claude Code",
        command: "npx",
        args: ["-y", "@agentclientprotocol/claude-agent-acp"],
        sessionMode: "default",
      },
      {
        id: "codex",
        name: "Codex",
        command: "npx",
        args: ["-y", "@agentclientprotocol/codex-acp"],
      },
      {
        // 개인 Google 계정 로그인은 2026-06-18부터 Gemini CLI에서 막힘 → Antigravity CLI로 대체
        id: "antigravity",
        name: "Antigravity",
        command: "agy",
        args: ["acp"],
      },
      {
        // 유료 Gemini API 키가 있을 때만 동작 (env에 GEMINI_API_KEY 지정)
        id: "gemini",
        name: "Gemini CLI (API 키)",
        command: "gemini",
        args: ["--acp"],
      },
      {
        id: "kiro",
        name: "Kiro CLI",
        command: "kiro-cli",
        args: ["acp"],
      },
    ],
    projects: [],
    policy: {
      readInside: "allow",
      readOutside: "ask",
      write: "ask",
      execute: "ask",
      autoApproveCommands: [
        "^(ls|pwd|whoami|date)( |$)",
        "^git (status|diff|log|show|branch|rev-parse)( |$)",
        "^(npm|pnpm|yarn) (test|run (test|lint|typecheck|build))( |$)",
        "^(node|python3?|go|cargo|dotnet) --version$",
        "^(rg|grep) ",
        "^npx tsc --noEmit( |$)",
      ],
      autoApproveExclude: [
        "\\s--output(=|\\s|$)",
        "\\s--ext-diff\\b",
        "\\s--textconv\\b",
        "^rg\\b.*\\s--pre(-glob)?\\b",
        "^git branch\\b.*\\s(-[a-zA-Z]*[dDmMcCfu]\\b|--(delete|move|copy|force|set-upstream|set-upstream-to|unset-upstream|edit-description|track)\\b)",
      ],
      denyCommands: [
        "\\brm\\s+(-[a-zA-Z]*\\s+)*-[a-zA-Z]*([rR][a-zA-Z]*f|f[a-zA-Z]*[rR])",
        "\\bsudo\\b",
        "\\bgit\\s+push\\b.*(--force|\\s-f\\b|--force-with-lease)",
        "\\bgit\\s+reset\\s+--hard\\b",
        "\\bgit\\s+clean\\s+-[a-zA-Z]*f",
        "\\b(mkfs|diskutil\\s+erase)",
        "\\bdd\\s+if=",
        "(curl|wget)[^|]*\\|\\s*(ba|z)?sh",
        "\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b",
        "\\bTRUNCATE\\s+TABLE\\b",
        "chmod\\s+-R\\s+777",
        "\\.env\\b",
        "id_rsa|id_ed25519|\\.ssh/",
        "\\bsecurity\\s+find-(generic|internet)-password",
      ],
      denyPaths: [".env", ".env.*", "*.pem", "*.key", "*.p12", "id_rsa*", "id_ed25519*", ".ssh/", ".aws/", ".gnupg/", ".npmrc", ".netrc"],
      approvalTimeoutSec: 300,
    },
    budget: { dailyUsd: 10, sessionUsd: 3, maxTurnMinutes: 30 },
    loopGuard: { maxRepeat: 4, maxToolCallsPerTurn: 150 },
    checkpoint: { enabled: true },
    briefing: { enabled: true, time: "08:30" },
    security: defaultSecurityConfig(),
    brain: defaultBrainConfig(),
    voice: defaultVoiceConfig(),
    remote: defaultRemoteConfig(),
    evolution: defaultEvolutionConfig(),
    proactive: defaultProactiveConfig(),
    engines: { glimmerIdleMinutes: 30, model3dDir: "" },
  };
}

export function loadConfig(dataDir: string): HubConfig {
  const file = path.join(dataDir, "config.json");
  if (!fs.existsSync(file)) {
    const cfg = defaultConfig();
    fs.mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(file, cfg);
    return cfg;
  }
  const raw = migrateConfig(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<HubConfig>);
  const def = defaultConfig();
  // 누락된 키는 기본값으로 채움 (얕은 병합 + 정책/예산은 한 단계 더)
  return {
    ...def,
    ...raw,
    council: { ...def.council, ...(raw.council ?? {}) },
    integrations: {
      obsidian: { ...def.integrations.obsidian, ...(raw.integrations?.obsidian ?? {}) },
      google: { ...def.integrations.google, ...(raw.integrations?.google ?? {}) },
    },
    policy: { ...def.policy, ...(raw.policy ?? {}) },
    budget: { ...def.budget, ...(raw.budget ?? {}) },
    loopGuard: { ...def.loopGuard, ...(raw.loopGuard ?? {}) },
    checkpoint: { ...def.checkpoint, ...(raw.checkpoint ?? {}) },
    briefing: { ...def.briefing, ...(raw.briefing ?? {}) },
    security: { ...def.security, ...(raw.security ?? {}) },
    brain: { ...def.brain, ...(raw.brain ?? {}) },
    voice: {
      ...def.voice,
      ...(raw.voice ?? {}),
      sttEngine: (raw.voice?.sttEngine as string) === "browser" ? "local-whisper" : (raw.voice?.sttEngine ?? def.voice.sttEngine),
    },
    remote: {
      ...def.remote,
      ...(raw.remote ?? {}),
      telegram: { ...def.remote.telegram, ...(raw.remote?.telegram ?? {}) },
    },
    evolution: { ...def.evolution, ...(raw.evolution ?? {}) },
    mcpPresets: { ...def.mcpPresets, ...(raw.mcpPresets ?? {}) },
    proactive: { ...def.proactive, ...(raw.proactive ?? {}) },
    engines: { ...def.engines, ...(raw.engines ?? {}) },
  };
}

/**
 * 이전 버전 설정 파일을 현재 형식으로 올린다. 사용자가 바꾼 값은 건드리지 않는다.
 * v1 → v2: Gemini 실행 인자 --experimental-acp → --acp, Kiro 에이전트 추가
 * v2 → v3: Antigravity 추가, 회의 참석자의 gemini를 antigravity로 교체 (개인 계정 Gemini CLI 로그인 종료)
 */
export function migrateConfig(raw: Partial<HubConfig>): Partial<HubConfig> {
  let base: Partial<HubConfig> = raw;
  if ((raw.voice?.sttEngine as string | undefined) === "browser") {
    base = {
      ...raw,
      voice: {
        ...defaultVoiceConfig(),
        ...raw.voice,
        sttEngine: "local-whisper",
      },
    };
  }
  const version = base.configVersion ?? 1;
  if (version >= CONFIG_VERSION || !Array.isArray(base.agents)) return base;
  const agents = base.agents.map((a) =>
    a.id === "gemini" && a.command === "gemini" && a.args?.length === 1 && a.args[0] === "--experimental-acp" ? { ...a, args: ["--acp"] } : a,
  );
  if (!agents.some((a) => a.id === "kiro")) agents.push({ id: "kiro", name: "Kiro CLI", command: "kiro-cli", args: ["acp"] });
  if (!agents.some((a) => a.id === "antigravity")) agents.push({ id: "antigravity", name: "Antigravity", command: "agy", args: ["acp"] });
  const next: Partial<HubConfig> = { ...base, agents, configVersion: CONFIG_VERSION };
  if (base.council?.agents) {
    const ids = [...new Set(base.council.agents.map((id) => (id === "gemini" ? "antigravity" : id)))];
    next.council = { ...base.council, agents: ids };
  }
  for (const p of base.projects ?? []) if (p.defaultAgent === "gemini") p.defaultAgent = "antigravity";
  return next;
}

export function validateConfig(cfg: HubConfig): string[] {
  const errs: string[] = [];
  const agentIds = new Set<string>();
  for (const a of cfg.agents ?? []) {
    if (!a.id || !a.command) errs.push(`에이전트에 id/command 누락: ${JSON.stringify(a)}`);
    if (agentIds.has(a.id)) errs.push(`에이전트 id 중복: ${a.id}`);
    agentIds.add(a.id);
  }
  const projIds = new Set<string>();
  for (const p of cfg.projects ?? []) {
    if (!p.id || !p.root) errs.push(`프로젝트에 id/root 누락: ${p.name ?? "?"}`);
    if (projIds.has(p.id)) errs.push(`프로젝트 id 중복: ${p.id}`);
    projIds.add(p.id);
    if (p.root && !path.isAbsolute(p.root)) errs.push(`프로젝트 root는 절대경로여야 함: ${p.root}`);
    if (p.defaultAgent && !agentIds.has(p.defaultAgent)) errs.push(`프로젝트 ${p.id}의 defaultAgent가 없음: ${p.defaultAgent}`);
  }
  for (const re of [...(cfg.policy?.autoApproveCommands ?? []), ...(cfg.policy?.autoApproveExclude ?? []), ...(cfg.policy?.denyCommands ?? [])]) {
    try {
      new RegExp(re, "i");
    } catch {
      errs.push(`정규식 오류: ${re}`);
    }
  }
  if (!/^\d{2}:\d{2}$/.test(cfg.briefing?.time ?? "")) errs.push("briefing.time은 HH:MM 형식");
  const idle = cfg.engines?.glimmerIdleMinutes;
  if (idle !== undefined && !(Number.isFinite(idle) && idle >= 0)) errs.push("engines.glimmerIdleMinutes는 0 이상의 숫자");
  if (cfg.engines?.model3dDir && !path.isAbsolute(cfg.engines.model3dDir)) errs.push("engines.model3dDir는 절대경로여야 함");
  if (cfg.autonomy && cfg.autonomy !== "ask" && cfg.autonomy !== "project-auto") errs.push("autonomy는 ask 또는 project-auto");
  for (const id of cfg.council?.agents ?? []) if (!agentIds.has(id)) errs.push(`council.agents에 없는 에이전트: ${id}`);
  if (cfg.council?.moderator && !agentIds.has(cfg.council.moderator)) errs.push(`council.moderator가 없음: ${cfg.council.moderator}`);
  if (cfg.council && (!Number.isInteger(cfg.council.rounds) || cfg.council.rounds < 1 || cfg.council.rounds > 5)) errs.push("council.rounds는 1~5");
  for (const m of cfg.sharedMcpServers ?? []) if (!m.name) errs.push("sharedMcpServers 항목에 name 누락");
  return errs;
}

export function saveConfig(dataDir: string, cfg: HubConfig): void {
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error("설정 오류:\n" + errs.join("\n"));
  writeJsonAtomic(path.join(dataDir, "config.json"), cfg);
}
