import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import { parseKoreanScheduleInput } from "./apple.js";
import { scrubSensitiveData } from "./security.js";
import { localDay, readJson, writeJsonAtomic } from "./store.js";

export interface ProactiveConfig {
  /** 스마트 클립보드 자동 감지 (복사 시 링크·에러·일정·영문 요약 제안) */
  clipboardWatch: boolean;
  /** 백그라운드 Heartbeat 반복 루틴 스케줄러 */
  routinesEnabled: boolean;
  /** 루틴 실행 시 macOS 데스크톱 알림 표시 */
  desktopNotifications: boolean;
  /** 아침 브리핑 등 루틴 완료 시 한국어 음성 읽기 */
  speakRoutines: boolean;
}

export function defaultProactiveConfig(): ProactiveConfig {
  return {
    clipboardWatch: true,
    routinesEnabled: true,
    desktopNotifications: true,
    speakRoutines: false,
  };
}

export type ClipboardKind = "social-link" | "error-trace" | "schedule" | "long-english" | "code-snippet";
export type ClipboardAction = "curate-link" | "diagnose-error" | "add-schedule" | "summarize-ko" | "review-code";

export interface ProactiveSuggestion {
  id: string;
  source: "clipboard" | "routine";
  kind: ClipboardKind | "routine";
  action: ClipboardAction | "open-briefing" | "open-routines";
  title: string;
  preview: string;
  payload: string;
  ctaLabel: string;
  createdAt: string;
  meta?: Record<string, string>;
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/i;
const ERROR_RE = /(?:^|\n)\s*(?:(?:Uncaught\s+)?(?:Type|Reference|Syntax|Range|URI|Eval)?Error:|Traceback \(most recent call last\):|Exception:|FATAL|panic:|npm error|ERR_[A-Z0-9_]+|EPERM:|ENOENT:|EACCES:|exit code [1-9]|failed with status [45]\d\d|\bat\s+\S+\s+\([^)]+:\d+:\d+\))/m;
const SCHEDULE_KEYWORD_RE = /(?:회의|미팅|약속|일정|마감|제출|면접|수업|발표|예약|병원|치과|식사|점심|저녁|콜|call|meeting|sync|deadline)/i;
const CODE_SYNTAX_RE = /(?:^\s*(?:import|export|function|const|let|class|def|async|return|interface|type|SELECT|CREATE TABLE)\b|=>|\{\s*$|\}\s*;?\s*$)/m;

/**
 * 로컬 전용 프라이버시 안전 스마트 클립보드 분류기.
 * - API 키, 토큰, OTP, 카드번호, 비밀번호 패턴이 감지되면 즉시 무시(undefined)한다.
 */
