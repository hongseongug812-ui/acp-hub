import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, shell, Tray } from "electron";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { macActions, systemDesktopControl } from "../core/mac.js";
import { Hub } from "../core/hub.js";
import { buildBriefing, buildBriefingData, startBriefingScheduler } from "../core/briefing.js";
import { AssistantTimers, humanDuration, parseAssistantText, type ActivitySnapshot, type AssistantTimer } from "../core/assistant.js";
import { DesktopActivity } from "./activity.js";
import { inferRoom, parseLabCommand } from "../core/command.js";
import { agentRole } from "../core/agentRoles.js";
import { localDay } from "../core/store.js";
import { analyzeComplexity } from "../core/brain.js";
import { parseGoogleCredentialsJson } from "../core/google.js";
import { extractUrlsAndMemo, LINK_CATEGORIES, shouldAutoCurateLinks, type LinkCategory } from "../core/links.js";
import type { MemoryCategory } from "../core/memory.js";
import type { OrchestrationMode } from "../core/orchestrator.js";
import { PLAN_PRESETS, type QuotaWindow } from "../core/quotas.js";
import { RemoteGateway, TelegramChannel } from "../core/remote.js";
import { detectPromptInjection, scrubSensitiveData } from "../core/security.js";
import { extractWakeCommand, VOICE_ENROLL_PHRASES } from "../core/voice.js";
import type { HubConfig, HubEvent, ProjectDef } from "../core/types.js";

// Finder에서 실행하면 PATH가 최소값이라 npx/gemini를 못 찾는다. 로그인 셸의 PATH를 가져온다.
function fixPath() {
  if (process.platform === "win32") return;
  try {
    const shellPath = process.env.SHELL || "/bin/zsh";
    const out = execFileSync(shellPath, ["-ilc", "printf '%s' \"$PATH\""], { encoding: "utf8", timeout: 5000 });
    if (out) process.env.PATH = out.trim();
  } catch {
    process.env.PATH = ["/opt/homebrew/bin", "/usr/local/bin", process.env.PATH].join(":");
  }
  const local = path.join(process.env.HOME ?? "", ".local", "bin");
  if (process.env.HOME && !(process.env.PATH ?? "").split(":").includes(local)) process.env.PATH = `${process.env.PATH}:${local}`;
}
fixPath();

/** Obsidian 앱 설정(obsidian.json)에서 열려 있거나 가장 최근에 쓴 볼트 경로를 찾는다 */
function detectObsidianVault(): string | undefined {
  try {
    const file = path.join(app.getPath("appData"), "obsidian", "obsidian.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { vaults?: Record<string, { path?: string; ts?: number; open?: boolean }> };
    const vaults = Object.values(raw.vaults ?? {}).filter((v) => typeof v.path === "string" && fs.existsSync(v.path));
    vaults.sort((a, b) => Number(!!b.open) - Number(!!a.open) || (b.ts ?? 0) - (a.ts ?? 0));
    return vaults[0]?.path;
  } catch {
    return undefined;
  }
}

if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let petWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let hub: Hub;
let quitting = false;
let timers: AssistantTimers;
let activity: DesktopActivity;
let briefingTimer: NodeJS.Timeout | undefined;
let quotaPollTimer: NodeJS.Timeout | undefined;
let remoteGateway: RemoteGateway | undefined;
let telegramChannel: TelegramChannel | undefined;

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 920,
    minHeight: 620,
    title: "ACP Hub",
    backgroundColor: "#0c0d16",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // 자기 창(메인/펫)에서만 마이크·웹캠·알림 권한 허용 (음성 모드 / Vision Mode용)
  win.webContents.session.setPermissionRequestHandler((wc, permission, callback) => {
    const isOwn = wc === win?.webContents || wc === petWin?.webContents;
    callback(isOwn && (permission === "media" || permission === "notifications" || permission === "display-capture"));
  });
  win.webContents.session.setPermissionCheckHandler((wc, permission) => {
    const isOwn = !wc || wc === win?.webContents || wc === petWin?.webContents;
    return isOwn && (permission === "media" || permission === "notifications");
  });
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win?.hide();
    }
  });
}

function showWindow() {
  if (!win) createWindow();
  win!.show();
  win!.focus();
}

function createPetWindow() {
  if (petWin && !petWin.isDestroyed()) return petWin;
  const wa = screen.getPrimaryDisplay().workArea;
  petWin = new BrowserWindow({
    width: 214,
    height: 222,
    x: Math.max(wa.x + 20, wa.x + wa.width - 236),
    y: Math.max(wa.y + 20, wa.y + wa.height - 242),
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform === "darwin") {
    petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  petWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  petWin.webContents.on("will-navigate", (e) => e.preventDefault());
  petWin.loadFile(path.join(__dirname, "..", "renderer", "pet.html"));
  petWin.on("closed", () => { petWin = null; });
  return petWin;
}

function setPetMode(on: boolean, openTab?: string) {
  if (on) {
    const p = createPetWindow();
    win?.hide();
    p.show();
  } else {
    petWin?.hide();
    showWindow();
    if (openTab) send({ type: "openTab", tab: openTab });
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "ACP Hub 열기 (⌘⇧Space)", click: () => setPetMode(false) },
      { label: "플로팅 펫 모드 축소 (⌘⇧P)", click: () => setPetMode(true) },
      { type: "separator" },
      {
        label: `프라이버시 모드 (로컬 전용): ${hub?.cfg.brain.privacyMode ? "켜짐" : "꺼짐"}`,
        click: () => {
          const next = structuredClone(hub.cfg);
          next.brain.privacyMode = !next.brain.privacyMode;
          hub.updateConfig(next);
          send({ type: "notice", level: "info", text: `프라이버시 모드 ${next.brain.privacyMode ? "켜짐 (로컬 전용)" : "꺼짐 (하이브리드)"}` });
          rebuildTrayMenu();
        },
      },
      {
        label: "지금 자가 발전 실행 (뉴스 + 뇌 DB)",
        click: () => {
          void hub.evolution.runCycle("manual").then((c) => {
            send({ type: "notice", level: "info", text: `자가 발전 완료: ${c.summary}` });
          }).catch(() => undefined);
        },
      },
      {
        label: "아침 브리핑 음성 읽기",
        click: async () => {
          const md = await buildBriefing(hub, timers.list());
          hub.store.saveBriefing(localDay(), md);
          void hub.speaker.speak(md.slice(0, 700), hub.cfg.voice).catch(() => undefined);
        },
      },
      {
        label: "음성 발화 중지",
        click: () => {
          hub.speaker.stop();
          send({ type: "voice", state: "idle" });
        },
      },
      {
        label: "Pilot Mode 긴급 중단",
        click: () => {
          if (hub.pilot.abort("트레이 메뉴 긴급 중단")) {
            send({ type: "notice", level: "warn", text: "Pilot Mode를 즉시 중단했습니다." });
          }
        },
      },
      { type: "separator" },
      { label: "종료", click: () => ((quitting = true), app.quit()) },
    ]),
  );
}

