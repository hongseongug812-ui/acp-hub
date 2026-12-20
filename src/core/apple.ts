import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AppleCalendarEvent {
  calendar: string;
  title: string;
  start: string;
  end: string;
  location?: string;
}

export interface AppleReminderItem {
  list: string;
  name: string;
  due?: string;
  body?: string;
}

export interface AppleNoteItem {
  folder: string;
  name: string;
  modified: string;
  snippet: string;
}

export interface AppleOverview {
  supported: boolean;
  events: AppleCalendarEvent[];
  reminders: AppleReminderItem[];
  notes: AppleNoteItem[];
  warnings: string[];
  fetchedAt: string;
}

/** AppleScript 큰따옴표 문자열 리터럴 안전 이스케이프 */
export function escapeAppleScriptString(value: string): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n");
}

/** 한국어/간단 자연어에서 일정 날짜·시간·제목을 추출 (예: "내일 오후 3시 팀 미팅", "12/25 14:30 치과") */
export function parseKoreanScheduleInput(
  input: string,
  now = new Date(),
): { title: string; start: Date; end: Date } | undefined {
  const raw = input.normalize("NFC").trim();
  if (!raw) return undefined;

  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0, 0);
  let matchedDate = false;
  let cleaned = raw;

  // 1) 명시적 날짜: 2026-12-25 / 12/25 / 12월 25일
  const isoDate = cleaned.match(/(?:(\d{4})[-./])?(\d{1,2})\s*(?:[-./]|월\s*)(\d{1,2})\s*일?/);
  if (isoDate) {
    const year = isoDate[1] ? Number(isoDate[1]) : now.getFullYear();
    const month = Number(isoDate[2]) - 1;
    const day = Number(isoDate[3]);
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      base.setFullYear(year, month, day);
      matchedDate = true;
      cleaned = cleaned.replace(isoDate[0], " ");
    }
  } else if (/\b오늘\b|오늘/.test(cleaned)) {
    matchedDate = true;
    cleaned = cleaned.replace(/오늘/g, " ");
  } else if (/내일/.test(cleaned)) {
    base.setDate(base.getDate() + 1);
    matchedDate = true;
    cleaned = cleaned.replace(/내일/g, " ");
  } else if (/모레/.test(cleaned)) {
    base.setDate(base.getDate() + 2);
    matchedDate = true;
    cleaned = cleaned.replace(/모레/g, " ");
  } else {
    const wdMap: Record<string, number> = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };
    const wdMatch = cleaned.match(/(?:이번\s*주|다음\s*주)?\s*([일월화수목금토])요일/);
    if (wdMatch) {
      const target = wdMap[wdMatch[1]];
      let diff = (target - base.getDay() + 7) % 7;
      if (/다음\s*주/.test(wdMatch[0]) || diff === 0) diff += 7;
      base.setDate(base.getDate() + diff);
      matchedDate = true;
      cleaned = cleaned.replace(wdMatch[0], " ");
    }
  }

  // 2) 시간: 오후 3시 30분 / 오전 10시 / 14:30 / 15시
  let matchedTime = false;
  const koTime = cleaned.match(/(오전|오후|저녁|밤|아침)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|(\s*반))?/);
  const colonTime = !koTime ? cleaned.match(/(오전|오후)?\s*(\d{1,2}):(\d{2})/) : null;

  if (koTime) {
    let hour = Number(koTime[2]);
    const min = koTime[3] ? Number(koTime[3]) : koTime[4] ? 30 : 0;
    const meridiem = koTime[1] || "";
    if ((meridiem === "오후" || meridiem === "저녁" || meridiem === "밤") && hour < 12) hour += 12;
    if (meridiem === "오전" && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
      base.setHours(hour, min, 0, 0);
      matchedTime = true;
      cleaned = cleaned.replace(koTime[0], " ");
    }
  } else if (colonTime) {
    let hour = Number(colonTime[2]);
    const min = Number(colonTime[3]);
    if (colonTime[1] === "오후" && hour < 12) hour += 12;
    if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
      base.setHours(hour, min, 0, 0);
      matchedTime = true;
      cleaned = cleaned.replace(colonTime[0], " ");
    }
  }

  if (!matchedDate && !matchedTime) return undefined;
  if (!matchedDate && matchedTime && base.getTime() < now.getTime()) {
    base.setDate(base.getDate() + 1);
  }

  const title = cleaned
    .replace(/^(?:에|부터|까지)\s*/g, "")
    .replace(/\s*(?:일정|캘린더|달력)(?:에|으로)?\s*(?:잡아|등록해|추가해|넣어|저장해)?(?:\s*(?:줘|주세요))?$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const end = new Date(base.getTime() + 60 * 60 * 1000);
  return { title: title || "새 일정", start: base, end };
}

/**
 * macOS 네이티브 Apple 앱(캘린더 · 미리알림 · 메모) 브릿지.
 * Google OAuth 설정 없이도 osascript(JXA/AppleScript)로 즉시 동작한다.
 */