export function classifyClipboardText(rawText: string, now = new Date()): Omit<ProactiveSuggestion, "id" | "createdAt"> | undefined {
  const text = String(rawText ?? "").trim();
  if (text.length < 12 || text.length > 6000) return undefined;

  // 1) 민감정보 감지 시 절대로 캡처/제안하지 않음
  const scrub = scrubSensitiveData(text);
  if (scrub.scrubbedCount > 0) return undefined;
  if (/password\s*[:=]|비밀번호\s*[:：]|-----BEGIN [A-Z ]+ PRIVATE KEY-----/i.test(text)) return undefined;

  // 2) 스레드/인스타/GitHub/기술 웹 링크
  const urlMatch = text.match(URL_RE);
  if (urlMatch && text.length < 700) {
    const url = urlMatch[0];
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(url)) {
      const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "웹"; } })();
      const isSocial = /threads\.(?:net|com)|instagram\.com|x\.com|twitter\.com|youtube\.com|youtu\.be|github\.com/i.test(host);
      return {
        source: "clipboard",
        kind: "social-link",
        action: "curate-link",
        title: isSocial ? `${host} 링크 복사 감지` : `웹 링크 복사 감지 (${host})`,
        preview: url.slice(0, 120),
        payload: text,
        ctaLabel: "자료함에 분석·저장",
        meta: { url, host },
      };
    }
  }

  // 3) 에러 스택트레이스 / 빌드 오류
  if (ERROR_RE.test(text)) {
    const firstLine = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? text.slice(0, 100);
    return {
      source: "clipboard",
      kind: "error-trace",
      action: "diagnose-error",
      title: "오류·스택트레이스 복사 감지",
      preview: firstLine.slice(0, 120),
      payload: text.slice(0, 3500),
      ctaLabel: "원인 즉시 진단",
    };
  }

  // 4) 일정·약속 문구 (날짜/시간 + 일정 키워드)
  if (text.length <= 240 && SCHEDULE_KEYWORD_RE.test(text)) {
    const sched = parseKoreanScheduleInput(text, now);
    if (sched) {
      const when = sched.start.toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
      return {
        source: "clipboard",
        kind: "schedule",
        action: "add-schedule",
        title: `일정 문구 감지 · ${when}`,
        preview: `${sched.title} (${when})`,
        payload: text,
        ctaLabel: "Apple 캘린더 등록",
        meta: { title: sched.title, startIso: sched.start.toISOString() },
      };
    }
  }

  // 5) 멀티라인 코드 스니펫
  const lines = text.split(/\r?\n/);
  if (lines.length >= 4 && CODE_SYNTAX_RE.test(text)) {
    return {
      source: "clipboard",
      kind: "code-snippet",
      action: "review-code",
      title: `코드 스니펫 복사 감지 (${lines.length}줄)`,
      preview: lines.find((l) => l.trim())?.trim().slice(0, 110) ?? "",
      payload: text.slice(0, 3500),
      ctaLabel: "빠른 코드 리뷰",
    };
  }

  // 6) 긴 영문 텍스트 (한국어 3줄 번역·요약 제안)
  if (text.length >= 160) {
    const letters = text.replace(/[^A-Za-z가-힣]/g, "");
    const asciiLetters = text.replace(/[^A-Za-z]/g, "");
    if (letters.length >= 100 && asciiLetters.length / letters.length >= 0.72) {
      return {
        source: "clipboard",
        kind: "long-english",
        action: "summarize-ko",
        title: `영문 텍스트 복사 감지 (${text.length}자)`,
        preview: text.replace(/\s+/g, " ").slice(0, 120),
        payload: text.slice(0, 3500),
        ctaLabel: "한국어 3줄 요약",
      };
    }
  }

  return undefined;
}

// ───────────────────────── Heartbeat 능동 루틴 스케줄러 ─────────────────────────

export type RoutineSchedule =
  | { type: "daily"; time: string } // "HH:MM"
  | { type: "weekly"; weekday: number; time: string } // 0=일..6=토
  | { type: "interval"; everyMinutes: number };

export type RoutineActionKind = "morning-briefing" | "daily-review" | "weekly-recap" | "evolve" | "custom-prompt";

export interface HeartbeatRoutine {
  id: string;
  title: string;
  enabled: boolean;
  schedule: RoutineSchedule;
  actionKind: RoutineActionKind;
  prompt?: string;
  speak?: boolean;
  builtIn?: boolean;
  lastRunAt?: string;
  lastRunKey?: string;
  lastStatus?: "ok" | "error";
  lastSummary?: string;
  createdAt: string;
}

interface RoutinesDb {
  version: number;
  routines: HeartbeatRoutine[];
}

const WEEKDAY_NAMES = ["일", "월", "화", "수", "목", "금", "토"];

export function formatRoutineSchedule(s: RoutineSchedule): string {
  if (s.type === "daily") return `매일 ${s.time}`;
  if (s.type === "weekly") return `매주 ${WEEKDAY_NAMES[s.weekday] ?? "월"}요일 ${s.time}`;
  const mins = Math.max(10, Math.floor(s.everyMinutes));
  if (mins >= 60 && mins % 60 === 0) return `매 ${mins / 60}시간`;
  return `매 ${mins}분`;
}

/**
 * 자연어 한국어 루틴 문장 파서:
 * - "매일 아침 8시 30분에 오늘 일정이랑 뉴스 브리핑해 줘"
 * - "매주 금요일 오후 6시에 주간 작업 회고 정리해 줘"
 * - "2시간마다 AI 뉴스 수집해 줘"
 */
