import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, screen, shell, Tray } from "electron";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { macActions, systemDesktopControl } from "../core/mac.js";
import { Hub } from "../core/hub.js";
import { buildBriefing, buildBriefingData, startBriefingScheduler } from "../core/briefing.js";
import { GestureAssets } from "../core/gestureAssets.js";
import { AssistantTimers, humanDuration, parseAssistantText, type ActivitySnapshot, type AssistantTimer } from "../core/assistant.js";
import { DesktopActivity } from "./activity.js";
import { SentinelFlight } from "./sentinelFlight.js";
import { inferRoom, parseLabCommand } from "../core/command.js";
import { agentRole } from "../core/agentRoles.js";
import { localDay } from "../core/store.js";
import { parseKoreanScheduleInput } from "../core/apple.js";
import { analyzeComplexity } from "../core/brain.js";
import { parseGoogleCredentialsJson } from "../core/google.js";
import { extractUrlsAndMemo, LINK_CATEGORIES, shouldAutoCurateLinks, type LinkCategory } from "../core/links.js";
import { RECOMMENDED_PRESET_IDS } from "../core/mcpCatalog.js";
import type { EngineId, EngineState } from "../core/localEngines.js";
import { checkModelImage, MODEL3D_IMAGE_EXTS, MODEL3D_MOVES, RIG_INSTALL_COMMAND, type Model3dOptions, type Model3dState } from "../core/studio3d.js";
import type { MemoryCategory } from "../core/memory.js";
import type { OrchestrationMode } from "../core/orchestrator.js";
import { formatRoutineSchedule, parseRoutineText, type HeartbeatRoutine, type ProactiveConfig } from "../core/proactive.js";
import { PLAN_PRESETS, type QuotaWindow } from "../core/quotas.js";
import { RemoteGateway, TelegramChannel } from "../core/remote.js";
import { detectPromptInjection, scrubSensitiveData } from "../core/security.js";
import { extractWakeCommand, VOICE_ENROLL_PHRASES } from "../core/voice.js";
import type { HubConfig, HubEvent, ProjectDef, SharedMcpServer } from "../core/types.js";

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
const sentinelFlight = new SentinelFlight(() => win, () => {
  const pilot = hub.pilot.state;
  return pilot.status === "running" ? pilot.ui?.elements ?? [] : [];
});
let tray: Tray | null = null;
let hub: Hub;
let quitting = false;
let enginesStopped = false;
/** 가장 최근에 끌어다 놓은 이미지 ("이거 3D로 만들어줘") */
let recentImages: string[] = [];
let timers: AssistantTimers;
let activity: DesktopActivity;
let gestureAssets: GestureAssets;
let briefingTimer: NodeJS.Timeout | undefined;
let quotaPollTimer: NodeJS.Timeout | undefined;
let clipboardPollTimer: NodeJS.Timeout | undefined;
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

const MODEL3D_STATE_LABEL: Record<Model3dState, string> = {
  queued: "대기",
  starting: "준비 중",
  running: "만드는 중",
  done: "완성",
  error: "실패",
  cancelled: "취소됨",
};

const ENGINE_STATE_LABEL: Record<EngineState, string> = {
  missing: "설치 안 됨",
  stopped: "꺼짐",
  starting: "켜는 중",
  running: "켜짐",
  external: "켜짐 (터미널)",
  stopping: "끄는 중",
  error: "오류",
};

function rememberImages(paths: unknown) {
  const images = (Array.isArray(paths) ? paths.map(String) : []).filter((p) => MODEL3D_IMAGE_EXTS.includes(path.extname(p).toLowerCase()));
  if (images.length) recentImages = images.slice(0, 8);
}

/** 이미지마다 3D 작업을 하나씩 넣는다 */
function createModels3d(paths: string[], options: Model3dOptions = {}) {
  if (!hub.studio3dInstalled) throw new Error("3D 스튜디오가 설치되어 있지 않습니다 (~/image-to-3dlab).");
  if (!paths.length) throw new Error("이미지를 먼저 창에 끌어다 놓아 주세요.");
  paths.forEach((p) => checkModelImage(p)); // 하나라도 문제면 시작하지 않는다
  return paths.map((p) => hub.studio3d.create(p, "", options));
}

