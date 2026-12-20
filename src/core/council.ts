import { randomUUID } from "node:crypto";
import { agentRole } from "./agentRoles.js";
import type { Hub } from "./hub.js";
import type { CouncilState, CouncilTask } from "./types.js";

/**
 * 여러 ACP 에이전트 회의.
 * 1) 제안: 참석자 전원이 읽기 전용 세션에서 프로젝트를 조사하고 방안을 낸다 (병렬)
 * 2) 토론: 서로의 의견을 보고 비판·수정 (rounds-1회, 병렬)
 * 3) 합의: 사회자가 합의안과 작업 분배를 JSON으로 정리
 * 4) 실행: 작업을 의존 순서대로 담당 에이전트가 실행 (파일 충돌을 피하려고 순차)
 * 5) 검토: 다른 에이전트가 결과를 교차 검토, 문제가 있으면 fixRounds만큼 수정
 * 6) 결론: 사회자가 사용자에게 최종 결론을 정리한다
 * 질문·결정·조언처럼 파일 작업이 필요 없는 회의(kind=answer)는 4·5를 건너뛴다.
 * 쓰기 권한은 일반 세션과 같은 정책(자율 모드 포함)을 따른다.
 */
export class Council {
  readonly state: CouncilState;
  private readonly abort = new AbortController();
  private readonly discussion = new Map<string, string>(); // agentId → 읽기 전용 세션
  private readonly exec = new Map<string, string>(); // agentId → 실행 세션
  private readonly opinions = new Map<string, string>();

  constructor(private readonly hub: Hub, projectId: string, goal: string, parent?: CouncilState["parent"]) {
    const cfg = hub.cfg.council;
    const t = new Date().toISOString();
    const ids = [...new Set(cfg.agents)];
    this.state = {
      id: randomUUID().slice(0, 8),
      projectId,
      goal,
      phase: "gathering",
      round: 0,
      members: ids.map((agentId) => ({
        agentId,
        name: hub.cfg.agents.find((a) => a.id === agentId)?.name ?? agentId,
        status: "joining",
      })),
      tasks: [],
      log: [],
      parent,
      createdAt: t,
      updatedAt: t,
    };
  }

  get cancelled() {
    return this.abort.signal.aborted;
  }

  cancel() {
    if (this.cancelled) return;
    this.abort.abort();
    for (const sid of [...this.discussion.values(), ...this.exec.values()]) void this.hub.cancel(sid, "회의 취소");
    this.set({ phase: "cancelled" });
  }

  private set(patch: Partial<CouncilState>) {
    Object.assign(this.state, patch, { updatedAt: new Date().toISOString() });
    this.hub.publishCouncil(this.state);
  }

  private say(agentId: string, text: string) {
    this.state.log.push({ t: new Date().toISOString(), agentId, phase: this.state.phase, text: text.slice(0, 6000) });
    if (this.state.log.length > 200) this.state.log.splice(0, this.state.log.length - 200);
    const m = this.state.members.find((x) => x.agentId === agentId);
    if (m) m.lastMessage = text.slice(0, 600);
    this.set({});
  }

  private member(agentId: string) {
    return this.state.members.find((m) => m.agentId === agentId)!;
  }

  private present() {
    return this.state.members.filter((m) => m.status !== "absent");
  }

  private check() {
    if (this.cancelled) throw new Error("회의가 취소됨");
  }

  /** 한 참석자에게 묻는다. 실패하면 그 참석자는 빠진다 */
  private async askMember(agentId: string, sessionId: string, text: string, status: "thinking" | "working" = "thinking", display: (t: string) => string = (t) => t): Promise<string | undefined> {
    const m = this.member(agentId);
    m.status = status;
    this.set({});
    try {
      const r = await this.hub.ask(sessionId, text);
      m.status = "idle";
      if (r.stopReason === "cancelled") throw new Error("취소됨");
      this.say(agentId, display(r.text.trim()).trim() || "(응답 없음)");
      return r.text.trim();
    } catch (e) {
      m.status = this.cancelled ? "idle" : "absent";
      this.say("hub", `${m.name}: ${(e as Error).message}`);
      return undefined;
    }
  }

