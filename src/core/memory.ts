import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";
import { scrubSensitiveData } from "./security.js";
import type { TranscriptEntry } from "./types.js";

/**
 * OpenUltron 장기 기억 + Residual Memory 컨텍스트 압축 + 기기 간 이력 동기화(history.jsonl)
 * - 프로젝트 zone(personal / work) 격리 유지
 * - 검색 히트 카운트(Memory Leaderboard) + 태그 + 중요도 가중 랭킹
 */

export type MemoryCategory = "fact" | "preference" | "workflow" | "episode" | "pitfall";

export interface MemoryItem {
  id: string;
  /** "global" 또는 "project:<projectId>" */
  scope: string;
  category: MemoryCategory;
  content: string;
  tags: string[];
  importance: number; // 1~5
  hits: number;
  createdAt: string;
  updatedAt: string;
}

export interface SyncHistoryEntry {
  id: string;
  t: string;
  source: "desktop" | "voice" | "telegram" | "mobile" | "pilot";
  role: "user" | "assistant" | "system";
  text: string;
  sessionId?: string;
}

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "to", "of", "in", "for", "on", "and", "or", "with",
  "이", "그", "저", "것", "수", "등", "및", "에서", "으로", "하고", "해줘", "알려줘", "보여줘",
]);

function tokenize(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .split(/[^a-z0-9가-힣_-]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export class MemoryStore {
  private readonly memFile: string;
  private readonly historyFile: string;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.memFile = path.join(dir, "memories.json");
    this.historyFile = path.join(dir, "ultron_history.jsonl");
  }

  // ───────── 장기 기억 CRUD & 랭킹 검색 ─────────

  list(opts: { scope?: string; category?: MemoryCategory } = {}): MemoryItem[] {
    let items = readJson<MemoryItem[]>(this.memFile, []);
    if (opts.scope) items = items.filter((m) => m.scope === opts.scope);
    if (opts.category) items = items.filter((m) => m.category === opts.category);
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  add(input: {
    scope?: string;
    category?: MemoryCategory;
    content: string;
    tags?: string[];
    importance?: number;
  }): MemoryItem {
    const clean = scrubSensitiveData(input.content.trim()).text;
    if (!clean) throw new Error("기억할 내용이 비어 있습니다.");
    const all = readJson<MemoryItem[]>(this.memFile, []);
    const scope = input.scope?.trim() || "global";
    // 동일 범위 내 완전 중복 방지
    const existing = all.find((m) => m.scope === scope && m.content.toLowerCase() === clean.toLowerCase());
    const now = new Date().toISOString();
    if (existing) {
      existing.hits += 1;
      existing.updatedAt = now;
      if (input.tags?.length) existing.tags = [...new Set([...existing.tags, ...input.tags])];
      writeJsonAtomic(this.memFile, all);
      return existing;
    }
    const item: MemoryItem = {
      id: randomUUID().slice(0, 8),
      scope,
      category: input.category ?? "fact",
      content: clean.slice(0, 2000),
      tags: [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 12),
      importance: Math.max(1, Math.min(5, Math.round(input.importance ?? 3))),
      hits: 0,
      createdAt: now,
      updatedAt: now,
    };
    all.push(item);
    // 최대 2,000건 유지 (중요도·히트 낮은 오래된 항목 정리)
    const trimmed = all.length > 2000
      ? all.sort((a, b) => (b.importance * 3 + b.hits) - (a.importance * 3 + a.hits) || b.updatedAt.localeCompare(a.updatedAt)).slice(0, 2000)
      : all;
    writeJsonAtomic(this.memFile, trimmed);
    return item;
  }

  remove(id: string): boolean {
    const all = readJson<MemoryItem[]>(this.memFile, []);
    const next = all.filter((m) => m.id !== id);
    if (next.length === all.length) return false;
    writeJsonAtomic(this.memFile, next);
    return true;
  }

  /**
   * 쿼리 관련 장기 기억을 검색하고 히트 수를 올린다.
   * work 프로젝트는 해당 프로젝트 스코프만 조회해 personal 기억과 격리한다.
   */
  search(
    query: string,
    opts: { projectId?: string; zone?: "personal" | "work"; limit?: number; bumpHits?: boolean } = {},
  ): MemoryItem[] {
    const allowedScopes = new Set<string>();
    if (opts.projectId) allowedScopes.add(`project:${opts.projectId}`);
    if (opts.zone !== "work") allowedScopes.add("global");

    const all = readJson<MemoryItem[]>(this.memFile, []);
    const pool = allowedScopes.size ? all.filter((m) => allowedScopes.has(m.scope)) : all;
    const qTokens = tokenize(query);
    const limit = opts.limit ?? 8;

    const scored = pool.map((m) => {
      const mTokens = new Set([...tokenize(m.content), ...m.tags]);
      let overlap = 0;
      for (const t of qTokens) {
        if (mTokens.has(t)) overlap += 2;
        else if (m.content.toLowerCase().includes(t)) overlap += 1;
      }
      const ageDays = Math.max(0, (Date.now() - Date.parse(m.updatedAt)) / 86_400_000);
      const recency = 1 / (1 + ageDays / 30);
      const hitBoost = Math.log1p(m.hits) * 0.5;
      const score = (qTokens.length ? overlap * 3 : 1) + m.importance * 0.6 + hitBoost + recency;
      return { item: m, score, overlap };
    });

    const filtered = qTokens.length ? scored.filter((s) => s.overlap > 0) : scored;
    const picked = filtered.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.item);

    if (opts.bumpHits && picked.length) {
      const ids = new Set(picked.map((p) => p.id));
      for (const m of all) if (ids.has(m.id)) m.hits += 1;
      writeJsonAtomic(this.memFile, all);
    }
    return picked;
  }

  /** 자주 참조되는 상위 기억 (Memory Leaderboard) */
  leaderboard(limit = 10, zone: "personal" | "work" = "personal", projectId?: string): MemoryItem[] {
    const all = readJson<MemoryItem[]>(this.memFile, []);
    const pool = all.filter((m) =>
      zone === "work" ? m.scope === `project:${projectId}` : m.scope === "global" || m.scope === `project:${projectId}`,
    );
    return pool.sort((a, b) => b.hits - a.hits || b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }

  /**
   * 대화 턴에서 명시적 기억 요청 또는 선호/규칙 발화를 자동 추출한다.
   */
  extractFromMessage(userText: string, projectId?: string, zone: "personal" | "work" = "personal"): MemoryItem | undefined {
    const trimmed = userText.normalize("NFC").trim();
    const explicit =
      trimmed.match(/^(?:기억해\s*(?:줘|주세요|둬)|메모해\s*(?:줘|주세요)|remember(?:\s+that)?)\s*[:：]?\s*(.+)$/i);
    if (explicit) {
      const content = explicit[1].trim();
      if (content.length >= 3) {
        return this.add({
          scope: zone === "work" && projectId ? `project:${projectId}` : "global",
          category: "preference",
          content,
          tags: ["explicit"],
          importance: 5,
        });
      }
    }
    const pref = trimmed.match(/^(?:앞으로|항상|매번)\s+(.{6,240})$/);
    if (pref && /(?:해\s*줘|써\s*줘|말해|유지해|선호|좋아해|하지\s*마)/.test(pref[1])) {
      return this.add({
        scope: projectId ? `project:${projectId}` : "global",
        category: "preference",
        content: trimmed,
        tags: ["auto", "preference"],
        importance: 4,
      });
    }
    return undefined;
  }

  // ───────── 기기 간 동기화 이력 (ultron_history.jsonl) ─────────

  appendHistory(entry: Omit<SyncHistoryEntry, "id" | "t"> & { id?: string; t?: string }): SyncHistoryEntry {
    const all = this.readHistory(500);
    const id = entry.id || randomUUID();
    const dup = all.find((x) => x.id === id);
    if (dup) return dup;
    const item: SyncHistoryEntry = {
      id,
      t: entry.t || new Date().toISOString(),
      source: entry.source,
      role: entry.role,
      text: scrubSensitiveData(entry.text).text.slice(0, 8000),
      sessionId: entry.sessionId,
    };
    fs.appendFileSync(this.historyFile, JSON.stringify(item) + "\n", { mode: 0o600 });
    return item;
  }

  readHistory(limit = 200): SyncHistoryEntry[] {
    if (!fs.existsSync(this.historyFile)) return [];
    const lines = fs.readFileSync(this.historyFile, "utf8").split("\n").filter(Boolean);
    const out: SyncHistoryEntry[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as SyncHistoryEntry);
      } catch {
        /* 깨진 줄 무시 */
      }
    }
    return out;
  }
}

