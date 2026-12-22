import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { parseKoreanScheduleInput } from "./apple.js";
import { parseEngineText, type EngineId } from "./localEngines.js";
import { parseRoutineText, type HeartbeatRoutine } from "./proactive.js";
import { readJson, writeJsonAtomic } from "./store.js";

export interface AssistantTimer {
  id: string;
  label: string;
  deadline: number;
}

export interface ActivitySnapshot {
  enabled: boolean;
  phase: "active" | "idle" | "locked" | "unknown";
  appName?: string;
}

type AssistantIntent =
  | { type: "activity" }
  | { type: "help" }
  | { type: "tour" }
  | { type: "return-app" }
  | { type: "timers" }
  | { type: "cancel-timer" }
  | { type: "start-timer"; seconds: number; label: string }
  | { type: "time" }
  | { type: "date" }
  | { type: "briefing" }
  | { type: "screen"; question?: string }
  | { type: "pilot"; goal: string }
  | { type: "pilot-abort" }
  | { type: "memory-save"; content: string }
  | { type: "memory-search"; query: string }
  | { type: "voice-stop" }
  | { type: "engine-switch"; action: "start" | "stop"; engine: EngineId }
  | { type: "engine-status" }
  | { type: "model3d-create"; imagePath?: string; character: boolean }
  | { type: "model3d-status" }
  | { type: "hud-mode"; mode: "nexus" | "orb" | "sentinel" | "vision" }
  | { type: "pet-mode"; on: boolean }
  | { type: "quotas" }
  | { type: "google-overview" }
  | { type: "links-report" }
  | { type: "news-sync" }
  | { type: "evolve-now" }
  | { type: "brain-db-search"; query: string }
  | { type: "apple-calendar-list"; days: number }
  | { type: "apple-calendar-add"; title: string; startIso: string; endIso: string }
  | { type: "apple-reminders-list" }
  | { type: "apple-reminders-add"; name: string }
  | { type: "apple-notes-search"; query: string }
  | { type: "apple-notes-add"; title: string; body: string }
  | { type: "doc-search"; query: string }
  | { type: "routines-list" }
  | { type: "routine-add"; routine: { title: string; schedule: HeartbeatRoutine["schedule"]; actionKind: HeartbeatRoutine["actionKind"]; prompt: string } };

function duration(text: string): number {
  const weights = { 시간: 3600, 분: 60, 초: 1 };
  return Array.from(text.matchAll(/(\d+)\s*(시간|분|초)/g)).reduce(
    (total, [, value, unit]) => total + Number(value) * weights[unit as keyof typeof weights],
    0,
  );
}