export function parseRoutineText(input: string): { title: string; schedule: RoutineSchedule; actionKind: RoutineActionKind; prompt: string } | undefined {
  const raw = input.normalize("NFC").trim().replace(/[.!?。]+$/, "");
  if (!raw) return undefined;

  let schedule: RoutineSchedule | undefined;
  let rest = raw;

  const parseClock = (s: string): { time: string; consumed: string } | undefined => {
    const ko = s.match(/(오전|오후|아침|저녁|밤)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|(\s*반))?/);
    if (ko) {
      let h = Number(ko[2]);
      const m = ko[3] ? Number(ko[3]) : ko[4] ? 30 : 0;
      if ((ko[1] === "오후" || ko[1] === "저녁" || ko[1] === "밤") && h < 12) h += 12;
      if (ko[1] === "오전" && h === 12) h = 0;
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        return { time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, consumed: ko[0] };
      }
    }
    const col = s.match(/(\d{1,2}):(\d{2})/);
    if (col) {
      const h = Number(col[1]);
      const m = Number(col[2]);
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        return { time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, consumed: col[0] };
      }
    }
    return undefined;
  };

  const intervalMatch = raw.match(/^(?:매\s*)?(\d+)\s*(시간|분)\s*마다\s+(.+)$/);
  if (intervalMatch) {
    const val = Number(intervalMatch[1]);
    const everyMinutes = Math.max(10, Math.min(1440, intervalMatch[2] === "시간" ? val * 60 : val));
    schedule = { type: "interval", everyMinutes };
    rest = intervalMatch[3].trim();
  } else {
    const weeklyMatch = raw.match(/^매주\s*([일월화수목금토])요일?\s+(.+)$/);
    if (weeklyMatch) {
      const wd = WEEKDAY_NAMES.indexOf(weeklyMatch[1]);
      const clk = parseClock(weeklyMatch[2]);
      if (wd >= 0 && clk) {
        schedule = { type: "weekly", weekday: wd, time: clk.time };
        rest = weeklyMatch[2].replace(clk.consumed, "").replace(/^에\s*/, "").trim();
      }
    } else {
      const dailyMatch = raw.match(/^매일\s+(.+)$/);
      if (dailyMatch) {
        const clk = parseClock(dailyMatch[1]);
        if (clk) {
          schedule = { type: "daily", time: clk.time };
          rest = dailyMatch[1].replace(clk.consumed, "").replace(/^에\s*/, "").trim();
        }
      }
    }
  }

  if (!schedule || !rest) return undefined;

  let actionKind: RoutineActionKind = "custom-prompt";
  if (/브리핑|오늘\s*일정|아침/.test(rest)) actionKind = "morning-briefing";
  else if (/자가\s*발전|뇌\s*진화|뉴스\s*(?:수집|동기화)/.test(rest)) actionKind = "evolve";
  else if (/주간\s*회고|이번\s*주\s*정리/.test(rest)) actionKind = "weekly-recap";
  else if (/일일\s*회고|오늘\s*작업\s*정리|마감/.test(rest)) actionKind = "daily-review";

  const title = rest.replace(/\s*(?:해\s*줘|해\s*주세요|알려\s*줘|보여\s*줘|실행해\s*줘)$/, "").slice(0, 46) || "맞춤 비서 루틴";
  return { title, schedule, actionKind, prompt: rest };
}