  async run(): Promise<CouncilState> {
    try {
      await this.gather();
      await this.propose();
      for (let r = 2; r <= this.hub.cfg.council.rounds; r++) await this.debate(r);
      await this.consensus();
      if (this.state.plan?.kind !== "answer") {
        await this.execute();
        await this.review();
      }
      await this.conclude();
      this.finish();
    } catch (e) {
      if (!this.cancelled) this.set({ phase: "failed", error: (e as Error).message });
      this.say("hub", `회의 중단: ${(e as Error).message}`);
    } finally {
      for (const sid of [...this.discussion.values(), ...this.exec.values()]) this.hub.closeSession(sid);
      this.hub.store.saveCouncil(this.state);
    }
    return this.state;
  }

  private async gather() {
    this.say("hub", this.state.parent ? `이어서 조사: ${this.state.goal}` : `회의 소집: ${this.state.goal}`);
    await Promise.all(
      this.state.members.map(async (m) => {
        try {
          const s = await this.hub.newSession(this.state.projectId, m.agentId, { readOnly: true, title: `회의 · ${m.name}` });
          this.discussion.set(m.agentId, s.id);
          m.sessionId = s.id;
          m.status = "idle";
        } catch (e) {
          m.status = "absent";
          this.say("hub", `${m.name} 불참: ${(e as Error).message.split("\n")[0]}`);
        }
      }),
    );
    if (!this.present().length) throw new Error("참석 가능한 에이전트가 없음 (설치·로그인 상태와 설정의 council.agents 확인)");
    this.set({});
  }

  /** 후속 회의면 앞 회의 맥락을 프롬프트 앞에 붙인다 */
  private brief(): string {
    const p = this.state.parent;
    return p ? `[이전 회의] 주제: ${p.goal}\n그때 결론: ${p.conclusion || "(결론 없음)"}\n사용자가 이어서 묻는 것이다. 앞 결론을 반복하지 말고, 새 질문을 더 깊이 조사해라.\n\n` : "";
  }

  private roster() {
    return this.present().map((m) => `${m.agentId}(${m.name})`).join(", ");
  }

  private async propose() {
    this.check();
    this.set({ phase: "proposing", round: 1 });
    const prompt = (name: string, id: string) =>
      `[회의] ${this.brief()}목표: ${this.state.goal}\n\n지금 팀 회의 중이다. 너는 ${name}, 같이 있는 동료: ${this.roster()}.\n` +
      `이번 제안에서 우선 살펴볼 관점: ${agentRole(id).focus}. 실제로 맡을 수 있는 범위를 의견에서 설명해라.\n` +
      "필요하면 프로젝트 파일을 읽어봐도 된다 (이 단계에서 쓰기·명령은 막혀 있음).\n" +
      "동료들 앞에서 말하듯 자연스러운 한국어 대화체로 3~5문장만 말해라. 제목·목록·마크다운·인사말 금지.\n" +
      "어떻게 하면 좋을지, 네가 뭘 맡으면 좋을지(네 강점), 걸리는 점을 말해라.";
    await Promise.all(
      this.present().map(async (m) => {
        const text = await this.askMember(m.agentId, this.discussion.get(m.agentId)!, prompt(m.name, m.agentId));
        if (text) this.opinions.set(m.agentId, text);
      }),
    );
    if (!this.opinions.size) throw new Error("제안을 낸 참석자가 없음");
  }

  private async debate(round: number) {
    this.check();
    if (this.present().length < 2) return; // 혼자면 토론 생략
    this.set({ phase: "debating", round });
    const snapshot = new Map(this.opinions);
    await Promise.all(
      this.present().map(async (m) => {
        const others = [...snapshot].filter(([id]) => id !== m.agentId).map(([id, t]) => `### ${this.member(id).name}\n${t}`).join("\n\n");
        const text = await this.askMember(
          m.agentId,
          this.discussion.get(m.agentId)!,
          `[회의 ${round}라운드] 방금 동료들이 한 말:\n\n${others}\n\n` +
            "이어서 말해라. 누군가의 말에 답할 땐 이름을 불러라 (예: \"Kiro 말대로…\", \"Claude, 그건 좀…\"). " +
            "동의하면 짧게 동의하고, 반대면 이유를 대라. 합의 쪽으로 좁혀라. 대화체 2~4문장, 제목·목록·마크다운 금지.",
        );
        if (text) this.opinions.set(m.agentId, text);
      }),
    );
  }

  private moderator(): string {
    const want = this.hub.cfg.council.moderator;
    return this.present().some((m) => m.agentId === want) ? want : this.present()[0].agentId;
  }