export class AppleNativeBridge {
  constructor(private readonly platform = process.platform) {}

  get supported(): boolean {
    return this.platform === "darwin";
  }

  private async runOsa(script: string, lang: "AppleScript" | "JavaScript" = "AppleScript", timeoutMs = 12_000): Promise<string> {
    if (!this.supported) throw new Error("Apple 네이티브 앱 연동은 macOS에서만 지원됩니다.");
    const args = lang === "JavaScript" ? ["-l", "JavaScript", "-e", script] : ["-e", script];
    const { stdout } = await execFileAsync("osascript", args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout.trim();
  }

  /** 오늘부터 days일간의 Apple 캘린더 일정 조회 */
  async listUpcomingEvents(days = 3): Promise<AppleCalendarEvent[]> {
    const safeDays = Math.max(1, Math.min(14, Math.floor(days)));
    const script = `
      const app = Application("Calendar");
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
      const end = new Date(start.getTime() + ${safeDays} * 86400000);
      const out = [];
      const cals = app.calendars();
      for (let i = 0; i < cals.length; i++) {
        const cal = cals[i];
        let calName = "";
        try { calName = cal.name(); } catch (e) { continue; }
        let evs = [];
        try {
          evs = cal.events.whose({ _and: [{ startDate: { _greaterThanEquals: start } }, { startDate: { _lessThan: end } }] })();
        } catch (e) { continue; }
        for (let j = 0; j < evs.length && out.length < 30; j++) {
          const ev = evs[j];
          try {
            out.push({
              calendar: calName,
              title: String(ev.summary() || "(제목 없음)"),
              start: ev.startDate().toISOString(),
              end: ev.endDate().toISOString(),
              location: String(ev.location() || ""),
            });
          } catch (e) {}
        }
      }
      out.sort((a, b) => a.start.localeCompare(b.start));
      JSON.stringify(out.slice(0, 25));
    `;
    const raw = await this.runOsa(script, "JavaScript", 14_000);
    return raw ? (JSON.parse(raw) as AppleCalendarEvent[]) : [];
  }

  /** Apple 캘린더에 새 일정 생성 */
  async createCalendarEvent(input: { title: string; start: Date; end?: Date; location?: string; notes?: string; calendarName?: string }): Promise<AppleCalendarEvent> {
    const title = escapeAppleScriptString(input.title.trim() || "새 일정");
    const endDate = input.end ?? new Date(input.start.getTime() + 60 * 60 * 1000);
    const location = escapeAppleScriptString(input.location ?? "");
    const notes = escapeAppleScriptString(input.notes ?? "");
    const calPref = escapeAppleScriptString(input.calendarName ?? "");

    const script = `
      const app = Application("Calendar");
      const cals = app.calendars();
      if (!cals.length) throw new Error("사용 가능한 Apple 캘린더가 없습니다.");
      const preferred = "${calPref}";
      let target = cals[0];
      if (preferred) {
        const found = cals.find((c) => { try { return c.name() === preferred; } catch { return false; } });
        if (found) target = found;
      } else {
        const writable = cals.find((c) => { try { return c.writable() && !/생일|휴일|Holiday|Birthday/i.test(c.name()); } catch { return false; } });
        if (writable) target = writable;
      }
      const ev = app.Event({
        summary: "${title}",
        startDate: new Date(${input.start.getTime()}),
        endDate: new Date(${endDate.getTime()}),
        location: "${location}",
        description: "${notes}",
      });
      target.events.push(ev);
      JSON.stringify({
        calendar: target.name(),
        title: "${title}",
        start: new Date(${input.start.getTime()}).toISOString(),
        end: new Date(${endDate.getTime()}).toISOString(),
        location: "${location}",
      });
    `;
    const raw = await this.runOsa(script, "JavaScript", 12_000);
    return JSON.parse(raw) as AppleCalendarEvent;
  }

  /** Apple 미리알림(Reminders) 미완료 항목 조회 */
  async listReminders(limit = 20): Promise<AppleReminderItem[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const script = `
      const app = Application("Reminders");
      const out = [];
      const lists = app.lists();
      for (let i = 0; i < lists.length && out.length < ${safeLimit}; i++) {
        const list = lists[i];
        let listName = "";
        try { listName = list.name(); } catch (e) { continue; }
        let items = [];
        try { items = list.reminders.whose({ completed: false })(); } catch (e) { continue; }
        for (let j = 0; j < items.length && out.length < ${safeLimit}; j++) {
          const r = items[j];
          try {
            const due = r.dueDate();
            out.push({
              list: listName,
              name: String(r.name() || "(제목 없음)"),
              due: due ? due.toISOString() : "",
              body: String(r.body() || "").slice(0, 140),
            });
          } catch (e) {}
        }
      }
      JSON.stringify(out);
    `;
    const raw = await this.runOsa(script, "JavaScript", 12_000);
    return raw ? (JSON.parse(raw) as AppleReminderItem[]) : [];
  }

  /** Apple 미리알림에 새 할 일 추가 */
  async addReminder(input: { name: string; body?: string; due?: Date; listName?: string }): Promise<AppleReminderItem> {
    const name = escapeAppleScriptString(input.name.trim() || "새 할 일");
    const body = escapeAppleScriptString(input.body ?? "");
    const listPref = escapeAppleScriptString(input.listName ?? "");
    const dueExpr = input.due ? `dueDate: new Date(${input.due.getTime()}),` : "";
    const script = `
      const app = Application("Reminders");
      const lists = app.lists();
      if (!lists.length) throw new Error("사용 가능한 Apple 미리알림 목록이 없습니다.");
      const preferred = "${listPref}";
      let target = app.defaultList ? app.defaultList() : lists[0];
      if (preferred) {
        const found = lists.find((l) => { try { return l.name() === preferred; } catch { return false; } });
        if (found) target = found;
      }
      const item = app.Reminder({
        name: "${name}",
        body: "${body}",
        ${dueExpr}
      });
      target.reminders.push(item);
      JSON.stringify({
        list: target.name(),
        name: "${name}",
        due: ${input.due ? JSON.stringify(input.due.toISOString()) : '""'},
        body: "${body}",
      });
    `;
    const raw = await this.runOsa(script, "JavaScript", 12_000);
    return JSON.parse(raw) as AppleReminderItem;
  }

  /** Apple 메모(Notes) 검색 또는 최근 메모 조회 */
  async searchNotes(query = "", limit = 12): Promise<AppleNoteItem[]> {
    const q = escapeAppleScriptString(query.trim().toLowerCase());
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
    const script = `
      const app = Application("Notes");
      const q = "${q}";
      const notes = app.notes();
      const out = [];
      const maxScan = Math.min(notes.length, 60);
      for (let i = 0; i < maxScan && out.length < ${safeLimit}; i++) {
        const n = notes[i];
        try {
          const name = String(n.name() || "(제목 없음)");
          const plain = String(n.plaintext() || "");
          if (q && !(name.toLowerCase().includes(q) || plain.toLowerCase().includes(q))) continue;
          let folder = "Notes";
          try { folder = String(n.container().name() || "Notes"); } catch (e) {}
          out.push({
            folder,
            name,
            modified: n.modificationDate().toISOString(),
            snippet: plain.replace(/\\s+/g, " ").trim().slice(0, 180),
          });
        } catch (e) {}
      }
      JSON.stringify(out);
    `;
    const raw = await this.runOsa(script, "JavaScript", 14_000);
    return raw ? (JSON.parse(raw) as AppleNoteItem[]) : [];
  }

  /** Apple 메모(Notes)에 새 메모 생성 */
  async createNote(input: { title: string; body: string }): Promise<AppleNoteItem> {
    const title = escapeAppleScriptString(input.title.trim() || "ACP Hub 메모");
    const htmlBody = escapeAppleScriptString(
      `<h1>${input.title.trim() || "ACP Hub 메모"}</h1><p>${input.body
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\r?\n/g, "<br>")}</p>`,
    );
    const script = `
      const app = Application("Notes");
      const folders = app.folders();
      const target = folders.length ? folders[0] : app.defaultAccount().folders()[0];
      const note = app.Note({ body: "${htmlBody}" });
      target.notes.push(note);
      JSON.stringify({
        folder: target.name(),
        name: "${title}",
        modified: new Date().toISOString(),
        snippet: "${escapeAppleScriptString(input.body.slice(0, 160))}",
      });
    `;
    const raw = await this.runOsa(script, "JavaScript", 12_000);
    return JSON.parse(raw) as AppleNoteItem;
  }

  /** 대시보드/브리핑용 한 번에 요약 조회 (권한 거부된 앱은 경고로만 남기고 나머지는 정상 반환) */
  async overview(days = 3): Promise<AppleOverview> {
    const fetchedAt = new Date().toISOString();
    if (!this.supported) {
      return { supported: false, events: [], reminders: [], notes: [], warnings: ["macOS 전용 기능입니다."], fetchedAt };
    }
    const warnings: string[] = [];
    const [events, reminders, notes] = await Promise.all([
      this.listUpcomingEvents(days).catch((e) => {
        warnings.push(`캘린더: ${String((e as Error).message || e).split("\n")[0].slice(0, 90)}`);
        return [] as AppleCalendarEvent[];
      }),
      this.listReminders(15).catch((e) => {
        warnings.push(`미리알림: ${String((e as Error).message || e).split("\n")[0].slice(0, 90)}`);
        return [] as AppleReminderItem[];
      }),
      this.searchNotes("", 8).catch((e) => {
        warnings.push(`메모: ${String((e as Error).message || e).split("\n")[0].slice(0, 90)}`);
        return [] as AppleNoteItem[];
      }),
    ]);
    return { supported: true, events, reminders, notes, warnings, fetchedAt };
  }
}
