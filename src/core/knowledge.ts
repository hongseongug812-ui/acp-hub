import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectBlueprint } from "./builder.js";
import type { SavedLink } from "./links.js";
import type { MemoryStore } from "./memory.js";
import { scrubSensitiveData } from "./security.js";
import { localDay, readJson, writeJsonAtomic } from "./store.js";
import type { CouncilState } from "./types.js";

/**
 * 작업 지식 자동 축적 & 옵시디언 동기화 플라이휠 (KnowledgeFlywheel)
 * - 완료된 모든 작업(세션 결과 · 회의 결론 · 분담 개발 블루프린트 · 스레드/인스타 링크 · 오류 함정)을
 *   로컬 지식 저장소(<dataDir>/knowledge/)와 옵시디언 볼트(<vault>/ACP-Hub/)에 Markdown으로 자동 저장
 * - work 프로젝트는 개인 옵시디언 볼트에 섞이지 않도록 영역(zone) 격리 유지
 * - 다음 작업/세션 시작 시 관련 과거 작업·해결책·함정을 자동 검색해 프롬프트에 주입 → 반복 실수 감소 및 성능 향상
 */

export type KnowledgeKind = "session" | "council" | "project" | "link" | "news" | "pitfall";

export interface KnowledgeRecord {
  id: string;
  kind: KnowledgeKind;
  projectId: string;
  zone: "personal" | "work";
  title: string;
  summary: string;
  tags: string[];
  agentId?: string;
  localPath: string;
  obsidianPath?: string;
  hits: number;
  createdAt: string;
}

const STOP = new Set([
  "the", "and", "for", "with", "this", "that", "from", "have", "will",
  "그리고", "에서", "으로", "해줘", "알려줘", "보여줘", "작업", "진행", "완료",
]);

function tokens(s: string): string[] {
  return s
    .normalize("NFC")
    .toLowerCase()
    .split(/[^a-z0-9가-힣_-]+/)
    .filter((w) => w.length >= 2 && !STOP.has(w));
}

function slug(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42) || randomUUID().slice(0, 6);
}

const FOLDER_BY_KIND: Record<KnowledgeKind, string> = {
  session: "Sessions",
  council: "Councils",
  project: "Projects",
  link: "Links",
  news: "News",
  pitfall: "Pitfalls",
};

export class KnowledgeFlywheel {
  readonly rootDir: string;
  private readonly indexFile: string;

