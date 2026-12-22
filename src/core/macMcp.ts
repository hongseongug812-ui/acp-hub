import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { genericMacRequest, genericMacTools, macActions, macRequest, type MacRequest } from "./mac.js";
import type { AppleNativeBridge } from "./apple.js";
import type { DocInbox } from "./docInbox.js";
import type { SelfEvolutionEngine } from "./evolution.js";
import type { GitHubWorkspace } from "./github.js";
import type { GoogleWorkspace } from "./google.js";
import type { KnowledgeFlywheel } from "./knowledge.js";
import type { LinkVault } from "./links.js";
import type { NewsRadar } from "./news.js";
import { MODEL3D_MOVES, type Model3dJob, type Studio3dJobs } from "./studio3d.js";
import { formatRoutineSchedule, parseRoutineText, type ProactiveEngine } from "./proactive.js";

type Execute = (request: MacRequest, signal: AbortSignal) => Promise<string>;
export interface ExtraMcpContext {
  google?: GoogleWorkspace;
  github?: GitHubWorkspace;
  links?: LinkVault;
  knowledge?: KnowledgeFlywheel;
  news?: NewsRadar;
  evolution?: SelfEvolutionEngine;
  apple?: AppleNativeBridge;
  docs?: DocInbox;
  proactive?: ProactiveEngine;
  studio3d?: Studio3dJobs;
  /** 이미지가 프로젝트 폴더 안에 있는지 (밖이면 사용자 승인) */
  insideProject?: (imagePath: string) => boolean;
  onGitHubChanged?: () => void;
  approveExternalWrite?: (summary: string, reason: string, detail: string, signal: AbortSignal) => Promise<boolean>;
}

function describeModel3d(j: Model3dJob): string {
  const progress = j.step ? ` · ${j.step}${j.percent === undefined ? "" : ` ${j.percent}%`}` : "";
  return `- [${j.state}] ${j.title}${progress}${j.file ? ` · ${j.file}` : ""}${j.error ? ` · ${j.error}` : ""}${j.note ? ` · ${j.note}` : ""} · id=${j.id}`;
}

export class MacMcp {
  private readonly bindings = new Map<string, { execute: Execute; extra?: ExtraMcpContext }>();
  private listener?: Server;
  private start?: Promise<number>;

  async bind(execute: Execute, extra?: ExtraMcpContext) {
    const port = await (this.start ??= this.listen().catch((error) => {
      this.start = undefined;
      this.listener = undefined;
      throw error;
    }));
    const token = randomBytes(32).toString("hex");
    this.bindings.set(token, { execute, extra });
    return {
      server: {
        type: "http" as const, name: "acp_hub_mac",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      },
      release: () => { this.bindings.delete(token); },
    };
  }

  close() {
    this.bindings.clear();
    this.listener?.close();
    this.listener?.closeAllConnections();
  }

