import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentRole } from "./agentRoles.js";
import { orderTasks } from "./council.js";
import type { Hub } from "./hub.js";
import type { SavedLink } from "./links.js";
import { readJson, writeJsonAtomic } from "./store.js";
import type { ProjectDef } from "./types.js";

/**
 * 멀티 에이전트 프로젝트 분석 · 모듈 분해 · 분담 개발 엔진 (ProjectBuilder)
 * 1) 아이디어 (+ 연결된 스레드/인스타 자료함 레퍼런스) 분석
 * 2) 핵심 기능 · 스택 · 아키텍처 · 의존성 DAG 작업(t1..tN)으로 뜯기(분해)
 * 3) 에이전트별 강점에 맞춰 자동 배정 (Claude 설계 · Codex 구현/테스트 · Antigravity UI/UX · Kiro 기획/검증)
 * 4) PROJECT_SPEC.md 생성 + 작업별 분담 실행(또는 회의 모드 실행) + 자동 교차 검토
 */

export interface BlueprintTask {
  id: string;
  title: string;
  module: "architecture" | "backend" | "frontend" | "qa" | "integration";
  agentId: string;
  instructions: string;
  deliverables: string[];
  dependsOn: string[];
  status: "pending" | "running" | "done" | "failed";
  result?: string;
}

