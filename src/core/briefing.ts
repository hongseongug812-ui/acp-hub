import { changedFileCount, isGitRepo, recentCommits } from "./checkpoint.js";
import type { AppleCalendarEvent, AppleReminderItem } from "./apple.js";
import { localDay } from "./store.js";
import type { Hub } from "./hub.js";
import type { AssistantTimer } from "./assistant.js";
import type { GoogleWorkspace } from "./google.js";
type GoogleOverview = Awaited<ReturnType<GoogleWorkspace["fetchOverview"]>>;
import type { NewsDigest, NewsItem } from "./news.js";
import type { AgentQuotaSnapshot } from "./quotas.js";

export interface BriefingProjectSummary {
  id: string;
  name: string;
  zone: "personal" | "work";
  isGit: boolean;
  commitCount: number;
  dirtyCount: number;
  recentCommits: string[];
}

export interface BriefingDashboardData {
  day: string;
  generatedAt: string;
  kpis: {
    avgQuotaPct: number;
    sessions24h: number;
    councils24h: number;
    knowledgeTotal: number;
    newsTotal: number;
    aiReleaseCount: number;
    linksTotal: number;
    docsTotal: number;
    pendingApprovals: number;
    activeTimers: number;
    denied24h: number;
    securityGuards24h: number;
  };
  quotas: AgentQuotaSnapshot[];
  knowledgeByKind: {
    session: number;
    council: number;
    project: number;
    link: number;
    news: number;
    pitfall: number;
  };
  obsidianConnected: boolean;
  obsidianDir: string;
  trend7d: Array<{ day: string; label: string; sessions: number; knowledge: number; total: number }>;
  projects: BriefingProjectSummary[];
  newsDigest?: NewsDigest;
  topNews: NewsItem[];
  recentLinks: Array<{ num: number; platform: string; category: string; title: string; summary: string; url: string; rating: number }>;
  recentCouncils: Array<{ id: string; goal: string; headline: string; updatedAt: string }>;
  timers: Array<{ id: string; label: string; remMin: number }>;
  appleEvents: AppleCalendarEvent[];
  appleReminders: AppleReminderItem[];
  google?: GoogleOverview;
  integrations: Array<{ id: string; name: string; on: boolean; detail: string }>;
  privacyMode: boolean;
  markdown: string;
}

