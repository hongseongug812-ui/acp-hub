import * as fs from "node:fs";
import * as path from "node:path";
import { scrubSensitiveData } from "./security.js";
import type { AuditEntry, Checkpoint, CouncilState, DecisionLog, SessionMeta, TranscriptEntry } from "./types.js";

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    // 손상된 파일은 덮어쓰지 않고 백업 후 기본값으로 시작
    const bak = `${file}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(file, bak);
    } catch {
      /* ignore */
    }
    console.error(`[store] ${file} 파싱 실패, ${bak}로 백업함`, e);
    return fallback;
  }
}

function readJsonl<T>(file: string, limit?: number): T[] {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const slice = limit ? lines.slice(-limit) : lines;
  const out: T[] = [];
  for (const l of slice) {
    try {
      out.push(JSON.parse(l) as T);
    } catch {
      /* 깨진 줄은 건너뜀 */
    }
  }
  return out;
}

/** 로그·트랜스크립트에 남기기 전에 비밀정보(API 키·JWT·OTP·카드·비밀번호·주민번호)를 마스킹 */
export function maskSecrets(s: string): string {
  return scrubSensitiveData(s).text.replace(/\[MASKED:[A-Z_]+\]/g, "[MASKED]");
}

export const AUDIT_MAX_BYTES = 10 * 1024 * 1024;

export class Store {
  constructor(readonly dir: string) {
    fs.mkdirSync(path.join(dir, "transcripts"), { recursive: true });
  }

  private f(name: string) {
    return path.join(this.dir, name);
  }

  // sessions
  listSessions(): SessionMeta[] {
    return readJson<SessionMeta[]>(this.f("sessions.json"), []);
  }
  upsertSession(s: SessionMeta): void {
    const all = this.listSessions().filter((x) => x.id !== s.id);
    all.push(s);
    writeJsonAtomic(this.f("sessions.json"), all);
  }
  getSession(id: string): SessionMeta | undefined {
    return this.listSessions().find((s) => s.id === id);
  }

  // transcripts
  private transcriptFile(sessionId: string) {
    // sessionId는 에이전트가 정한 값이라 파일명으로 쓰기 전에 정규화
    const safe = sessionId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 128);
    return path.join(this.dir, "transcripts", `${safe}.jsonl`);
  }
  appendTranscript(sessionId: string, e: TranscriptEntry): void {
    const masked =
      "text" in e ? { ...e, text: maskSecrets(e.text) } :
      e.type === "plan" ? { ...e, entries: e.entries.map((x) => ({ ...x, content: maskSecrets(x.content) })) } : e;
    fs.appendFileSync(this.transcriptFile(sessionId), JSON.stringify(masked) + "\n", { mode: 0o600 });
  }
  readTranscript(sessionId: string, limit = 500): TranscriptEntry[] {
    return readJsonl<TranscriptEntry>(this.transcriptFile(sessionId), limit);
  }

  // audit
  appendAudit(e: AuditEntry): void {
    this.rotateAudit();
    fs.appendFileSync(this.f("audit.jsonl"), JSON.stringify({ ...e, target: maskSecrets(e.target) }) + "\n", { mode: 0o600 });
  }
  /** audit.jsonl이 상한을 넘으면 audit.1.jsonl로 옮긴다 (이전 audit.1은 덮어씀) */
  private rotateAudit(maxBytes = AUDIT_MAX_BYTES): void {
    const file = this.f("audit.jsonl");
    try {
      if (fs.statSync(file).size < maxBytes) return;
    } catch {
      return;
    }
    fs.renameSync(file, this.f("audit.1.jsonl"));
  }
  readAudit(limit = 300): AuditEntry[] {
    const cur = readJsonl<AuditEntry>(this.f("audit.jsonl"), limit);
    if (cur.length >= limit) return cur;
    // 회전 직후에는 이전 파일 끝부분으로 채운다
    return [...readJsonl<AuditEntry>(this.f("audit.1.jsonl"), limit - cur.length), ...cur];
  }

  // checkpoints
  listCheckpoints(): Checkpoint[] {
    return readJson<Checkpoint[]>(this.f("checkpoints.json"), []);
  }
  addCheckpoint(c: Checkpoint): void {
    const all = this.listCheckpoints();
    all.push(c);
    writeJsonAtomic(this.f("checkpoints.json"), all.slice(-500));
  }

  // decisions
  listDecisions(projectId?: string): DecisionLog[] {
    const all = readJson<DecisionLog[]>(this.f("decisions.json"), []);
    return projectId ? all.filter((d) => d.projectId === projectId) : all;
  }
  addDecision(d: DecisionLog): void {
    const all = this.listDecisions();
    all.push(d);
    writeJsonAtomic(this.f("decisions.json"), all);
  }
  removeDecision(id: string): void {
    writeJsonAtomic(
      this.f("decisions.json"),
      this.listDecisions().filter((d) => d.id !== id),
    );
  }

  // usage: { "YYYY-MM-DD": usd }
  addUsage(day: string, usd: number): number {
    const u = readJson<Record<string, number>>(this.f("usage.json"), {});
    u[day] = (u[day] ?? 0) + usd;
    writeJsonAtomic(this.f("usage.json"), u);
    return u[day];
  }
  getUsage(day: string): number {
    return readJson<Record<string, number>>(this.f("usage.json"), {})[day] ?? 0;
  }

  // councils
  saveCouncil(c: CouncilState): void {
    writeJsonAtomic(path.join(this.f("councils"), `${c.id.replace(/[^\w-]/g, "_")}.json`), c);
  }
  listCouncils(limit = 30): CouncilState[] {
    const dir = this.f("councils");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJson<CouncilState | null>(path.join(dir, f), null))
      .filter((c): c is CouncilState => !!c)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  saveBriefing(day: string, md: string): void {
    fs.mkdirSync(this.f("briefings"), { recursive: true });
    fs.writeFileSync(path.join(this.f("briefings"), `${day}.md`), md, { mode: 0o600 });
  }
  readBriefing(day: string): string | undefined {
    const file = path.join(this.f("briefings"), `${day}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }
}

export function localDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
