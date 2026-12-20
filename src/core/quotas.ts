import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";

/**
 * 구독제 에이전트별 남은 사용량 추적기 (Claude Code · Codex · Antigravity · Kiro CLI · Gemini)
 * - 롤링 윈도우(5시간 / 일간 / 월간) 기준으로 각 에이전트의 사용 턴·추정 토큰·남은 %를 계산
 * - 로컬 CLI 세션 로그(~/.claude/projects, ~/.codex/sessions) 최근 활동 파일(읽기 전용) + ACP Hub 자체 사용 기록 합산
 * - 사용자 플랜 선택(Pro / Max / Plus 등) 및 /usage 기반 수동 % 보정(calibration) 지원
 */

export type QuotaWindow = "5h" | "daily" | "weekly" | "monthly";

export interface AgentQuotaPlan {
  agentId: string;
  planName: string;
  window: QuotaWindow;
  /** 윈도우당 기준 유닛(메시지/크레딧). 실제 서버 한도는 변동될 수 있으므로 추정 기준 + 보정 지원 */
  limitUnits: number;
  /** 사용자가 CLI /usage 등으로 직접 보정한 남은 퍼센트(0~100)와 보정 시각 */
  calibratedRemainingPct?: number;
  calibratedAt?: string;
  /** 다음 리셋 예정 시각(ISO) — 수동 입력 또는 윈도우 첫 활동 + 기간으로 계산 */
  resetAt?: string;
}

export interface AgentUsageEvent {
  t: number; // epoch ms
  agentId: string;
  units: number; // 보통 1턴 = 1~3유닛 (응답 크기/복잡도 가중)
  chars: number;
}

export interface AgentQuotaSnapshot {
  agentId: string;
  name: string;
  planName: string;
  window: QuotaWindow;
  windowLabel: string;
  limitUnits: number;
  usedUnits: number;
  remainingUnits: number;
  remainingPct: number; // 0~100
  resetAt: string;
  resetInText: string;
  source: "live-cli" | "calibrated+tracked" | "local-tracked";
  rateLimited: boolean;
}

export const DEFAULT_AGENT_PLANS: Record<string, Omit<AgentQuotaPlan, "agentId">> = {
  claude: { planName: "Claude Pro (5시간)", window: "5h", limitUnits: 45 },
  codex: { planName: "ChatGPT Plus (5시간)", window: "5h", limitUnits: 60 },
  antigravity: { planName: "Antigravity (5시간)", window: "5h", limitUnits: 80 },
  kiro: { planName: "Kiro Pro (월 500)", window: "monthly", limitUnits: 500 },
  gemini: { planName: "Gemini (일간)", window: "daily", limitUnits: 100 },
};

export const PLAN_PRESETS: Record<string, Array<{ label: string; planName: string; window: QuotaWindow; limitUnits: number }>> = {
  claude: [
    { label: "Pro (5시간 · 45)", planName: "Claude Pro (5시간)", window: "5h", limitUnits: 45 },
    { label: "Max 5x (5시간 · 225)", planName: "Claude Max 5x (5시간)", window: "5h", limitUnits: 225 },
    { label: "Max 20x (5시간 · 900)", planName: "Claude Max 20x (5시간)", window: "5h", limitUnits: 900 },
  ],
  codex: [
    { label: "Plus (5시간 · 60)", planName: "ChatGPT Plus (5시간)", window: "5h", limitUnits: 60 },
    { label: "Pro (5시간 · 300)", planName: "ChatGPT Pro (5시간)", window: "5h", limitUnits: 300 },
  ],
  antigravity: [
    { label: "Standard (5시간 · 80)", planName: "Antigravity Standard", window: "5h", limitUnits: 80 },
    { label: "Ultra (5시간 · 300)", planName: "Antigravity Ultra", window: "5h", limitUnits: 300 },
  ],
  kiro: [
    { label: "Free (월 50)", planName: "Kiro Free (월 50)", window: "monthly", limitUnits: 50 },
    { label: "Pro (월 500)", planName: "Kiro Pro (월 500)", window: "monthly", limitUnits: 500 },
    { label: "Pro+ (월 1000)", planName: "Kiro Pro+ (월 1000)", window: "monthly", limitUnits: 1000 },
  ],
  gemini: [
    { label: "Free (일간 100)", planName: "Gemini Free (일간)", window: "daily", limitUnits: 100 },
    { label: "Pro (일간 1000)", planName: "Gemini Pro (일간)", window: "daily", limitUnits: 1000 },
  ],
};

function windowMs(w: QuotaWindow): number {
  switch (w) {
    case "5h": return 5 * 3600_000;
    case "daily": return 24 * 3600_000;
    case "weekly": return 7 * 24 * 3600_000;
    case "monthly": return 30 * 24 * 3600_000;
  }
}