/** 시각적 대시보드 브리핑용 구조화 데이터 + 마크다운 텍스트를 함께 생성한다 */
export async function buildBriefingData(hub: Hub, timers: AssistantTimer[] = []): Promise<BriefingDashboardData> {
  const day = localDay();
  const generatedAt = new Date().toISOString();
  const since = Date.now() - 24 * 3600_000;

  const projects: BriefingProjectSummary[] = [];
  for (const p of hub.cfg.projects) {
    if (!(await isGitRepo(p.root))) {
      projects.push({ id: p.id, name: p.name, zone: p.zone, isGit: false, commitCount: 0, dirtyCount: 0, recentCommits: [] });
      continue;
    }
    const commits = await recentCommits(p.root);
    const dirty = await changedFileCount(p.root);
    projects.push({
      id: p.id,
      name: p.name,
      zone: p.zone,
      isGit: true,
      commitCount: commits.length,
      dirtyCount: dirty,
      recentCommits: commits.slice(0, 5),
    });
  }

  const allSessions = hub.store.listSessions();
  const sessions24 = allSessions.filter((s) => Date.parse(s.updatedAt) > since);
  const recentCouncils = hub
    .listCouncils()
    .filter((c) => Date.parse(c.updatedAt) > since && c.phase === "done")
    .slice(0, 5)
    .map((c) => ({
      id: c.id,
      goal: c.goal,
      headline: (c.conclusion?.split("\n")[0] ?? c.plan?.summary ?? c.goal).slice(0, 160),
      updatedAt: c.updatedAt,
    }));

  const quotas = hub.agentQuotas(true);
  const avgQuotaPct = quotas.length
    ? Math.round(quotas.reduce((acc, q) => acc + q.remainingPct, 0) / quotas.length)
    : 100;

  const kStats = hub.knowledge.stats();
  const allKnowledge = hub.knowledge.list();
  const newsStats = hub.news.stats();
  const topNews = hub.news.list({ limit: 8 });
  const recentLinks = hub.links.list().slice(0, 6).map((l) => ({
    num: l.num,
    platform: l.platform,
    category: l.category,
    title: l.title,
    summary: l.summary,
    url: l.url,
    rating: l.rating,
  }));

  // 최근 7일 활동 & 지식 축적 트렌드 계산
  const trend7d: BriefingDashboardData["trend7d"] = [];
  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(Date.now() - offset * 86_400_000);
    const dKey = localDay(d);
    const label = `${d.getMonth() + 1}/${d.getDate()}`;
    const sCount = allSessions.filter((s) => localDay(new Date(s.updatedAt)) === dKey).length;
    const kCount = allKnowledge.filter((k) => localDay(new Date(k.createdAt)) === dKey).length;
    trend7d.push({ day: dKey, label, sessions: sCount, knowledge: kCount, total: sCount + kCount });
  }

  let google: GoogleOverview | undefined;
  if (hub.google.getStatus().connected) {
    try {
      google = await hub.google.fetchOverview(false);
    } catch { /* 오프라인 시 생략 */ }
  }

  let appleEvents: AppleCalendarEvent[] = [];
  let appleReminders: AppleReminderItem[] = [];
  if (hub.apple.supported) {
    try {
      const pair = await Promise.race([
        Promise.all([
          hub.apple.listUpcomingEvents(3).catch(() => [] as AppleCalendarEvent[]),
          hub.apple.listReminders(12).catch(() => [] as AppleReminderItem[]),
        ]),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 6500)),
      ]);
      if (pair) {
        appleEvents = pair[0].slice(0, 8);
        appleReminders = pair[1].slice(0, 8);
      }
    } catch { /* 권한 미허용 또는 타임아웃 시 생략 */ }
  }

  const audits = hub.store.readAudit(1000).filter((a) => Date.parse(a.t) > since);
  const denied24h = audits.filter((a) => a.decision === "deny" || a.decision === "timeout").length;
  const securityGuards24h = audits.filter((a) => a.action === "security").length;
  const integrations = hub.integrationStatus();
  const timerRows = timers.map((t) => ({
    id: t.id,
    label: t.label,
    remMin: Math.max(0, Math.ceil((t.deadline - Date.now()) / 60_000)),
  }));

  // 마크다운 원문도 함께 생성 (음성 읽기 · 텔레그램 · 아카이브용)
  const lines: string[] = [`# 브리핑 ${day}`, ""];
  lines.push("## 구독 에이전트별 남은 사용량");
  for (const q of quotas) lines.push(`- **${q.name}** (${q.planName}): **${q.remainingPct}% 남음** (${q.remainingUnits}/${q.limitUnits} · ${q.resetInText})`);

  if (newsStats.latestDigest || topNews.length) {
    lines.push("", "## AI · 개발 최신 뉴스 브레인");
    if (newsStats.latestDigest) lines.push(newsStats.latestDigest.summaryText);
    for (const n of topNews.slice(0, 5)) lines.push(`- [${n.category}] ${n.title} (${n.sourceName})`);
  }

  lines.push("", "## 프로젝트 (최근 24시간)");
  if (!projects.length) lines.push("- 등록된 프로젝트 없음");
  for (const p of projects) {
    if (!p.isGit) {
      lines.push(`- **${p.name}**: git 저장소 아님`);
    } else {
      lines.push(`- **${p.name}**: 커밋 ${p.commitCount}개, 미커밋 변경 ${p.dirtyCount}개`);
      for (const c of p.recentCommits) lines.push(`  - ${c}`);
    }
  }

  if (timerRows.length) {
    lines.push("", "## 예정된 타이머·리마인더");
    for (const t of timerRows) lines.push(`- ${t.label} (약 ${t.remMin}분 남음)`);
  }

  lines.push("", "## AI 세션 (최근 24시간)");
  if (!sessions24.length) lines.push("- 없음");
  for (const s of sessions24) lines.push(`- [${s.projectId}/${s.agentId}] ${s.title}`);

  if (recentCouncils.length) {
    lines.push("", "## 최근 회의 결론");
    for (const c of recentCouncils) lines.push(`- **${c.goal.slice(0, 50)}**: ${c.headline}`);
  }

  lines.push(
    "",
    "## 우리 뇌 지식 저장소 & 옵시디언",
    `- 누적 ${kStats.total}건 (세션 ${kStats.byKind.session} · 회의 ${kStats.byKind.council} · 프로젝트 ${kStats.byKind.project} · 뉴스 ${kStats.byKind.news} · 링크 ${kStats.byKind.link} · 함정 ${kStats.byKind.pitfall})`,
    `- 옵시디언 미러링: ${kStats.obsidianConnected ? kStats.obsidianDir : "미연결"}`,
  );

  if (recentLinks.length) {
    lines.push("", "## 최근 링크 자료함 (스레드 · 인스타 · 웹)");
    for (const l of recentLinks) lines.push(`- #${l.num} [${l.category}/${l.platform.toUpperCase()}] ${l.title} — ${l.summary.slice(0, 90)}`);
  }

  if (appleEvents.length || appleReminders.length) {
    lines.push("", "## Apple 캘린더 · 미리알림");
    for (const ev of appleEvents) {
      const when = new Date(ev.start).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
      lines.push(`- [일정/${ev.calendar}] ${ev.title} (${when})`);
    }
    for (const rm of appleReminders) lines.push(`- [할 일/${rm.list}] ${rm.name}${rm.due ? ` (마감 ${rm.due.slice(0, 10)})` : ""}`);
  }

  if (google) {
    lines.push("", "## Google 5종 연동 요약", google.summaryText);
  }

  const u = hub.todayUsage();
  lines.push(
    "",
    "## 차단·보안 가드레일 (최근 24시간)",
    denied24h ? `- 차단/시간초과 ${denied24h}건` : "- 차단/시간초과 없음",
    ...(securityGuards24h ? [`- 보안 가드레일 작동 ${securityGuards24h}건 (Data Scrubbing / 인젝션 방어)`] : []),
    "",
    "## 비용",
    `- 오늘 API 누적 $${u.todayUsd.toFixed(2)} / 한도 $${u.dailyUsd}`,
  );

  return {
    day,
    generatedAt,
    kpis: {
      avgQuotaPct,
      sessions24h: sessions24.length,
      councils24h: recentCouncils.length,
      knowledgeTotal: kStats.total,
      newsTotal: newsStats.total,
      aiReleaseCount: newsStats.byCategory["ai-release"] ?? 0,
      linksTotal: hub.links.list().length,
      docsTotal: hub.docs.list().length,
      pendingApprovals: hub.approvals.list().length,
      activeTimers: timerRows.length,
      denied24h,
      securityGuards24h,
    },
    quotas,
    knowledgeByKind: kStats.byKind,
    obsidianConnected: kStats.obsidianConnected,
    obsidianDir: kStats.obsidianDir,
    trend7d,
    projects,
    newsDigest: newsStats.latestDigest,
    topNews,
    recentLinks,
    recentCouncils,
    timers: timerRows,
    appleEvents,
    appleReminders,
    google,
    integrations,
    privacyMode: hub.cfg.brain.privacyMode,
    markdown: lines.join("\n"),
  };
}