export function parseAssistantText(input: string): AssistantIntent | undefined {
  const text = input.normalize("NFC").trim().replace(/[.!?。]+$/, "");
  if (/^도움말$/.test(text)) return { type: "help" };
  if (/^(?:(?:너희?|너네|니들|얘네|허브)(?:는|가|들은|들)?\s*)?(?:(?:무슨|어떤)\s*기능(?:이|들)?\s*(?:있어|있니|있냐|있지)|기능(?:이|은)?\s*(?:뭐|뭐뭐|뭐가|어떤\s*게)\s*(?:있어|있니|있냐|있지|야)|기능\s*(?:소개|설명)(?:\s*(?:좀\s*)?(?:해\s*)?(?:줘|주세요|해봐))?|뭐(?:를|까지)?\s*할\s*(?:수|줄)\s*(?:있어|있니|있냐|알아)|자기\s*소개\s*(?:좀\s*)?(?:해\s*)?(?:줘|주세요|해봐))$/.test(text)) return { type: "tour" };
  if (/^(?:지금 |현재 )?(?:몇\s*시(?:야|예요|인가요)?|시간\s*(?:알려|보여)\s*(?:줘|주세요)?|what\s+time\s+is\s+it)$/i.test(text)) return { type: "time" };
  if (/^(?:오늘\s*)?(?:며칠(?:이야|이에요)?|무슨\s*요일(?:이야|이에요)?|날짜\s*(?:알려|보여)\s*(?:줘|주세요)?|what\s+date\s+is\s+it)$/i.test(text)) return { type: "date" };
  if (/^(?:아침\s*브리핑|오늘(?:의)?\s*브리핑|morning\s*brief)(?:\s*(?:보여|알려|읽어)\s*(?:줘|주세요))?$/i.test(text)) return { type: "briefing" };
  if (/^(?:말\s*멈춰|조용히\s*해|그만\s*말해|음성\s*중지|stop\s*talking|shut\s*up)$/i.test(text)) return { type: "voice-stop" };
  if (/^(?:파일럿\s*중단|파일럿\s*멈춰|pilot\s*(?:stop|abort))$/i.test(text)) return { type: "pilot-abort" };
  if (/^(?:(?:센티넬\s*)?보안\s*모드|센티넬\s*모드|휴머노이드\s*모드|humanoid\s*mode|sentinel\s*mode)(?:\s*(?:켜|활성화|전환)(?:줘|해\s*줘)?)?$/i.test(text)) return { type: "hud-mode", mode: "sentinel" };
  if (/^(?:오브\s*모드|뉴럴\s*오브|orb\s*mode)(?:\s*(?:켜|전환)(?:줘|해\s*줘)?)?$/i.test(text)) return { type: "hud-mode", mode: "orb" };
  if (/^(?:비전\s*모드|웹캠\s*모드|vision\s*mode)(?:\s*(?:켜|전환)(?:줘|해\s*줘)?)?$/i.test(text)) return { type: "hud-mode", mode: "vision" };
  if (/^(?:넥서스\s*모드|3d\s*모드|nexus\s*mode)(?:\s*(?:켜|전환)(?:줘|해\s*줘)?)?$/i.test(text)) return { type: "hud-mode", mode: "nexus" };
  if (/^(?:펫\s*모드|미니\s*모드|축소(?:해\s*(?:줘|주세요))?|작게\s*(?:줄여|축소해)(?:\s*(?:줘|주세요))?|pet\s*mode)$/i.test(text)) return { type: "pet-mode", on: true };
  if (/^(?:원래\s*크기|크게\s*열어|확대(?:해\s*(?:줘|주세요))?|메인\s*창\s*열어)$/i.test(text)) return { type: "pet-mode", on: false };
  const make3d = text.match(
    /^(?:(\/.+\.(?:png|jpe?g|webp))\s*(?:을|를)?\s*)?(?:(?:이거|이것|이|방금(?:\s*(?:올린|넣은))?)\s*)?(?:(?:이미지|사진|그림)\s*)?(?:을|를)?\s*(캐릭터\s*)?3d\s*(?:모델(?:링)?|(캐릭터))?\s*(?:로|으로)?\s*(?:만들어|변환해|바꿔)\s*(?:줘|주세요)$/i,
  );
  if (make3d) return { type: "model3d-create", imagePath: make3d[1], character: Boolean(make3d[2] || make3d[3]) };
  if (/^3d\s*(?:작업|생성|모델)\s*(?:상태|진행(?:\s*(?:상황|률))?|목록)(?:\s*(?:보여|알려)\s*(?:줘|주세요))?$/i.test(text)) return { type: "model3d-status" };
  const engine = parseEngineText(text);
  if (engine) return engine.action === "status" ? { type: "engine-status" } : { type: "engine-switch", action: engine.action, engine: engine.engine };
  if (/^(?:남은\s*사용량|구독\s*사용량|사용량\s*(?:알려|보여)\s*(?:줘|주세요)?|쿼터\s*(?:보여\s*줘|확인)|애들\s*남은\s*사용량)$/.test(text)) return { type: "quotas" };
  if (/^(?:구글\s*(?:일정|메일|요약|확인)|오늘\s*(?:구글\s*)?일정\s*보여\s*줘|새\s*메일\s*(?:있어|확인해\s*줘))$/.test(text)) return { type: "google-overview" };
  if (/^(?:링크\s*자료함\s*리포트|자료함\s*종합|스레드\s*정리\s*보여\s*줘)$/.test(text)) return { type: "links-report" };
  if (/^(?:(?:최신\s*)?(?:ai|개발|테크)\s*(?:출시\s*)?(?:소식|뉴스)(?:\s*(?:가져와|수집해|정리해|업데이트해|뇌에\s*넣어)\s*(?:줘|주세요)?)?|뉴스\s*브레인\s*(?:수집|동기화|업데이트))$/.test(text.toLowerCase())) return { type: "news-sync" };
  if (/^(?:자가\s*발전|자기\s*발전|스스로\s*학습|뇌\s*(?:업그레이드|진화|자가\s*발전))(?:\s*(?:해|시작해|돌려|실행해)(?:\s*(?:줘|주세요))?)?$/.test(text)) return { type: "evolve-now" };
  const dbSearch = text.match(/^(?:뇌\s*(?:db|디비|데이터베이스)|자가\s*발전\s*(?:db|디비))\s*(?:에서\s*)?(.+?)\s*(?:찾아|검색해|조회해|알려)\s*(?:줘|주세요)?$/i);
  if (dbSearch) return { type: "brain-db-search", query: dbSearch[1].trim() };

  // 네이티브 Apple 캘린더 · 미리알림 · 메모 · 문서 인박스 · 반복 루틴
  if (/^(?:루틴|반복\s*루틴|자동\s*루틴)\s*(?:목록|상태)?(?:\s*(?:보여|알려)\s*(?:줘|주세요))?$/.test(text)) {
    return { type: "routines-list" };
  }
  const routineParsed = parseRoutineText(text);
  if (routineParsed) {
    return { type: "routine-add", routine: routineParsed };
  }
  if (/^(?:오늘|내일|이번\s*주|다가오는|애플|apple)?\s*(?:캘린더\s*)?일정\s*(?:보여|알려|확인해?)?\s*(?:줘|주세요)?$/i.test(text) && !/구글/.test(text)) {
    const days = /이번\s*주/.test(text) ? 7 : /내일/.test(text) ? 2 : 3;
    return { type: "apple-calendar-list", days };
  }
  if (/(?:캘린더|달력|일정)(?:에|으로)?\s*(?:잡아|등록해|추가해|넣어|저장해)\s*(?:줘|주세요)?$/.test(text) && !/구글/.test(text)) {
    const sched = parseKoreanScheduleInput(text);
    if (sched) {
      return { type: "apple-calendar-add", title: sched.title, startIso: sched.start.toISOString(), endIso: sched.end.toISOString() };
    }
  }
  if (/^(?:미리\s*알림|할\s*일(?:\s*목록)?|투두(?:\s*목록)?)(?:\s*(?:보여|알려|확인해?)\s*(?:줘|주세요)?)?$/.test(text)) {
    return { type: "apple-reminders-list" };
  }
  const remAdd = text.match(/^(?:미리\s*알림|할\s*일|투두)(?:에|으로)\s+(.+?)\s*(?:추가해|등록해|넣어|적어)\s*(?:줘|주세요)?$/);
  if (remAdd) return { type: "apple-reminders-add", name: remAdd[1].trim() };

  const noteSearch = text.match(/^(?:애플\s*)?메모(?:장)?(?:에서)?\s*(?:(.+?)\s*(?:찾아|검색해|조회해)|(?:목록|최근)\s*(?:보여|알려))\s*(?:줘|주세요)?$/);
  if (noteSearch) return { type: "apple-notes-search", query: (noteSearch[1] ?? "").trim() };
  if (/^(?:최근\s*메모|메모\s*목록)(?:\s*(?:보여|알려)\s*(?:줘|주세요))?$/.test(text)) {
    return { type: "apple-notes-search", query: "" };
  }
  const noteAdd = text.match(/^(?:애플\s*)?메모(?:장)?에\s+(.+?)\s*(?:적어|기록해|저장해|메모해|추가해)\s*(?:줘|주세요)?$/);
  if (noteAdd) {
    const rawBody = noteAdd[1].trim();
    const parts = rawBody.split(/[:：]\s*/, 2);
    return {
      type: "apple-notes-add",
      title: parts.length === 2 ? parts[0].trim() : rawBody.slice(0, 36),
      body: parts.length === 2 ? parts[1].trim() : rawBody,
    };
  }
  const docSearch = text.match(/^(?:문서(?:함|\s*인박스))(?:에서\s*(.+?)\s*(?:찾아|검색해)|(?:\s*목록)?\s*(?:보여|알려))\s*(?:줘|주세요)?$/);
  if (docSearch) return { type: "doc-search", query: (docSearch[1] ?? "").trim() };

  const screenMatch = text.match(/^(?:(?:지금\s*)?화면(?:에)?\s*(?:뭐(?:가)?\s*(?:떠\s*있어|있어|야)|분석해\s*(?:줘|주세요)|보여|읽어\s*(?:줘|주세요))|what'?s\s+on\s+my\s+screen)(.*)$/i);
  if (screenMatch) return { type: "screen", question: screenMatch[1]?.trim() || undefined };

  const pilotMatch = text.match(/^(?:파일럿\s*모드|pilot\s*mode)\s*[:：,]?\s+(.+)$/i);
  if (pilotMatch) return { type: "pilot", goal: pilotMatch[1].trim() };

  const memSave = text.match(/^(?:기억해\s*(?:줘|주세요|둬)|remember(?:\s+that)?)\s*[:：]?\s+(.+)$/i);
  if (memSave) return { type: "memory-save", content: memSave[1].trim() };

  const memSearch = text.match(/^(?:기억(?:에서| 목록)?\s*(.+?)\s*(?:찾아|검색해|알려)\s*(?:줘|주세요)|기억\s*목록(?:\s*보여\s*(?:줘|주세요))?)$/);
  if (memSearch) return { type: "memory-search", query: (memSearch[1] ?? "").trim() };

  if (/^(?:지금 |방금 )?(?:어떤 앱(?:을)? (?:쓰고 있어|사용 중이야|열어 놨어)|무슨 앱(?:을)? (?:쓰고 있어|사용 중이야)|내 활동(?: 보여\s*줘)?|[내나]가 뭐\s*(?:하고 있어|하고 있었어))$/.test(text)) return { type: "activity" };
  if (/^(?:방금 쓰던|직전에 쓰던|이전) 앱(?:으로|에)? (?:돌아가\s*(?:줘|주세요)|전환해\s*(?:줘|주세요))$/.test(text)) return { type: "return-app" };
  if (/^(?:남은 )?타이머(?: |$)(?:상태|목록|남은 시간|얼마 남았어|보여\s*줘)$/.test(text)) return { type: "timers" };
  if (/^타이머(?:를)? 취소(?:해\s*(?:줘|주세요))?$/.test(text)) return { type: "cancel-timer" };

  const amount = "((?:\\d+\\s*(?:시간|분|초)\\s*){1,3})";
  const timer = text.match(new RegExp(`^(?:${amount}(?:짜리)?\\s*타이머|타이머(?:를)?\\s*${amount}(?:으로|로)?)(?:\\s*(?:맞춰|설정해|시작해|켜)(?:\\s*(?:줘|주세요))?)?$`));
  if (timer) return { type: "start-timer", seconds: duration(timer[1] ?? timer[2]), label: "" };

  const simpleAlarm = text.match(new RegExp(`^${amount}(?:뒤에?|후에?)\\s*(?:알려|말해)\\s*(?:줘|주세요)$`));
  if (simpleAlarm) return { type: "start-timer", seconds: duration(simpleAlarm[1]), label: "" };

  const reminder = text.match(new RegExp(`^${amount}(?:뒤에?|후에?)\\s+(.+?)\\s+(?:알려|말해)\\s*(?:줘|주세요)$`));
  if (reminder) return { type: "start-timer", seconds: duration(reminder[1]), label: reminder[2].replace(/\s*하라고$/, " 하기").replace(/\s*라고$/, "") };
}

export function humanDuration(seconds: number): string {
  const remaining = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor(remaining % 3600 / 60);
  const rest = remaining % 60;
  return [hours && `${hours}시간`, minutes && `${minutes}분`, (rest || !remaining) && `${rest}초`].filter(Boolean).join(" ");
}

interface AssistantState {
  activityEnabled: boolean;
  timers: AssistantTimer[];
}

function validTimer(value: unknown): value is AssistantTimer {
  if (!value || typeof value !== "object") return false;
  const t = value as Partial<AssistantTimer>;
  return typeof t.id === "string" && typeof t.label === "string" &&
    Number.isSafeInteger(t.deadline) && t.deadline! > 0;
}

export class AssistantTimers {
  private state: AssistantState = { activityEnabled: true, timers: [] };
  private wake?: NodeJS.Timeout;
  private readonly file: string;

  constructor(
    dataDir: string,
    private readonly changed: (timers: AssistantTimer[]) => void,
    private readonly due: (timer: AssistantTimer) => void,
    private readonly now = Date.now,
  ) {
    this.file = path.join(dataDir, "assistant.json");
    const raw = readJson<Partial<AssistantState> | null>(this.file, null);
    this.state = {
      activityEnabled: raw?.activityEnabled !== false,
      timers: Array.isArray(raw?.timers) ? raw.timers.filter(validTimer) : [],
    };
  }

  get activityEnabled() { return this.state.activityEnabled; }

  setActivityEnabled(enabled: boolean) {
    this.save({ ...this.state, activityEnabled: enabled });
  }

  list(): AssistantTimer[] {
    return [...this.state.timers].sort((a, b) => a.deadline - b.deadline);
  }

  start(seconds: unknown, label: unknown) {
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
      throw new Error("타이머는 1초부터 24시간까지 설정할 수 있습니다.");
    }
    if (typeof label !== "string" || label.trim().length > 120) throw new Error("타이머 이름은 120자까지 입력할 수 있습니다.");
    if (this.state.timers.length >= 8) throw new Error("타이머는 동시에 8개까지 실행할 수 있습니다.");
    const timer = { id: randomUUID(), label: label.trim() || `${humanDuration(seconds)} 타이머`, deadline: this.now() + seconds * 1000 };
    this.save({ ...this.state, timers: [...this.state.timers, timer] });
    this.changed(this.list());
    this.schedule();
    return timer;
  }

  cancel(id: unknown) {
    const timer = this.state.timers.find(t => t.id === id);
    if (!timer) return false;
    this.save({ ...this.state, timers: this.state.timers.filter(t => t.id !== id) });
    this.changed(this.list());
    this.schedule();
    return true;
  }

  tick = () => {
    const now = this.now();
    const elapsed = this.state.timers.filter(timer => timer.deadline <= now);
    if (elapsed.length) {
      try {
        this.save({ ...this.state, timers: this.state.timers.filter(timer => timer.deadline > now) });
      } catch (error) {
        console.error("타이머 상태 저장 실패", error);
        this.stop();
        this.wake = setTimeout(this.tick, 15_000);
        return;
      }
      this.changed(this.list());
      for (const timer of elapsed) this.due(timer);
    }
    this.schedule();
  };

  stop() { clearTimeout(this.wake); }

  private save(next: AssistantState) {
    writeJsonAtomic(this.file, next);
    this.state = next;
  }

  private schedule() {
    this.stop();
    const next = this.list()[0];
    if (next) this.wake = setTimeout(this.tick, Math.min(86400_000, Math.max(1, next.deadline - this.now())));
  }
}
