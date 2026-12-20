import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HybridBrain } from "./brain.js";
import type { KnowledgeFlywheel } from "./knowledge.js";
import type { LinkVault } from "./links.js";
import type { MemoryStore } from "./memory.js";
import type { NewsRadar } from "./news.js";
import { detectPromptInjection, scrubSensitiveData } from "./security.js";
import type { LearningLoop, SkillManager } from "./skills.js";

/**
 * 자가 발전 엔진 & 통합 SQLite FTS5 뇌 데이터베이스 (SelfEvolutionEngine)
 * - 앱이 켜져 있는 동안 백그라운드에서 주기적으로:
 *   1) 최신 AI·개발 뉴스 자동 수집 (10개 피드)
 *   2) 뉴스·세션·회의·링크·함정·장기기억·스킬을 통합 SQLite FTS5 DB(evolution.sqlite)로 인덱싱
 *   3) 실패/오류 패턴(Pitfall) 자가 반성 → 재발 방지 플레이북 자동 생성
 *   4) 반복 성공 워크플로 → 안전한 SKILL.md 자동 결정화(스크립트 비허용)
 *   5) 최신 AI 트렌드 × 누적 작업 결합 인사이트 도출 → 뇌 DB · 장기기억 · Obsidian 자동 반영
 * - 회사(work) 프로젝트 데이터는 개인 전역 DB/옵시디언에 절대 혼합되지 않도록 zone 격리 유지
 */

export interface EvolutionConfig {
  /** 백그라운드 자가 발전 루프 활성화 여부 */
  enabled: boolean;
  /** 자동 실행 주기 (분, 기본 60분, 10~1440) */
  intervalMinutes: number;
  /** 사이클마다 최신 AI·개발 뉴스 자동 수집 */
  autoNewsSync: boolean;
  /** 반복 워크플로를 SKILL.md 스킬로 자동 결정화 */
  autoCrystallizeSkills: boolean;
  /** 로컬 브레인(Ollama 등)으로 인사이트·플레이북 자동 합성 */
  autoSynthesizeInsights: boolean;
  /** 개인 옵시디언 볼트에 자가 발전 로그/노트 자동 미러링 */
  autoObsidianSync: boolean;
}

export function defaultEvolutionConfig(): EvolutionConfig {
  return {
    enabled: true,
    intervalMinutes: 60,
    autoNewsSync: true,
    autoCrystallizeSkills: true,
    autoSynthesizeInsights: true,
    autoObsidianSync: true,
  };
}

export type BrainDocKind =
  | "news"
  | "session"
  | "council"
  | "project"
  | "link"
  | "pitfall"
  | "memory"
  | "insight"
  | "playbook"
  | "skill";

export interface BrainDoc {
  id: string;
  kind: BrainDocKind;
  zone: "personal" | "work";
  projectId: string;
  title: string;
  summary: string;
  content: string;
  tags: string[];
  source: string;
  url: string;
  importance: number;
  hits: number;
  createdAt: string;
  updatedAt: string;
}

export type PlaybookCategory = "architecture" | "debugging" | "ai-trend" | "workflow" | "pitfall-fix" | "general";

export interface EvolutionPlaybook {
  id: string;
  category: PlaybookCategory;
  title: string;
  rule: string;
  evidence: string;
  source: "auto-evolution" | "agent" | "user";
  confidence: number; // 1~5
  uses: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EvolutionCycleLog {
  id: string;
  trigger: "startup" | "scheduled" | "manual" | "agent";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  newsAdded: number;
  docsIndexed: number;
  insightsCreated: number;
  playbooksCreated: number;
  skillsCreated: number;
  obsidianSynced: number;
  usedAi: boolean;
  summary: string;
}

export interface EvolutionStatus {
  running: boolean;
  enabled: boolean;
  intervalMinutes: number;
  dbPath: string;
  dbSizeBytes: number;
  backend: "sqlite-fts5";
  counts: {
    totalDocs: number;
    byKind: Record<string, number>;
    playbooks: number;
    activePlaybooks: number;
    cycles: number;
  };
  lastCycle?: EvolutionCycleLog;
  nextRunAt?: string;
}

// Node 22.5+ / Electron 45 내장 node:sqlite 동적 타입 래퍼 (외부 네이티브 모듈 불필요)
interface SqliteStmt {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

function openSqlite(filePath: string): SqliteDb {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("node:sqlite") as { DatabaseSync: new (file: string) => SqliteDb };
  return new mod.DatabaseSync(filePath);
}

function cleanText(raw: string, maxLen: number): string {
  const scrubbed = scrubSensitiveData(String(raw ?? "")).text;
  const inj = detectPromptInjection(scrubbed);
  const safe = inj.suspicious
    ? scrubbed.replace(/ignore\s+(all\s+)?(previous|prior)\s+instructions?/gi, "[filtered]")
    : scrubbed;
  return safe.trim().slice(0, maxLen);
}

function toFtsQuery(raw: string): string {
  const words = raw
    .normalize("NFC")
    .trim()
    .split(/[^a-zA-Z0-9가-힣_-]+/)
    .filter((w) => w.length >= 2)
    .slice(0, 6);
  if (!words.length) return "";
  return words.map((w) => `"${w.replace(/"/g, "")}"*`).join(" OR ");
}

export class SelfEvolutionEngine {
  readonly dbPath: string;
  private db: SqliteDb;
  private running = false;
  private startupTimer?: NodeJS.Timeout;
  private intervalTimer?: NodeJS.Timeout;
  private deferTimer?: NodeJS.Timeout;
  private nextRunAtMs?: number;

