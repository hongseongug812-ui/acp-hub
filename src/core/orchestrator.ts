import { analyzeComplexity, type HybridBrain } from "./brain.js";
import type { KnowledgeFlywheel } from "./knowledge.js";
import type { MemoryStore } from "./memory.js";
import type { SkillDef, SkillManager } from "./skills.js";

/**
 * OpenUltron 특화 에이전트 & 하이브리드 오케스트레이션 전략
 * - standard: 일반 ACP 실행 (+ SkillOrchestra 자동 스킬 매칭)
 * - deep-research: 심층 조사 + 인라인 출처([출처: ...]) 강제 리포트
 * - code-act: 코드 작성 → 테스트 실행 → 결과 검증 → 수정 루프
 * - minions: 로컬 HybridBrain(Student)이 먼저 민감 문맥을 요약·분해 → 클라우드 ACP 에이전트(Teacher)에 위임
 * - archon: Generate → Rank → Fuse (다중 에이전트/회의 합의 융합 모드)
 * - skill-orchestra: 매칭된 SKILL.md 절차 + 장기 기억 집중 주입
 */

export type OrchestrationMode =
  | "standard"
  | "deep-research"
  | "code-act"
  | "minions"
  | "archon"
  | "skill-orchestra";

export interface PreparedPrompt {
  mode: OrchestrationMode;
  complexity: ReturnType<typeof analyzeComplexity>;
  matchedSkills: SkillDef[];
  memoriesUsed: number;
  finalPrompt: string;
  localPreprocessNote?: string;
}

export async function prepareOrchestratedPrompt(params: {
  mode: OrchestrationMode;
  userPrompt: string;
  projectId: string;
  projectRoot?: string;
  zone: "personal" | "work";
  skills: SkillManager;
  memory: MemoryStore;
  knowledge?: KnowledgeFlywheel;
  brain?: HybridBrain;
}): Promise<PreparedPrompt> {
  const { mode, userPrompt, projectId, projectRoot, zone, skills, memory, knowledge, brain } = params;
  const complexity = analyzeComplexity(userPrompt);
  const matchedSkills = skills.match(userPrompt, projectRoot, mode === "skill-orchestra" ? 4 : 2);
  const memories = memory.search(userPrompt, { projectId, zone, limit: 5, bumpHits: true });
  const pastWork = knowledge?.retrieveRelevant(userPrompt, { projectId, zone, limit: 4, bumpHits: true }) ?? [];

  const sections: string[] = [];

  if (memories.length) {
    sections.push(
      "## 관련 장기 기억 (자동 조회)",
      ...memories.map((m) => `- [${m.category}] ${m.content}`),
    );
  }

  if (pastWork.length) {
    sections.push(
      "## 과거 완료 작업 · 함정 참고 (Knowledge Flywheel)",
      ...pastWork.map((w) => `- [${w.kind}] ${w.title} — ${w.summary.slice(0, 220)}`),
    );
  }

  if (matchedSkills.length) {
    sections.push("## 적용 스킬 (SkillOrchestra)");
    for (const s of matchedSkills) {
      const scriptNotice = s.hasScripts && !s.scriptsAllowed
        ? "\n(보안 정책: 이 스킬에 포함된 스크립트는 --with-scripts 옵트인 전까지 직접 실행하지 말고 안내만 하라.)"
        : "";
      sections.push(`### ${s.name}\n${s.body.slice(0, 1500)}${scriptNotice}`);
    }
  }

  let localPreprocessNote: string | undefined;

  switch (mode) {
    case "deep-research":
      sections.push(
        "## 실행 모드: DeepResearch",
        "1. 프로젝트 파일, 기록, 연결된 도구를 다각도로 교차 조사하라.",
        "2. 모든 핵심 주장 뒤에 인라인 출처(`[출처: 파일경로:줄번호]` 또는 `[출처: 도구/URL]`)를 반드시 표기하라.",
        "3. 확인된 사실, 상충되는 근거, 추가 검증이 필요한 항목을 명확히 구분해 구조화 보고서로 답하라.",
      );
      break;
    case "code-act":
      sections.push(
        "## 실행 모드: CodeAct (작성 → 실행 → 검증 루프)",
        "1. 추측으로 수정하지 말고 먼저 관련 코드와 테스트를 읽어 원인을 확인하라.",
        "2. 최소 범위의 코드 변경을 수행한 뒤, 반드시 타입체크·테스트 명령을 실행해 실제 출력을 검증하라.",
        "3. 실패하면 오류 출력을 분석해 수정 후 재실행하고, 통과된 실제 결과만 보고하라.",
      );
      break;
    case "minions":
      if (brain) {
        try {
          const local = await brain.chat(
            [
              {
                role: "system",
                content: "너는 로컬 Student 에이전트(Minions)다. 사용자의 요청을 핵심 목표, 제약 조건, 3단계 체크리스트로 5줄 이내로 정제해 클라우드 에이전트에게 넘길 브리프를 작성하라.",
              },
              { role: "user", content: userPrompt },
            ],
            { forceLocal: true, timeoutMs: 25_000, maxTokens: 300 },
          );
          localPreprocessNote = `Minions 로컬 브리프(${local.model}, ${local.latencyMs}ms)`;
          sections.push("## Minions 로컬 Student 사전 브리프", local.text);
        } catch {
          localPreprocessNote = "Minions 로컬 모델 미연결 → 직접 실행";
        }
      }
      break;
    case "archon":
      sections.push(
        "## 실행 모드: Archon (Generate → Rank → Fuse)",
        "1. 서로 다른 관점의 대안 2~3가지를 먼저 도출(Generate)하라.",
        "2. 안정성·성능·유지보수성 기준으로 순위를 매기고 장단점을 비교(Rank)하라.",
        "3. 각 대안의 강점만 결합한 최종 융합안(Fuse)과 실행 계획을 제시하라.",
      );
      break;
    case "skill-orchestra":
      sections.push("## 실행 모드: SkillOrchestra", "위에 주입된 스킬 절차와 장기 기억을 우선 준수해 정확하고 일관되게 처리하라.");
      break;
    default:
      break;
  }

  const finalPrompt = sections.length
    ? `${sections.join("\n\n")}\n\n---\n## 사용자 요청\n${userPrompt}`
    : userPrompt;

  return {
    mode,
    complexity,
    matchedSkills,
    memoriesUsed: memories.length,
    finalPrompt,
    localPreprocessNote,
  };
}
