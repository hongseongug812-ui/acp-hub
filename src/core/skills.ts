import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";
import { scrubSensitiveData } from "./security.js";

/**
 * OpenUltron 스킬 시스템(agentskills.io SKILL.md 표준) + On-Device Learning Loop
 * - <dataDir>/skills/<id>/SKILL.md 및 <projectRoot>/.skills/<id>/SKILL.md 로드
 * - YAML 프론트매터 파싱 + 스크립트 실행 명시적 옵트인(--with-scripts 보안 정책)
 * - SkillOrchestra: 쿼리별 관련 스킬 자동 매칭 및 프롬프트 카탈로그 주입
 * - LearningLoop & SkillDiscovery: 실행 트레이스(traces.jsonl) 수집 → 반복 워크플로/오류 패턴 자동 발견
 */

export interface SkillDef {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  body: string;
  source: "builtin" | "global" | "project";
  filePath?: string;
  enabled: boolean;
  /** 스크립트 포함 스킬은 명시적 옵트인(allowScripts=true) 없이는 실행 불가 */
  hasScripts: boolean;
  scriptsAllowed: boolean;
  uses: number;
}

export interface ExecutionTrace {
  id: string;
  t: string;
  projectId: string;
  agentId: string;
  mode: string;
  complexity: string;
  promptPreview: string;
  skillsUsed: string[];
  toolsUsed: string[];
  durationMs: number;
  outcome: "ok" | "error" | "cancelled";
  errorNote?: string;
}

export interface DiscoveredPattern {
  id: string;
  kind: "skill_candidate" | "pitfall";
  title: string;
  detail: string;
  occurrences: number;
  suggestedSkillMarkdown?: string;
}

interface SkillStateMeta {
  disabled: string[];
  scriptsAllowed: string[];
  uses: Record<string, number>;
}

const BUILTIN_SKILLS: Array<{ id: string; markdown: string }> = [
  {
    id: "morning-brief-analyst",
    markdown: `---
name: morning-brief-analyst
description: 아침 브리핑, git 변경, 일정·메일·타이머를 한눈에 정리하고 오늘 우선순위 3가지를 제안한다.
triggers: [아침 브리핑, 오늘 일정, 데일리 요약, morning brief]
tags: [briefing, productivity, daily]
---
# 아침 브리핑 분석 스킬
1. 최근 24시간 프로젝트 git 커밋과 미커밋 파일을 먼저 확인한다.
2. 대기 중인 타이머, 결정 기록, 감사 로그의 차단/경고 내역을 요약한다.
3. 연결된 Google Calendar/Gmail 도구가 있으면 오늘 핵심 일정과 회신 필요 메일을 추가한다.
4. 마지막에 오늘 바로 착수할 우선순위 TOP 3를 한 줄씩 제시한다.`,
  },
  {
    id: "deep-code-audit",
    markdown: `---
name: deep-code-audit
description: 코드베이스의 보안 취약점, 버그 위험, 아키텍처 병목을 근거 파일·줄 번호와 함께 점검한다.
triggers: [보안 점검, 코드 감사, 버그 찾아, 리뷰해, audit]
tags: [security, review, code]
---
# 코드 보안·품질 감사 스킬
1. 입력 검증, 경로 탈출(Path Traversal), 명령 인젝션, SSRF, 비밀정보 노출 지점을 우선 확인한다.
2. 발견 항목은 [심각도: 높음/중간/낮음] + 파일 경로/라인 + 재현 시나리오 + 구체적 수정안 형식으로 보고한다.
3. 확인하지 않은 가정은 추정으로 명시하고, 테스트로 검증 가능한 수정안을 제시한다.`,
  },
  {
    id: "pilot-workflow-guide",
    markdown: `---
name: pilot-workflow-guide
description: 데스크톱 앱과 브라우저를 안전하게 단계별로 조작하는 Pilot Mode 실행 규약을 적용한다.
triggers: [파일럿, pilot, 화면 조작, 자동화해, 대신 눌러]
tags: [pilot, automation, desktop]
---
# 안전 Pilot 워크플로 스킬
1. 전체 스크린샷 대신 OS 접근성 트리(UI Tree)를 먼저 조회해 정확한 컨트롤 이름으로 클릭·입력한다.
2. 메일 발송, 결제, 삭제, 비밀번호 입력 같은 비가역/민감 단계 전에는 반드시 사용자 승인을 요청한다.
3. 매 단계 완료 후 현재 상태를 짧게 보고하고 사용자가 Esc 2회로 언제든 중단할 수 있음을 보장한다.`,
  },
];