  constructor(
    readonly dataDir: string,
    private readonly deps: {
      getConfig: () => EvolutionConfig;
      brain: HybridBrain;
      news: NewsRadar;
      knowledge: KnowledgeFlywheel;
      links: LinkVault;
      memory: MemoryStore;
      skills: SkillManager;
      learning: LearningLoop;
      obsidianVault: () => string | undefined;
      isUserBusy?: () => boolean;
      onEvent?: (status: EvolutionStatus, cycle?: EvolutionCycleLog) => void;
    },
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "evolution.sqlite");
    this.db = openSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS brain_docs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        zone TEXT NOT NULL DEFAULT 'personal',
        project_id TEXT NOT NULL DEFAULT 'global',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        importance INTEGER NOT NULL DEFAULT 3,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_brain_docs_kind ON brain_docs(kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_brain_docs_zone ON brain_docs(zone, project_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
        doc_id UNINDEXED,
        title,
        summary,
        content,
        tags,
        source
      );

      CREATE TABLE IF NOT EXISTS playbooks (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        rule TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'auto-evolution',
        confidence INTEGER NOT NULL DEFAULT 3,
        uses INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evolution_cycles (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        news_added INTEGER NOT NULL DEFAULT 0,
        docs_indexed INTEGER NOT NULL DEFAULT 0,
        insights_created INTEGER NOT NULL DEFAULT 0,
        playbooks_created INTEGER NOT NULL DEFAULT 0,
        skills_created INTEGER NOT NULL DEFAULT 0,
        obsidian_synced INTEGER NOT NULL DEFAULT 0,
        used_ai INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL
      );
    `);
  }

  // ───────── DB 문서 Upsert / FTS5 검색 ─────────

  upsertDoc(doc: Omit<BrainDoc, "hits" | "updatedAt"> & { updatedAt?: string }): void {
    const now = doc.updatedAt || new Date().toISOString();
    const title = cleanText(doc.title, 180);
    const summary = cleanText(doc.summary, 600);
    const content = cleanText(doc.content, 6000);
    const tagsStr = [...new Set(doc.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))].slice(0, 12).join(",");
    const source = cleanText(doc.source, 80);

    const existing = this.db.prepare("SELECT hits FROM brain_docs WHERE id = ?").get(doc.id);
    const hits = typeof existing?.hits === "number" ? existing.hits : 0;

    this.db.prepare(`
      INSERT INTO brain_docs (id, kind, zone, project_id, title, summary, content, tags, source, url, importance, hits, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        zone = excluded.zone,
        project_id = excluded.project_id,
        title = excluded.title,
        summary = excluded.summary,
        content = excluded.content,
        tags = excluded.tags,
        source = excluded.source,
        url = excluded.url,
        importance = excluded.importance,
        updated_at = excluded.updated_at
    `).run(
      doc.id,
      doc.kind,
      doc.zone,
      doc.projectId || "global",
      title,
      summary,
      content,
      tagsStr,
      source,
      doc.url || "",
      Math.max(1, Math.min(5, Math.round(doc.importance || 3))),
      hits,
      doc.createdAt || now,
      now,
    );

    this.db.prepare("DELETE FROM brain_fts WHERE doc_id = ?").run(doc.id);
    this.db.prepare("INSERT INTO brain_fts (doc_id, title, summary, content, tags, source) VALUES (?, ?, ?, ?, ?, ?)").run(
      doc.id,
      title,
      summary,
      content,
      tagsStr.replace(/,/g, " "),
      source,
    );
  }

  private rowToDoc(r: Record<string, unknown>): BrainDoc {
    return {
      id: String(r.id),
      kind: String(r.kind) as BrainDocKind,
      zone: r.zone === "work" ? "work" : "personal",
      projectId: String(r.project_id ?? "global"),
      title: String(r.title ?? ""),
      summary: String(r.summary ?? ""),
      content: String(r.content ?? ""),
      tags: String(r.tags ?? "").split(",").filter(Boolean),
      source: String(r.source ?? ""),
      url: String(r.url ?? ""),
      importance: Number(r.importance ?? 3),
      hits: Number(r.hits ?? 0),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  /** SQLite FTS5 전문 검색 + 한국어 부분 일치 폴백 (영역 격리 엄격 적용) */
  search(
    query: string,
    opts: { kind?: string; zone?: "personal" | "work"; projectId?: string; limit?: number; bumpHits?: boolean } = {},
  ): BrainDoc[] {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
    const zone = opts.zone ?? "personal";
    const kindFilter = opts.kind && opts.kind !== "전체" ? opts.kind : undefined;
    const cleanQ = (query ?? "").trim();

    const zoneClause =
      zone === "work" && opts.projectId
        ? "d.project_id = ?"
        : "(d.zone = 'personal' OR d.project_id = ?)";
    const zoneParam = opts.projectId || "global";

    let rows: Array<Record<string, unknown>> = [];

    if (!cleanQ) {
      const sql = `
        SELECT d.* FROM brain_docs d
        WHERE ${zoneClause}
        ${kindFilter ? "AND d.kind = ?" : ""}
        ORDER BY d.updated_at DESC, d.importance DESC
        LIMIT ?
      `;
      rows = kindFilter
        ? this.db.prepare(sql).all(zoneParam, kindFilter, limit)
        : this.db.prepare(sql).all(zoneParam, limit);
    } else {
      const ftsQ = toFtsQuery(cleanQ);
      if (ftsQ) {
        try {
          const sql = `
            SELECT d.*, bm25(brain_fts) AS rank
            FROM brain_fts
            JOIN brain_docs d ON d.id = brain_fts.doc_id
            WHERE brain_fts MATCH ? AND ${zoneClause}
            ${kindFilter ? "AND d.kind = ?" : ""}
            ORDER BY rank ASC, d.importance DESC, d.updated_at DESC
            LIMIT ?
          `;
          rows = kindFilter
            ? this.db.prepare(sql).all(ftsQ, zoneParam, kindFilter, limit)
            : this.db.prepare(sql).all(ftsQ, zoneParam, limit);
        } catch {
          rows = [];
        }
      }
      // 한국어 부분문자열(예: "옵시디", "커밋")은 LIKE 보완 검색으로 빈 결과 방지
      if (rows.length < Math.min(5, limit)) {
        const like = `%${cleanQ.replace(/[%_]/g, "")}%`;
        const sql = `
          SELECT d.* FROM brain_docs d
          WHERE ${zoneClause}
          ${kindFilter ? "AND d.kind = ?" : ""}
          AND (d.title LIKE ? OR d.summary LIKE ? OR d.content LIKE ? OR d.tags LIKE ? OR d.source LIKE ?)
          ORDER BY d.importance DESC, d.updated_at DESC
          LIMIT ?
        `;
        const extra = kindFilter
          ? this.db.prepare(sql).all(zoneParam, kindFilter, like, like, like, like, like, limit)
          : this.db.prepare(sql).all(zoneParam, like, like, like, like, like, limit);
        const seen = new Set(rows.map((r) => String(r.id)));
        for (const ex of extra) {
          if (!seen.has(String(ex.id))) {
            seen.add(String(ex.id));
            rows.push(ex);
            if (rows.length >= limit) break;
          }
        }
      }
    }

    const docs = rows.map((r) => this.rowToDoc(r));
    if (opts.bumpHits && docs.length) {
      const bump = this.db.prepare("UPDATE brain_docs SET hits = hits + 1 WHERE id = ?");
      for (const d of docs) bump.run(d.id);
    }
    return docs;
  }

  // ───────── 플레이북 & 인사이트 관리 ─────────

  private rowToPlaybook(r: Record<string, unknown>): EvolutionPlaybook {
    return {
      id: String(r.id),
      category: String(r.category) as PlaybookCategory,
      title: String(r.title ?? ""),
      rule: String(r.rule ?? ""),
      evidence: String(r.evidence ?? ""),
      source: (String(r.source ?? "auto-evolution") as EvolutionPlaybook["source"]),
      confidence: Number(r.confidence ?? 3),
      uses: Number(r.uses ?? 0),
      active: Boolean(r.active),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  listPlaybooks(opts: { activeOnly?: boolean; limit?: number } = {}): EvolutionPlaybook[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 60));
    const sql = opts.activeOnly
      ? "SELECT * FROM playbooks WHERE active = 1 ORDER BY confidence DESC, uses DESC, updated_at DESC LIMIT ?"
      : "SELECT * FROM playbooks ORDER BY active DESC, confidence DESC, updated_at DESC LIMIT ?";
    return this.db.prepare(sql).all(limit).map((r) => this.rowToPlaybook(r));
  }

  addPlaybook(input: {
    id?: string;
    category?: PlaybookCategory;
    title: string;
    rule: string;
    evidence?: string;
    source?: EvolutionPlaybook["source"];
    confidence?: number;
  }): EvolutionPlaybook {
    const title = cleanText(input.title, 120);
    const rule = cleanText(input.rule, 600);
    if (!title || !rule) throw new Error("플레이북 제목과 규칙 내용을 입력하세요.");
    const now = new Date().toISOString();
    // 제목 유사 중복 방지
    const dup = this.db.prepare("SELECT * FROM playbooks WHERE lower(title) = lower(?)").get(title);
    const id = dup ? String(dup.id) : (input.id || `pb-${randomUUID().slice(0, 8)}`);
    const cat = input.category || "general";
    const evidence = cleanText(input.evidence || "", 400);
    const source = input.source || "auto-evolution";
    const conf = Math.max(1, Math.min(5, Math.round(input.confidence ?? 4)));

    this.db.prepare(`
      INSERT INTO playbooks (id, category, title, rule, evidence, source, confidence, uses, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        category = excluded.category,
        rule = excluded.rule,
        evidence = CASE WHEN excluded.evidence != '' THEN excluded.evidence ELSE playbooks.evidence END,
        confidence = MAX(playbooks.confidence, excluded.confidence),
        updated_at = excluded.updated_at
    `).run(id, cat, title, rule, evidence, source, conf, now, now);

    // 통합 검색 DB에도 함께 인덱싱
    this.upsertDoc({
      id: `playbook:${id}`,
      kind: "playbook",
      zone: "personal",
      projectId: "global",
      title: `[플레이북/${cat}] ${title}`,
      summary: rule,
      content: `${rule}${evidence ? `\n\n근거: ${evidence}` : ""}`,
      tags: ["playbook", cat, source],
      source,
      url: "",
      importance: conf,
      createdAt: now,
      updatedAt: now,
    });

    const saved = this.db.prepare("SELECT * FROM playbooks WHERE id = ?").get(id)!;
    return this.rowToPlaybook(saved);
  }

  togglePlaybook(id: string, active: boolean): boolean {
    const r = this.db.prepare("UPDATE playbooks SET active = ?, updated_at = ? WHERE id = ?").run(
      active ? 1 : 0,
      new Date().toISOString(),
      id,
    );
    return r.changes > 0;
  }

  removePlaybook(id: string): boolean {
    const r = this.db.prepare("DELETE FROM playbooks WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM brain_docs WHERE id = ?").run(`playbook:${id}`);
    this.db.prepare("DELETE FROM brain_fts WHERE doc_id = ?").run(`playbook:${id}`);
    return r.changes > 0;
  }

  /** 에이전트 또는 자가 발전 루프가 새로운 인사이트/교훈을 통합 뇌 DB에 기록 */
  recordInsight(input: {
    title: string;
    content: string;
    category?: string;
    tags?: string[];
    source?: string;
    zone?: "personal" | "work";
    projectId?: string;
    promoteToMemory?: boolean;
  }): BrainDoc {
    const title = cleanText(input.title, 140);
    const content = cleanText(input.content, 4000);
    if (!title || !content) throw new Error("인사이트 제목과 내용을 입력하세요.");
    const now = new Date().toISOString();
    const id = `insight:${randomUUID().slice(0, 8)}`;
    const zone = input.zone ?? "personal";
    const projectId = input.projectId || "global";
    const tags = ["insight", ...(input.category ? [input.category] : []), ...(input.tags ?? [])];
    const source = input.source || "self-evolution";

    this.upsertDoc({
      id,
      kind: "insight",
      zone,
      projectId,
      title,
      summary: content.split(/\r?\n/)[0].slice(0, 260),
      content,
      tags,
      source,
      url: "",
      importance: 4,
      createdAt: now,
      updatedAt: now,
    });

    if (input.promoteToMemory !== false) {
      try {
        this.deps.memory.add({
          scope: zone === "work" ? `project:${projectId}` : "global",
          category: "workflow",
          content: `[자가 발전 인사이트] ${title} — ${content.slice(0, 260)}`,
          tags: tags.slice(0, 5),
          importance: 4,
        });
      } catch { /* ignore */ }
    }

    const row = this.db.prepare("SELECT * FROM brain_docs WHERE id = ?").get(id)!;
    return this.rowToDoc(row);
  }

  /** 새 에이전트 세션 컨텍스트에 자동 주입할 핵심 자가 발전 플레이북 & 최신 인사이트 */
  contextBlock(limit = 6): string {
    const pbs = this.listPlaybooks({ activeOnly: true, limit });
    const recentInsights = this.search("", { kind: "insight", zone: "personal", limit: 3 });
    if (!pbs.length && !recentInsights.length) return "";
    const bump = this.db.prepare("UPDATE playbooks SET uses = uses + 1 WHERE id = ?");
    for (const p of pbs) bump.run(p.id);
    const lines: string[] = [];
    if (pbs.length) {
      lines.push(...pbs.map((p) => `- [${p.category}] **${p.title}**: ${p.rule}`));
    }
    if (recentInsights.length) {
      lines.push(...recentInsights.map((i) => `- [인사이트] **${i.title}**: ${i.summary.slice(0, 180)}`));
    }
    return lines.join("\n");
  }

  // ───────── 모든 소스 → SQLite FTS5 통합 동기화 ─────────

  syncAllSourcesToDb(): number {
    let indexed = 0;

    // 1) 뉴스 브레인
    for (const n of this.deps.news.list({ limit: 350 })) {
      this.upsertDoc({
        id: `news:${n.id}`,
        kind: "news",
        zone: "personal",
        projectId: "global",
        title: n.title,
        summary: n.summary,
        content: `${n.title}\n${n.summary}\n출처: ${n.sourceName}\n링크: ${n.url}`,
        tags: [n.category, ...n.tags],
        source: n.sourceName,
        url: n.url,
        importance: n.score,
        createdAt: n.publishedAt,
        updatedAt: n.fetchedAt,
      });
      indexed++;
    }

    // 2) 지식 저장소 (세션 · 회의 · 프로젝트 · 링크 · 뉴스 · 함정)
    for (const k of this.deps.knowledge.list()) {
      let body = k.summary;
      try {
        if (k.localPath && fs.existsSync(k.localPath)) {
          body = fs.readFileSync(k.localPath, "utf8").slice(0, 5000);
        }
      } catch { /* ignore */ }
      this.upsertDoc({
        id: `knowledge:${k.id}`,
        kind: k.kind,
        zone: k.zone,
        projectId: k.projectId,
        title: k.title,
        summary: k.summary,
        content: body,
        tags: k.tags,
        source: k.agentId || k.kind,
        url: k.obsidianPath || k.localPath,
        importance: k.kind === "pitfall" || k.kind === "council" || k.kind === "project" ? 4 : 3,
        createdAt: k.createdAt,
        updatedAt: k.createdAt,
      });
      indexed++;
    }

    // 3) 스레드·인스타·웹 링크 자료함
    for (const l of this.deps.links.list()) {
      this.upsertDoc({
        id: `link:${l.id}`,
        kind: "link",
        zone: "personal",
        projectId: "global",
        title: `#${l.num} ${l.title}`,
        summary: `${l.summary} · 활용: ${l.useCase}`,
        content: [l.title, l.summary, l.useCase, l.memo, l.rawExcerpt].filter(Boolean).join("\n"),
        tags: [l.platform, l.category, ...l.tags],
        source: l.author || l.platform,
        url: l.url,
        importance: l.rating,
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
      });
      indexed++;
    }

    // 4) 장기 기억
    for (const m of this.deps.memory.list()) {
      const isWork = m.scope.startsWith("project:");
      const projectId = isWork ? m.scope.slice("project:".length) : "global";
      this.upsertDoc({
        id: `memory:${m.id}`,
        kind: "memory",
        zone: isWork ? "work" : "personal",
        projectId,
        title: `[기억/${m.category}] ${m.content.slice(0, 64)}`,
        summary: m.content,
        content: m.content,
        tags: [m.category, ...m.tags],
        source: "memory",
        url: "",
        importance: m.importance,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      });
      indexed++;
    }

    // 5) 설치된 SKILL.md 스킬
    for (const s of this.deps.skills.list()) {
      this.upsertDoc({
        id: `skill:${s.id}`,
        kind: "skill",
        zone: "personal",
        projectId: "global",
        title: `[스킬] ${s.name}`,
        summary: s.description,
        content: `${s.description}\n트리거: ${s.triggers.join(", ")}\n\n${s.body}`,
        tags: ["skill", ...s.tags, ...s.triggers.slice(0, 4)],
        source: s.source,
        url: s.filePath || "",
        importance: s.enabled ? 4 : 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      indexed++;
    }

    return indexed;
  }

  // ───────── 자율 자가 발전 사이클 ─────────

  async runCycle(
    trigger: EvolutionCycleLog["trigger"] = "manual",
    opts: { skipNews?: boolean; skipAi?: boolean } = {},
  ): Promise<EvolutionCycleLog> {
    if (this.running) {
      const last = this.listCycles(1)[0];
      if (last) return last;
      throw new Error("이미 자가 발전 사이클이 실행 중입니다.");
    }
    this.running = true;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    this.deps.onEvent?.(this.status());

    const cfg = this.deps.getConfig();
    let newsAdded = 0;
    let docsIndexed = 0;
    let insightsCreated = 0;
    let playbooksCreated = 0;
    let skillsCreated = 0;
    let obsidianSynced = 0;
    let usedAi = false;
    const notes: string[] = [];

    try {
      // 1단계: 최신 AI · 개발 뉴스 자동 수집
      if (cfg.autoNewsSync && !opts.skipNews) {
        try {
          const nr = await this.deps.news.syncNow({ skipAi: opts.skipAi });
          newsAdded = nr.added;
          notes.push(`뉴스 신규 ${nr.added}건 수집 (소스 ${nr.succeededSources}개)`);
        } catch (e) {
          notes.push(`뉴스 수집 생략 (${(e as Error).message.slice(0, 60)})`);
        }
      }

      // 2단계: 전체 지식·뉴스·링크·기억·스킬을 SQLite FTS5 뇌 DB로 통합 인덱싱
      docsIndexed = this.syncAllSourcesToDb();

      // 3단계: 실패/오류 패턴(Pitfall) 분석 → 재발 방지 플레이북 자동 생성
      const discovery = this.deps.learning.discoverPatterns();
      const existingPlaybookTitles = new Set(this.listPlaybooks({ limit: 200 }).map((p) => p.title.toLowerCase()));

      for (const pat of discovery.patterns) {
        if (pat.kind === "pitfall") {
          const title = `반복 오류 방어: ${pat.detail.slice(0, 48)}`;
          if (!existingPlaybookTitles.has(title.toLowerCase())) {
            this.addPlaybook({
              category: "pitfall-fix",
              title,
              rule: `유사 작업 실행 전 다음 반복 오류를 사전 점검하고 우회/검증 절차를 적용한다: ${pat.detail.slice(0, 260)}`,
              evidence: `최근 실행 트레이스에서 ${pat.occurrences}회 반복 감지`,
              source: "auto-evolution",
              confidence: Math.min(5, 3 + Math.floor(pat.occurrences / 2)),
            });
            existingPlaybookTitles.add(title.toLowerCase());
            playbooksCreated++;
          }
        }
      }

      // 4단계: 반복 성공 워크플로 → 안전한 SKILL.md 자동 결정화 (스크립트 실행은 기본 차단)
      if (cfg.autoCrystallizeSkills) {
        const installedIds = new Set(this.deps.skills.list().map((s) => s.id));
        for (const pat of discovery.patterns) {
          if (pat.kind === "skill_candidate" && pat.suggestedSkillMarkdown && !installedIds.has(pat.id)) {
            try {
              this.deps.skills.install(pat.id, pat.suggestedSkillMarkdown, { allowScripts: false });
              installedIds.add(pat.id);
              skillsCreated++;
            } catch { /* ignore */ }
          }
        }
        if (skillsCreated > 0) notes.push(`자동 스킬 ${skillsCreated}개 결정화`);
      }

      // 5단계: 로컬 브레인(Ollama 등)으로 최신 뉴스 × 누적 작업 결합 자가 발전 인사이트 & 플레이북 합성
      if (cfg.autoSynthesizeInsights && !opts.skipAi) {
        const recentNews = this.deps.news.list({ limit: 8 });
        const recentWork = this.deps.knowledge.list({ zone: "personal" }).slice(0, 6);
        const recentLinks = this.deps.links.list().slice(0, 4);

        if (recentNews.length || recentWork.length || recentLinks.length) {
          try {
            const contextPrompt = [
              "=== 최신 AI · 개발 뉴스 ===",
              ...recentNews.map((n) => `- [${n.category}] ${n.title}: ${n.summary.slice(0, 140)}`),
              "",
              "=== 최근 내 작업 · 회의 · 함정 ===",
              ...recentWork.map((w) => `- [${w.kind}] ${w.title}: ${w.summary.slice(0, 140)}`),
              ...(recentLinks.length
                ? ["", "=== 저장한 스레드/인스타/웹 링크 ===", ...recentLinks.map((l) => `- #${l.num} ${l.title}: ${l.summary.slice(0, 120)}`)]
                : []),
            ].join("\n");

            const res = await this.deps.brain.chat(
              [
                {
                  role: "system",
                  content:
                    "너는 ACP Hub 멀티에이전트 팀의 자가 발전(Self-Evolution) 연구원이다.\n" +
                    "최신 AI·개발 뉴스와 최근 작업/함정/링크를 결합해 팀의 다음 작업 성능을 높일 인사이트와 실전 플레이북 규칙을 JSON으로만 반환하라.\n" +
                    '형식: {"insightTitle":"핵심 인사이트 제목","insightBody":"3~4문장 구체적 실행 아이디어","playbookCategory":"ai-trend|workflow|architecture|debugging|pitfall-fix","playbookTitle":"플레이북 제목","playbookRule":"에이전트가 다음 세션부터 지킬 구체적 행동 규칙 1~2문장"}',
                },
                { role: "user", content: contextPrompt.slice(0, 3200) },
              ],
              { timeoutMs: 35_000, maxTokens: 550 },
            );

            const block =
              /```(?:json)?\s*([\s\S]*?)```/.exec(res.text)?.[1] ??
              res.text.slice(res.text.indexOf("{"), res.text.lastIndexOf("}") + 1);
            const parsed = JSON.parse(block) as {
              insightTitle?: string;
              insightBody?: string;
              playbookCategory?: PlaybookCategory;
              playbookTitle?: string;
              playbookRule?: string;
            };

            if (parsed.insightTitle && parsed.insightBody) {
              this.recordInsight({
                title: parsed.insightTitle,
                content: parsed.insightBody,
                category: "self-evolution",
                tags: ["ai-synthesis", res.model],
                source: `brain:${res.model}`,
                zone: "personal",
                projectId: "global",
              });
              insightsCreated++;
              usedAi = true;
            }
            if (parsed.playbookTitle && parsed.playbookRule && !existingPlaybookTitles.has(parsed.playbookTitle.toLowerCase())) {
              const validCats: PlaybookCategory[] = ["architecture", "debugging", "ai-trend", "workflow", "pitfall-fix", "general"];
              const cat = validCats.includes(parsed.playbookCategory as PlaybookCategory) ? parsed.playbookCategory! : "ai-trend";
              this.addPlaybook({
                category: cat,
                title: parsed.playbookTitle,
                rule: parsed.playbookRule,
                evidence: `자가 발전 사이클 (${res.model})`,
                source: "auto-evolution",
                confidence: 4,
              });
              playbooksCreated++;
              usedAi = true;
            }
          } catch {
            /* 로컬 브레인 미연결 시 아래 휴리스틱 인사이트로 안전 폴백 */
          }
        }
      }

      // AI 합성 미수행 시에도 신규 뉴스가 있으면 휴리스틱 인사이트 1건 기록
      if (!insightsCreated && newsAdded > 0) {
        const top = this.deps.news.list({ limit: 3 });
        if (top.length) {
          this.recordInsight({
            title: `최신 AI·개발 동향 자동 흡수 (${new Date().toISOString().slice(0, 10)})`,
            content: top.map((n, i) => `${i + 1}. [${n.category}] ${n.title} (${n.sourceName})`).join("\n"),
            category: "news-digest",
            tags: top.flatMap((n) => n.tags).slice(0, 6),
            source: "auto-evolution",
            zone: "personal",
            projectId: "global",
            promoteToMemory: false,
          });
          insightsCreated++;
        }
      }

      // 6단계: Obsidian 볼트 자동 미러링 + 자가 발전 대시보드 마크다운 내보내기
      if (cfg.autoObsidianSync) {
        obsidianSynced = this.syncEvolutionToObsidian();
      }

      const finishedAt = new Date().toISOString();
      const summary = [
        ...notes,
        `DB ${docsIndexed}건 인덱싱`,
        ...(insightsCreated ? [`인사이트 +${insightsCreated}`] : []),
        ...(playbooksCreated ? [`플레이북 +${playbooksCreated}`] : []),
        ...(obsidianSynced ? [`옵시디언 ${obsidianSynced}건 동기화`] : []),
      ].join(" · ");

      const cycle: EvolutionCycleLog = {
        id: `evo-${randomUUID().slice(0, 8)}`,
        trigger,
        startedAt,
        finishedAt,
        durationMs: Date.now() - t0,
        newsAdded,
        docsIndexed,
        insightsCreated,
        playbooksCreated,
        skillsCreated,
        obsidianSynced,
        usedAi,
        summary,
      };

      this.db.prepare(`
        INSERT INTO evolution_cycles (id, trigger, started_at, finished_at, duration_ms, news_added, docs_indexed, insights_created, playbooks_created, skills_created, obsidian_synced, used_ai, summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cycle.id,
        cycle.trigger,
        cycle.startedAt,
        cycle.finishedAt,
        cycle.durationMs,
        cycle.newsAdded,
        cycle.docsIndexed,
        cycle.insightsCreated,
        cycle.playbooksCreated,
        cycle.skillsCreated,
        cycle.obsidianSynced,
        cycle.usedAi ? 1 : 0,
        cycle.summary,
      );

      this.running = false;
      this.deps.onEvent?.(this.status(), cycle);
      return cycle;
    } catch (e) {
      this.running = false;
      this.deps.onEvent?.(this.status());
      throw e;
    }
  }

  private syncEvolutionToObsidian(): number {
    let synced = 0;
    try {
      const r = this.deps.knowledge.syncAllToObsidian();
      synced += r.synced;
    } catch { /* Obsidian 미연결 시 무시 */ }

    const vault = this.deps.obsidianVault();
    if (!vault || !fs.existsSync(vault)) return synced;

    try {
      const dir = path.join(vault, "ACP-Hub", "Evolution");
      fs.mkdirSync(dir, { recursive: true });
      const pbs = this.listPlaybooks({ activeOnly: true, limit: 40 });
      const insights = this.search("", { kind: "insight", zone: "personal", limit: 25 });
      const md = [
        "# ACP Hub 자가 발전 브레인 DB (자동 갱신)",
        "",
        `- 마지막 갱신: ${new Date().toLocaleString("ko-KR")}`,
        `- 활성 플레이북: ${pbs.length}개 · 누적 인사이트: ${insights.length}건`,
        "",
        "## 자가 습득 플레이북 (에이전트 행동 규칙)",
        ...(pbs.length
          ? pbs.map((p) => `- **[${p.category}] ${p.title}**: ${p.rule}${p.evidence ? ` _(${p.evidence})_` : ""}`)
          : ["- 아직 생성된 플레이북이 없습니다."]),
        "",
        "## 최신 자가 발전 인사이트",
        ...(insights.length
          ? insights.map((i) => `### ${i.title} (${i.createdAt.slice(0, 10)})\n${i.content}\n`)
          : ["- 아직 기록된 인사이트가 없습니다."]),
        "",
      ].join("\n");
      fs.writeFileSync(path.join(dir, "SELF-EVOLUTION.md"), md, { mode: 0o600 });
      synced++;
    } catch { /* ignore */ }
    return synced;
  }

  listCycles(limit = 20): EvolutionCycleLog[] {
    const rows = this.db
      .prepare("SELECT * FROM evolution_cycles ORDER BY started_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(100, limit)));
    return rows.map((r) => ({
      id: String(r.id),
      trigger: String(r.trigger) as EvolutionCycleLog["trigger"],
      startedAt: String(r.started_at),
      finishedAt: String(r.finished_at),
      durationMs: Number(r.duration_ms ?? 0),
      newsAdded: Number(r.news_added ?? 0),
      docsIndexed: Number(r.docs_indexed ?? 0),
      insightsCreated: Number(r.insights_created ?? 0),
      playbooksCreated: Number(r.playbooks_created ?? 0),
      skillsCreated: Number(r.skills_created ?? 0),
      obsidianSynced: Number(r.obsidian_synced ?? 0),
      usedAi: Boolean(r.used_ai),
      summary: String(r.summary ?? ""),
    }));
  }

  status(): EvolutionStatus {
    const cfg = this.deps.getConfig();
    const kindRows = this.db.prepare("SELECT kind, COUNT(*) AS cnt FROM brain_docs GROUP BY kind").all();
    const byKind: Record<string, number> = {};
    let totalDocs = 0;
    for (const r of kindRows) {
      const k = String(r.kind);
      const c = Number(r.cnt ?? 0);
      byKind[k] = c;
      totalDocs += c;
    }
    const pbRow = this.db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS act FROM playbooks").get();
    const cycRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM evolution_cycles").get();
    let dbSizeBytes = 0;
    try { dbSizeBytes = fs.statSync(this.dbPath).size; } catch { /* ignore */ }

    return {
      running: this.running,
      enabled: cfg.enabled,
      intervalMinutes: cfg.intervalMinutes,
      dbPath: this.dbPath,
      dbSizeBytes,
      backend: "sqlite-fts5",
      counts: {
        totalDocs,
        byKind,
        playbooks: Number(pbRow?.total ?? 0),
        activePlaybooks: Number(pbRow?.act ?? 0),
        cycles: Number(cycRow?.cnt ?? 0),
      },
      lastCycle: this.listCycles(1)[0],
      nextRunAt: cfg.enabled && this.nextRunAtMs ? new Date(this.nextRunAtMs).toISOString() : undefined,
    };
  }

  // ───────── 백그라운드 자동 스케줄러 (앱이 켜져 있는 동안 계속 자가 발전) ─────────

  startScheduler() {
    this.stopScheduler();
    const cfg = this.deps.getConfig();
    if (!cfg.enabled) return;

    const intervalMs = Math.max(10, Math.min(1440, cfg.intervalMinutes || 60)) * 60_000;
    const last = this.listCycles(1)[0];
    const lastMs = last ? Date.parse(last.finishedAt) : 0;
    const overdue = !lastMs || Date.now() - lastMs >= intervalMs * 0.9;

    const triggerScheduled = (kind: "startup" | "scheduled") => {
      if (!this.deps.getConfig().enabled || this.running) return;
      if (this.deps.isUserBusy?.()) {
        // 사용자가 활발히 대화 중이면 2분 뒤 유휴 시점으로 양보
        clearTimeout(this.deferTimer);
        this.deferTimer = setTimeout(() => triggerScheduled(kind), 120_000);
        this.deferTimer.unref();
        return;
      }
      void this.runCycle(kind).catch(() => undefined);
    };

    if (overdue) {
      // 앱 시작 직후 UI 버벅임을 피하기 위해 90초 뒤 첫 자가 발전 워밍업 실행
      this.nextRunAtMs = Date.now() + 90_000;
      this.startupTimer = setTimeout(() => {
        this.nextRunAtMs = Date.now() + intervalMs;
        triggerScheduled("startup");
      }, 90_000);
      this.startupTimer.unref();
    } else {
      this.nextRunAtMs = lastMs + intervalMs;
    }

    this.intervalTimer = setInterval(() => {
      this.nextRunAtMs = Date.now() + intervalMs;
      triggerScheduled("scheduled");
    }, intervalMs);
    this.intervalTimer.unref();
  }

  stopScheduler() {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    if (this.deferTimer) clearTimeout(this.deferTimer);
    this.startupTimer = this.intervalTimer = this.deferTimer = undefined;
    this.nextRunAtMs = undefined;
  }

  close() {
    this.stopScheduler();
    try { this.db.close(); } catch { /* ignore */ }
  }
}