/**
 * Residual Memory 컨텍스트 압축:
 * 긴 세션 트랜스크립트를 핵심 잔여 요약 + 최근 N턴 원문으로 압축해 컨텍스트 윈도우를 절약한다.
 */
export function compactTranscript(
  entries: TranscriptEntry[],
  opts: { maxChars?: number; keepRecentTurns?: number } = {},
): { summary: string; originalChars: number; compactedChars: number; keptRecent: number } {
  const maxChars = opts.maxChars ?? 6000;
  const keepRecentTurns = opts.keepRecentTurns ?? 6;
  const rawLen = entries.reduce((sum, e) => sum + ("text" in e ? e.text.length : 80), 0);
  if (!entries.length) return { summary: "", originalChars: 0, compactedChars: 0, keptRecent: 0 };

  const relevant = entries.filter((e) => e.type === "user" || e.type === "agent" || e.type === "tool" || e.type === "plan");
  const splitIdx = Math.max(0, relevant.length - keepRecentTurns * 2);
  const older = relevant.slice(0, splitIdx);
  const recent = relevant.slice(splitIdx);

  const olderLines: string[] = [];
  for (const e of older) {
    if (e.type === "user") olderLines.push(`- 요청: ${e.text.replace(/\s+/g, " ").slice(0, 120)}`);
    else if (e.type === "agent") olderLines.push(`- 응답 핵심: ${e.text.replace(/\s+/g, " ").slice(0, 140)}`);
    else if (e.type === "tool" && e.status === "completed") olderLines.push(`- 도구 완료: ${e.title || e.kind}`);
  }

  const recentLines: string[] = [];
  for (const e of recent) {
    if (e.type === "user") recentLines.push(`[사용자] ${e.text.slice(0, 600)}`);
    else if (e.type === "agent") recentLines.push(`[비서] ${e.text.slice(0, 900)}`);
    else if (e.type === "plan") recentLines.push(`[계획] ${e.entries.map((p) => `${p.status === "completed" ? "✓" : "○"} ${p.content}`).join(" / ")}`);
  }

  const parts: string[] = [];
  if (olderLines.length) {
    parts.push("### 잔여 기억 요약 (Residual Memory)", ...olderLines.slice(-18));
  }
  if (recentLines.length) {
    parts.push("### 최근 대화", ...recentLines);
  }
  const joined = parts.join("\n").slice(0, maxChars);
  return { summary: joined, originalChars: rawLen, compactedChars: joined.length, keptRecent: recent.length };
}