  private async consensus() {
    this.check();
    this.set({ phase: "consensus" });
    const mod = this.moderator();
    const all = [...this.opinions].map(([id, t]) => `### ${this.member(id).name} (${id})\n${t}`).join("\n\n");
    const focuses = this.present().map((m) => `${m.agentId}: ${agentRole(m.agentId).focus}`).join(", ");
    const text = await this.askMember(
      mod,
      this.discussion.get(mod)!,
      `[합의] 목표: ${this.state.goal}\n\n최종 의견:\n\n${all}\n\n참석자 id: ${this.roster()}\n참석자의 우선 검토 관점: ${focuses}\n\n` +
        "회의를 정리해라. 먼저 동료들에게 말하듯 1~2문장으로 결론과 누가 뭘 맡는지 말하고, 그 다음에 아래 형식의 JSON을 ```json 블록으로 붙여라.\n" +
        '{"kind":"work 또는 answer","summary":"합의 요약","risks":["위험"],"tasks":[{"id":"t1","agent":"참석자 id","title":"작업 이름","instructions":"구체 지시","dependsOn":[]}]}\n' +
        "질문·비교·결정·조언처럼 파일이나 Mac 작업이 필요 없으면 kind를 answer로 하고 tasks는 빈 배열로 둬라.\n" +
        "규칙: 작업 1~6개. 각 작업은 한 에이전트가 끝낼 수 있게 나누고, 각자 강점에 맞게 배정. Mac 조작이 필요하면 지시에 acp_hub_mac 도구 사용을 적어라.",
      "thinking",
      (t) => t.replace(/```(?:json)?[\s\S]*?```/g, "").replace(/\{[\s\S]*"tasks"[\s\S]*\}/, "").trim() || "정리했습니다. 작업 나눠서 진행할게요.",
    );
    const plan = parsePlan(text ?? "", this.present().map((m) => m.agentId), mod, this.state.goal);
    this.say("hub", plan.kind === "answer" ? "작업 없이 결론으로 정리" : `작업 분배: ${plan.tasks.map((t) => `${t.id} ${t.title} → ${this.member(t.agentId).name}`).join(" / ")}`);
    this.set({ plan: { summary: plan.summary, risks: plan.risks, kind: plan.kind }, tasks: plan.tasks });
  }

  private async execSession(agentId: string): Promise<string> {
    const existing = this.exec.get(agentId);
    if (existing && this.hub.isActive(existing)) return existing;
    const s = await this.hub.newSession(this.state.projectId, agentId, { title: `회의 실행 · ${this.member(agentId).name}` });
    this.exec.set(agentId, s.id);
    this.member(agentId).execSessionId = s.id;
    return s.id;
  }

  private async execute() {
    this.set({ phase: "executing" });
    for (const task of orderTasks(this.state.tasks)) {
      this.check();
      const deps = (task.dependsOn ?? []).map((d) => this.state.tasks.find((t) => t.id === d));
      if (deps.some((d) => d && d.status === "failed")) {
        task.status = "failed";
        task.result = "선행 작업 실패로 건너뜀";
        this.set({});
        continue;
      }
      // 담당자가 빠졌으면 남은 참석자에게 넘긴다
      if (this.member(task.agentId).status === "absent") task.agentId = this.moderator();
      task.status = "running";
      this.set({});
      const prior = this.state.tasks
        .filter((t) => t.status === "done")
        .map((t) => `- ${t.id} ${t.title} (${this.member(t.agentId).name}): ${(t.result ?? "").slice(0, 500)}`)
        .join("\n");
      let sid: string;
      try {
        sid = await this.execSession(task.agentId);
      } catch (e) {
        task.status = "failed";
        task.result = (e as Error).message;
        this.set({});
        continue;
      }
      const text = await this.askMember(
        task.agentId,
        sid,
        `[회의 합의 실행] 전체 목표: ${this.state.goal}\n합의 요약: ${this.state.plan?.summary ?? ""}\n\n` +
          `네 작업 ${task.id}: ${task.title}\n${task.instructions}\n\n` +
          (prior ? `앞선 작업 결과:\n${prior}\n\n` : "") +
          "작업을 끝내면 동료들에게 말하듯 2~4문장 대화체로 보고해라: 뭘 바꿨는지, 뭘로 확인했는지(테스트 등), 남은 문제. 마크다운 금지. 실행하지 않은 확인을 했다고 말하지 마라.",
        "working",
      );
      task.status = text === undefined ? "failed" : "done";
      task.result = text ?? "실패";
      this.set({});
    }
  }