/** 현재 시각에 해당 루틴이 실행되어야 하는지 판정 (중복 실행 방지 키 포함) */
export function evaluateRoutineDue(routine: HeartbeatRoutine, now = new Date()): { due: boolean; runKey: string } {
  if (!routine.enabled) return { due: false, runKey: "" };
  const dayKey = localDay(now);
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  if (routine.schedule.type === "daily") {
    const runKey = `${dayKey}@${routine.schedule.time}`;
    if (routine.lastRunKey === runKey) return { due: false, runKey };
    return { due: hhmm === routine.schedule.time, runKey };
  }
  if (routine.schedule.type === "weekly") {
    const runKey = `${dayKey}@w${routine.schedule.weekday}@${routine.schedule.time}`;
    if (routine.lastRunKey === runKey) return { due: false, runKey };
    return { due: now.getDay() === routine.schedule.weekday && hhmm === routine.schedule.time, runKey };
  }
  // interval
  const everyMs = Math.max(10, routine.schedule.everyMinutes) * 60_000;
  const lastMs = routine.lastRunAt ? Date.parse(routine.lastRunAt) : 0;
  const bucket = Math.floor(now.getTime() / everyMs);
  const runKey = `iv-${bucket}`;
  if (routine.lastRunKey === runKey) return { due: false, runKey };
  return { due: !lastMs || now.getTime() - lastMs >= everyMs, runKey };
}

function defaultRoutines(): HeartbeatRoutine[] {
  const now = new Date().toISOString();
  return [
    {
      id: "routine-morning",
      title: "아침 종합 브리핑 (Apple 일정 · AI 뉴스 · 구독 잔여)",
      enabled: true,
      schedule: { type: "daily", time: "08:30" },
      actionKind: "morning-briefing",
      speak: false,
      builtIn: true,
      createdAt: now,
    },
    {
      id: "routine-evening",
      title: "마감 일일 회고 (오늘 작업·링크·문서 → 옵시디언 저장)",
      enabled: true,
      schedule: { type: "daily", time: "21:00" },
      actionKind: "daily-review",
      speak: false,
      builtIn: true,
      createdAt: now,
    },
    {
      id: "routine-weekly",
      title: "주간 Git · 학습 Playbook 성장 리포트",
      enabled: true,
      schedule: { type: "weekly", weekday: 5, time: "18:00" },
      actionKind: "weekly-recap",
      speak: false,
      builtIn: true,
      createdAt: now,
    },
    {
      id: "routine-evolve",
      title: "백그라운드 뇌 DB 자가 발전 동기화",
      enabled: false,
      schedule: { type: "interval", everyMinutes: 120 },
      actionKind: "evolve",
      speak: false,
      builtIn: true,
      createdAt: now,
    },
  ];
}

export class ProactiveEngine {
  private readonly file: string;
  private db: RoutinesDb;
  private lastClipboardHash = "";
  private activeSuggestion?: ProactiveSuggestion;
  private runningRoutineId?: string;
  private timer?: NodeJS.Timeout;

  constructor(
    dataDir: string,
    private readonly getConfig: () => ProactiveConfig,
    private readonly executeRoutine: (routine: HeartbeatRoutine) => Promise<string>,
    private readonly onSuggestion: (suggestion: ProactiveSuggestion | null) => void,
    private readonly onRoutinesChanged: (routines: HeartbeatRoutine[]) => void,
  ) {
    this.file = path.join(dataDir, "routines.json");
    const raw = readJson<Partial<RoutinesDb> | null>(this.file, null);
    this.db = {
      version: 1,
      routines: Array.isArray(raw?.routines) && raw.routines.length ? raw.routines : defaultRoutines(),
    };
    if (!raw?.routines?.length) this.save();
  }

  private save() {
    writeJsonAtomic(this.file, this.db);
  }

  listRoutines(): HeartbeatRoutine[] {
    return this.db.routines.map((r) => ({ ...r }));
  }

  getActiveSuggestion(): ProactiveSuggestion | null {
    return this.activeSuggestion ?? null;
  }

  dismissSuggestion(id?: string) {
    if (!id || this.activeSuggestion?.id === id) {
      this.activeSuggestion = undefined;
      this.onSuggestion(null);
    }
  }

  seedClipboard(text: string) {
    this.lastClipboardHash = text ? createHash("sha1").update(text).digest("hex") : "";
  }