/** OpenUltron 스타일 통합 Morning Brief 마크다운 */
export async function buildBriefing(hub: Hub, timers: AssistantTimer[] = []): Promise<string> {
  return (await buildBriefingData(hub, timers)).markdown;
}

export async function sendSlackWebhook(url: string, text: string): Promise<void> {
  if (!/^https:\/\/hooks\.slack\.com\//.test(url)) throw new Error("Slack webhook URL 형식이 아님");
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`Slack 전송 실패: ${res.status}`);
}

/** 1분마다 확인해서 지정 시각에 하루 한 번 뉴스 브레인 흡수 + 브리핑 생성 */
export function startBriefingScheduler(hub: Hub, onReady: (md: string) => void): NodeJS.Timeout {
  const tick = async () => {
    const b = hub.cfg.briefing;
    if (!b.enabled) return;
    const d = new Date();
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (hhmm < b.time || hub.store.readBriefing(localDay())) return;
    try {
      await hub.news.syncNow().catch(() => undefined);
      const md = await buildBriefing(hub);
      hub.store.saveBriefing(localDay(), md);
      onReady(md);
      if (b.slackWebhookUrl) await sendSlackWebhook(b.slackWebhookUrl, md);
    } catch (e) {
      console.error("[briefing]", e);
    }
  };
  void tick();
  return setInterval(tick, 60_000);
}