export interface ProjectBlueprint {
  id: string;
  projectId: string;
  projectName: string;
  projectRoot: string;
  idea: string;
  summary: string;
  stack: string[];
  features: string[];
  architecture: string;
  sourceLinkNums: number[];
  tasks: BlueprintTask[];
  status: "draft" | "building" | "reviewing" | "done" | "failed" | "cancelled";
  review?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DecomposeInput {
  idea: string;
  projectName?: string;
  projectId?: string;
  baseDir?: string;
  sourceLinkNums?: number[];
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return s || `proj-${randomUUID().slice(0, 6)}`;
}

/** 설치·등록된 에이전트 중에서 역할에 가장 맞는 에이전트 ID를 고른다 */
export function pickAgentForModule(
  module: BlueprintTask["module"],
  availableIds: string[],
  allIds: string[],
): string {
  const pool = availableIds.length ? availableIds : allIds;
  const preferred: Record<BlueprintTask["module"], string[]> = {
    architecture: ["claude", "kiro", "antigravity", "codex"],
    backend: ["codex", "claude", "kiro", "antigravity"],
    frontend: ["antigravity", "claude", "codex", "kiro"],
    qa: ["kiro", "codex", "claude", "antigravity"],
    integration: ["claude", "codex", "kiro", "antigravity"],
  };
  for (const id of preferred[module]) {
    if (pool.includes(id)) return id;
  }
  return pool[0] ?? "claude";
}

function buildHeuristicDecomposition(
  idea: string,
  links: SavedLink[],
  availableIds: string[],
  allIds: string[],
): { summary: string; stack: string[]; features: string[]; architecture: string; tasks: BlueprintTask[] } {
  const lower = idea.toLowerCase();
  const isGame = /게임|픽셀|3d|three|unity|canvas|rpg|타로|애니메이션/i.test(idea);
  const isPython = /python|파이썬|fastapi|ai|크롤링|데이터|봇/i.test(idea);
  const isDesktop = /electron|tauri|데스크톱|앱|위젯|펫/i.test(idea);

  const stack = isPython
    ? ["Python 3", "FastAPI", "SQLite", "TypeScript + Vite", "Pytest"]
    : isDesktop
      ? ["TypeScript", "Electron", "Node.js", "HTML/CSS", "Node Test"]
      : isGame
        ? ["TypeScript", "HTML5 Canvas / Three.js", "Vite", "Web Audio API"]
        : ["TypeScript", "Node.js", "React / Vanilla UI", "SQLite / JSON Store", "Test Runner"];

  const refBlock = links.length
    ? `\n참고 자료함:\n${links.map((l) => `- #${l.num} ${l.title}: ${l.summary} (${l.url})`).join("\n")}`
    : "";

  const archAgent = pickAgentForModule("architecture", availableIds, allIds);
  const beAgent = pickAgentForModule("backend", availableIds, allIds);
  const feAgent = pickAgentForModule("frontend", availableIds, allIds);
  const qaAgent = pickAgentForModule("qa", availableIds, allIds);

  return {
    summary: `‘${idea.slice(0, 80)}’ 프로젝트를 설계 → 코어/백엔드 → UI/인터랙션 → 통합·검증 4개 독립 모듈로 분해해 에이전트가 분담 개발합니다.`,
    stack,
    features: [
      `핵심 도메인 모델 및 데이터 저장 계층 (${idea.slice(0, 40)})`,
      "사용자 인터페이스 및 실시간 상태 피드백 흐름",
      "에러 처리, 입력 검증 및 보안 가드레일",
      "자동화 테스트 및 바로 실행 가능한 빌드/실행 스크립트",
    ],
    architecture: "PROJECT_SPEC.md 계약을 기준으로 src/core(도메인·로직), src/ui(화면·상태), tests(자동 검증)로 경계를 분리해 병렬·순차 충돌을 방지한다.",
    tasks: [
      {
        id: "t1",
        title: "아키텍처 설계 · 디렉터리 뼈대 · 인터페이스 계약",
        module: "architecture",
        agentId: archAgent,
        instructions: `목표: ${idea}${refBlock}\n\n프로젝트 루트에 package.json(또는 pyproject.toml), 디렉터리 구조, 핵심 데이터 타입/API 계약 파일과 README 초안을 설계하고 생성하라. 뒤따르는 구현 에이전트가 충돌 없이 작업할 수 있게 인터페이스 경계를 명확히 문서화하라.`,
        deliverables: ["PROJECT_SPEC.md", "프로젝트 설정 파일", "핵심 타입/인터페이스 계약"],
        dependsOn: [],
        status: "pending",
      },
      {
        id: "t2",
        title: "핵심 코어 로직 · 백엔드 · 단위 테스트 구현",
        module: "backend",
        agentId: beAgent,
        instructions: `t1에서 정의한 인터페이스 계약에 따라 ‘${idea}’의 핵심 비즈니스 로직, 데이터 영속성, 입력 검증을 구현하고 단위 테스트를 작성해 실행하라.`,
        deliverables: ["핵심 로직 모듈", "저장소/API 핸들러", "단위 테스트 통과 결과"],
        dependsOn: ["t1"],
        status: "pending",
      },
      {
        id: "t3",
        title: "프론트엔드 UI · 사용자 흐름 · 인터랙션 구현",
        module: "frontend",
        agentId: feAgent,
        instructions: `t1의 계약과 t2의 API/로직에 연결되는 직관적인 UI 화면, 반응형 레이아웃, 키보드 접근성 및 상태 피드백을 구현하라.${refBlock}`,
        deliverables: ["UI 컴포넌트 및 스타일", "상태 연동 및 상호작용 흐름"],
        dependsOn: ["t1", "t2"],
        status: "pending",
      },
      {
        id: "t4",
        title: "통합 검증 · 예외 처리 · 실행 가이드 마무리",
        module: "qa",
        agentId: qaAgent,
        instructions: "전체 빌드·타입체크·테스트를 실행해 누락된 예외 처리나 연동 버그를 수정하고, README에 설치·실행 방법과 검증 결과를 기록하라.",
        deliverables: ["통합 테스트 통과", "예외 처리 보강", "최종 실행 가이드"],
        dependsOn: ["t2", "t3"],
        status: "pending",
      },
    ],
  };
}

export class ProjectBuilder {
  private readonly file: string;
  private runningAborts = new Map<string, AbortController>();

  constructor(
    private readonly hub: Hub,
    private readonly publish: (bp: ProjectBlueprint) => void,
  ) {
    this.file = path.join(hub.dataDir, "blueprints.json");
  }