  /** 주기적으로 클립보드 텍스트를 검사해 새로운 유용한 복사가 있으면 제안을 발행 */
  inspectClipboard(text: string, now = new Date()): ProactiveSuggestion | undefined {
    if (!this.getConfig().clipboardWatch) return undefined;
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return undefined;
    const hash = createHash("sha1").update(trimmed).digest("hex");
    if (hash === this.lastClipboardHash) return undefined;
    this.lastClipboardHash = hash;

    const classified = classifyClipboardText(trimmed, now);
    if (!classified) return undefined;
    const suggestion: ProactiveSuggestion = {
      id: `sug-${randomUUID().slice(0, 8)}`,
      ...classified,
      createdAt: now.toISOString(),
    };
    this.activeSuggestion = suggestion;
    this.onSuggestion(suggestion);
    return suggestion;
  }

  addRoutine(input: {
    title: string;
    schedule: RoutineSchedule;
    actionKind: RoutineActionKind;
    prompt?: string;
    speak?: boolean;
  }): HeartbeatRoutine {
    const r: HeartbeatRoutine = {
      id: `routine-${randomUUID().slice(0, 8)}`,
      title: input.title.trim().slice(0, 80) || "맞춤 루틴",
      enabled: true,
      schedule: input.schedule,
      actionKind: input.actionKind,
      prompt: input.prompt?.trim(),
      speak: Boolean(input.speak),
      createdAt: new Date().toISOString(),
    };
    this.db.routines.push(r);
    this.save();
    this.onRoutinesChanged(this.listRoutines());
    return r;
  }

  toggleRoutine(id: string, enabled: boolean): HeartbeatRoutine | undefined {
    const r = this.db.routines.find((x) => x.id === id);
    if (!r) return undefined;
    r.enabled = Boolean(enabled);
    this.save();
    this.onRoutinesChanged(this.listRoutines());
    return { ...r };
  }

  removeRoutine(id: string): boolean {
    const before = this.db.routines.length;
    this.db.routines = this.db.routines.filter((x) => x.id !== id);
    if (this.db.routines.length === before) return false;
    this.save();
    this.onRoutinesChanged(this.listRoutines());
    return true;
  }

  async runRoutineNow(id: string, runKey?: string): Promise<HeartbeatRoutine> {
    const r = this.db.routines.find((x) => x.id === id);
    if (!r) throw new Error("루틴을 찾을 수 없습니다.");
    if (this.runningRoutineId === id) throw new Error("이미 실행 중인 루틴입니다.");
    this.runningRoutineId = id;
    try {
      const summary = await this.executeRoutine({ ...r });
      r.lastRunAt = new Date().toISOString();
      if (runKey) r.lastRunKey = runKey;
      r.lastStatus = "ok";
      r.lastSummary = summary.slice(0, 260);
      this.save();
      this.onRoutinesChanged(this.listRoutines());
      return { ...r };
    } catch (e) {
      r.lastRunAt = new Date().toISOString();
      if (runKey) r.lastRunKey = runKey;
      r.lastStatus = "error";
      r.lastSummary = String((e as Error).message || e).slice(0, 200);
      this.save();
      this.onRoutinesChanged(this.listRoutines());
      throw e;
    } finally {
      this.runningRoutineId = undefined;
    }
  }

  async tick(now = new Date()): Promise<HeartbeatRoutine[]> {
    if (!this.getConfig().routinesEnabled || this.runningRoutineId) return [];
    const executed: HeartbeatRoutine[] = [];
    for (const r of this.db.routines) {
      const { due, runKey } = evaluateRoutineDue(r, now);
      if (!due) continue;
      try {
        executed.push(await this.runRoutineNow(r.id, runKey));
      } catch {
        /* 오류는 routine.lastStatus에 기록됨 */
      }
      break; // 한 틱에 하나씩 순차 실행
    }
    return executed;
  }

  startScheduler() {
    this.stopScheduler();
    if (!this.getConfig().routinesEnabled) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
    this.timer.unref?.();
  }

  stopScheduler() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  status() {
    const cfg = this.getConfig();
    return {
      ...cfg,
      routineCount: this.db.routines.length,
      enabledRoutineCount: this.db.routines.filter((r) => r.enabled).length,
      runningRoutineId: this.runningRoutineId ?? null,
      activeSuggestion: this.activeSuggestion ?? null,
    };
  }
}