  private listen(): Promise<number> {
    const listener = createServer(async (req, res) => {
      const authorization = req.headers.authorization ?? "";
      const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization)?.[1];
      const binding = token && this.bindings.get(token);
      const execute = binding ? binding.execute : undefined;
      const extraCtx = binding ? binding.extra : undefined;
      if (!execute || req.url !== "/mcp" || req.headers.origin !== undefined ||
          req.headers.host !== `127.0.0.1:${(listener.address() as AddressInfo).port}`) {
        res.writeHead(403).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" }).end();
        return;
      }
      const controller = new AbortController();
      const mcp = new McpServer({ name: "acp-hub-desktop", version: "2.0.0" });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

      // 1) OS 데스크톱 제어 도구 (macOS / Windows)
      for (const action of macActions) {
        mcp.registerTool(action.id, {
          description: `${action.name}. Run only at the user's request. ACP Hub asks the user to approve risky actions. Targets: ${action.targets.map(t => `${t.id} (${t.name})`).join(", ")}.`,
          inputSchema: { target: z.enum(action.targets.map(t => t.id)) },
        }, async ({ target }, extra) => {
          const signal = AbortSignal.any([controller.signal, extra.signal]);
          const text = await execute(macRequest(action.id, target), signal);
          return { content: [{ type: "text" as const, text }] };
        });
      }
      for (const tool of genericMacTools) {
        const shape: Record<string, z.ZodType> = {};
        for (const [key, kind] of Object.entries(tool.fields)) {
          shape[key] =
            kind === "number" ? z.number()
            : kind === "number?" ? z.number().optional()
            : kind === "string?" ? z.string().optional()
            : z.string();
        }
        mcp.registerTool(tool.id, { description: tool.description, inputSchema: shape }, async (input: Record<string, unknown>, extra) => {
          const signal = AbortSignal.any([controller.signal, extra.signal]);
          try {
            const text = await execute(genericMacRequest(tool.id, input), signal);
            return { content: [{ type: "text" as const, text }] };
          } catch (error) {
            return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
          }
        });
      }

      // 2) 링크 자료함 MCP 도구 (스레드/인스타/웹 링크 조회·저장)
      if (extraCtx?.links) {
        const links = extraCtx.links;
        mcp.registerTool("links_search", {
          description: "Search saved Threads/Instagram/Web links in the user's Link Vault.",
          inputSchema: { query: z.string().optional(), category: z.string().optional() },
        }, async ({ query, category }) => {
          const items = links.list({ query, category }).slice(0, 15);
          const text = items.length
            ? items.map((l) => `#${l.num} [${l.category}/${l.platform}] ${l.title} (${l.url})\n  요약: ${l.summary}\n  활용: ${l.useCase}`).join("\n\n")
            : "일치하는 자료가 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("links_save", {
          description: "Analyze and save a Threads, Instagram, or web URL into the Link Vault.",
          inputSchema: { url: z.string(), memo: z.string().optional() },
        }, async ({ url, memo }) => {
          const item = await links.curateOne(url, { memo });
          extraCtx.knowledge?.recordLinkWork(item);
          return { content: [{ type: "text" as const, text: `저장 완료: #${item.num} [${item.category}] ${item.title}\n요약: ${item.summary}` }] };
        });
      }

      // 3) 작업 지식 저장소(Obsidian 동기화 포함) 검색 MCP 도구
      if (extraCtx?.knowledge) {
        const knowledge = extraCtx.knowledge;
        mcp.registerTool("knowledge_search", {
          description: "Search archived past sessions, council conclusions, project blueprints, AI/dev news, curated links, and error pitfalls.",
          inputSchema: {
            query: z.string().optional(),
            kind: z.enum(["session", "council", "project", "link", "news", "pitfall"]).optional(),
          },
        }, async ({ query, kind }) => {
          const items = query?.trim()
            ? knowledge.retrieveRelevant(query, { zone: "personal", limit: 10, bumpHits: true })
                .filter((r) => !kind || r.kind === kind)
            : knowledge.list({ kind, zone: "personal" }).slice(0, 10);
          const text = items.length
            ? items.map((r) => `[${r.kind}] ${r.title}\n  요약: ${r.summary}\n  노트: ${r.obsidianPath ?? r.localPath}`).join("\n\n")
            : "일치하는 과거 작업 지식이 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
      }

      // 4) AI · 개발 뉴스 브레인 MCP 도구
      if (extraCtx?.news) {
        const news = extraCtx.news;
        mcp.registerTool("news_latest", {
          description: "Search or list latest AI model releases and developer news stored in the ACP Hub Brain.",
          inputSchema: { query: z.string().optional(), category: z.string().optional() },
        }, async ({ query, category }) => {
          const items = news.list({ query, category, limit: 12 });
          const text = items.length
            ? items.map((n) => `[${n.category}/${n.sourceName}] ${n.title} (${n.url})\n  요약: ${n.summary}`).join("\n\n")
            : "수집된 최신 AI·개발 뉴스가 없습니다. news_sync 도구로 수집할 수 있습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("news_sync", {
          description: "Fetch fresh AI release and developer news feeds, summarize them, and absorb the digest into the Brain & Obsidian.",
          inputSchema: {},
        }, async () => {
          const r = await news.syncNow();
          return {
            content: [{ type: "text" as const, text: `뉴스 수집 완료: 신규 ${r.added}건 (성공 소스 ${r.succeededSources}개)\n\n${r.digest.summaryText}` }],
          };
        });
      }

      // 4.5) 자가 발전 SQLite FTS5 통합 뇌 DB MCP 도구
      if (extraCtx?.evolution) {
        const evo = extraCtx.evolution;
        mcp.registerTool("brain_db_search", {
          description: "Full-text search (SQLite FTS5) across the unified ACP Hub Self-Evolution Brain DB (AI news, past sessions, council conclusions, links, pitfalls, skills, insights, and playbooks).",
          inputSchema: {
            query: z.string(),
            kind: z.enum(["news", "session", "council", "project", "link", "pitfall", "memory", "insight", "playbook", "skill"]).optional(),
            limit: z.number().optional(),
          },
        }, async ({ query, kind, limit }) => {
          const docs = evo.search(query, { kind, zone: "personal", limit: limit ?? 10, bumpHits: true });
          const text = docs.length
            ? docs.map((d) => `[${d.kind.toUpperCase()}/${d.source}] ${d.title}\n  요약: ${d.summary.slice(0, 220)}${d.url ? `\n  참고: ${d.url}` : ""}`).join("\n\n")
            : "통합 뇌 DB에서 일치하는 항목을 찾지 못했습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("brain_db_record_insight", {
          description: "Record a verified engineering insight, reusable lesson, or playbook rule into the Self-Evolution SQLite Brain DB so all agents improve on future tasks.",
          inputSchema: {
            title: z.string(),
            content: z.string(),
            category: z.enum(["architecture", "debugging", "ai-trend", "workflow", "pitfall-fix", "general"]).optional(),
            tags: z.array(z.string()).optional(),
            playbookRule: z.string().optional(),
          },
        }, async ({ title, content, category, tags, playbookRule }) => {
          const doc = evo.recordInsight({ title, content, category, tags, source: "agent", zone: "personal" });
          let pbMsg = "";
          if (playbookRule?.trim()) {
            const pb = evo.addPlaybook({
              category: category || "general",
              title,
              rule: playbookRule,
              evidence: content.slice(0, 200),
              source: "agent",
              confidence: 4,
            });
            pbMsg = `\n플레이북 등록 완료 (#${pb.id})`;
          }
          return { content: [{ type: "text" as const, text: `자가 발전 뇌 DB 기록 완료 (#${doc.id}): ${doc.title}${pbMsg}` }] };
        });
        mcp.registerTool("brain_evolve_now", {
          description: "Run one immediate Self-Evolution cycle: harvest latest AI/dev news, reindex SQLite FTS5 Brain DB, crystallize repeated skills, and synthesize self-improvement playbooks.",
          inputSchema: {},
        }, async () => {
          const c = await evo.runCycle("agent");
          return { content: [{ type: "text" as const, text: `자가 발전 사이클 완료 (${c.durationMs}ms): ${c.summary}` }] };
        });
      }

      // 5) GitHub 통합 연동 & 프로필/레포 꾸미기 MCP 도구
      if (extraCtx?.github?.getStatus().connected) {
        const gh = extraCtx.github;
        mcp.registerTool("github_profile", {
          description: "Inspect the user's connected GitHub profile, profile README repository (<login>/<login>), and repositories.",
          inputSchema: {},
        }, async () => {
          const ov = await gh.fetchOverview(false);
          const lines = [
            `GitHub 계정: ${ov.user.name} (@${ov.user.login}) · ${ov.user.htmlUrl}`,
            `소개: ${ov.user.bio || "(없음)"} · 팔로워 ${ov.user.followers} · 공개 레포 ${ov.user.publicRepos}`,
            `프로필 꾸미기 레포(${ov.profileRepoFullName}): ${ov.hasProfileRepo ? "존재함" : "아직 없음 (github_create_repo로 생성 가능)"}`,
            "",
            "최근 레포지토리:",
            ...ov.repos.slice(0, 15).map((r) => `- ${r.fullName}${r.private ? " [비공개]" : ""} (${r.language || "-"}, ★${r.stars}) — ${r.description || "(설명 없음)"}${r.topics.length ? ` [${r.topics.join(", ")}]` : ""}`),
          ];
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        });
        mcp.registerTool("github_read_file", {
          description: "Read a file (e.g. README.md) from one of the user's GitHub repositories.",
          inputSchema: { owner: z.string(), repo: z.string(), filePath: z.string().optional() },
        }, async ({ owner, repo, filePath }) => {
          const f = await gh.readFile(owner, repo, filePath || "README.md");
          return { content: [{ type: "text" as const, text: `[${owner}/${repo}/${filePath || "README.md"}]\n${f.content.slice(0, 8000)}` }] };
        });
        mcp.registerTool("github_update_file", {
          description: "Create or update a file (such as Profile README or repo README.md) on GitHub. Requires user approval in chat.",
          inputSchema: {
            owner: z.string(),
            repo: z.string(),
            filePath: z.string(),
            content: z.string(),
            message: z.string().optional(),
          },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `GitHub 파일 커밋 · ${input.owner}/${input.repo}/${input.filePath}`,
                `에이전트가 실제 GitHub 레포지토리(${input.owner}/${input.repo})의 '${input.filePath}' 파일을 커밋·반영하려고 합니다. 원격 GitHub에 즉시 공개/반영되므로 내용을 확인한 뒤 승인하세요.`,
                `커밋 메시지: ${input.message || `docs: update ${input.filePath}`}\n\n${input.content.slice(0, 2400)}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 GitHub 파일 커밋을 거부했습니다." }] };
          const r = await gh.upsertFile(input);
          extraCtx.onGitHubChanged?.();
          return { content: [{ type: "text" as const, text: `GitHub 커밋 완료 (${r.commitSha.slice(0, 8)}): ${r.htmlUrl}` }] };
        });
        mcp.registerTool("github_update_repo", {
          description: "Update a GitHub repository's description, homepage URL, and topics to polish/decorate it. Requires user approval.",
          inputSchema: {
            owner: z.string(),
            repo: z.string(),
            description: z.string().optional(),
            homepage: z.string().optional(),
            topics: z.array(z.string()).optional(),
          },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `GitHub 레포 꾸미기 · ${input.owner}/${input.repo}`,
                `에이전트가 GitHub 레포지토리(${input.owner}/${input.repo})의 설명·홈페이지·토픽 태그를 수정하려고 합니다. 공개 레포 정보가 바뀌므로 실행 전 승인이 필요합니다.`,
                `설명: ${input.description ?? "(유지)"}\n홈페이지: ${input.homepage ?? "(유지)"}\n토픽: ${(input.topics ?? []).join(", ") || "(유지)"}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 GitHub 레포 정보 수정을 거부했습니다." }] };
          const r = await gh.updateRepoMeta(input);
          extraCtx.onGitHubChanged?.();
          return { content: [{ type: "text" as const, text: `레포 꾸미기 완료 (${r.fullName}): ${r.description} · 토픽 [${r.topics.join(", ")}]` }] };
        });
        mcp.registerTool("github_create_repo", {
          description: "Create a new GitHub repository (including special <username>/<username> profile README repo). Requires user approval.",
          inputSchema: {
            name: z.string(),
            description: z.string().optional(),
            isPrivate: z.boolean().optional(),
          },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `GitHub 새 레포 생성 · ${input.name}`,
                `에이전트가 사용자의 GitHub 계정에 새 레포지토리('${input.name}')를 생성하려고 합니다. 계정 저장소가 새로 만들어지므로 확인이 필요합니다.`,
                `이름: ${input.name}\n공개 범위: ${input.isPrivate ? "비공개(Private)" : "공개(Public)"}\n설명: ${input.description || "-"}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 GitHub 레포 생성을 거부했습니다." }] };
          const r = await gh.createRepo({ ...input, autoInit: true });
          extraCtx.onGitHubChanged?.();
          return { content: [{ type: "text" as const, text: `새 GitHub 레포 생성 완료: ${r.fullName} (${r.htmlUrl})` }] };
        });
        mcp.registerTool("github_create_issue", {
          description: "Create a GitHub issue in a repository. Requires user approval.",
          inputSchema: { owner: z.string(), repo: z.string(), title: z.string(), body: z.string().optional() },
        }, async ({ owner, repo, title, body }, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `GitHub 이슈 생성 · ${owner}/${repo}`,
                `에이전트가 ${owner}/${repo}에 새 GitHub 이슈를 등록하려고 합니다. 외부에 게시되므로 실행 전 사용자 확인이 필요합니다.`,
                `제목: ${title}\n\n${(body || "").slice(0, 1500)}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 이슈 생성을 거부했습니다." }] };
          const issue = await gh.createIssue(owner, repo, title, body || "");
          return { content: [{ type: "text" as const, text: `이슈 #${issue.number} 등록 완료: ${issue.htmlUrl}` }] };
        });
      }

      // 6) Google 5종 연동 MCP 도구 (uvx 없이 직접 Google OAuth API 호출)
      if (extraCtx?.google?.getStatus().connected) {
        const g = extraCtx.google;
        mcp.registerTool("google_overview", {
          description: "Get today's Google Calendar events, recent Gmail inbox messages, and Drive/Docs/Sheets files.",
          inputSchema: {},
        }, async () => {
          const ov = await g.fetchOverview(true);
          return { content: [{ type: "text" as const, text: ov.summaryText }] };
        });
        mcp.registerTool("google_gmail_draft", {
          description: "Create a Gmail draft (never auto-sends). Requires user approval.",
          inputSchema: { to: z.string(), subject: z.string(), body: z.string() },
        }, async ({ to, subject, body }, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `Gmail 초안 작성 · ${to}`,
                "연결된 Google 계정의 Gmail 임시보관함에 새 메일 초안을 생성하려고 합니다. 계정 데이터가 변경되므로 실행 전 확인이 필요합니다.",
                `받는 사람: ${to}\n제목: ${subject}\n\n${body}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 Gmail 초안 작성을 거부했습니다." }] };
          const d = await g.createGmailDraft(to, subject, body);
          return { content: [{ type: "text" as const, text: `Gmail 초안 저장 완료 (draftId: ${d.id})` }] };
        });
        mcp.registerTool("google_calendar_create", {
          description: "Create a Google Calendar event. Requires user approval.",
          inputSchema: { title: z.string(), startIso: z.string(), endIso: z.string().optional(), description: z.string().optional() },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `Google 일정 추가 · ${input.title}`,
                "연결된 Google Calendar에 새 일정을 등록하려고 합니다. 캘린더에 직접 기록되므로 실행 전 사용자 승인이 필요합니다.",
                `제목: ${input.title}\n시작: ${input.startIso}\n설명: ${input.description ?? "-"}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 일정 추가를 거부했습니다." }] };
          const ev = await g.createCalendarEvent(input);
          return { content: [{ type: "text" as const, text: `일정 등록 완료: ${ev.title} (${ev.start})` }] };
        });
        mcp.registerTool("google_drive_search", {
          description: "Search Google Drive, Docs, Sheets, and Slides files.",
          inputSchema: { query: z.string().optional(), kind: z.enum(["all", "doc", "sheet", "slide"]).optional() },
        }, async ({ query, kind }) => {
          const files = await g.listDriveFiles(query ?? "", kind ?? "all", 15);
          const text = files.length
            ? files.map((f) => `[${f.kind.toUpperCase()}] ${f.name} — ${f.webViewLink ?? f.id}`).join("\n")
            : "검색된 Google Drive 파일이 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
      }

      // 7) macOS 네이티브 Apple 앱 브릿지 (캘린더 · 미리알림 · 메모 — Google OAuth 불필요)
      if (extraCtx?.apple?.supported) {
        const apple = extraCtx.apple;
        mcp.registerTool("apple_calendar_today", {
          description: "Read upcoming events from the user's macOS Apple Calendar (no OAuth required).",
          inputSchema: { days: z.number().optional() },
        }, async ({ days }) => {
          const evs = await apple.listUpcomingEvents(days ?? 3);
          const text = evs.length
            ? evs.map((e) => {
                const when = new Date(e.start).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
                return `- [${e.calendar}] ${e.title} · ${when}${e.location ? ` (${e.location})` : ""}`;
              }).join("\n")
            : "예정된 Apple 캘린더 일정이 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("apple_calendar_create", {
          description: "Create an event in the user's macOS Apple Calendar. Requires user approval.",
          inputSchema: { title: z.string(), startIso: z.string(), endIso: z.string().optional(), location: z.string().optional(), notes: z.string().optional() },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `Apple 캘린더 일정 추가 · ${input.title}`,
                "macOS Apple 캘린더에 새 일정을 직접 생성합니다.",
                `제목: ${input.title}\n시작: ${input.startIso}${input.location ? `\n장소: ${input.location}` : ""}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 일정 등록을 거부했습니다." }] };
          const ev = await apple.createCalendarEvent({
            title: input.title,
            start: new Date(input.startIso),
            end: input.endIso ? new Date(input.endIso) : undefined,
            location: input.location,
            notes: input.notes,
          });
          return { content: [{ type: "text" as const, text: `Apple 캘린더 등록 완료: [${ev.calendar}] ${ev.title} (${ev.start})` }] };
        });
        mcp.registerTool("apple_reminders_list", {
          description: "List incomplete tasks in the user's macOS Apple Reminders.",
          inputSchema: { limit: z.number().optional() },
        }, async ({ limit }) => {
          const items = await apple.listReminders(limit ?? 20);
          const text = items.length
            ? items.map((r) => `- [${r.list}] ${r.name}${r.due ? ` (마감 ${r.due.slice(0, 10)})` : ""}`).join("\n")
            : "미완료 Apple 미리알림이 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("apple_reminders_add", {
          description: "Add a new task to macOS Apple Reminders. Requires user approval.",
          inputSchema: { name: z.string(), body: z.string().optional(), dueIso: z.string().optional() },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `Apple 미리알림 추가 · ${input.name}`,
                "macOS Apple 미리알림에 새 할 일을 추가합니다.",
                `할 일: ${input.name}${input.dueIso ? `\n마감: ${input.dueIso}` : ""}${input.body ? `\n메모: ${input.body}` : ""}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 미리알림 추가를 거부했습니다." }] };
          const item = await apple.addReminder({ name: input.name, body: input.body, due: input.dueIso ? new Date(input.dueIso) : undefined });
          return { content: [{ type: "text" as const, text: `Apple 미리알림 추가 완료: [${item.list}] ${item.name}` }] };
        });
        mcp.registerTool("apple_notes_search", {
          description: "Search or list recent notes from macOS Apple Notes.",
          inputSchema: { query: z.string().optional(), limit: z.number().optional() },
        }, async ({ query, limit }) => {
          const notes = await apple.searchNotes(query ?? "", limit ?? 10);
          const text = notes.length
            ? notes.map((n) => `- [${n.folder}] ${n.name} (${n.modified.slice(0, 10)})\n  ${n.snippet}`).join("\n\n")
            : "일치하는 Apple 메모가 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("apple_notes_create", {
          description: "Create a note in macOS Apple Notes. Requires user approval.",
          inputSchema: { title: z.string(), body: z.string() },
        }, async (input, extra) => {
          const sig = AbortSignal.any([controller.signal, extra.signal]);
          const ok = extraCtx.approveExternalWrite
            ? await extraCtx.approveExternalWrite(
                `Apple 메모 작성 · ${input.title}`,
                "macOS Apple 메모 앱에 새 노트를 생성합니다.",
                `제목: ${input.title}\n\n${input.body.slice(0, 400)}`,
                sig,
              )
            : true;
          if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 메모 작성을 거부했습니다." }] };
          const n = await apple.createNote(input);
          return { content: [{ type: "text" as const, text: `Apple 메모 저장 완료: [${n.folder}] ${n.name}` }] };
        });
      }

      // 8) 로컬 문서 인박스 (PDF · PPTX · DOCX · XLSX · 이미지) MCP 도구
      if (extraCtx?.docs) {
        const docs = extraCtx.docs;
        mcp.registerTool("docs_search", {
          description: "Search PDFs, PPTX slides, Word/Excel files, and images dropped into the ACP Hub Doc Inbox.",
          inputSchema: { query: z.string().optional(), kind: z.enum(["pdf", "office", "image", "code", "text"]).optional() },
        }, async ({ query, kind }) => {
          const list = docs.list({ query, kind, limit: 12 });
          const text = list.length
            ? list.map((d) => `#${d.num} [${d.kind.toUpperCase()}] ${d.title} (id=${d.id}, ${d.fileName})\n  요약: ${d.summary}`).join("\n\n")
            : "문서 인박스에 일치하는 문서가 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("docs_read", {
          description: "Read the extracted Markdown content of a document in the ACP Hub Doc Inbox by id.",
          inputSchema: { id: z.string() },
        }, async ({ id }) => {
          const md = docs.readFullMarkdown(id);
          return { content: [{ type: "text" as const, text: md.slice(0, 12_000) }] };
        });
      }

      // 9) Heartbeat 능동 루틴 스케줄러 MCP 도구
      if (extraCtx?.proactive) {
        const pro = extraCtx.proactive;
        mcp.registerTool("routines_list", {
          description: "List scheduled proactive Heartbeat assistant routines.",
          inputSchema: {},
        }, async () => {
          const list = pro.listRoutines();
          const text = list.length
            ? list.map((r) => `- [${r.enabled ? "ON" : "OFF"}] ${r.title} (${formatRoutineSchedule(r.schedule)}) · id=${r.id}`).join("\n")
            : "등록된 루틴이 없습니다.";
          return { content: [{ type: "text" as const, text }] };
        });
        mcp.registerTool("routines_add", {
          description: "Register a recurring proactive routine from a Korean natural-language schedule (e.g., '매일 아침 8시 30분에 오늘 일정 브리핑해 줘').",
          inputSchema: { instruction: z.string() },
        }, async ({ instruction }) => {
          const parsed = parseRoutineText(instruction);
          if (!parsed) {
            return { isError: true, content: [{ type: "text" as const, text: "스케줄 형식을 해석하지 못했습니다. 예: '매일 아침 8시 30분에 ...' 또는 '매주 금요일 오후 6시에 ...' 또는 '2시간마다 ...'" }] };
          }
          const created = pro.addRoutine(parsed);
          return { content: [{ type: "text" as const, text: `능동 루틴 등록 완료: ${created.title} (${formatRoutineSchedule(created.schedule)})` }] };
        });
      }

      // 10) 이미지 → 3D 모델 (허브가 엔진 전환까지 맡는다)
      if (extraCtx?.studio3d) {
        const studio = extraCtx.studio3d;
        mcp.registerTool("model3d_create", {
          description: "Turn one image file (PNG/JPG/WebP, absolute path) into a textured 3D model (.glb) on this Mac. Returns immediately with a job id; it usually takes several minutes, so check model3d_status instead of waiting in a loop. Only at the user's request. kind=character adds a skeleton and one move, and only fits human-shaped figures seen from the front.",
          inputSchema: {
            image_path: z.string(),
            name: z.string().optional(),
            kind: z.enum(["prop", "character"]).optional(),
            quality: z.enum(["game", "high"]).optional(),
            move: z.enum(Object.keys(MODEL3D_MOVES) as [string, ...string[]]).optional(),
          },
        }, async ({ image_path, name, kind, quality, move }, extra) => {
          try {
            if (!extraCtx.insideProject?.(image_path)) {
              const signal = AbortSignal.any([controller.signal, extra.signal]);
              const ok = await extraCtx.approveExternalWrite?.(
                `프로젝트 밖 이미지로 3D 모델 만들기: ${image_path}`,
                "에이전트가 프로젝트 폴더 밖의 파일을 읽으려고 해서 확인이 필요합니다.",
                image_path,
                signal,
              );
              if (!ok) return { isError: true, content: [{ type: "text" as const, text: "사용자가 승인하지 않았습니다." }] };
            }
            const job = studio.create(image_path, name, { kind, quality, move });
            return { content: [{ type: "text" as const, text: `3D 생성을 시작했습니다.\n${describeModel3d(job)}` }] };
          } catch (error) {
            return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
          }
        });
        mcp.registerTool("model3d_status", {
          description: "List recent image-to-3D jobs with progress and the finished .glb path. Pass id for one job.",
          inputSchema: { id: z.string().optional() },
        }, async ({ id }) => {
          const jobs = studio.list().filter((j) => !id || j.id === id).slice(0, 10);
          return { content: [{ type: "text" as const, text: jobs.map(describeModel3d).join("\n") || "3D 작업이 없습니다." }] };
        });
      }

      res.once("close", () => {
        controller.abort();
        void mcp.close();
      });
      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      }
    });
    this.listener = listener;
    listener.unref();
    return new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => {
        listener.off("error", reject);
        resolve((listener.address() as AddressInfo).port);
      });
    });
  }
}