function updateTray() {
  if (!tray) return;
  const n = hub.approvals.list().length;
  const count = timers?.list().length || 0;
  const pilotActive = hub.pilot.state.status === "running";
  tray.setTitle(pilotActive ? "AI ◉PILOT" : n ? `AI ●${n}` : count ? `AI ◷${count}` : "AI");
  tray.setToolTip(pilotActive ? "Pilot Mode 실행 중" : n ? `승인 대기 ${n}건` : count ? `실행 중인 타이머 ${count}개` : "ACP Hub");
}

type AssistantEvent =
  | { type: "activity"; activity: ActivitySnapshot }
  | { type: "timers"; timers: AssistantTimer[] }
  | { type: "timerDue"; timer: AssistantTimer }
  | { type: "hudMode"; mode: "nexus" | "orb" | "sentinel" | "vision" }
  | { type: "openTab"; tab: string }
  | { type: "forwardPrompt"; text: string };

function send(e: HubEvent | AssistantEvent) {
  win?.webContents.send("hub:event", e);
  if (petWin && !petWin.isDestroyed()) petWin.webContents.send("hub:event", e);
  remoteGateway?.broadcast(e);
}

async function syncRemoteServices() {
  const r = hub.cfg.remote;
  if (r.gatewayEnabled) {
    if (!remoteGateway?.running) {
      await remoteGateway?.start(r.gatewayPort).catch((e) => {
        send({ type: "notice", level: "warn", text: `원격 게이트웨이 시작 실패: ${(e as Error).message}` });
      });
    }
  } else {
    remoteGateway?.stop();
  }

  if (r.telegram.enabled && r.telegram.botToken.trim()) {
    telegramChannel?.start();
  } else {
    telegramChannel?.stop();
  }
}

async function assistantText(text: unknown, projectId?: string) {
  if (typeof text !== "string") return;
  // 스레드/인스타/링크 자동 분석 및 자료화
  if (shouldAutoCurateLinks(text)) {
    const { urls, memo } = extractUrlsAndMemo(text);
    const items = await hub.links.curateUrls(urls, { memo });
    for (const link of items) {
      hub.knowledge.recordLinkWork(link);
      send({ type: "linkSaved", link });
    }
    return items
      .map((l) => `자료함 #${l.num} 저장 · [${l.category}/${l.platform.toUpperCase()}] ${l.title}\n· 요약: ${l.summary}\n· 활용: ${l.useCase}`)
      .join("\n\n");
  }
  const intent = parseAssistantText(text);
  switch (intent?.type) {
    case "pet-mode":
      setPetMode(intent.on);
      return intent.on ? "플로팅 펫 모드로 축소했습니다." : "메인 창으로 복귀했습니다.";
    case "quotas": {
      const qs = hub.agentQuotas(true);
      return qs.map((q) => `· ${q.name} (${q.planName}): ${q.remainingPct}% 남음 (${q.remainingUnits}/${q.limitUnits} · ${q.resetInText})`).join("\n");
    }
    case "google-overview": {
      if (!hub.google.getStatus().connected) {
        send({ type: "openTab", tab: "google" });
        return "Google 계정이 아직 연결되어 있지 않습니다. 구글 연동 화면을 열었습니다.";
      }
      const ov = await hub.google.fetchOverview(false);
      return ov.summaryText;
    }
    case "links-report":
      return hub.links.synthesizeReport();
    case "news-sync": {
      const r = await hub.news.syncNow();
      hub.evolution.syncAllSourcesToDb();
      return `AI·개발 뉴스 브레인 업데이트 완료! (신규 ${r.added}건 · 총 ${r.total}건 · 소스 ${r.succeededSources}개 · SQLite 뇌 DB/옵시디언 자동 흡수)\n\n${r.digest.summaryText}`;
    }
    case "evolve-now": {
      const c = await hub.evolution.runCycle("manual");
      return `자가 발전 사이클 완료 (${(c.durationMs / 1000).toFixed(1)}초)!\n· ${c.summary}`;
    }
    case "brain-db-search": {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      const docs = hub.evolution.search(intent.query, { zone: proj?.zone ?? "personal", projectId, limit: 8, bumpHits: true });
      if (!docs.length) return `통합 뇌 DB에서 ‘${intent.query}’ 관련 지식을 찾지 못했습니다.`;
      return docs.map((d) => `· [${d.kind.toUpperCase()}] ${d.title}\n  ${d.summary.slice(0, 140)}`).join("\n");
    }
    case "help":
      return "‘지금 몇 시야’, ‘계산기 열어줘’, ‘볼륨 50’, ‘10분 타이머 맞춰줘’, ‘기억해줘: ...’, ‘지금 화면 뭐야’, ‘파일럿 모드 ...’, ‘센티넬 모드’를 입력하거나 마이크 버튼으로 말해 보세요.";
    case "time": {
      const now = new Date();
      return `현재 시각은 ${now.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}입니다.`;
    }
    case "date": {
      const now = new Date();
      return `오늘은 ${now.toLocaleDateString("ko-KR", { year: "numeric", month: "long", day: "numeric", weekday: "long" })}입니다.`;
    }
    case "briefing": {
      const md = await buildBriefing(hub, timers.list());
      hub.store.saveBriefing(localDay(), md);
      return md;
    }
    case "voice-stop":
      hub.speaker.stop();
      send({ type: "voice", state: "idle" });
      return "음성 출력을 멈췄습니다.";
    case "hud-mode":
      send({ type: "hudMode", mode: intent.mode });
      return `HUD 모드를 ${intent.mode.toUpperCase()}로 전환했습니다.`;
    case "screen": {
      const res = await hub.pilot.describeScreen(intent.question);
      return `${res.usedVision ? "[로컬 비전 분석]" : "[OS UI 트리 요약]"}\n${res.answer}`;
    }
    case "pilot": {
      const st = await hub.pilot.run(intent.goal);
      return `Pilot Mode (${st.status}) · ${st.summary ?? `${st.step}단계 완료`}`;
    }
    case "pilot-abort":
      return hub.pilot.abort("명령으로 Pilot Mode 중단") ? "Pilot Mode를 즉시 중단했습니다." : "실행 중인 Pilot 작업이 없습니다.";
    case "memory-save": {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      const item = hub.memory.add({
        scope: proj?.zone === "work" ? `project:${proj.id}` : "global",
        category: "preference",
        content: intent.content,
        tags: ["manual"],
        importance: 4,
      });
      return `장기 기억에 저장했습니다 (#${item.id}): ${item.content}`;
    }
    case "memory-search": {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      const found = hub.memory.search(intent.query, { projectId, zone: proj?.zone ?? "personal", limit: 6, bumpHits: true });
      if (!found.length) return intent.query ? `‘${intent.query}’ 관련 장기 기억이 없습니다.` : "저장된 장기 기억이 아직 없습니다.";
      return found.map((m) => `· [${m.category}] ${m.content}`).join("\n");
    }
    case "activity": {
      const current = activity.current;
      if (!current.enabled) return "활동 반응이 꺼져 있어요. 제어 메뉴에서 켤 수 있어요.";
      if (current.phase === "locked") return "화면이 잠겨 있어요.";
      if (current.phase === "idle") return current.appName ? `시스템이 대기 중이에요. 마지막 앱은 ${current.appName}이에요.` : "시스템이 대기 중이에요.";
      return current.appName ? `ACP Hub를 열기 전에 사용한 앱은 ${current.appName}이에요.` : "아직 확인한 앱이 없어요.";
    }
    case "return-app": {
      const previous = activity.previousApp;
      if (!previous) throw new Error("돌아갈 앱을 아직 확인하지 못했습니다.");
      return hub.macReturnToApp(previous, projectId);
    }
    case "start-timer": {
      const timer = timers.start(intent.seconds, intent.label);
      return `${humanDuration(intent.seconds)} 후에 알려드릴게요 · ${timer.label}`;
    }
    case "timers": {
      const running = timers.list();
      if (!running.length) return "실행 중인 타이머가 없어요.";
      return running.map(timer => `${timer.label} · ${humanDuration((timer.deadline - Date.now()) / 1000)} 남음`).join("\n");
    }
    case "cancel-timer": {
      const running = timers.list();
      if (!running.length) return "실행 중인 타이머가 없어요.";
      if (running.length > 1) return "타이머가 여러 개예요. 제어 → 활동 및 타이머에서 취소할 타이머를 골라주세요.";
      timers.cancel(running[0].id);
      return "타이머를 취소했어요.";
    }
    default:
      return hub.macText(text, projectId);
  }
}