/** 경량 YAML 프론트매터 파서 (외부 의존성 없음) */
export function parseSkillMarkdown(raw: string, fallbackId: string): {
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  body: string;
  hasScripts: boolean;
} {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.trim());
  let name = fallbackId;
  let description = "";
  let triggers: string[] = [];
  let tags: string[] = [];
  let body = raw.trim();

  if (fm) {
    const metaBlock = fm[1];
    body = fm[2].trim();
    for (const line of metaBlock.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const [, key, val] = m;
      const cleanVal = val.trim().replace(/^["']|["']$/g, "");
      const parseList = (s: string) =>
        s.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      if (key === "name" && cleanVal) name = cleanVal;
      else if (key === "description") description = cleanVal;
      else if (key === "triggers") triggers = parseList(val);
      else if (key === "tags") tags = parseList(val);
    }
  }
  const hasScripts = /```(?:bash|sh|zsh|powershell|ps1|python|py|js|node)\b/i.test(body);
  return { name, description: description || body.split("\n")[0]?.replace(/^#\s*/, "").slice(0, 140) || name, triggers, tags, body, hasScripts };
}

export class SkillManager {
  private readonly skillsDir: string;
  private readonly metaFile: string;

  constructor(readonly dataDir: string) {
    this.skillsDir = path.join(dataDir, "skills");
    this.metaFile = path.join(dataDir, "skills-meta.json");
    fs.mkdirSync(this.skillsDir, { recursive: true });
  }

  private meta(): SkillStateMeta {
    return readJson<SkillStateMeta>(this.metaFile, { disabled: [], scriptsAllowed: [], uses: {} });
  }

  private saveMeta(next: SkillStateMeta) {
    writeJsonAtomic(this.metaFile, next);
  }

  private scanDir(dir: string, source: "global" | "project", meta: SkillStateMeta): SkillDef[] {
    if (!fs.existsSync(dir)) return [];
    const out: SkillDef[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      try {
        const raw = fs.readFileSync(file, "utf8");
        const parsed = parseSkillMarkdown(raw, entry.name);
        const id = entry.name;
        out.push({
          id,
          ...parsed,
          source,
          filePath: file,
          enabled: !meta.disabled.includes(id),
          scriptsAllowed: meta.scriptsAllowed.includes(id),
          uses: meta.uses[id] ?? 0,
        });
      } catch {
        /* 손상된 스킬 파일 무시 */
      }
    }
    return out;
  }

  list(projectRoot?: string): SkillDef[] {
    const meta = this.meta();
    const map = new Map<string, SkillDef>();
    for (const b of BUILTIN_SKILLS) {
      const parsed = parseSkillMarkdown(b.markdown, b.id);
      map.set(b.id, {
        id: b.id,
        ...parsed,
        source: "builtin",
        enabled: !meta.disabled.includes(b.id),
        scriptsAllowed: meta.scriptsAllowed.includes(b.id),
        uses: meta.uses[b.id] ?? 0,
      });
    }
    for (const s of this.scanDir(this.skillsDir, "global", meta)) map.set(s.id, s);
    if (projectRoot) {
      for (const s of this.scanDir(path.join(projectRoot, ".skills"), "project", meta)) map.set(s.id, s);
    }
    return [...map.values()].sort((a, b) => b.uses - a.uses || a.id.localeCompare(b.id));
  }

  install(id: string, markdown: string, opts: { allowScripts?: boolean } = {}): SkillDef {
    const safeId = id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
    if (!safeId) throw new Error("스킬 ID는 영문 소문자·숫자·하이픈으로 지정하세요.");
    const dir = path.join(this.skillsDir, safeId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "SKILL.md");
    fs.writeFileSync(file, markdown.trim() + "\n", { mode: 0o600 });

    const meta = this.meta();
    meta.disabled = meta.disabled.filter((x) => x !== safeId);
    if (opts.allowScripts) {
      if (!meta.scriptsAllowed.includes(safeId)) meta.scriptsAllowed.push(safeId);
    } else {
      meta.scriptsAllowed = meta.scriptsAllowed.filter((x) => x !== safeId);
    }
    this.saveMeta(meta);
    return this.list().find((s) => s.id === safeId)!;
  }

  setEnabled(id: string, enabled: boolean): void {
    const meta = this.meta();
    meta.disabled = enabled ? meta.disabled.filter((x) => x !== id) : [...new Set([...meta.disabled, id])];
    this.saveMeta(meta);
  }

  setScriptsAllowed(id: string, allow: boolean): void {
    const meta = this.meta();
    meta.scriptsAllowed = allow ? [...new Set([...meta.scriptsAllowed, id])] : meta.scriptsAllowed.filter((x) => x !== id);
    this.saveMeta(meta);
  }

  remove(id: string): boolean {
    const dir = path.join(this.skillsDir, id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** SkillOrchestra: 쿼리와 가장 관련 높은 활성 스킬 최대 K개 매칭 */
  match(query: string, projectRoot?: string, limit = 2): SkillDef[] {
    const q = query.normalize("NFC").toLowerCase();
    const active = this.list(projectRoot).filter((s) => s.enabled);
    const scored = active.map((s) => {
      let score = 0;
      if (q.includes(s.id.toLowerCase()) || q.includes(s.name.toLowerCase())) score += 8;
      for (const trig of s.triggers) {
        if (trig && q.includes(trig.toLowerCase())) score += 5;
      }
      for (const tag of s.tags) {
        if (tag && q.includes(tag.toLowerCase())) score += 2;
      }
      return { skill: s, score };
    });
    const matched = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.skill);
    if (matched.length) {
      const meta = this.meta();
      for (const s of matched) meta.uses[s.id] = (meta.uses[s.id] ?? 0) + 1;
      this.saveMeta(meta);
    }
    return matched;
  }

  /** 시스템 프롬프트에 넣을 컴팩트 스킬 카탈로그 */
  catalogForPrompt(projectRoot?: string): string {
    const active = this.list(projectRoot).filter((s) => s.enabled);
    if (!active.length) return "";
    return active.map((s) => `- **${s.name}** (${s.id}): ${s.description}`).join("\n");
  }
}

/**
 * On-Device Learning Loop & SkillDiscovery
 * - 실행 트레이스를 로컬 traces.jsonl에 기록
 * - 반복 패턴(스킬 후보)과 반복 실패(피해야 할 함정) 자동 추출
 */
export class LearningLoop {
  private readonly traceFile: string;

  constructor(readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.traceFile = path.join(dataDir, "traces.jsonl");
  }

  record(input: Omit<ExecutionTrace, "id" | "t">): ExecutionTrace {
    const trace: ExecutionTrace = {
      id: randomUUID().slice(0, 8),
      t: new Date().toISOString(),
      ...input,
      promptPreview: scrubSensitiveData(input.promptPreview).text.slice(0, 240),
      errorNote: input.errorNote ? scrubSensitiveData(input.errorNote).text.slice(0, 300) : undefined,
    };
    fs.appendFileSync(this.traceFile, JSON.stringify(trace) + "\n", { mode: 0o600 });
    return trace;
  }

  listTraces(limit = 200): ExecutionTrace[] {
    if (!fs.existsSync(this.traceFile)) return [];
    const lines = fs.readFileSync(this.traceFile, "utf8").split("\n").filter(Boolean);
    const out: ExecutionTrace[] = [];
    for (const l of lines.slice(-limit)) {
      try { out.push(JSON.parse(l) as ExecutionTrace); } catch { /* ignore */ }
    }
    return out;
  }

  /** SkillDiscovery: 반복되는 요청 키워드와 반복 오류를 분석해 스킬/주의사항 제안 */
  discoverPatterns(): {
    totalTraces: number;
    successRate: number;
    patterns: DiscoveredPattern[];
  } {
    const traces = this.listTraces(300);
    if (!traces.length) return { totalTraces: 0, successRate: 1, patterns: [] };

    const okCount = traces.filter((t) => t.outcome === "ok").length;
    const patterns: DiscoveredPattern[] = [];

    // 1) 반복 프롬프트 클러스터 탐지 (상위 토큰 2개 시그니처 기준)
    const buckets = new Map<string, ExecutionTrace[]>();
    for (const tr of traces) {
      const words = tr.promptPreview
        .toLowerCase()
        .split(/[^a-z0-9가-힣]+/)
        .filter((w) => w.length >= 2)
        .slice(0, 3);
      if (words.length < 2) continue;
      const key = words.slice(0, 2).join(" ");
      const arr = buckets.get(key) ?? [];
      arr.push(tr);
      buckets.set(key, arr);
    }

    for (const [key, list] of buckets) {
      if (list.length < 2) continue;
      const slug = `auto-${key.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || randomUUID().slice(0, 4)}`;
      const sample = list[list.length - 1].promptPreview;
      patterns.push({
        id: `cand-${slug}`,
        kind: "skill_candidate",
        title: `반복 워크플로 감지: "${key}" (${list.length}회)`,
        detail: `최근 요청: "${sample}". SKILL.md로 결정화하면 다음부터 일관된 절차로 자동 실행됩니다.`,
        occurrences: list.length,
        suggestedSkillMarkdown: `---\nname: ${slug}\ndescription: 반복 요청("${key}")을 표준 절차로 처리하는 자동 발견 스킬\ntriggers: [${key.split(" ").join(", ")}]\ntags: [auto-discovered, workflow]\n---\n# ${key} 표준 워크플로\n1. 이전 성공 패턴을 바탕으로 요청("${sample}")을 단계별로 검증하며 수행한다.\n2. 변경 또는 외부 작업 전 사용자 확인이 필요한 항목을 명확히 구분한다.`,
      });
    }

    // 2) 반복 실패(Pitfall) 탐지
    const errorBuckets = new Map<string, number>();
    for (const tr of traces) {
      if (tr.outcome === "error" && tr.errorNote) {
        const key = tr.errorNote.slice(0, 80);
        errorBuckets.set(key, (errorBuckets.get(key) ?? 0) + 1);
      }
    }
    for (const [err, count] of errorBuckets) {
      if (count < 2) continue;
      patterns.push({
        id: `pitfall-${randomUUID().slice(0, 6)}`,
        kind: "pitfall",
        title: `반복 오류 주의 (${count}회)`,
        detail: err,
        occurrences: count,
      });
    }

    patterns.sort((a, b) => b.occurrences - a.occurrences);
    return {
      totalTraces: traces.length,
      successRate: Number((okCount / traces.length).toFixed(3)),
      patterns: patterns.slice(0, 12),
    };
  }
}