  private reviewer(): string {
    const doers = new Set(this.state.tasks.map((t) => t.agentId));
    return this.present().find((m) => !doers.has(m.agentId))?.agentId ?? this.present().find((m) => m.agentId !== this.moderator())?.agentId ?? this.moderator();
  }

  private async review() {
    for (let round = 0; round <= this.hub.cfg.council.fixRounds; round++) {
      this.check();
      if (!this.state.tasks.some((t) => t.status === "done")) return;
      this.set({ phase: "reviewing" });
      const rid = this.reviewer();
      const results = this.state.tasks.map((t) => `### ${t.id} ${t.title} (${this.member(t.agentId).name}, ${t.status})\n${(t.result ?? "").slice(0, 1500)}`).join("\n\n");
      const text = await this.askMember(
        rid,
        this.discussion.get(rid)!,
        `[검토] 목표: ${this.state.goal}\n작업 결과 보고:\n\n${results}\n\n` +
          "git diff, git status로 실제 변경을 직접 확인하고 교차 검토해라. 동료들에게 말하듯 대화체 2~4문장으로 검토 의견을 말하고, " +
          "문제가 있으면 [작업 id]를 붙여 말해라 (예: \"[t2] 이건 다시 봐야 해요\"). 마지막 줄은 반드시 '판정: 통과' 또는 '판정: 수정 필요'.",
      );
      this.set({ review: text });
      if (!text || !/판정\s*[:：]?\s*수정\s*필요/.test(text) || round === this.hub.cfg.council.fixRounds) return;

      this.set({ phase: "fixing" });
      const tagged = this.state.tasks.filter((t) => t.status === "done" && text.includes(`[${t.id}]`));
      const targets = tagged.length ? tagged : this.state.tasks.filter((t) => t.status === "done");
      for (const task of targets) {
        this.check();
        const sid = await this.execSession(task.agentId).catch(() => undefined);
        if (!sid) continue;
        const fix = await this.askMember(task.agentId, sid, `[수정] ${task.id} ${task.title}에 대한 ${this.member(rid).name}의 검토:\n\n${text}\n\n네 작업과 관련된 문제를 고치고, 동료에게 말하듯 2~3문장 대화체로 결과를 말해라. 마크다운 금지.`, "working");
        if (fix) task.result = `${task.result}\n\n[수정 ${round + 1}] ${fix}`;
      }
    }
  }