async function handleRemoteCommand(text: string): Promise<string> {
  const localReply = await assistantText(text);
  if (localReply) return localReply;
  try {
    const res = await hub.brain.chat([
      { role: "system", content: `${hub.cfg.userProfile}\n원격 메시지에 한국어로 간결하게 답하라.` },
      { role: "user", content: text },
    ]);
    return `[${res.provider}/${res.model}] ${res.text}`;
  } catch (e) {
    return `로컬 즉시 명령이 아니며 하이브리드 브레인(${(e as Error).message})에 연결할 수 없습니다. 데스크톱에서 ACP 세션을 열어 주세요.`;
  }
}

type Handler = (...args: any[]) => unknown;

function handlers(): Record<string, Handler> {
  return {
    state: () => ({
      config: hub.cfg,
      platform: process.platform,
      sessions: hub.store.listSessions().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      active: hub.store.listSessions().filter((s) => hub.isActive(s.id)).map((s) => s.id),
      approvals: hub.approvals.list(),
      usage: hub.todayUsage(),
      quotas: hub.agentQuotas(true),
      quotaPresets: PLAN_PRESETS,
      checkpoints: hub.store.listCheckpoints().slice(-50).reverse(),
      decisions: hub.store.listDecisions(),
      dataDir: hub.dataDir,
      activity: activity.current,
      timers: timers.list(),
      macActions: process.platform === "darwin" || process.platform === "win32" ? macActions : [],
      councils: hub.listCouncils(),
      agentHealth: hub.agentHealth(),
      agentRoles: hub.cfg.agents.map(({ id }) => ({ id, ...agentRole(id) })),
      integrations: hub.integrationStatus(),
      pilot: hub.pilot.state,
      voiceProfile: hub.voiceId.getProfile(),
      voiceEnrollPhrases: VOICE_ENROLL_PHRASES,
      sttStatus: hub.stt.status,
      memoryCount: hub.memory.list().length,
      knowledgeStats: hub.knowledge.stats(),
      skillCount: hub.skills.list().filter((s) => s.enabled).length,
      linkCount: hub.links.list().length,
      newsCount: hub.news.stats().total,
      linkCategories: LINK_CATEGORIES,
      blueprintCount: hub.builder.list().length,
      googleStatus: hub.google.getStatus(),
      githubStatus: hub.github.getStatus(),
      evolutionStatus: hub.evolution.status(),
      petVisible: Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible()),
      remoteStatus: {
        gatewayRunning: remoteGateway?.running ?? false,
        gatewayPort: remoteGateway?.port || hub.cfg.remote.gatewayPort,
        hasPairingKey: Boolean(hub.phoneLink.getKey()),
        telegram: telegramChannel?.status ?? { enabled: false, running: false, configured: false, allowedChats: 0 },
      },
    }),
    newSession: (projectId: string, agentId?: string) => hub.newSession(projectId, agentId),
    resumeSession: (id: string) => hub.resumeSession(id),
    assistantText,
    setActivity: (enabled: unknown) => {
      if (typeof enabled !== "boolean") throw new Error("잘못된 활동 설정입니다.");
      timers.setActivityEnabled(enabled);
      activity.setEnabled(enabled);
      return activity.current;
    },
    startTimer: (seconds: unknown, label: unknown) => timers.start(seconds, label),
    cancelTimer: (id: unknown) => timers.cancel(id),
    macAction: (action: unknown, target: unknown, projectId?: string) => hub.macAction(action, target, projectId),
    prompt: (id: string, text: string, opts?: { mode?: OrchestrationMode; source?: "desktop" | "voice" }) =>
      hub.prompt(id, String(text), opts),
    cancel: (id: string) => hub.cancel(id),
    closeSession: (id: string) => hub.closeSession(id),
    transcript: (id: string) => hub.store.readTranscript(id),
    compactSession: (id: string) => hub.compactSession(String(id)),
    approve: (id: string, ok: boolean | "session") =>
      hub.approvals.settle(id, ok === "session" ? "approved_session" : ok === true ? "approved" : "rejected"),
    clearGrants: (sessionId: string) => hub.clearGrants(String(sessionId)),
    startCouncil: (projectId: string, goal: string, parentId?: string) => {
      const { council, done } = hub.startCouncil(String(projectId), String(goal), typeof parentId === "string" && parentId ? parentId : undefined);
      void done.then((c) => {
        if (!Notification.isSupported()) return;
        const body = c.phase === "done" ? `결론 · ${c.conclusion?.split("\n")[0] ?? c.plan?.summary ?? c.goal}` : c.phase === "cancelled" ? "취소됨" : `중단 · ${c.error ?? ""}`;
        const n = new Notification({ title: "회의 종료", body: body.slice(0, 200) });
        n.on("click", showWindow);
        n.show();
      });
      return council;
    },
    cancelCouncil: (id: string) => hub.cancelCouncil(String(id)),
    councils: () => hub.listCouncils(),
    parseCommand: (text: unknown) => {
      const t = String(text ?? "");
      const cmd = parseLabCommand(t, hub.cfg.agents.map((a) => a.id));
      return { cmd, workRoom: cmd?.room ?? inferRoom(cmd?.task ?? t) };
    },
    modelAsset: (name: unknown) => {
      if (name !== "drone" && name !== "spire") return null;
      const file = path.join(__dirname, "..", "renderer", "assets", "models", `${name}.glb`);
      return fs.existsSync(file) ? fs.readFileSync(file) : null;
    },
    ensureLab: () => {
      const existing = hub.cfg.projects.find((p) => p.id === "lab");
      if (existing) return existing;
      const root = path.join(app.getPath("home"), "ACP-Lab");
      fs.mkdirSync(root, { recursive: true });
      if (!fs.existsSync(path.join(root, ".git"))) execFileSync("git", ["init", "-q"], { cwd: root });
      const agentIds = hub.cfg.agents.map((a) => a.id);
      const project: ProjectDef = {
        id: "lab",
        name: "연구소",
        root: fs.realpathSync(root),
        defaultAgent: agentIds.includes("claude") ? "claude" : agentIds[0],
        profile: "개인 작업 공간. 파일 작업은 이 폴더 안에서 하고, 앱·브라우저·설정 같은 데스크톱 조작은 acp_hub_mac 도구를 쓴다.",
        zone: "personal",
      };
      hub.upsertProject(project);
      return project;
    },
    restore: (cpId: string) => hub.restore(cpId),
    addDecision: (projectId: string, text: string) => hub.addDecision(projectId, text),
    removeDecision: (id: string) => hub.store.removeDecision(id),
    saveConfig: async (cfg: HubConfig) => {
      hub.updateConfig(cfg);
      hub.evolution.startScheduler();
      await syncRemoteServices();
      rebuildTrayMenu();
    },
    upsertProject: (p: ProjectDef) => hub.upsertProject(p),
    pickFolder: async () => {
      const r = await dialog.showOpenDialog(win!, { properties: ["openDirectory"] });
      return r.canceled ? undefined : r.filePaths[0];
    },
    audit: () => hub.store.readAudit(300).reverse(),
    briefing: async (regenerate: boolean) => {
      const existing = hub.store.readBriefing(localDay());
      if (existing && !regenerate) return existing;
      const md = await buildBriefing(hub, timers.list());
      hub.store.saveBriefing(localDay(), md);
      return md;
    },
    briefingData: async (includeNewsSync = false) => {
      if (includeNewsSync) await hub.news.syncNow().catch(() => undefined);
      const data = await buildBriefingData(hub, timers.list());
      hub.store.saveBriefing(localDay(), data.markdown);
      return data;
    },
    // ───────── AI · 개발 최신 뉴스 브레인 (자동 수집 · 정리 · 뇌 흡수) ─────────
    newsList: (filter?: { category?: string; query?: string; limit?: number }) => hub.news.list(filter ?? {}),
    newsStats: () => hub.news.stats(),
    newsSources: () => hub.news.getSources(),
    newsSync: () => hub.news.syncNow(),
    newsAddSource: (name: string, url: string) => hub.news.addCustomSource(String(name ?? ""), String(url ?? "")),
    newsToggleSource: (id: string, enabled: boolean) => hub.news.toggleSource(String(id), Boolean(enabled)),
    newsRemoveSource: (id: string) => hub.news.removeSource(String(id)),
    newsUpdateCategory: (id: string, category: string) => hub.news.updateCategory(String(id), category as any),

    // ───────── 백그라운드 자가 발전 & SQLite FTS5 통합 뇌 DB ─────────
    evolutionStatus: () => hub.evolution.status(),
    evolutionRunNow: () => hub.evolution.runCycle("manual"),
    evolutionReindex: () => {
      const count = hub.evolution.syncAllSourcesToDb();
      return { indexed: count, status: hub.evolution.status() };
    },
    evolutionSearch: (query = "", kind = "전체", projectId?: string) => {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      return hub.evolution.search(String(query ?? ""), {
        kind: String(kind || "전체"),
        zone: proj?.zone ?? "personal",
        projectId,
        limit: 40,
      });
    },
    evolutionPlaybooks: () => hub.evolution.listPlaybooks({ limit: 80 }),
    evolutionAddPlaybook: (input: { category?: any; title: string; rule: string; evidence?: string }) =>
      hub.evolution.addPlaybook({ ...input, source: "user" }),
    evolutionTogglePlaybook: (id: string, active: boolean) => hub.evolution.togglePlaybook(String(id), Boolean(active)),
    evolutionRemovePlaybook: (id: string) => hub.evolution.removePlaybook(String(id)),
    evolutionAddInsight: (input: { title: string; content: string; category?: string; tags?: string[] }) =>
      hub.evolution.recordInsight({ ...input, source: "user", zone: "personal" }),
    evolutionCycles: (limit = 20) => hub.evolution.listCycles(Number(limit) || 20),
    evolutionSetConfig: (patch: Partial<HubConfig["evolution"]>) => {
      const next = structuredClone(hub.cfg);
      next.evolution = {
        ...next.evolution,
        ...patch,
        intervalMinutes: Math.max(10, Math.min(1440, Number(patch.intervalMinutes ?? next.evolution.intervalMinutes) || 60)),
      };
      hub.updateConfig(next);
      hub.evolution.startScheduler();
      send({ type: "evolution", status: hub.evolution.status() });
      return hub.evolution.status();
    },
    evolutionOpenDbDir: () => shell.showItemInFolder(hub.evolution.dbPath),
    openDataDir: () => shell.openPath(hub.dataDir),

    // ───────── OpenUltron Phase 1: 보안 · 장기 기억 · 하이브리드 브레인 ─────────
    securityTest: (text: unknown) => {
      const raw = String(text ?? "");
      return {
        scrub: scrubSensitiveData(raw),
        injection: detectPromptInjection(raw),
        complexity: analyzeComplexity(raw),
      };
    },
    memoriesList: (query?: string, projectId?: string) => {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      if (query && query.trim()) {
        return hub.memory.search(query, { projectId, zone: proj?.zone ?? "personal", limit: 30 });
      }
      return hub.memory.list();
    },
    memoryAdd: (input: { scope?: string; category?: MemoryCategory; content: string; tags?: string[]; importance?: number }) =>
      hub.memory.add(input),
    memoryRemove: (id: string) => hub.memory.remove(String(id)),
    memoryHistory: (limit = 100) => hub.memory.readHistory(limit),
    knowledgeStats: () => hub.knowledge.stats(),
    knowledgeSearch: (query?: string, projectId?: string) => {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      const zone = proj?.zone ?? "personal";
      if (query && query.trim()) {
        return hub.knowledge.retrieveRelevant(query, { projectId, zone, limit: 25 });
      }
      return hub.knowledge.list({ projectId, zone }).slice(0, 40);
    },
    knowledgeSyncObsidian: () => hub.knowledge.syncAllToObsidian(),
    knowledgeOpenDir: () => shell.openPath(hub.knowledge.rootDir),

    brainHealth: () => hub.brain.health(),
    brainSetOllamaModels: (ollamaModel: string, ollamaVisionModel?: string) => {
      const next = structuredClone(hub.cfg);
      if (ollamaModel?.trim()) next.brain.ollamaModel = ollamaModel.trim();
      if (ollamaVisionModel?.trim()) next.brain.ollamaVisionModel = ollamaVisionModel.trim();
      hub.updateConfig(next);
      return next.brain;
    },
    brainChat: (prompt: string, forceLocal = false) =>
      hub.brain.chat([
        { role: "system", content: hub.cfg.userProfile },
        { role: "user", content: String(prompt) },
      ], { forceLocal: Boolean(forceLocal) }),
    brainAnalyzeImage: (imageBase64: string, prompt: string, allowCloudApproval = false) =>
      hub.brain.analyzeImage(String(imageBase64), String(prompt || "이 이미지에 무엇이 보이는지 간결하게 설명해 줘."), { allowCloudApproval: Boolean(allowCloudApproval) }),
    setPrivacyMode: (enabled: boolean) => {
      const next = structuredClone(hub.cfg);
      next.brain.privacyMode = Boolean(enabled);
      hub.updateConfig(next);
      rebuildTrayMenu();
      return next.brain.privacyMode;
    },

    // ───────── OpenUltron Phase 2: 음성 · Wake Word · Voice ID · 로컬 Whisper STT · TTS ─────────
    voiceParseWake: (transcript: string) => extractWakeCommand(String(transcript ?? ""), hub.cfg.voice.wakeWords),
    voiceEnroll: (samples: number[][], sampleRate = 16000) => hub.voiceId.enroll(samples, sampleRate),
    voiceVerify: (samples: number[], sampleRate = 16000) =>
      hub.voiceId.verify(samples, hub.cfg.voice.voiceIdThreshold, sampleRate),
    voiceClearProfile: () => hub.voiceId.clear(),
    voicePreloadStt: async () => {
      await hub.stt.ensureLoaded(hub.cfg.voice.whisperModel || "Xenova/whisper-base");
      return hub.stt.status;
    },
    voiceTranscribePcm: async (samples: number[]) => {
      if (!Array.isArray(samples) || samples.length < 800) {
        return { text: "", command: "", triggered: false, rejectedByVoiceId: false };
      }
      const pcm = Float32Array.from(samples);
      // Voice ID가 켜져 있고 등록된 화자 지문이 있으면 본인 목소리인지 먼저 검증
      if (hub.cfg.voice.voiceIdEnabled && hub.voiceId.getProfile()) {
        const v = hub.voiceId.verify(pcm, hub.cfg.voice.voiceIdThreshold, 16000);
        if (!v.matched) {
          return {
            text: "",
            command: "",
            triggered: false,
            rejectedByVoiceId: true,
            voiceScore: v.score,
            voiceThreshold: v.threshold,
          };
        }
      }
      send({ type: "voice", state: "transcribing", text: "로컬 Whisper로 음성을 인식하는 중…" });
      try {
        const res = await hub.stt.transcribePcm(pcm, hub.cfg.voice);
        const wake = extractWakeCommand(res.text, hub.cfg.voice.wakeWords);
        return {
          text: res.text,
          command: wake.triggered ? wake.command : res.text,
          triggered: wake.triggered,
          wakeWord: wake.wakeWord,
          engine: res.engine,
          durationMs: res.durationMs,
          rejectedByVoiceId: false,
        };
      } finally {
        send({ type: "voice", state: "idle" });
      }
    },
    voiceSetConfig: (patch: Partial<HubConfig["voice"]>) => {
      const next = structuredClone(hub.cfg);
      next.voice = { ...next.voice, ...patch };
      hub.updateConfig(next);
      return next.voice;
    },
    voiceSpeak: async (text: string) => {
      send({ type: "voice", state: "speaking", text: String(text).slice(0, 120) });
      try {
        return await hub.speaker.speak(String(text), hub.cfg.voice);
      } finally {
        send({ type: "voice", state: "idle" });
      }
    },
    voiceStop: () => {
      const stopped = hub.speaker.stop();
      send({ type: "voice", state: "idle" });
      return stopped;
    },

    // ───────── OpenUltron Phase 3: SKILL.md 스킬 & 자가 학습 루프 ─────────
    skillsList: (projectId?: string) => {
      const proj = hub.cfg.projects.find((p) => p.id === projectId);
      return hub.skills.list(proj?.root);
    },
    skillInstall: (id: string, markdown: string, allowScripts = false) =>
      hub.skills.install(String(id), String(markdown), { allowScripts: Boolean(allowScripts) }),
    skillToggle: (id: string, enabled: boolean) => {
      hub.skills.setEnabled(String(id), Boolean(enabled));
      return hub.skills.list();
    },
    skillAllowScripts: (id: string, allow: boolean) => {
      hub.skills.setScriptsAllowed(String(id), Boolean(allow));
      return hub.skills.list();
    },
    skillRemove: (id: string) => hub.skills.remove(String(id)),
    learningDiscovery: () => ({
      ...hub.learning.discoverPatterns(),
      recentTraces: hub.learning.listTraces(40).reverse(),
    }),

    // ───────── OpenUltron Phase 4: Pilot Mode & 화면 인식 ─────────
    pilotInspectUi: () => hub.pilot.inspectUi(50),
    pilotDescribeScreen: (question?: string) => hub.pilot.describeScreen(question),
    pilotRun: (goal: string, maxSteps = 6) => hub.pilot.run(String(goal), { maxSteps: Number(maxSteps) || 6 }),
    pilotAbort: (reason?: string) => hub.pilot.abort(reason || "사용자 중단"),
    pilotState: () => hub.pilot.state,
    openSystemPrivacy: (kind: "screen" | "accessibility" | "mic" = "screen") => {
      if (process.platform !== "darwin") return false;
      const urls = {
        screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        mic: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
      };
      void shell.openExternal(urls[kind] ?? urls.screen);
      return true;
    },

    // ───────── 스레드 · 인스타 · 웹 링크 자동 분석 및 자료함 ─────────
    linksList: (filter?: { category?: string; query?: string; starredOnly?: boolean }) => ({
      items: hub.links.list(filter ?? {}),
      counts: hub.links.categoryCounts(),
    }),
    linksCurateText: async (rawText: string, memo?: string, category?: string) => {
      const parsed = extractUrlsAndMemo(String(rawText ?? ""));
      if (!parsed.urls.length) throw new Error("분석할 http(s) 링크를 찾을 수 없습니다.");
      const mergedMemo = [memo?.trim(), parsed.memo].filter(Boolean).join(" · ");
      const forcedCat = category && category !== "자동 분류" ? (category as LinkCategory) : undefined;
      const items = await hub.links.curateUrls(parsed.urls, { memo: mergedMemo, category: forcedCat });
      for (const link of items) {
        hub.knowledge.recordLinkWork(link);
        send({ type: "linkSaved", link });
      }
      return { items, counts: hub.links.categoryCounts() };
    },
    linksUpdate: (id: string, patch: Record<string, unknown>) => hub.links.update(String(id), patch),
    linksRemove: (id: string) => hub.links.remove(String(id)),
    linksReport: (category?: string) => hub.links.synthesizeReport(category),
    linksOpenUrl: (url: string) => {
      if (/^https?:\/\//.test(String(url))) return shell.openExternal(String(url));
    },
    linksOpenNotesDir: () => shell.openPath(path.join(hub.dataDir, "link-notes")),

    // ───────── 멀티 에이전트 프로젝트 분석 · 분해 · 분담 개발 ─────────
    builderList: () => hub.builder.list(),
    builderDecompose: (input: { idea: string; projectName?: string; projectId?: string; sourceLinkNums?: number[] }) =>
      hub.builder.decompose(input),
    builderUpdateTasks: (blueprintId: string, tasks: any[]) => hub.builder.updateTasks(String(blueprintId), tasks),
    builderExecute: (blueprintId: string, useCouncil = false) => hub.builder.execute(String(blueprintId), { useCouncil: Boolean(useCouncil) }),
    builderCancel: (blueprintId: string) => hub.builder.cancel(String(blueprintId)),

    // ───────── GitHub 통합 연동 · 프로필/레포 꾸미기 ─────────
    githubStatus: () => hub.github.getStatus(),
    githubConnectToken: (token: string) => hub.github.connectWithToken(String(token ?? "")),
    githubConnectGhCli: () => hub.github.connectFromGhCli(),
    githubDisconnect: () => {
      hub.github.disconnect();
      return hub.github.getStatus();
    },
    githubOverview: (fresh = false) => hub.github.fetchOverview(!fresh),
    githubReadFile: (owner: string, repo: string, filePath = "README.md") =>
      hub.github.readFile(String(owner), String(repo), String(filePath)),
    githubUpsertFile: async (input: { owner: string; repo: string; filePath: string; content: string; message?: string }) => {
      const r = await hub.github.upsertFile(input);
      send({ type: "githubUpdated" });
      return r;
    },
    githubUpdateRepo: async (input: { owner: string; repo: string; description?: string; homepage?: string; topics?: string[] }) => {
      const r = await hub.github.updateRepoMeta(input);
      send({ type: "githubUpdated" });
      return r;
    },
    githubCreateRepo: async (input: { name: string; description?: string; isPrivate?: boolean }) => {
      const r = await hub.github.createRepo({ ...input, autoInit: true });
      send({ type: "githubUpdated" });
      return r;
    },
    githubProfileTemplate: async () => {
      const ov = await hub.github.fetchOverview(false);
      return hub.github.buildProfileTemplate(ov);
    },

    // ───────── 구글 5종 통합 연동 (Gmail · Calendar · Drive · Docs · Sheets) ─────────
    googleStatus: () => hub.google.getStatus(),
    googleSaveCreds: (input: { clientId: string; clientSecret: string; tools?: string; enabled?: boolean }) => {
      const next = structuredClone(hub.cfg);
      next.integrations.google = {
        enabled: input.enabled ?? true,
        clientId: String(input.clientId ?? "").trim(),
        clientSecret: String(input.clientSecret ?? "").trim(),
        tools: String(input.tools || "gmail drive calendar docs sheets").trim(),
      };
      hub.updateConfig(next);
      return hub.google.getStatus();
    },
    googleImportCredsJson: async (rawJson?: string) => {
      let content = rawJson;
      if (!content) {
        const r = await dialog.showOpenDialog(win!, {
          title: "Google OAuth client_secret.json 선택",
          properties: ["openFile"],
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (r.canceled || !r.filePaths[0]) return null;
        content = fs.readFileSync(r.filePaths[0], "utf8");
      }
      const { clientId, clientSecret } = parseGoogleCredentialsJson(content);
      const next = structuredClone(hub.cfg);
      next.integrations.google = {
        ...next.integrations.google,
        enabled: true,
        clientId,
        clientSecret,
      };
      hub.updateConfig(next);
      return hub.google.getStatus();
    },
    googleAutoFindCreds: () => {
      const dirs = [app.getPath("downloads"), app.getPath("desktop"), app.getPath("documents")];
      for (const dir of dirs) {
        if (!fs.existsSync(dir)) continue;
        const candidates = fs.readdirSync(dir)
          .filter((f) => /^client_secret.*\.json$/i.test(f) || /^credentials\.json$/i.test(f))
          .map((f) => ({ full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const c of candidates) {
          try {
            const { clientId, clientSecret } = parseGoogleCredentialsJson(fs.readFileSync(c.full, "utf8"));
            const next = structuredClone(hub.cfg);
            next.integrations.google = { ...next.integrations.google, enabled: true, clientId, clientSecret };
            hub.updateConfig(next);
            return { found: true, file: path.basename(c.full), status: hub.google.getStatus() };
          } catch { /* try next */ }
        }
      }
      return { found: false, status: hub.google.getStatus() };
    },
    googleConnect: async () => {
      const tok = await hub.google.startOAuthFlow((url) => shell.openExternal(url));
      const next = structuredClone(hub.cfg);
      next.integrations.google.enabled = true;
      hub.updateConfig(next);
      return { status: hub.google.getStatus(), email: tok.email };
    },
    googleDisconnect: () => {
      hub.google.disconnect();
      return hub.google.getStatus();
    },
    googleOverview: () => hub.google.fetchOverview(false),
    googleGmailList: (query = "in:inbox") => hub.google.listGmail(String(query), 10),
    googleGmailDraft: (to: string, subject: string, body: string) => hub.google.createGmailDraft(String(to), String(subject), String(body)),
    googleCalendarList: (days = 7) => hub.google.listCalendarEvents(Number(days) || 7, 15),
    googleCalendarCreate: (input: { title: string; startIso: string; endIso?: string; description?: string }) =>
      hub.google.createCalendarEvent(input),
    googleDriveList: (query = "", kind: "all" | "doc" | "sheet" | "slide" = "all") =>
      hub.google.listDriveFiles(String(query), kind, 15),

    // ───────── 구독제 에이전트별 남은 사용량 ─────────
    quotasList: () => hub.agentQuotas(true),
    quotasUpdatePlan: (
      agentId: string,
      patch: { planName?: string; window?: QuotaWindow; limitUnits?: number; calibratedRemainingPct?: number; resetAt?: string },
    ) => {
      hub.quotas.updatePlan(String(agentId), patch);
      const all = hub.agentQuotas(true);
      send({ type: "quotas", quotas: all });
      return all;
    },
    quotasReset: (agentId: string) => {
      hub.quotas.resetCalibration(String(agentId));
      const all = hub.agentQuotas(true);
      send({ type: "quotas", quotas: all });
      return all;
    },

    // ───────── 플로팅 데스크톱 펫 모드 ─────────
    petToggle: (on?: boolean) => {
      const cur = Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible());
      setPetMode(typeof on === "boolean" ? on : !cur);
      return Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible());
    },
    petExpandMain: (openTab?: string) => {
      setPetMode(false, typeof openTab === "string" ? openTab : undefined);
      return true;
    },
    petForwardPrompt: (text: string) => {
      setPetMode(false);
      send({ type: "forwardPrompt", text: String(text) });
      return true;
    },

    // ───────── OpenUltron Phase 4: 원격 폰 페어링 & 텔레그램 ─────────
    remoteGetPairingKey: () => hub.phoneLink.getOrCreateKey(),
    remoteRotatePairingKey: () => hub.phoneLink.rotateKey(),
    remoteToggleGateway: async (enabled: boolean) => {
      const next = structuredClone(hub.cfg);
      next.remote.gatewayEnabled = Boolean(enabled);
      hub.updateConfig(next);
      await syncRemoteServices();
      return { running: remoteGateway?.running ?? false, port: remoteGateway?.port || next.remote.gatewayPort };
    },
    remoteTestGateway: async () => {
      if (!remoteGateway?.running) throw new Error("먼저 게이트웨이를 켜세요.");
      const key = hub.phoneLink.getOrCreateKey();
      const res = await fetch(`http://127.0.0.1:${remoteGateway.port}/v1/ultron/status`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    remoteSaveTelegram: async (cfg: { enabled: boolean; botToken: string; allowedChatIds: string[] }) => {
      const next = structuredClone(hub.cfg);
      next.remote.telegram = {
        enabled: Boolean(cfg.enabled),
        botToken: String(cfg.botToken ?? "").trim(),
        allowedChatIds: Array.isArray(cfg.allowedChatIds) ? cfg.allowedChatIds.map((x) => String(x).trim()).filter(Boolean) : [],
      };
      hub.updateConfig(next);
      await syncRemoteServices();
      return telegramChannel?.status;
    },
  };
}

app.whenReady().then(() => {
  const folders = new Map([
    ["downloads", "downloads"], ["desktop", "desktop"], ["documents", "documents"],
  ] as const);
  const desktop = process.platform === "darwin" || process.platform === "win32"
    ? systemDesktopControl(
        (id) => {
          for (const [key, location] of folders) if (key === id) return app.getPath(location);
        },
        {
          captureScreenFallback: async () => {
            const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1280, height: 800 } });
            const thumb = sources[0]?.thumbnail;
            if (!thumb || thumb.isEmpty()) return undefined;
            return thumb.toJPEG(82).toString("base64");
          },
        },
      )
    : undefined;
  hub = new Hub(path.join(app.getPath("userData"), "hub"), desktop);
  hub.obsidianDetector = detectObsidianVault;
  activity = new DesktopActivity(snapshot => send({ type: "activity", activity: snapshot }));
  timers = new AssistantTimers(hub.dataDir, (next) => {
    send({ type: "timers", timers: next });
    updateTray();
  }, (timer) => {
    send({ type: "timerDue", timer });
    if (Notification.isSupported()) {
      const notice = new Notification({ title: "ACP Hub · 시간 됐어요", body: timer.label });
      notice.on("click", showWindow);
      notice.show();
    }
    if (hub.cfg.voice.ttsEnabled) {
      void hub.speaker.speak(`시간이 되었습니다. ${timer.label}`, hub.cfg.voice).catch(() => undefined);
    }
  });

  remoteGateway = new RemoteGateway(hub.phoneLink, hub.memory, {
    getStatus: () => ({
      platform: process.platform,
      activeSessions: hub.store.listSessions().filter((s) => hub.isActive(s.id)).length,
      pendingApprovals: hub.approvals.list().length,
      pilotStatus: hub.pilot.state.status,
      privacyMode: hub.cfg.brain.privacyMode,
      usage: hub.todayUsage(),
    }),
    runCommand: (text) => handleRemoteCommand(text),
  });

  telegramChannel = new TelegramChannel(
    () => hub.cfg.remote.telegram,
    hub.memory,
    (text) => handleRemoteCommand(text),
    (level, text) => send({ type: "notice", level, text }),
  );
  void syncRemoteServices();
  // gh CLI가 이미 로그인되어 있으면 GitHub 자동 연결 후 UI·3D 스카이라인에 즉시 알림
  if (!hub.github.getStatus().connected) {
    void hub.github.connectFromGhCli()
      .then(() => send({ type: "githubUpdated" }))
      .catch(() => undefined);
  }
  // 60초마다 외부 CLI(Claude/Codex) 활동 포함 구독 잔여량 실시간 동기화
  quotaPollTimer = setInterval(() => {
    try {
      send({ type: "quotas", quotas: hub.agentQuotas(true) });
    } catch { /* ignore */ }
  }, 60_000);
  // 백그라운드 자가 발전 엔진 시작 (앱이 켜져 있는 동안 뉴스 수집·SQLite 뇌 DB·스킬·플레이북 자동 진화)
  hub.evolution.syncAllSourcesToDb();
  hub.evolution.startScheduler();

  const h = handlers();

  ipcMain.handle("hub", async (event, method: string, ...args: unknown[]) => {
    const allowed = event.sender === win?.webContents || event.sender === petWin?.webContents;
    if (!allowed) throw new Error("unauthorized sender");
    if (!Object.hasOwn(h, method)) throw new Error(`unknown method: ${method}`);
    return h[method](...args);
  });

  hub.on("event", (e: HubEvent) => {
    send(e);
    if (e.type === "pilot") updateTray();
    if (e.type === "approval") {
      updateTray();
      if (!win?.isFocused() && Notification.isSupported()) {
        const n = new Notification({ title: "승인 필요", body: e.request.summary.slice(0, 200) });
        n.on("click", showWindow);
        n.show();
      }
    }
    if (e.type === "approvalResolved") updateTray();
    if (e.type === "notice" && e.level !== "info" && Notification.isSupported()) {
      new Notification({ title: "ACP Hub", body: e.text.slice(0, 200) }).show();
    }
  });

  createWindow();
  win?.on("focus", () => { void activity.sample(); });
  activity.start(timers.activityEnabled);
  powerMonitor.on("resume", timers.tick);
  win?.webContents.once("did-finish-load", timers.tick);

  tray = new Tray(nativeImage.createEmpty());
  rebuildTrayMenu();
  tray.on("click", () => setPetMode(false));
  updateTray();

  globalShortcut.register("CommandOrControl+Shift+Space", () => {
    if (win?.isVisible() && win.isFocused()) win.hide();
    else setPetMode(false);
  });
  globalShortcut.register("CommandOrControl+Shift+P", () => {
    const petOn = Boolean(petWin && !petWin.isDestroyed() && petWin.isVisible());
    setPetMode(!petOn);
  });

  briefingTimer = startBriefingScheduler(hub, (md) => {
    send({ type: "notice", level: "info", text: "오늘 브리핑이 준비됨" });
    void telegramChannel?.broadcastBriefing(md);
    if (Notification.isSupported()) {
      const n = new Notification({ title: "아침 브리핑", body: md.split("\n").slice(2, 6).join(" ").slice(0, 200) });
      n.on("click", showWindow);
      n.show();
    }
  });
});

app.on("second-instance", () => setPetMode(false));
app.on("activate", () => setPetMode(false));
app.on("before-quit", () => {
  quitting = true;
  globalShortcut.unregisterAll();
  clearInterval(briefingTimer);
  clearInterval(quotaPollTimer);
  remoteGateway?.stop();
  telegramChannel?.stop();
  activity?.stop();
  timers?.stop();
  if (timers) powerMonitor.off("resume", timers.tick);
  hub?.shutdown();
});
app.on("window-all-closed", () => {
  /* 트레이에 남아 있음 */
});