/** 트레이에서 엔진을 켜고 끈다 */
async function toggleEngine(id: EngineId) {
  try {
    const status = hub.engines.list().find((x) => x.id === id);
    if (status && ["running", "starting", "external"].includes(status.state)) await hub.switchEngine("stop", id);
    else await hub.switchEngine("start", id);
  } catch (e) {
    const body = (e as Error).message;
    send({ type: "notice", level: "warn", text: body });
    if (Notification.isSupported()) new Notification({ title: "로컬 AI 엔진", body }).show();
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "ACP Hub 열기 (⌘⇧Space)", click: () => setPetMode(false) },
      { label: "플로팅 펫 모드 축소 (⌘⇧P)", click: () => setPetMode(true) },
      { type: "separator" },
      ...(hub?.engines.list() ?? []).map((x) => ({
        label: `${x.name}: ${ENGINE_STATE_LABEL[x.state]}`,
        enabled: x.state !== "missing" && x.state !== "stopping",
        click: () => void toggleEngine(x.id),
      })),
      { type: "separator" },
      {
        label: `센티넬 보안 모드 (로컬 전용): ${hub?.cfg.brain.privacyMode ? "켜짐" : "꺼짐"}`,
        click: () => {
          const next = structuredClone(hub.cfg);
          next.brain.privacyMode = !next.brain.privacyMode;
          hub.updateConfig(next);
          if (next.brain.privacyMode) showWindow();
        },
      },
      {
        label: `스마트 클립보드 감시: ${hub?.cfg.proactive?.clipboardWatch ? "켜짐" : "꺼짐"}`,
        click: () => {
          const next = structuredClone(hub.cfg);
          next.proactive.clipboardWatch = !next.proactive.clipboardWatch;
          hub.updateConfig(next);
          send({ type: "notice", level: "info", text: `스마트 클립보드 감시 ${next.proactive.clipboardWatch ? "켜짐" : "꺼짐"}` });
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
  | { type: "tour" }
  | { type: "forwardPrompt"; text: string }
  | { type: "proactiveResult"; reply: string; openTab?: string };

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
    case "apple-calendar-list": {
      const evs = await hub.apple.listUpcomingEvents(intent.days);
      if (!evs.length) return `향후 ${intent.days}일간 등록된 Apple 캘린더 일정이 없습니다.`;
      return evs
        .map((e) => `· [${e.calendar}] ${e.title} · ${new Date(e.start).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}${e.location ? ` (${e.location})` : ""}`)
        .join("\n");
    }
    case "apple-calendar-add": {
      const ev = await hub.apple.createCalendarEvent({
        title: intent.title,
        start: new Date(intent.startIso),
        end: new Date(intent.endIso),
      });
      const when = new Date(ev.start).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
      return `Apple 캘린더 등록 완료 · [${ev.calendar}] ${ev.title} (${when})`;
    }
    case "apple-reminders-list": {
      const items = await hub.apple.listReminders(15);
      if (!items.length) return "미완료 Apple 미리알림이 없습니다.";
      return items.map((r) => `· [${r.list}] ${r.name}${r.due ? ` (마감 ${r.due.slice(0, 10)})` : ""}`).join("\n");
    }
    case "apple-reminders-add": {
      const item = await hub.apple.addReminder({ name: intent.name });
      return `Apple 미리알림 추가 완료 · [${item.list}] ${item.name}`;
    }
    case "apple-notes-search": {
      const notes = await hub.apple.searchNotes(intent.query, 8);
      if (!notes.length) return intent.query ? `Apple 메모에서 ‘${intent.query}’를 찾지 못했습니다.` : "최근 Apple 메모가 없습니다.";
      return notes.map((n) => `· [${n.folder}] ${n.name} (${n.modified.slice(0, 10)})\n  ${n.snippet.slice(0, 120)}`).join("\n");
    }
    case "apple-notes-add": {
      const note = await hub.apple.createNote({ title: intent.title, body: intent.body });
      return `Apple 메모 저장 완료 · [${note.folder}] ${note.name}`;
    }
    case "doc-search": {
      const list = hub.docs.list({ query: intent.query, limit: 8 });
      if (!list.length) return intent.query ? `문서 인박스에서 ‘${intent.query}’ 관련 문서를 찾지 못했습니다.` : "문서 인박스가 비어 있습니다. PDF·PPTX·Word 파일을 창이나 펫에 끌어다 놓아 보세요.";
      return list.map((d) => `· #${d.num} [${d.kind.toUpperCase()}] ${d.title} — ${d.summary.slice(0, 120)}`).join("\n");
    }
    case "routines-list": {
      const list = hub.proactive.listRoutines();
      if (!list.length) return "등록된 능동 루틴이 없습니다.";
      return list.map((r) => `· [${r.enabled ? "ON" : "OFF"}] ${r.title} (${formatRoutineSchedule(r.schedule)})`).join("\n");
    }
    case "routine-add": {
      const created = hub.proactive.addRoutine(intent.routine);
      return `능동 루틴 등록 완료 · ${created.title} (${formatRoutineSchedule(created.schedule)}) — 앱이 켜져 있는 동안 자동 실행됩니다.`;
    }
    case "tour":
      if (hub.cfg.brain.privacyMode) return "지금은 보안 모드라 이 Mac의 로컬 모델로만 답하고, 새 에이전트 작업은 막습니다. 에이전트들의 기능 소개는 보안 모드를 끈 뒤 다시 물어봐 주세요.";
      if (petWin && !petWin.isDestroyed() && petWin.isVisible()) setPetMode(false);
      send({ type: "tour" });
      return "에이전트들이 직접 소개해 드릴게요. ‘그만’이라고 하면 멈춥니다.";
    case "help":
      return "‘오늘 일정 알려줘’, ‘내일 오후 3시 팀 미팅 캘린더에 잡아줘’, ‘할 일에 과제 제출 추가해 줘’, ‘매일 아침 8시 30분에 브리핑해 줘’, ‘지금 화면 뭐야’, ‘10분 타이머’ 등을 입력하거나 PDF·링크를 창/펫에 끌어다 놓아 보세요.";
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
    case "model3d-create":
      try {
        const jobs = createModels3d(intent.imagePath ? [intent.imagePath] : recentImages, { kind: intent.character ? "character" : "prop" });
        return `3D 모델을 만들기 시작했습니다: ${jobs.map((j) => j.title).join(", ")}\n하나에 몇 분 걸리고, 끝나면 알려드릴게요.`;
      } catch (e) {
        return (e as Error).message;
      }
    case "model3d-status": {
      const jobs = hub.studio3d.list().slice(0, 5);
      return jobs.map((j) => `· ${j.title}: ${MODEL3D_STATE_LABEL[j.state]}${j.percent === undefined ? "" : ` ${j.percent}%`}${j.error ? ` — ${j.error}` : ""}`).join("\n") || "3D 작업이 없습니다.";
    }
    case "engine-status":
      return (await hub.engines.refresh()).map((x) => `· ${x.name}: ${ENGINE_STATE_LABEL[x.state]}${x.error ? ` — ${x.error}` : ""}`).join("\n");
    case "engine-switch": {
      try {
        const s = await hub.switchEngine(intent.action, intent.engine);
        if (s.state === "starting") return `${s.name}을(를) 켜는 중입니다. 준비되면 알려드릴게요.`;
        return `${s.name}: ${ENGINE_STATE_LABEL[s.state]}`;
      } catch (e) {
        return (e as Error).message;
      }
    }
    case "voice-stop":
      hub.speaker.stop();
      send({ type: "voice", state: "idle" });
      return "음성 출력을 멈췄습니다.";
    case "hud-mode":
      if (intent.mode === "sentinel") {
        if (!hub.cfg.brain.privacyMode) hub.updateConfig({ ...hub.cfg, brain: { ...hub.cfg.brain, privacyMode: true } });
        else send({ type: "hudMode", mode: "sentinel" });
        return "센티넬 보안 모드가 켜졌습니다. 로컬 모델만 사용합니다.";
      }
      if (hub.cfg.brain.privacyMode) return "허브로 돌아가려면 Esc를 누르고 보안 모드를 종료해 주세요.";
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
      docCount: hub.docs.list().length,
      newsCount: hub.news.stats().total,
      linkCategories: LINK_CATEGORIES,
      blueprintCount: hub.builder.list().length,
      googleStatus: hub.google.getStatus(),
      githubStatus: hub.github.getStatus(),
      evolutionStatus: hub.evolution.status(),
      mcpCatalog: hub.mcpCatalog(),
      proactiveStatus: hub.proactive.status(),
      routines: hub.proactive.listRoutines(),
      engines: hub.engines.list(),
      models3d: hub.studio3d.list(),
      model3dSetup: { rigInstalled: hub.studio3d.rigInstalled, rigCommand: RIG_INSTALL_COMMAND, moves: MODEL3D_MOVES },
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
    sentinelText: async (text: string, projectId?: string) => {
      if (!hub.cfg.brain.privacyMode) throw new Error("보안 모드가 꺼졌습니다.");
      const reply = await assistantText(text, projectId);
      if (reply) return reply;
      const result = await hub.brain.chat([
        { role: "system", content: `${hub.cfg.userProfile}\n너는 이 Mac의 로컬 보안 비서 센티넬이다. 한국어로 간결하게 답하고 실행하지 않은 작업은 완료했다고 말하지 마라.` },
        { role: "user", content: text },
      ], { forceLocal: true });
      return result.text;
    },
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

    // ───────── 로컬 AI 엔진 스위치 (Glimmer · 3D 스튜디오) ─────────
    enginesRefresh: () => hub.engines.refresh(),
    engineStart: (id: EngineId, switchOver = false) => hub.switchEngine("start", id, Boolean(switchOver)),
    engineStop: (id: EngineId) => hub.switchEngine("stop", id),
    engineLog: (id: EngineId) => hub.engines.readLog(id),
    engineOpen: (id: EngineId) => {
      const url = hub.engines.list().find((x) => x.id === id)?.openUrl;
      if (!url || !hub.engines.isOn(id)) return;
      hub.studio3d.keepStudioOn();
      return shell.openExternal(url);
    },
    engineSetIdle: (minutes: number) => {
      const next = structuredClone(hub.cfg);
      next.engines.glimmerIdleMinutes = Number(minutes);
      hub.updateConfig(next);
    },
    imagesDropped: (paths: string[]) => rememberImages(paths),
    model3dCreate: (paths: string[], options?: Model3dOptions) => createModels3d((paths ?? []).slice(0, 8).map(String), options),
    model3dAddMove: (id: string, move: string) => hub.studio3d.addMove(String(id), String(move)),
    model3dRigReady: () => hub.studio3d.rigInstalled,
    model3dPick: async () => {
      const r = await dialog.showOpenDialog(win!, { properties: ["openFile", "multiSelections"], filters: [{ name: "이미지", extensions: MODEL3D_IMAGE_EXTS.map((x) => x.slice(1)) }] });
      return r.canceled ? [] : r.filePaths.slice(0, 8);
    },
    model3dCancel: (id: string) => hub.studio3d.cancel(String(id)),
    model3dRead: (id: string) => hub.studio3d.readModel(String(id)),
    model3dReveal: (id: string) => {
      const file = hub.studio3d.list().find((j) => j.id === id)?.file;
      if (file) shell.showItemInFolder(file);
    },

    // ───────── 손·얼굴 제스처 (MediaPipe, 이 Mac 안에서만 처리) ─────────
    gestureReady: () => gestureAssets.ready(),
    gestureDownload: () => gestureAssets.download(),
    gestureModel: (name: string) => gestureAssets.read(name),
    gestureWasm: () => fs.promises.readFile(path.join(__dirname, "..", "renderer", "vendor", "mediapipe", "vision_wasm_internal.wasm")),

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

    // ───────── 진짜 개인 비서 업그레이드: GitHub MCP 도구함 · Apple 앱 · 문서 인박스 · 능동 루틴/클립보드 ─────────
    mcpCatalogList: () => ({
      presets: hub.mcpCatalog(),
      custom: hub.cfg.sharedMcpServers ?? [],
    }),
    mcpPresetToggle: (id: string, enabled: boolean) => {
      const next = structuredClone(hub.cfg);
      next.mcpPresets = { ...(next.mcpPresets ?? {}), [String(id)]: Boolean(enabled) };
      hub.updateConfig(next);
      return hub.mcpCatalog();
    },
    mcpPresetApplyRecommended: () => {
      const next = structuredClone(hub.cfg);
      const map = { ...(next.mcpPresets ?? {}) };
      for (const id of RECOMMENDED_PRESET_IDS) map[id] = true;
      next.mcpPresets = map;
      hub.updateConfig(next);
      return hub.mcpCatalog();
    },
    mcpAddCustomServer: (input: { name: string; command: string; args: string[] }) => {
      const name = String(input?.name ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
      const command = String(input?.command ?? "").trim();
      const args = Array.isArray(input?.args) ? input.args.map((a) => String(a).trim()).filter(Boolean) : [];
      if (!name || !command) throw new Error("서버 이름과 실행 명령(예: npx)을 입력하세요.");
      const next = structuredClone(hub.cfg);
      const server: SharedMcpServer = { name, command, args, env: [] };
      next.sharedMcpServers = [...(next.sharedMcpServers ?? []).filter((s) => s.name !== name), server];
      hub.updateConfig(next);
      return next.sharedMcpServers;
    },
    mcpRemoveCustomServer: (name: string) => {
      const next = structuredClone(hub.cfg);
      next.sharedMcpServers = (next.sharedMcpServers ?? []).filter((s) => s.name !== String(name));
      hub.updateConfig(next);
      return next.sharedMcpServers;
    },

    appleOverview: (days = 3) => hub.apple.overview(Number(days) || 3),
    appleAddEvent: (input: { title: string; naturalTime?: string; startIso?: string; location?: string }) => {
      if (input.naturalTime?.trim()) {
        const parsed = parseKoreanScheduleInput(`${input.naturalTime} ${input.title ?? ""}`);
        if (!parsed) throw new Error("날짜/시간을 해석하지 못했습니다. 예: ‘내일 오후 3시 팀 미팅’");
        return hub.apple.createCalendarEvent({ title: input.title?.trim() || parsed.title, start: parsed.start, end: parsed.end, location: input.location });
      }
      const start = input.startIso ? new Date(input.startIso) : new Date(Date.now() + 3600_000);
      return hub.apple.createCalendarEvent({ title: input.title || "새 일정", start, location: input.location });
    },
    appleAddReminder: (input: { name: string; body?: string; dueIso?: string }) =>
      hub.apple.addReminder({ name: String(input?.name ?? ""), body: input?.body, due: input?.dueIso ? new Date(input.dueIso) : undefined }),
    appleAddNote: (input: { title: string; body: string }) =>
      hub.apple.createNote({ title: String(input?.title ?? "ACP Hub 메모"), body: String(input?.body ?? "") }),
    appleSearchNotes: (query = "") => hub.apple.searchNotes(String(query ?? ""), 15),

    docList: (filter?: { query?: string; kind?: string }) => hub.docs.list(filter),
    docRead: (id: string) => hub.docs.readFullMarkdown(String(id)),
    docRemove: (id: string) => hub.docs.remove(String(id)),
    docAsk: (id: string, question: string) => hub.docs.ask(String(id), String(question ?? "")),
    docIngestFile: (filePath: string, memo?: string) => hub.docs.ingestFile(String(filePath), { memo }),
    docIngestFiles: async (filePaths: string[], memo?: string) => {
      rememberImages(filePaths);
      const results = [];
      const errors = [];
      for (const fp of (filePaths || []).slice(0, 8)) {
        try {
          results.push(await hub.docs.ingestFile(String(fp), { memo }));
        } catch (e) {
          errors.push(`${path.basename(String(fp))}: ${(e as Error).message}`);
        }
      }
      return { items: results, errors };
    },
    docPickAndIngest: async () => {
      const r = await dialog.showOpenDialog(win!, {
        title: "문서 인박스에 추가할 파일 선택",
        properties: ["openFile", "multiSelections"],
        filters: [
          { name: "문서 · 코드 · 이미지", extensions: ["pdf", "pptx", "docx", "doc", "xlsx", "rtf", "html", "md", "txt", "csv", "json", "ts", "js", "py", "png", "jpg", "jpeg", "webp"] },
          { name: "모든 파일", extensions: ["*"] },
        ],
      });
      if (r.canceled || !r.filePaths.length) return { items: [], errors: [] };
      const items = [];
      const errors = [];
      for (const fp of r.filePaths.slice(0, 8)) {
        try {
          items.push(await hub.docs.ingestFile(fp));
        } catch (e) {
          errors.push(`${path.basename(fp)}: ${(e as Error).message}`);
        }
      }
      return { items, errors };
    },

    proactiveStatus: () => hub.proactive.status(),
    proactiveSetConfig: (patch: Partial<ProactiveConfig>) => {
      const next = structuredClone(hub.cfg);
      next.proactive = { ...next.proactive, ...patch };
      hub.updateConfig(next);
      hub.proactive.startScheduler();
      rebuildTrayMenu();
      return hub.proactive.status();
    },
    proactiveDismiss: (id?: string) => {
      hub.proactive.dismissSuggestion(id);
      return true;
    },
    proactiveAccept: async (id?: string) => {
      const sug = hub.proactive.getActiveSuggestion();
      if (!sug || (id && sug.id !== id)) throw new Error("처리할 능동 제안이 없습니다.");
      hub.proactive.dismissSuggestion(sug.id);
      let out: { reply: string; openTab?: string };
      if (sug.action === "curate-link") {
        const { urls, memo } = extractUrlsAndMemo(sug.payload);
        const items = await hub.links.curateUrls(urls, { memo });
        for (const link of items) {
          hub.knowledge.recordLinkWork(link);
          send({ type: "linkSaved", link });
        }
        out = {
          openTab: "links",
          reply: items.map((l) => `자료함 #${l.num} 저장 완료 · [${l.category}] ${l.title}\n${l.summary}`).join("\n\n"),
        };
      } else if (sug.action === "add-schedule") {
        const parsed = parseKoreanScheduleInput(sug.payload);
        if (!parsed) throw new Error("일정 날짜/시간을 해석하지 못했습니다.");
        const ev = await hub.apple.createCalendarEvent({ title: parsed.title, start: parsed.start, end: parsed.end });
        out = { reply: `Apple 캘린더 등록 완료 · [${ev.calendar}] ${ev.title} (${new Date(ev.start).toLocaleString("ko-KR")})` };
      } else if (sug.action === "diagnose-error") {
        const r = await hub.brain.chat(
          [
            { role: "system", content: "오류 로그와 스택트레이스를 보고 1) 핵심 원인, 2) 즉시 실행할 해결 방법 2~3가지를 한국어로 아주 간결하게 진단하라." },
            { role: "user", content: sug.payload },
          ],
          { timeoutMs: 35_000, maxTokens: 300 },
        );
        out = { reply: `[스마트 클립보드 오류 진단 · ${r.provider}/${r.model}]\n${r.text}` };
      } else if (sug.action === "summarize-ko") {
        const r = await hub.brain.chat(
          [
            { role: "system", content: "영문 텍스트의 핵심 내용을 한국어 불릿 3줄로 정확하고 자연스럽게 번역·요약하라." },
            { role: "user", content: sug.payload },
          ],
          { timeoutMs: 35_000, maxTokens: 300 },
        );
        out = { reply: `[스마트 클립보드 한국어 요약 · ${r.provider}/${r.model}]\n${r.text}` };
      } else if (sug.action === "review-code") {
        const r = await hub.brain.chat(
          [
            { role: "system", content: "코드 스니펫의 잠재 버그·보안 위험·개선 포인트를 한국어 3~4줄로 핵심만 리뷰하라." },
            { role: "user", content: sug.payload },
          ],
          { timeoutMs: 35_000, maxTokens: 300 },
        );
        out = { reply: `[스마트 클립보드 빠른 코드 리뷰 · ${r.provider}/${r.model}]\n${r.text}` };
      } else {
        out = { reply: sug.preview };
      }
      send({ type: "proactiveResult", reply: out.reply, openTab: out.openTab });
      return out;
    },
    routinesList: () => hub.proactive.listRoutines(),
    routinesAddNatural: (instruction: string, speak = false) => {
      const parsed = parseRoutineText(String(instruction ?? ""));
      if (!parsed) {
        throw new Error("스케줄 형식을 이해하지 못했습니다. 예: ‘매일 아침 8시 30분에 오늘 일정 브리핑해 줘’, ‘매주 금요일 오후 6시에 주간 회고 써줘’, ‘2시간마다 뉴스 수집해 줘’");
      }
      return hub.proactive.addRoutine({ ...parsed, speak: Boolean(speak) });
    },
    routinesToggle: (id: string, enabled: boolean) => hub.proactive.toggleRoutine(String(id), Boolean(enabled)),
    routinesRemove: (id: string) => hub.proactive.removeRoutine(String(id)),
    routinesRunNow: (id: string) => hub.proactive.runRoutineNow(String(id)),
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
  const control = process.platform === "darwin" && desktop ? sentinelFlight.observe(desktop, () => hub.cfg.brain.privacyMode) : desktop;
  hub = new Hub(path.join(app.getPath("userData"), "hub"), control);
  hub.obsidianDetector = detectObsidianVault;
  gestureAssets = new GestureAssets(path.join(hub.dataDir, "gesture-models"));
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

  // Heartbeat 능동 비서 루틴 실행기 연결 + 스마트 클립보드 워처 시작
  hub.setRoutineExecutor(async (routine: HeartbeatRoutine) => {
    let summary = "";
    if (routine.actionKind === "morning-briefing") {
      const data = await buildBriefingData(hub, timers.list());
      hub.store.saveBriefing(localDay(), data.markdown);
      void telegramChannel?.broadcastBriefing(data.markdown);
      summary = `오늘 일정 ${data.appleEvents.length}건 · 미리알림 ${data.appleReminders.length}건 · AI 뉴스 ${data.kpis.newsTotal}건 · 평균 구독 잔여 ${data.kpis.avgQuotaPct}%`;
    } else if (routine.actionKind === "daily-review") {
      const data = await buildBriefingData(hub, timers.list());
      const content = `일일 회고 (${data.day})\n세션 ${data.kpis.sessions24h}건 · 회의 ${data.kpis.councils24h}건 · 링크 ${data.kpis.linksTotal}건 · 문서 ${data.kpis.docsTotal}건\n\n${data.markdown.slice(0, 3000)}`;
      hub.evolution.recordInsight({ title: `일일 회고 · ${data.day}`, content, category: "workflow", tags: ["daily-review"], source: "routine", zone: "personal" });
      summary = `일일 회고 저장 완료 (세션 ${data.kpis.sessions24h}건 · 프로젝트 ${data.projects.length}개)`;
    } else if (routine.actionKind === "weekly-recap") {
      const data = await buildBriefingData(hub, timers.list());
      const playbooks = hub.evolution.listPlaybooks({ activeOnly: true, limit: 8 });
      const content = `주간 리포트 (${data.day})\n활성 Playbook ${playbooks.length}건 · 누적 지식 ${data.kpis.knowledgeTotal}건\n\n${playbooks.map((p) => `- ${p.title}: ${p.rule}`).join("\n")}`;
      hub.evolution.recordInsight({ title: `주간 성장 리포트 · ${data.day}`, content, category: "workflow", tags: ["weekly-recap"], source: "routine", zone: "personal" });
      summary = `주간 리포트 저장 완료 (Playbook ${playbooks.length}규칙 · 지식 ${data.kpis.knowledgeTotal}건)`;
    } else if (routine.actionKind === "evolve") {
      const c = await hub.evolution.runCycle("scheduled");
      summary = c.summary;
    } else {
      const prompt = routine.prompt || routine.title;
      const localReply = await assistantText(prompt).catch(() => undefined);
      if (localReply) {
        summary = localReply.slice(0, 260);
      } else {
        const r = await hub.brain.chat([
          { role: "system", content: `${hub.cfg.userProfile}\n정기 비서 루틴 요청에 한국어로 간결하게 보고하라.` },
          { role: "user", content: prompt },
        ]);
        summary = r.text.slice(0, 260);
      }
      hub.evolution.recordInsight({ title: `루틴 · ${routine.title}`, content: summary, category: "workflow", tags: ["routine"], source: "routine", zone: "personal" });
    }
    if (hub.cfg.proactive.desktopNotifications && Notification.isSupported()) {
      const n = new Notification({ title: `ACP Hub 루틴 · ${routine.title}`, body: summary.slice(0, 180) });
      n.on("click", showWindow);
      n.show();
    }
    if (routine.speak || hub.cfg.proactive.speakRoutines) {
      void hub.speaker.speak(`${routine.title}. ${summary.slice(0, 240)}`, hub.cfg.voice).catch(() => undefined);
    }
    return summary;
  });
  hub.proactive.startScheduler();
  void Promise.resolve(clipboard.readText())
    .then((txt) => hub.proactive.seedClipboard(String(txt ?? "")))
    .catch(() => undefined);
  clipboardPollTimer = setInterval(() => {
    if (!hub?.cfg.proactive?.clipboardWatch) return;
    void Promise.resolve(clipboard.readText())
      .then((txt) => {
        if (txt) hub.proactive.inspectClipboard(String(txt));
      })
      .catch(() => undefined);
  }, 1500);
  clipboardPollTimer.unref?.();

  const h = handlers();

  ipcMain.handle("hub", async (event, method: string, ...args: unknown[]) => {
    const allowed = event.sender === win?.webContents || event.sender === petWin?.webContents;
    if (!allowed) throw new Error("unauthorized sender");
    if (!Object.hasOwn(h, method)) throw new Error(`unknown method: ${method}`);
    return h[method](...args);
  });

  hub.on("event", (e: HubEvent) => {
    send(e);
    if (e.type === "pilot") {
      if (e.pilot.status === "aborted") sentinelFlight.stop();
      updateTray();
    }
    if (e.type === "securityMode" && !e.enabled) sentinelFlight.stop();
    if (e.type === "engines" || e.type === "securityMode") rebuildTrayMenu();
    if (e.type === "model3dFinished" && e.job.state !== "cancelled") {
      const done = e.job.state === "done";
      const text = done ? `3D 모델 완성: ${e.job.title}` : `3D 모델 실패: ${e.job.title} — ${e.job.error ?? ""}`;
      send({ type: "notice", level: done ? "info" : "warn", text });
      if (!win?.isFocused() && Notification.isSupported()) {
        const n = new Notification({ title: "ACP Hub", body: text });
        n.on("click", () => { showWindow(); send({ type: "openTab", tab: "engines" }); });
        n.show();
      }
    }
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

  hub.engines.startWatch();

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
app.on("before-quit", (e) => {
  quitting = true;
  sentinelFlight.stop();
  // 허브가 켠 엔진이 메모리에 남지 않게 먼저 끄고 다시 종료한다
  if (!enginesStopped && hub?.engines.hasOwned()) {
    e.preventDefault();
    hub.studio3d.close();
    void hub.engines.stopAll().catch(() => undefined).finally(() => {
      enginesStopped = true;
      app.quit();
    });
    return;
  }
  globalShortcut.unregisterAll();
  clearInterval(briefingTimer);
  clearInterval(quotaPollTimer);
  clearInterval(clipboardPollTimer);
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