  /** 사회자가 사용자에게 전할 최종 결론. 실패해도 회의 자체는 끝난 것으로 본다 */
  private async conclude() {
    this.check();
    this.set({ phase: "concluding" });
    const mod = this.present().some((m) => m.agentId === this.moderator() && this.discussion.has(m.agentId)) ? this.moderator() : this.present().find((m) => this.discussion.has(m.agentId))?.agentId;
    if (!mod) return;
    const opinions = [...this.opinions].map(([id, t]) => `${this.member(id).name}: ${t}`).join("\n\n");
    const work = this.state.tasks.length
      ? `\n\n작업 결과:\n${this.state.tasks.map((t) => `- ${t.title} (${this.member(t.agentId).name}, ${t.status}): ${(t.result ?? "").slice(0, 600)}`).join("\n")}` +
        (this.state.review ? `\n\n검토:\n${this.state.review.slice(0, 1200)}` : "")
      : "";
    const m = this.member(mod);
    m.status = "thinking";
    this.set({});
    try {
      const r = await this.hub.ask(
        this.discussion.get(mod)!,
        `[결론] ${this.brief()}사용자가 맡긴 일: ${this.state.goal}\n\n회의 발언:\n${opinions}\n\n합의: ${this.state.plan?.summary ?? ""}${work}\n\n` +
          "이제 사용자에게 최종 결론을 전해라. 형식:\n첫 줄: 결론 한 문장 (질문이면 답, 작업이면 결과)\n이어서 '· '로 시작하는 근거·한 일 2~4줄\n" +
          "확인이 더 필요한 게 있으면 마지막 줄에 '확인 필요: …'. 마크다운·제목 금지, 사실과 추정을 구분하고 하지 않은 걸 했다고 말하지 마라.",
      );
      m.status = "idle";
      const text = r.text.trim().replace(/^#{1,6}\s*/gm, "").replace(/\*\*(.+?)\*\*/g, "$1");
      if (text) this.set({ conclusion: text.slice(0, 3000) });
    } catch (e) {
      m.status = "idle";
      this.say("hub", `결론 정리 실패: ${(e as Error).message}`);
    }
  }

  private finish() {
    const done = this.state.tasks.filter((t) => t.status === "done").length;
    const passed = this.state.review ? /판정\s*[:：]?\s*통과/.test(this.state.review) : undefined;
    this.set({ phase: "done" });
    this.say("hub", this.state.plan?.kind === "answer" ? "회의 종료" : `회의 종료: 작업 ${done}/${this.state.tasks.length} 완료${passed === undefined ? "" : passed ? ", 검토 통과" : ", 검토에서 남은 문제 있음"}`);
    if (this.state.plan) {
      try {
        const headline = this.state.conclusion?.split("\n")[0] ?? this.state.plan.summary;
        this.hub.addDecision(this.state.projectId, `회의(${this.state.goal.slice(0, 60)}): ${headline.slice(0, 300)}`);
      } catch {
        /* 결정 기록 실패는 회의 결과에 영향 없음 */
      }
    }
    try {
      const proj = this.hub.cfg.projects.find((p) => p.id === this.state.projectId);
      this.hub.knowledge.recordCouncilWork(this.state, proj?.zone ?? "personal");
    } catch {
      /* 지식 아카이브 실패는 회의 결과에 영향 없음 */
    }
  }
}

interface ParsedPlan {
  kind: "work" | "answer";
  summary: string;
  risks: string[];
  tasks: CouncilTask[];
}

/** 사회자 응답에서 합의 JSON을 꺼낸다. 형식이 깨지면 사회자 단독 작업 하나로 대체 */
export function parsePlan(text: string, members: string[], fallbackAgent: string, goal: string): ParsedPlan {
  const block = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    const raw = JSON.parse(block) as { kind?: unknown; summary?: unknown; risks?: unknown; tasks?: unknown };
    const tasks: CouncilTask[] = [];
    const seen = new Set<string>();
    for (const [i, t] of (Array.isArray(raw.tasks) ? raw.tasks : []).slice(0, 6).entries()) {
      const o = (t ?? {}) as Record<string, unknown>;
      let id = typeof o.id === "string" && /^[\w-]{1,20}$/.test(o.id) ? o.id : `t${i + 1}`;
      if (seen.has(id)) id = `t${i + 1}`;
      seen.add(id);
      const agentId = typeof o.agent === "string" && members.includes(o.agent) ? o.agent : fallbackAgent;
      const title = typeof o.title === "string" && o.title.trim() ? o.title.trim().slice(0, 120) : `작업 ${i + 1}`;
      const instructions = typeof o.instructions === "string" ? o.instructions.slice(0, 4000) : title;
      const dependsOn = Array.isArray(o.dependsOn) ? o.dependsOn.filter((d): d is string => typeof d === "string") : [];
      tasks.push({ id, agentId, title, instructions, dependsOn, status: "pending" });
    }
    const answer = raw.kind === "answer" || (!tasks.length && typeof raw.summary === "string");
    if (!tasks.length && !answer) throw new Error("no tasks");
    for (const t of tasks) t.dependsOn = (t.dependsOn ?? []).filter((d) => d !== t.id && tasks.some((x) => x.id === d));
    return {
      kind: answer ? "answer" : "work",
      summary: typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim().slice(0, 2000) : goal,
      risks: Array.isArray(raw.risks) ? raw.risks.filter((r): r is string => typeof r === "string").slice(0, 10) : [],
      tasks: answer ? [] : tasks,
    };
  } catch {
    return {
      kind: "work",
      summary: `합의안 형식 오류로 사회자가 전체 작업을 맡음: ${goal}`,
      risks: ["사회자 응답을 JSON으로 읽지 못함"],
      tasks: [{ id: "t1", agentId: fallbackAgent, title: goal.slice(0, 120), instructions: `${goal}\n\n참고(회의 내용):\n${text.slice(0, 3000)}`, dependsOn: [], status: "pending" }],
    };
  }
}

/** 의존 순서대로 정렬. 순환이 있으면 남은 것은 원래 순서로 */
export function orderTasks(tasks: CouncilTask[]): CouncilTask[] {
  const out: CouncilTask[] = [];
  const left = [...tasks];
  while (left.length) {
    const i = left.findIndex((t) => (t.dependsOn ?? []).every((d) => out.some((o) => o.id === d)));
    out.push(...left.splice(i < 0 ? 0 : i, 1));
  }
  return out;
}