function windowLabel(w: QuotaWindow): string {
  switch (w) {
    case "5h": return "5시간 롤링";
    case "daily": return "일간";
    case "weekly": return "주간";
    case "monthly": return "월간";
  }
}

function formatResetIn(ms: number): string {
  if (ms <= 0) return "곧 리셋";
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `${mins}분 후 리셋`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m ? `${h}시간 ${m}분 후 리셋` : `${h}시간 후 리셋`;
  const d = Math.floor(h / 24);
  return `${d}일 ${h % 24}시간 후 리셋`;
}

interface QuotaStoreState {
  plans: Record<string, AgentQuotaPlan>;
  events: AgentUsageEvent[];
  rateLimitedUntil: Record<string, number>;
}

interface CodexLiveRateLimit {
  usedPercent: number;
  resetAtMs: number;
  windowMinutes: number;
  planType?: string;
}

/** Codex 세션 JSONL에서 서버가 실제로 기록한 rate_limits 스냅샷을 읽는다 (읽기 전용) */
function probeCodexLiveQuota(): CodexLiveRateLimit | undefined {
  try {
    const dir = path.join(os.homedir(), ".codex", "sessions");
    if (!fs.existsSync(dir)) return undefined;
    let latest: { file: string; mtimeMs: number } | undefined;
    const walk = (d: string, depth: number) => {
      if (depth > 4) return;
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.name.endsWith(".jsonl")) {
          try {
            const st = fs.statSync(full);
            if (!latest || st.mtimeMs > latest.mtimeMs) latest = { file: full, mtimeMs: st.mtimeMs };
          } catch { /* ignore */ }
        }
      }
    };
    walk(dir, 0);
    if (!latest) return undefined;
    // 최근 24시간 이내 파일만 유효
    if (Date.now() - latest.mtimeMs > 24 * 3600_000) return undefined;
    // tail 최대 256KB만 빠르게 읽기
    const stat = fs.statSync(latest.file);
    const readSize = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(latest.file, "r");
    try {
      fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes("rate_limits")) continue;
      try {
        const obj = JSON.parse(line) as {
          payload?: {
            rate_limits?: {
              primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              plan_type?: string;
            };
          };
        };
        const rl = obj.payload?.rate_limits;
        const pri = rl?.primary;
        if (pri && typeof pri.used_percent === "number" && typeof pri.resets_at === "number") {
          return {
            usedPercent: Math.max(0, Math.min(100, pri.used_percent)),
            resetAtMs: pri.resets_at * 1000,
            windowMinutes: pri.window_minutes ?? 300,
            planType: rl?.plan_type,
          };
        }
      } catch { /* ignore partial line */ }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 로컬 CLI 세션 기록(읽기 전용)에서 최근 윈도우 내 실제 외부 터미널 프롬프트 턴 수를 집계한다.
 * (실패하거나 폴더가 없으면 0 반환)
 */
function probeExternalCliTurns(agentId: string, sinceMs: number): number {
  try {
    const home = os.homedir();
    if (agentId === "claude") {
      // 1차: ~/.claude/history.jsonl의 정확한 타임스탬프 기반 집계
      const histFile = path.join(home, ".claude", "history.jsonl");
      if (fs.existsSync(histFile)) {
        const stat = fs.statSync(histFile);
        const readSize = Math.min(stat.size, 512 * 1024);
        const buf = Buffer.alloc(readSize);
        const fd = fs.openSync(histFile, "r");
        try {
          fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
        } finally {
          fs.closeSync(fd);
        }
        let turns = 0;
        for (const line of buf.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const o = JSON.parse(line) as { timestamp?: number };
            if (typeof o.timestamp === "number" && o.timestamp >= sinceMs) turns++;
          } catch { /* ignore */ }
        }
        return turns;
      }
    }

    let dir: string | undefined;
    if (agentId === "claude") dir = path.join(home, ".claude", "projects");
    else if (agentId === "codex") dir = path.join(home, ".codex", "sessions");
    if (!dir || !fs.existsSync(dir)) return 0;

    let count = 0;
    const walk = (d: string, depth: number) => {
      if (depth > 3 || count > 200) return;
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.name.endsWith(".jsonl")) {
          try {
            const st = fs.statSync(full);
            if (st.mtimeMs >= sinceMs) {
              count += Math.max(1, Math.min(20, Math.round(st.size / 36_000)));
            }
          } catch { /* ignore */ }
        }
      }
    };
    walk(dir, 0);
    return count;
  } catch {
    return 0;
  }
}