  list(): ProjectBlueprint[] {
    return readJson<ProjectBlueprint[]>(this.file, []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): ProjectBlueprint | undefined {
    return this.list().find((b) => b.id === id);
  }

  private save(bp: ProjectBlueprint) {
    bp.updatedAt = new Date().toISOString();
    const all = this.list().filter((x) => x.id !== bp.id);
    all.unshift(bp);
    writeJsonAtomic(this.file, all.slice(0, 50));
    this.publish(structuredClone(bp));
  }

  /**
   * 1단계: 프로젝트 아이디어를 분석하고 모듈·의존성 DAG 작업으로 분해(뜯기)한다.
   * projectId가 없으면 새 프로젝트 폴더(git 초기화 포함)를 자동 생성·등록한다.
   */
  async decompose(input: DecomposeInput): Promise<ProjectBlueprint> {
    const idea = input.idea.trim();
    if (!idea) throw new Error("만들고 싶은 프로젝트 아이디어를 입력하세요.");

    const links = input.sourceLinkNums?.length ? this.hub.links.getByNums(input.sourceLinkNums) : [];
    const health = this.hub.agentHealth();
    const availableIds = health.filter((a) => a.installed).map((a) => a.id);
    const allIds = this.hub.cfg.agents.map((a) => a.id);

    // 프로젝트 결정 또는 신규 자동 생성
    let project: ProjectDef | undefined = input.projectId
      ? this.hub.cfg.projects.find((p) => p.id === input.projectId)
      : undefined;

    if (!project) {
      const name = input.projectName?.trim() || idea.slice(0, 28);
      const id = slugify(input.projectName?.trim() || idea);
      const base = input.baseDir?.trim() || path.join(os.homedir(), "ACP-Lab", "projects");
      const root = path.join(base, id);
      fs.mkdirSync(root, { recursive: true });
      if (!fs.existsSync(path.join(root, ".git"))) {
        execFileSync("git", ["init", "-q"], { cwd: root });
        execFileSync("git", ["-c", "user.email=acp@local", "-c", "user.name=ACP Hub", "commit", "-q", "--allow-empty", "-m", "init project"], { cwd: root });
      }
      const existing = this.hub.cfg.projects.find((p) => p.id === id);
      project = existing ?? {
        id,
        name,
        root: fs.realpathSync(root),
        defaultAgent: availableIds[0] ?? allIds[0] ?? "claude",
        profile: `목표 프로젝트: ${idea}`,
        zone: "personal",
      };
      if (!existing) this.hub.upsertProject(project);
    }

    // AI 브레인으로 분해 시도 → 오프라인/미연결 시 휴리스틱 분해 폴백
    let plan = buildHeuristicDecomposition(idea, links, availableIds, allIds);
    try {
      const rosterDesc = (availableIds.length ? availableIds : allIds)
        .map((id) => `- ${id}: ${agentRole(id).focus}`)
        .join("\n");
      const linkContext = links.length
        ? `\n참고 자료함:\n${links.map((l) => `- #${l.num} ${l.title} (${l.category}): ${l.summary} / 활용: ${l.useCase}`).join("\n")}`
        : "";
      const res = await this.hub.brain.chat(
        [
          {
            role: "system",
            content:
              "너는 시니어 소프트웨어 아키텍트다. 사용자의 프로젝트 아이디어를 분석해 독립적인 개발 모듈(작업 3~6개)로 분해하고 JSON만 출력하라.\n" +
              '형식: {"summary":"요약","stack":["기술1"],"features":["기능1"],"architecture":"아키텍처 설명","tasks":[{"id":"t1","title":"모듈명","module":"architecture|backend|frontend|qa|integration","agentId":"에이전트id","instructions":"구체적 구현 지시","deliverables":["산출물"],"dependsOn":[]}]}\n' +
              `사용 가능한 에이전트:\n${rosterDesc}`,
          },
          { role: "user", content: `만들고 싶은 프로젝트:\n${idea}${linkContext}` },
        ],
        { timeoutMs: 45_000, maxTokens: 1200 },
      );
      const block = /```(?:json)?\s*([\s\S]*?)```/.exec(res.text)?.[1] ?? res.text.slice(res.text.indexOf("{"), res.text.lastIndexOf("}") + 1);
      const parsed = JSON.parse(block) as Partial<typeof plan>;
      if (Array.isArray(parsed.tasks) && parsed.tasks.length >= 2) {
        const validModules = new Set(["architecture", "backend", "frontend", "qa", "integration"]);
        const tasks: BlueprintTask[] = parsed.tasks.slice(0, 6).map((t, i) => {
          const mod = validModules.has(t.module) ? t.module : (i === 0 ? "architecture" : i === parsed.tasks!.length - 1 ? "qa" : "backend");
          const aid = allIds.includes(t.agentId) ? t.agentId : pickAgentForModule(mod, availableIds, allIds);
          return {
            id: typeof t.id === "string" && /^[\w-]{1,16}$/.test(t.id) ? t.id : `t${i + 1}`,
            title: String(t.title || `모듈 ${i + 1}`).slice(0, 120),
            module: mod,
            agentId: aid,
            instructions: String(t.instructions || t.title || idea).slice(0, 3000),
            deliverables: Array.isArray(t.deliverables) ? t.deliverables.map(String).slice(0, 6) : [],
            dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
            status: "pending",
          };
        });
        for (const t of tasks) t.dependsOn = t.dependsOn.filter((d) => d !== t.id && tasks.some((x) => x.id === d));
        plan = {
          summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : plan.summary,
          stack: Array.isArray(parsed.stack) && parsed.stack.length ? parsed.stack.map(String).slice(0, 10) : plan.stack,
          features: Array.isArray(parsed.features) && parsed.features.length ? parsed.features.map(String).slice(0, 10) : plan.features,
          architecture: typeof parsed.architecture === "string" && parsed.architecture.trim() ? parsed.architecture.trim() : plan.architecture,
          tasks,
        };
      }
    } catch {
      /* 브레인 미연결 시 휴리스틱 4모듈 분해 사용 */
    }

    const now = new Date().toISOString();
    const bp: ProjectBlueprint = {
      id: randomUUID().slice(0, 8),
      projectId: project.id,
      projectName: project.name,
      projectRoot: project.root,
      idea,
      summary: plan.summary,
      stack: plan.stack,
      features: plan.features,
      architecture: plan.architecture,
      sourceLinkNums: links.map((l) => l.num),
      tasks: plan.tasks,
      status: "draft",
      createdAt: now,
      updatedAt: now,
    };

    this.writeSpecFile(bp, links);
    this.save(bp);
    return bp;
  }

  /** 사용자가 분해된 작업의 담당 에이전트·지시를 수정한 뒤 저장 */
  updateTasks(blueprintId: string, tasks: Array<Pick<BlueprintTask, "id" | "title" | "agentId" | "instructions" | "module" | "dependsOn">>): ProjectBlueprint {
    const bp = this.get(blueprintId);
    if (!bp) throw new Error(`블루프린트를 찾을 수 없습니다: ${blueprintId}`);
    if (bp.status === "building") throw new Error("개발 실행 중인 블루프린트는 수정할 수 없습니다.");
    bp.tasks = tasks.map((t, i) => ({
      id: t.id || `t${i + 1}`,
      title: String(t.title).slice(0, 120),
      module: t.module || "backend",
      agentId: t.agentId,
      instructions: String(t.instructions).slice(0, 3000),
      deliverables: bp.tasks.find((x) => x.id === t.id)?.deliverables ?? [],
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
      status: "pending",
    }));
    const links = bp.sourceLinkNums.length ? this.hub.links.getByNums(bp.sourceLinkNums) : [];
    this.writeSpecFile(bp, links);
    this.save(bp);
    return bp;
  }

  /**
   * 2단계: 분해된 모듈 작업을 의존 순서(DAG)대로 각 담당 에이전트에게 배정해 실제 분담 개발 실행 + 자동 교차 검토
   */
  async execute(blueprintId: string, opts: { useCouncil?: boolean } = {}): Promise<ProjectBlueprint> {
    const bp = this.get(blueprintId);
    if (!bp) throw new Error(`블루프린트를 찾을 수 없습니다: ${blueprintId}`);
    if (bp.status === "building") throw new Error("이미 분담 개발이 실행 중입니다.");

    if (opts.useCouncil) {
      const taskText = bp.tasks.map((t) => `- [${t.id}/${t.agentId}] ${t.title}: ${t.instructions.slice(0, 220)}`).join("\n");
      const goal = `[프로젝트 분담 개발: ${bp.projectName}]\n목표: ${bp.idea}\n기술 스택: ${bp.stack.join(", ")}\n분해된 모듈:\n${taskText}\n\nPROJECT_SPEC.md를 읽고 각자 강점에 맞춰 나눠서 구현한 뒤 교차 검토하라.`;
      bp.status = "building";
      this.save(bp);
      const { done } = this.hub.startCouncil(bp.projectId, goal);
      const c = await done;
      bp.status = c.phase === "done" ? "done" : c.phase === "cancelled" ? "cancelled" : "failed";
      bp.review = c.conclusion ?? c.review ?? c.error;
      this.save(bp);
      if (bp.status === "done") {
        const proj = this.hub.cfg.projects.find((p) => p.id === bp.projectId);
        try { this.hub.knowledge.recordBlueprintWork(bp, proj?.zone ?? "personal"); } catch { /* ignore */ }
      }
      return bp;
    }

    const abort = new AbortController();
    this.runningAborts.set(bp.id, abort);
    bp.status = "building";
    bp.error = undefined;
    for (const t of bp.tasks) { t.status = "pending"; t.result = undefined; }
    this.save(bp);

    const sessions = new Map<string, string>(); // agentId -> sessionId
    const installed = this.hub.agentHealth().filter((a) => a.installed).map((a) => a.id);

    try {
      const ordered = orderTasks(bp.tasks) as BlueprintTask[];
      for (const task of ordered) {
        if (abort.signal.aborted) {
          bp.status = "cancelled";
          this.save(bp);
          return bp;
        }
        const failedDep = task.dependsOn.some((depId) => bp.tasks.find((x) => x.id === depId)?.status === "failed");
        if (failedDep) {
          task.status = "failed";
          task.result = "선행 모듈 실패로 건너뜀";
          this.save(bp);
          continue;
        }

        // 담당 에이전트가 미설치면 설치된 에이전트로 자동 대체
        let agentId = task.agentId;
        if (installed.length && !installed.includes(agentId)) {
          agentId = installed[0];
          task.agentId = agentId;
        }

        task.status = "running";
        this.save(bp);

        try {
          let sid = sessions.get(agentId);
          if (!sid || !this.hub.isActive(sid)) {
            const s = await this.hub.newSession(bp.projectId, agentId, { title: `빌드 · ${bp.projectName} (${agentId})` });
            sid = s.id;
            sessions.set(agentId, sid);
          }
          const prior = bp.tasks
            .filter((t) => t.status === "done")
            .map((t) => `- ${t.id} ${t.title} (${t.agentId}): ${(t.result ?? "").slice(0, 500)}`)
            .join("\n");

          const prompt =
            `[프로젝트 분담 개발: ${bp.projectName}]\n` +
            `전체 아이디어: ${bp.idea}\n기술 스택: ${bp.stack.join(", ")}\n아키텍처: ${bp.architecture}\n\n` +
            `네 담당 모듈 ${task.id} (${task.module}): ${task.title}\n` +
            `지시: ${task.instructions}\n` +
            `기대 산출물: ${task.deliverables.join(", ") || "프로젝트 코드"}\n` +
            (prior ? `\n앞선 모듈 완료 내역:\n${prior}\n` : "") +
            `\nPROJECT_SPEC.md를 먼저 확인하고 네 담당 범위만 깔끔하게 구현·검증하라. 완료 후 변경 파일과 확인 결과를 3~5문장으로 보고하라.`;

          const r = await this.hub.ask(sid, prompt, { mode: "code-act" });
          if (r.stopReason === "cancelled") throw new Error("작업 취소됨");
          task.status = "done";
          task.result = r.text.trim() || "완료";
        } catch (e) {
          task.status = "failed";
          task.result = (e as Error).message;
        }
        this.save(bp);
      }

      // 완료된 작업이 있으면 다른 에이전트로 자동 교차 검토
      const doneTasks = bp.tasks.filter((t) => t.status === "done");
      if (doneTasks.length && !abort.signal.aborted) {
        bp.status = "reviewing";
        this.save(bp);
        const usedAgents = new Set(doneTasks.map((t) => t.agentId));
        const reviewer = installed.find((id) => !usedAgents.has(id)) ?? doneTasks[0].agentId;
        try {
          const rs = await this.hub.newSession(bp.projectId, reviewer, { readOnly: true, title: `검토 · ${bp.projectName}` });
          sessions.set(`review:${reviewer}`, rs.id);
          const summary = doneTasks.map((t) => `- ${t.id} ${t.title} (${t.agentId}): ${(t.result ?? "").slice(0, 400)}`).join("\n");
          const rev = await this.hub.ask(
            rs.id,
            `[프로젝트 분담 개발 교차 검토]\n목표: ${bp.idea}\n완료된 모듈:\n${summary}\n\ngit status와 주요 파일을 확인하고 통합 누락·버그·실행 방법을 4줄로 요약하라.`,
          );
          bp.review = rev.text.trim();
        } catch (e) {
          bp.review = `교차 검토 생략: ${(e as Error).message}`;
        }
      }

      bp.status = bp.tasks.some((t) => t.status === "failed") && !doneTasks.length ? "failed" : "done";
      this.save(bp);
      this.hub.addDecision(bp.projectId, `분담 개발(${bp.projectName}): ${doneTasks.length}/${bp.tasks.length} 모듈 완료`);
      if (bp.status === "done") {
        const proj = this.hub.cfg.projects.find((p) => p.id === bp.projectId);
        try { this.hub.knowledge.recordBlueprintWork(bp, proj?.zone ?? "personal"); } catch { /* ignore */ }
      }
      return bp;
    } catch (e) {
      bp.status = abort.signal.aborted ? "cancelled" : "failed";
      bp.error = (e as Error).message;
      this.save(bp);
      return bp;
    } finally {
      this.runningAborts.delete(bp.id);
      for (const sid of sessions.values()) this.hub.closeSession(sid);
    }
  }

  cancel(blueprintId: string): boolean {
    const abort = this.runningAborts.get(blueprintId);
    if (!abort) return false;
    abort.abort();
    const bp = this.get(blueprintId);
    if (bp) {
      bp.status = "cancelled";
      this.save(bp);
    }
    return true;
  }

  private writeSpecFile(bp: ProjectBlueprint, links: SavedLink[]) {
    const lines = [
      `# ${bp.projectName} — 프로젝트 설계 및 분담 명세`,
      "",
      `> 생성: ${bp.createdAt} · Blueprint ID: \`${bp.id}\``,
      "",
      "## 1. 프로젝트 아이디어",
      bp.idea,
      "",
      "## 2. 요약 & 기술 스택",
      bp.summary,
      "",
      `- **스택:** ${bp.stack.join(", ")}`,
      `- **아키텍처:** ${bp.architecture}`,
      "",
      "## 3. 핵심 기능",
      ...bp.features.map((f) => `- ${f}`),
      "",
      ...(links.length
        ? [
            "## 4. 연결된 스레드/인스타 레퍼런스 자료",
            ...links.map((l) => `- **#${l.num} ${l.title}** (${l.platform}): ${l.summary} — ${l.url}`),
            "",
          ]
        : []),
      "## 5. 에이전트 분담 모듈 (DAG)",
      ...bp.tasks.map((t) => [
        `### ${t.id}. ${t.title} (\`${t.module}\` · 담당: \`${t.agentId}\`)`,
        `- 의존성: ${t.dependsOn.length ? t.dependsOn.join(", ") : "없음"}`,
        `- 산출물: ${t.deliverables.join(", ") || "-"}`,
        `- 지시: ${t.instructions}`,
        "",
      ].join("\n")),
    ];
    try {
      fs.writeFileSync(path.join(bp.projectRoot, "PROJECT_SPEC.md"), lines.join("\n"), { mode: 0o644 });
    } catch { /* ignore */ }
  }
}