  constructor(
    readonly dataDir: string,
    private readonly memory: MemoryStore,
    private readonly obsidianVault?: () => string | undefined,
  ) {
    this.rootDir = path.join(dataDir, "knowledge");
    this.indexFile = path.join(this.rootDir, "index.json");
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  list(opts: { kind?: KnowledgeKind; projectId?: string; zone?: "personal" | "work" } = {}): KnowledgeRecord[] {
    let all = readJson<KnowledgeRecord[]>(this.indexFile, []);
    if (opts.kind) all = all.filter((r) => r.kind === opts.kind);
    if (opts.zone === "work" && opts.projectId) {
      all = all.filter((r) => r.projectId === opts.projectId);
    } else if (opts.projectId) {
      all = all.filter((r) => r.projectId === opts.projectId || r.zone === "personal");
    }
    return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  stats() {
    const all = readJson<KnowledgeRecord[]>(this.indexFile, []);
    const vault = this.obsidianVault?.();
    const byKind: Record<KnowledgeKind, number> = { session: 0, council: 0, project: 0, link: 0, news: 0, pitfall: 0 };
    for (const r of all) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    return {
      total: all.length,
      byKind,
      localDir: this.rootDir,
      obsidianConnected: Boolean(vault && fs.existsSync(vault)),
      obsidianDir: vault ? path.join(vault, "ACP-Hub") : "",
    };
  }

  /** 공통 저장: 로컬 Markdown + (personal 영역이면) 옵시디언 볼트 미러링 + INDEX.md 갱신 */
  private persistNote(params: {
    kind: KnowledgeKind;
    projectId: string;
    zone: "personal" | "work";
    title: string;
    summary: string;
    markdownBody: string;
    tags: string[];
    agentId?: string;
    memoryCategory?: "fact" | "workflow" | "episode" | "pitfall";
    importance?: number;
  }): KnowledgeRecord {
    const cleanTitle = scrubSensitiveData(params.title.trim()).text.slice(0, 120);
    const cleanSummary = scrubSensitiveData(params.summary.trim()).text.slice(0, 500);
    const cleanBody = scrubSensitiveData(params.markdownBody.trim()).text;
    const now = new Date().toISOString();
    const id = randomUUID().slice(0, 8);
    const day = localDay();
    const sub = FOLDER_BY_KIND[params.kind];
    const filename = `${day}-${slug(cleanTitle)}-${id}.md`;

    const fm = [
      "---",
      `id: "${id}"`,
      `kind: "${params.kind}"`,
      `project: "${params.projectId}"`,
      `zone: "${params.zone}"`,
      ...(params.agentId ? [`agent: "${params.agentId}"`] : []),
      `tags: [${[...new Set(params.tags)].slice(0, 8).join(", ")}]`,
      `createdAt: "${now}"`,
      "---",
      "",
      `# ${cleanTitle}`,
      "",
      cleanBody,
      "",
    ].join("\n");

    const localDir = params.zone === "work"
      ? path.join(this.rootDir, "work", params.projectId, sub)
      : path.join(this.rootDir, sub);
    fs.mkdirSync(localDir, { recursive: true });
    const localPath = path.join(localDir, filename);
    fs.writeFileSync(localPath, fm, { mode: 0o600 });

    let obsidianPath: string | undefined;
    const vault = params.zone === "personal" ? this.obsidianVault?.() : undefined;
    if (vault && fs.existsSync(vault)) {
      try {
        const obsDir = path.join(vault, "ACP-Hub", sub);
        fs.mkdirSync(obsDir, { recursive: true });
        obsidianPath = path.join(obsDir, filename);
        fs.writeFileSync(obsidianPath, fm, { mode: 0o600 });
      } catch { /* 옵시디언 쓰기 실패해도 로컬 저장 유지 */ }
    }

    const record: KnowledgeRecord = {
      id,
      kind: params.kind,
      projectId: params.projectId,
      zone: params.zone,
      title: cleanTitle,
      summary: cleanSummary,
      tags: [...new Set(params.tags.map((t) => t.toLowerCase()))].slice(0, 8),
      agentId: params.agentId,
      localPath,
      obsidianPath,
      hits: 0,
      createdAt: now,
    };

    const all = readJson<KnowledgeRecord[]>(this.indexFile, []);
    all.unshift(record);
    writeJsonAtomic(this.indexFile, all.slice(0, 1500));

    // 장기 기억에도 핵심 1줄 승격 (다음 세션 프롬프트 자동 강화)
    if (params.memoryCategory && cleanSummary.length >= 12) {
      try {
        this.memory.add({
          scope: params.zone === "work" ? `project:${params.projectId}` : "global",
          category: params.memoryCategory,
          content: `[${params.kind}] ${cleanTitle} — ${cleanSummary.slice(0, 260)}`,
          tags: [params.kind, ...params.tags.slice(0, 4)],
          importance: params.importance ?? 3,
        });
      } catch { /* ignore */ }
    }

    this.refreshIndexMarkdown(all.slice(0, 200));
    return record;
  }

  /** 1) 에이전트 세션 작업 완료 자동 아카이브 */
  recordSessionWork(input: {
    projectId: string;
    projectName: string;
    zone: "personal" | "work";
    agentId: string;
    prompt: string;
    response: string;
    mode?: string;
  }): KnowledgeRecord | undefined {
    const prompt = input.prompt.trim();
    const response = input.response.trim();
    // 너무 짧은 잡담/목 테스트 단답은 노이즈 방지를 위해 제외
    if (prompt.length < 6 || response.length < 30) return undefined;
    const title = prompt.split(/\r?\n/)[0].slice(0, 80);
    const summary = response.replace(/\s+/g, " ").slice(0, 280);
    const body = [
      `- **프로젝트:** ${input.projectName} (\`${input.projectId}\`)`,
      `- **담당 에이전트:** ${input.agentId}${input.mode && input.mode !== "standard" ? ` · 모드: ${input.mode}` : ""}`,
      "",
      "## 요청",
      prompt.slice(0, 2000),
      "",
      "## 작업 결과",
      response.slice(0, 8000),
    ].join("\n");

    return this.persistNote({
      kind: "session",
      projectId: input.projectId,
      zone: input.zone,
      title,
      summary,
      markdownBody: body,
      tags: ["session", input.agentId, input.projectId, ...(input.mode ? [input.mode] : [])],
      agentId: input.agentId,
      memoryCategory: "episode",
      importance: 3,
    });
  }

  /** 2) 에이전트 회의 완료 자동 아카이브 */
  recordCouncilWork(c: CouncilState, zone: "personal" | "work"): KnowledgeRecord {
    const headline = c.conclusion?.split("\n")[0] ?? c.plan?.summary ?? c.goal;
    const body = [
      `- **목표:** ${c.goal}`,
      `- **참석:** ${c.members.filter((m) => m.status !== "absent").map((m) => m.name).join(", ")}`,
      "",
      "## 최종 결론",
      c.conclusion || c.plan?.summary || "(결론 없음)",
      "",
      ...(c.tasks.length
        ? ["## 분담 작업", ...c.tasks.map((t) => `- [${t.status}] **${t.title}** (${t.agentId}): ${(t.result ?? "").slice(0, 300)}`), ""]
        : []),
      ...(c.review ? ["## 교차 검토", c.review] : []),
    ].join("\n");

    return this.persistNote({
      kind: "council",
      projectId: c.projectId,
      zone,
      title: `회의: ${c.goal.slice(0, 72)}`,
      summary: headline.slice(0, 300),
      markdownBody: body,
      tags: ["council", c.projectId, ...c.members.filter((m) => m.status !== "absent").map((m) => m.agentId)],
      memoryCategory: "workflow",
      importance: 5,
    });
  }

  /** 3) 프로젝트 분해 개발 완료 자동 아카이브 */
  recordBlueprintWork(bp: ProjectBlueprint, zone: "personal" | "work" = "personal"): KnowledgeRecord {
    const body = [
      `- **프로젝트:** ${bp.projectName} (\`${bp.projectRoot}\`)`,
      `- **스택:** ${bp.stack.join(", ")}`,
      `- **아키텍처:** ${bp.architecture}`,
      "",
      "## 모듈 분담 결과",
      ...bp.tasks.map((t) => `- [${t.status}] **${t.id} ${t.title}** (${t.agentId}/${t.module}): ${(t.result ?? "").slice(0, 320)}`),
      ...(bp.review ? ["", "## 교차 검토", bp.review] : []),
    ].join("\n");

    return this.persistNote({
      kind: "project",
      projectId: bp.projectId,
      zone,
      title: `프로젝트 빌드: ${bp.projectName}`,
      summary: `${bp.summary} (${bp.tasks.filter((t) => t.status === "done").length}/${bp.tasks.length} 모듈 완료)`,
      markdownBody: body,
      tags: ["project", bp.projectId, ...bp.stack.slice(0, 4)],
      memoryCategory: "workflow",
      importance: 5,
    });
  }

  /** 4) 스레드/인스타 저장 링크 지식 인덱스 연동 */
  recordLinkWork(link: SavedLink): KnowledgeRecord {
    const body = [
      `- **원문:** ${link.url}`,
      `- **플랫폼/카테고리:** ${link.platform.toUpperCase()} / ${link.category}`,
      "",
      "## 요약",
      link.summary,
      "",
      "## 활용 포인트",
      link.useCase,
      ...(link.memo ? ["", "## 메모", link.memo] : []),
    ].join("\n");

    return this.persistNote({
      kind: "link",
      projectId: "global",
      zone: "personal",
      title: `링크 #${link.num}: ${link.title}`,
      summary: `${link.summary} (활용: ${link.useCase})`,
      markdownBody: body,
      tags: [link.platform, link.category, ...link.tags],
      memoryCategory: "fact",
      importance: Math.min(5, Math.max(3, link.rating)),
    });
  }

  /** 5) AI · 개발 최신 뉴스 다이제스트를 우리 뇌 지식 저장소 & 옵시디언에 자동 흡수 */
  recordNewsDigest(input: {
    day: string;
    title: string;
    digestSummary: string;
    markdownBody: string;
    tags: string[];
  }): KnowledgeRecord {
    return this.persistNote({
      kind: "news",
      projectId: "global",
      zone: "personal",
      title: input.title,
      summary: input.digestSummary,
      markdownBody: input.markdownBody,
      tags: ["news", "ai-dev", ...input.tags],
      memoryCategory: "fact",
      importance: 4,
    });
  }

  /** 6) 실패·오류 함정(Pitfall) 자동 기록 — 다음 에이전트가 같은 실수를 반복하지 않게 방지 */
  recordPitfall(input: { projectId: string; zone: "personal" | "work"; agentId: string; prompt: string; error: string }): KnowledgeRecord {
    const body = [
      `- **에이전트:** ${input.agentId}`,
      `- **실패한 요청:** ${input.prompt.slice(0, 500)}`,
      "",
      "## 오류 내용",
      input.error.slice(0, 1000),
      "",
      "## 재발 방지 지침",
      "같은 프로젝트·유사 작업 수행 전 위 오류 원인을 먼저 확인하고 우회/사전 검증을 적용하라.",
    ].join("\n");

    return this.persistNote({
      kind: "pitfall",
      projectId: input.projectId,
      zone: input.zone,
      title: `주의 함정: ${input.error.slice(0, 65)}`,
      summary: `${input.prompt.slice(0, 100)} → 오류: ${input.error.slice(0, 180)}`,
      markdownBody: body,
      tags: ["pitfall", input.agentId, input.projectId],
      agentId: input.agentId,
      memoryCategory: "pitfall",
      importance: 4,
    });
  }

  /**
   * RAG 성능 향상 검색:
   * 현재 요청과 가장 관련 있는 과거 완료 작업·회의 결론·링크·함정을 찾아 프롬프트 주입용 블록을 만든다.
   */
  retrieveRelevant(
    query: string,
    opts: { projectId?: string; zone?: "personal" | "work"; limit?: number; bumpHits?: boolean } = {},
  ): KnowledgeRecord[] {
    const all = readJson<KnowledgeRecord[]>(this.indexFile, []);
    const pool = all.filter((r) =>
      opts.zone === "work"
        ? r.projectId === opts.projectId
        : r.zone === "personal" || r.projectId === opts.projectId,
    );
    const qTokens = tokens(query);
    const limit = opts.limit ?? 4;

    const scored = pool.map((r) => {
      const rTokens = new Set([...tokens(r.title), ...tokens(r.summary), ...r.tags]);
      let overlap = 0;
      for (const t of qTokens) {
        if (rTokens.has(t)) overlap += 3;
        else if (r.title.toLowerCase().includes(t) || r.summary.toLowerCase().includes(t)) overlap += 1;
      }
      const sameProj = opts.projectId && r.projectId === opts.projectId ? 2 : 0;
      const kindBonus = r.kind === "pitfall" || r.kind === "council" || r.kind === "project" ? 1.2 : 0.4;
      const score = (qTokens.length ? overlap * 2.5 : 1) + sameProj + kindBonus + Math.log1p(r.hits) * 0.4;
      return { r, score, overlap };
    });

    const filtered = qTokens.length ? scored.filter((x) => x.overlap > 0) : scored;
    const picked = filtered.sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.r);

    if (opts.bumpHits && picked.length) {
      const ids = new Set(picked.map((p) => p.id));
      for (const item of all) if (ids.has(item.id)) item.hits += 1;
      writeJsonAtomic(this.indexFile, all);
    }
    return picked;
  }

  /** 기존 누적된 모든 personal 지식 노트를 옵시디언 볼트(<vault>/ACP-Hub/)로 일괄 동기화 */
  syncAllToObsidian(): { synced: number; obsidianDir: string } {
    const vault = this.obsidianVault?.();
    if (!vault || !fs.existsSync(vault)) throw new Error("연결된 Obsidian 볼트를 찾을 수 없습니다. 설정의 integrations.obsidian.vaultPath를 확인하세요.");
    const all = readJson<KnowledgeRecord[]>(this.indexFile, []);
    let synced = 0;
    for (const r of all) {
      if (r.zone !== "personal" || !fs.existsSync(r.localPath)) continue;
      const obsDir = path.join(vault, "ACP-Hub", FOLDER_BY_KIND[r.kind]);
      fs.mkdirSync(obsDir, { recursive: true });
      const dest = path.join(obsDir, path.basename(r.localPath));
      fs.copyFileSync(r.localPath, dest);
      r.obsidianPath = dest;
      synced++;
    }
    writeJsonAtomic(this.indexFile, all);
    this.refreshIndexMarkdown(all.slice(0, 200));
    return { synced, obsidianDir: path.join(vault, "ACP-Hub") };
  }

  private refreshIndexMarkdown(recent: KnowledgeRecord[]) {
    const lines = [
      "# ACP Hub 지식 저장소 (자동 누적 인덱스)",
      "",
      `마지막 갱신: ${new Date().toLocaleString("ko-KR")} · 누적 ${recent.length}건`,
      "",
    ];
    for (const kind of ["project", "council", "news", "session", "link", "pitfall"] as KnowledgeKind[]) {
      const items = recent.filter((r) => r.kind === kind).slice(0, 25);
      if (!items.length) continue;
      lines.push(`## ${FOLDER_BY_KIND[kind]} (${items.length})`);
      for (const r of items) {
        const stem = path.basename(r.localPath, ".md");
        lines.push(`- [[${FOLDER_BY_KIND[kind]}/${stem}|${r.title}]] — ${r.summary.slice(0, 100)}`);
      }
      lines.push("");
    }
    const md = lines.join("\n");
    fs.writeFileSync(path.join(this.rootDir, "INDEX.md"), md, { mode: 0o600 });

    const vault = this.obsidianVault?.();
    if (vault && fs.existsSync(vault)) {
      try {
        const obsRoot = path.join(vault, "ACP-Hub");
        fs.mkdirSync(obsRoot, { recursive: true });
        fs.writeFileSync(path.join(obsRoot, "INDEX.md"), md, { mode: 0o600 });
      } catch { /* ignore */ }
    }
  }
}