/** 레이트리밋 오류 메시지에서 실제 리셋까지 남은 분을 파싱한다 (예: "try again at 6:19 AM", "in 45 minutes") */
export function parseRateLimitResetMinutes(message: string): number {
  const minMatch = /(?:in|after)\s+(\d{1,4})\s*(?:min|minute|분)/i.exec(message);
  if (minMatch) return Math.max(5, Math.min(1440, Number(minMatch[1])));
  const hrMatch = /(?:in|after)\s+(\d{1,2})\s*(?:hour|hr|시간)/i.exec(message);
  if (hrMatch) return Math.max(15, Math.min(1440, Number(hrMatch[1]) * 60));
  const clockMatch = /(?:try\s+again\s+at|resets?\s+(?:at\s+)?)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(message);
  if (clockMatch) {
    let h = Number(clockMatch[1]);
    const m = Number(clockMatch[2] ?? 0);
    const ap = clockMatch[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    const target = new Date();
    target.setHours(h, m, 0, 0);
    if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
    const diffMin = Math.ceil((target.getTime() - Date.now()) / 60_000);
    if (diffMin >= 1 && diffMin <= 1440) return diffMin;
  }
  return 60;
}

export class AgentQuotaTracker {
  private readonly file: string;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "agent-quotas.json");
  }

  private load(): QuotaStoreState {
    const raw = readJson<Partial<QuotaStoreState>>(this.file, {});
    return {
      plans: raw.plans ?? {},
      events: Array.isArray(raw.events) ? raw.events : [],
      rateLimitedUntil: raw.rateLimitedUntil ?? {},
    };
  }

  private save(st: QuotaStoreState) {
    // 35일 이상 지난 이벤트 정리
    const cutoff = Date.now() - 35 * 86_400_000;
    st.events = st.events.filter((e) => e.t >= cutoff).slice(-5000);
    writeJsonAtomic(this.file, st);
  }

  private planFor(st: QuotaStoreState, agentId: string): AgentQuotaPlan {
    if (st.plans[agentId]) return st.plans[agentId];
    const def = DEFAULT_AGENT_PLANS[agentId] ?? { planName: "구독 플랜 (5시간)", window: "5h" as QuotaWindow, limitUnits: 50 };
    return { agentId, ...def };
  }

  /** 에이전트 턴 완료 시 사용량 기록 (긴 응답/복잡 턴은 가중치 반영, 성공 시 과거 0% 레이트리밋 잠금 자동 해제) */
  recordTurn(agentId: string, promptChars: number, replyChars: number): void {
    const st = this.load();
    const totalChars = Math.max(0, promptChars) + Math.max(0, replyChars);
    const units = totalChars > 12_000 ? 3 : totalChars > 4_000 ? 2 : 1;
    st.events.push({ t: Date.now(), agentId, units, chars: totalChars });
    // 에이전트가 정상 응답했다면 이전 레이트리밋/0% 잠금은 이미 풀린 상태이므로 자동 해제
    if (st.rateLimitedUntil[agentId]) delete st.rateLimitedUntil[agentId];
    const plan = st.plans[agentId];
    if (plan && plan.calibratedRemainingPct === 0) {
      delete plan.calibratedRemainingPct;
      delete plan.calibratedAt;
      delete plan.resetAt;
    }
    this.save(st);
  }

  /** 에이전트 응답에서 Rate Limit / Quota 초과 감지 시 잔여량 0% + 리셋 예정 표시 */
  markRateLimited(agentId: string, resetMinutes = 60): void {
    const st = this.load();
    const resetAt = Date.now() + Math.max(5, resetMinutes) * 60_000;
    st.rateLimitedUntil[agentId] = resetAt;
    const plan = this.planFor(st, agentId);
    st.plans[agentId] = {
      ...plan,
      calibratedRemainingPct: 0,
      calibratedAt: new Date().toISOString(),
      resetAt: new Date(resetAt).toISOString(),
    };
    this.save(st);
  }

  /** 사용자 플랜 변경 또는 CLI /usage 확인 후 잔여 % 직접 보정 */
  updatePlan(
    agentId: string,
    patch: Partial<Pick<AgentQuotaPlan, "planName" | "window" | "limitUnits" | "calibratedRemainingPct" | "resetAt">>,
  ): AgentQuotaPlan {
    const st = this.load();
    const cur = this.planFor(st, agentId);
    const next: AgentQuotaPlan = {
      ...cur,
      ...(patch.planName ? { planName: patch.planName.slice(0, 60) } : {}),
      ...(patch.window ? { window: patch.window } : {}),
      ...(typeof patch.limitUnits === "number" && patch.limitUnits > 0 ? { limitUnits: Math.round(patch.limitUnits) } : {}),
    };
    if (typeof patch.calibratedRemainingPct === "number") {
      next.calibratedRemainingPct = Math.max(0, Math.min(100, Math.round(patch.calibratedRemainingPct)));
      next.calibratedAt = new Date().toISOString();
      if (next.calibratedRemainingPct > 0) delete st.rateLimitedUntil[agentId];
    }
    if (typeof patch.resetAt === "string") {
      next.resetAt = patch.resetAt.trim() || undefined;
    }
    st.plans[agentId] = next;
    this.save(st);
    return next;
  }

  /** 특정 에이전트의 잔여량을 100%로 초기화 (리셋 직후 수동 초기화용) */
  resetCalibration(agentId: string): AgentQuotaPlan {
    return this.updatePlan(agentId, { calibratedRemainingPct: 100, resetAt: "" });
  }

  snapshots(agents: Array<{ id: string; name: string }>, opts: { probeExternal?: boolean } = {}): AgentQuotaSnapshot[] {
    const st = this.load();
    const now = Date.now();
    return agents.map((ag) => {
      const plan = this.planFor(st, ag.id);
      const winDur = windowMs(plan.window);
      const since = now - winDur;
      const winEvents = st.events.filter((e) => e.agentId === ag.id && e.t >= since);
      const hubUsed = winEvents.reduce((s, e) => s + e.units, 0);

      // 리셋 시각 계산
      let resetMs = plan.resetAt ? Date.parse(plan.resetAt) : NaN;
      if (Number.isNaN(resetMs) || resetMs <= now) {
        const firstEvent = winEvents[0]?.t;
        resetMs = firstEvent ? firstEvent + winDur : now + winDur;
      }

      const calAt = plan.calibratedAt ? Date.parse(plan.calibratedAt) : 0;
      const calStillValid =
        typeof plan.calibratedRemainingPct === "number" &&
        calAt > since &&
        (!plan.resetAt || Date.parse(plan.resetAt) > now) &&
        !(plan.calibratedRemainingPct === 0 && winEvents.some((e) => e.t > calAt));

      let usedUnits: number;
      let remainingPct: number;
      let source: AgentQuotaSnapshot["source"];

      // Codex는 ~/.codex/sessions 의 실제 서버 rate_limits 를 실시간 반영
      const codexLive = opts.probeExternal && ag.id === "codex" ? probeCodexLiveQuota() : undefined;

      if (calStillValid && !(codexLive && codexLive.resetAtMs > now && calAt < codexLive.resetAtMs - codexLive.windowMinutes * 60_000)) {
        // 보정 시점 이후 새로 사용한 유닛만 추가 차감
        const afterCalUnits = st.events
          .filter((e) => e.agentId === ag.id && e.t > calAt)
          .reduce((s, e) => s + e.units, 0);
        const baseRemainingUnits = (plan.limitUnits * plan.calibratedRemainingPct!) / 100;
        const remUnits = Math.max(0, Math.round(baseRemainingUnits - afterCalUnits));
        usedUnits = Math.max(0, plan.limitUnits - remUnits);
        remainingPct = Math.max(0, Math.min(100, Math.round((remUnits / plan.limitUnits) * 100)));
        source = "calibrated+tracked";
      } else if (codexLive) {
        const stillInWindow = codexLive.resetAtMs > now;
        remainingPct = stillInWindow ? Math.max(0, Math.min(100, Math.round(100 - codexLive.usedPercent))) : 100;
        usedUnits = Math.round(((100 - remainingPct) / 100) * plan.limitUnits);
        if (stillInWindow) resetMs = codexLive.resetAtMs;
        source = "live-cli";
      } else {
        const external = opts.probeExternal ? probeExternalCliTurns(ag.id, since) : 0;
        usedUnits = Math.min(plan.limitUnits, Math.max(hubUsed, external));
        remainingPct = Math.max(0, Math.min(100, Math.round(((plan.limitUnits - usedUnits) / plan.limitUnits) * 100)));
        source = "local-tracked";
      }

      const rateLimited = Boolean(st.rateLimitedUntil[ag.id] && st.rateLimitedUntil[ag.id] > now) || remainingPct === 0;
      return {
        agentId: ag.id,
        name: ag.name,
        planName: plan.planName,
        window: plan.window,
        windowLabel: windowLabel(plan.window),
        limitUnits: plan.limitUnits,
        usedUnits,
        remainingUnits: Math.max(0, plan.limitUnits - usedUnits),
        remainingPct,
        resetAt: new Date(resetMs).toISOString(),
        resetInText: formatResetIn(resetMs - now),
        source,
        rateLimited,
      };
    });
  }
}
