import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const apps = [
  { id: "finder", name: "Finder / 탐색기", bundle: "com.apple.finder", winExec: "explorer.exe", aliases: ["파인더", "finder", "탐색기", "explorer"] },
  { id: "safari", name: "Safari / Edge", bundle: "com.apple.Safari", winExec: "msedge", aliases: ["사파리", "safari", "엣지", "edge"] },
  { id: "chrome", name: "Chrome", bundle: "com.google.Chrome", winExec: "chrome", aliases: ["크롬", "chrome", "google chrome"] },
  { id: "calculator", name: "계산기", bundle: "com.apple.calculator", winExec: "calc.exe", aliases: ["계산기", "calculator", "calc"] },
  { id: "notes", name: "메모 / 메모장", bundle: "com.apple.Notes", winExec: "notepad.exe", aliases: ["메모", "메모장", "notes", "notepad"] },
  { id: "calendar", name: "캘린더", bundle: "com.apple.iCal", winExec: "outlookcal:", aliases: ["캘린더", "달력", "calendar"] },
  { id: "preview", name: "미리보기", bundle: "com.apple.Preview", winExec: "mspaint.exe", aliases: ["미리보기", "preview"] },
  { id: "music", name: "음악", bundle: "com.apple.Music", winExec: "mswindowsmusic:", aliases: ["음악", "music"] },
  { id: "textedit", name: "텍스트 편집기", bundle: "com.apple.TextEdit", winExec: "notepad.exe", aliases: ["텍스트 편집기", "textedit"] },
] as const;

const folders = [
  { id: "downloads", name: "다운로드", aliases: ["다운로드", "downloads"] },
  { id: "desktop", name: "데스크탑", aliases: ["데스크탑", "바탕화면", "desktop"] },
  { id: "documents", name: "문서", aliases: ["문서", "documents"] },
  { id: "project", name: "프로젝트 폴더", aliases: ["프로젝트", "이 프로젝트", "프로젝트 폴더", "작업 폴더", "project"] },
] as const;

const actions = [
  { id: "open", name: "앱 열기", targets: apps },
  { id: "focus", name: "앱 앞으로 가져오기", targets: apps },
  { id: "folder", name: "폴더 열기", targets: folders },
] as const;

export const macActions = actions.map(({ id, name, targets }) => ({
  id, name, targets: targets.map(({ id, name }) => ({ id, name })),
}));

type FolderId = typeof folders[number]["id"];
type AppId = typeof apps[number]["id"];
type MenuAction = typeof actions[number]["id"];

/** 에이전트가 MCP 도구로 부르는 일반 OS(macOS + Windows) 동작 */
export type GenericMacAction =
  | "open_app" | "focus_app" | "quit_app" | "open_url" | "reveal" | "shortcut"
  | "notify" | "volume" | "brightness" | "media" | "lock_screen"
  | "clipboard_set" | "clipboard_get" | "applescript" | "shell"
  | "ui_tree" | "screenshot" | "pilot_click" | "pilot_type";

export interface MacRequest {
  action: MenuAction | GenericMacAction;
  target?: AppId | FolderId | "recent" | string;
  label: string;
  bundle?: string;
  winExec?: string;
  args?: Record<string, string | number>;
  /** auto: 바로 실행 (되돌리기 쉬운 동작). ask: 사용자 승인 필요 */
  risk: "auto" | "ask";
}

const APP_NAME = /^[\p{L}\p{N} ._&+()'-]{1,80}$/u;

function str(v: unknown, field: string, max: number, min = 1): string {
  if (typeof v !== "string" || v.trim().length < min || v.length > max) throw new Error(`${field}은(는) ${min}~${max}자 문자열이어야 합니다.`);
  return v;
}

/** 에이전트 MCP 도구 입력 검증. 잘못된 값은 실행 전에 거부한다 */
export function genericMacRequest(action: GenericMacAction, input: Record<string, unknown>): MacRequest {
  switch (action) {
    case "open_app":
    case "focus_app":
    case "quit_app": {
      const name = str(input.name, "앱 이름", 80).trim();
      if (!APP_NAME.test(name)) throw new Error("앱 이름에 쓸 수 없는 문자가 있습니다.");
      const verb = action === "open_app" ? "앱 열기" : action === "focus_app" ? "앱 전환" : "앱 종료";
      return { action, target: name, label: `${verb} · ${name}`, args: { name }, risk: action === "quit_app" ? "ask" : "auto" };
    }
    case "open_url": {
      const raw = str(input.url, "URL", 2000);
      let url: URL;
      try { url = new URL(raw); } catch { throw new Error("URL 형식이 아닙니다."); }
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("http/https 주소만 열 수 있습니다.");
      return { action, target: url.href, label: `URL 열기 · ${url.host}`, args: { url: url.href }, risk: "auto" };
    }
    case "reveal": {
      const raw = str(input.path, "경로", 1000);
      const abs = raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
      if (!path.isAbsolute(abs)) throw new Error("절대경로나 ~/ 경로여야 합니다.");
      const rel = path.relative(os.homedir(), path.resolve(abs));
      if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("홈 폴더 안의 경로만 탐색기/Finder에서 보여줄 수 있습니다.");
      if (!fs.existsSync(abs)) throw new Error(`경로가 없습니다: ${raw}`);
      return { action, target: path.resolve(abs), label: `폴더에서 보기 · ${path.basename(abs)}`, args: { path: path.resolve(abs) }, risk: "auto" };
    }
    case "shortcut": {
      const name = str(input.name, "단축어 이름", 100).trim();
      return { action, target: name, label: `단축어 실행 · ${name}`, args: { name }, risk: "ask" };
    }
    case "notify": {
      const title = str(input.title ?? "ACP Hub", "제목", 80);
      const message = str(input.message, "내용", 300);
      return { action, label: `알림 · ${title}`, args: { title, message }, risk: "auto" };
    }
    case "volume": {
      const level = Number(input.level);
      if (!Number.isInteger(level) || level < 0 || level > 100) throw new Error("볼륨은 0~100 정수입니다.");
      return { action, label: `볼륨 ${level}%`, args: { level }, risk: "auto" };
    }
    case "brightness": {
      const level = Number(input.level);
      if (!Number.isInteger(level) || level < 0 || level > 100) throw new Error("밝기는 0~100 정수입니다.");
      return { action, label: `화면 밝기 ${level}%`, args: { level }, risk: "auto" };
    }
    case "media": {
      const cmd = str(input.command, "미디어 명령", 20).trim().toLowerCase();
      if (!["play_pause", "next", "prev", "mute"].includes(cmd)) throw new Error("미디어 명령은 play_pause, next, prev, mute 중 하나여야 합니다.");
      const names: Record<string, string> = { play_pause: "재생/일시정지", next: "다음 곡", prev: "이전 곡", mute: "음소거 토글" };
      return { action, target: cmd, label: `미디어 · ${names[cmd]}`, args: { command: cmd }, risk: "auto" };
    }
    case "lock_screen":
      return { action, label: "화면 잠금", risk: "ask" };
    case "clipboard_set": {
      const text = str(input.text, "클립보드 내용", 10_000, 0);
      return { action, label: `클립보드에 복사 (${text.length}자)`, args: { text }, risk: "auto" };
    }
    case "clipboard_get":
      return { action, label: "클립보드 읽기", risk: "ask" };
    case "applescript": {
      const script = str(input.script, "AppleScript", 5000);
      return { action, label: "AppleScript 실행", args: { script }, risk: "ask" };
    }
    case "shell": {
      const command = str(input.command, "명령", 2000).trim();
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd.replace(/^~(?=$|[\\/])/, os.homedir()) : os.homedir();
      if (!path.isAbsolute(cwd)) throw new Error("cwd는 절대경로여야 합니다.");
      return { action, target: command, label: `셸 명령 · ${command.slice(0, 60)}`, args: { command, cwd }, risk: "ask" };
    }
    case "ui_tree": {
      const maxElements = Math.max(10, Math.min(120, Number(input.maxElements ?? 50) || 50));
      return { action, label: "화면 UI 트리 읽기", args: { maxElements }, risk: "auto" };
    }
    case "screenshot":
      return { action, label: "로컬 화면 캡처", risk: "auto" };
    case "pilot_click": {
      const element = typeof input.element === "string" ? input.element.trim().slice(0, 120) : "";
      const x = input.x !== undefined ? Number(input.x) : -1;
      const y = input.y !== undefined ? Number(input.y) : -1;
      if (!element && (x < 0 || y < 0 || !Number.isFinite(x) || !Number.isFinite(y))) {
        throw new Error("클릭할 요소 이름(element) 또는 좌표(x, y)를 지정하세요.");
      }
      return {
        action,
        target: element || `${Math.round(x)},${Math.round(y)}`,
        label: `Pilot 클릭 · ${element || `(${Math.round(x)}, ${Math.round(y)})`}`,
        args: { element, x: Math.round(x), y: Math.round(y) },
        risk: "ask",
      };
    }
    case "pilot_type": {
      const text = str(input.text, "입력 텍스트", 500);
      return {
        action,
        target: text.slice(0, 40),
        label: `Pilot 텍스트 입력 (${text.length}자)`,
        args: { text },
        risk: "ask",
      };
    }
  }
}

/** MCP 도구 설명 (에이전트가 읽음) */
export const genericMacTools: Array<{ id: GenericMacAction; description: string; fields: Record<string, "string" | "number" | "string?" | "number?"> }> = [
  { id: "open_app", description: "Open any desktop app by name (macOS/Windows, e.g. 'Slack', 'Visual Studio Code', 'Calculator'). Runs immediately.", fields: { name: "string" } },
  { id: "focus_app", description: "Bring a running app to the front by name (macOS/Windows). Runs immediately.", fields: { name: "string" } },
  { id: "quit_app", description: "Quit an app by name. The user approves first (unsaved work may be lost).", fields: { name: "string" } },
  { id: "open_url", description: "Open an http(s) URL in the default browser. Runs immediately.", fields: { url: "string" } },
  { id: "reveal", description: "Reveal a file or folder under the user's home in Finder/Explorer. Runs immediately.", fields: { path: "string" } },
  { id: "shortcut", description: "Run a macOS Shortcuts shortcut by name. The user approves first.", fields: { name: "string" } },
  { id: "notify", description: "Show a desktop notification. Runs immediately.", fields: { title: "string?", message: "string" } },
  { id: "volume", description: "Set output volume 0-100 (macOS/Windows). Runs immediately.", fields: { level: "number" } },
  { id: "brightness", description: "Set display brightness 0-100 (macOS/Windows). Runs immediately.", fields: { level: "number" } },
  { id: "media", description: "Control media playback: play_pause, next, prev, or mute (macOS/Windows). Runs immediately.", fields: { command: "string" } },
  { id: "lock_screen", description: "Lock the screen (macOS/Windows). Requires user approval.", fields: {} },
  { id: "clipboard_set", description: "Copy text to the clipboard. Runs immediately.", fields: { text: "string" } },
  { id: "clipboard_get", description: "Read the clipboard. The user approves first.", fields: {} },
  { id: "applescript", description: "Run an AppleScript on macOS. The user approves first and sees the script.", fields: { script: "string" } },
  { id: "shell", description: "Run a shell command (zsh on macOS, PowerShell on Windows). The user approves first; destructive commands are blocked.", fields: { command: "string", cwd: "string?" } },
  { id: "ui_tree", description: "Read accessible UI buttons/inputs of the active window (macOS Accessibility / Windows UI Automation) for fast Pilot Mode navigation.", fields: { maxElements: "number?" } },
  { id: "pilot_click", description: "Click a UI element by accessible name or screen coordinate (x, y). Requires user approval.", fields: { element: "string?", x: "number?", y: "number?" } },
  { id: "pilot_type", description: "Type text into the focused UI element. Requires user approval. Never use for passwords/cards.", fields: { text: "string" } },
];

export function macRequest(action: unknown, target: unknown): MacRequest {
  const operation = actions.find(item => item.id === action);
  const item = operation?.targets.find(item => item.id === target);
  if (!operation || !item) throw new Error("지원하지 않는 데스크톱 동작입니다. 제어 메뉴에서 사용할 수 있는 동작을 확인하세요.");
  return {
    action: operation.id, target: item.id, label: `${operation.name} · ${item.name}`,
    bundle: "bundle" in item ? item.bundle : undefined,
    winExec: "winExec" in item ? item.winExec : undefined,
    risk: "auto",
  };
}

/** 0.1초 즉시 데스크톱 명령 파서 (LLM 우회) */
export function parseMacText(input: string): MacRequest | undefined {
  const text = input.normalize("NFC").trim().replace(/[.!?。]+$/, "").toLowerCase().replace(/^(?:맥|mac|pc|윈도우|컴퓨터)(?:에서|으로)?\s+/, "");
  if (/^\/(?:맥|mac|os)(?:\s|$)/.test(text)) {
    const [, action, target, ...extra] = text.split(/\s+/);
    if (extra.length) throw new Error("동작 하나를 입력하세요. 예시: /맥 open calculator");
    return macRequest(action, target);
  }

  // 볼륨 즉시 제어
  const volNum = text.match(/^(?:볼륨|소리|음량)(?:을|를)?\s*(\d{1,3})\s*%?(?:으로|로)?(?:\s*(?:맞춰|설정해|바꿔|해))?(?:\s*(?:줘|주세요))?$/);
  if (volNum) {
    const level = Math.max(0, Math.min(100, Number(volNum[1])));
    return genericMacRequest("volume", { level });
  }
  if (/^(?:음소거|소리\s*꺼|뮤트|mute)(?:\s*(?:해\s*(?:줘|주세요)|켜\s*(?:줘|주세요)))?$/.test(text)) {
    return genericMacRequest("media", { command: "mute" });
  }

  // 밝기 즉시 제어
  const briNum = text.match(/^(?:화면\s*)?밝기(?:를|을)?\s*(\d{1,3})\s*%?(?:으로|로)?(?:\s*(?:맞춰|설정해|바꿔|해))?(?:\s*(?:줘|주세요))?$/);
  if (briNum) {
    const level = Math.max(0, Math.min(100, Number(briNum[1])));
    return genericMacRequest("brightness", { level });
  }

  // 미디어 즉시 제어
  if (/^(?:음악\s*)?(?:재생|일시\s*정지|멈춰|play|pause)(?:\s*(?:해\s*(?:줘|주세요)))?$/.test(text)) {
    return genericMacRequest("media", { command: "play_pause" });
  }
  if (/^(?:다음\s*곡|다음\s*노래|스킵|skip|next)(?:\s*(?:틀어|넘겨|해)?\s*(?:줘|주세요))?$/.test(text)) {
    return genericMacRequest("media", { command: "next" });
  }
  if (/^(?:이전\s*곡|이전\s*노래|prev|previous)(?:\s*(?:틀어|해)?\s*(?:줘|주세요))?$/.test(text)) {
    return genericMacRequest("media", { command: "prev" });
  }

  // 화면 잠금 (승인 게이트 적용)
  if (/^(?:화면\s*잠가|화면\s*잠금|컴퓨터\s*잠가|pc\s*잠금|lock\s*pc|lock\s*screen)(?:\s*(?:줘|주세요|해\s*줘))?$/.test(text)) {
    return genericMacRequest("lock_screen", {});
  }

const EXTRA_APP_ALIASES: Array<{ name: string; aliases: string[] }> = [
  { name: "Terminal", aliases: ["터미널", "terminal", "iterm", "아이텀"] },
  { name: "Slack", aliases: ["슬랙", "slack"] },
  { name: "Notion", aliases: ["노션", "notion"] },
  { name: "Obsidian", aliases: ["옵시디언", "obsidian"] },
  { name: "KakaoTalk", aliases: ["카카오톡", "카톡", "kakaotalk"] },
  { name: "Discord", aliases: ["디스코드", "디코", "discord"] },
  { name: "Spotify", aliases: ["스포티파이", "spotify"] },
  { name: "Visual Studio Code", aliases: ["vscode", "vs code", "비주얼 스튜디오 코드", "브이에스코드"] },
  { name: "Cursor", aliases: ["커서", "cursor"] },
  { name: "Figma", aliases: ["피그마", "figma"] },
  { name: "Claude", aliases: ["클로드 앱", "claude app"] },
  { name: "ChatGPT", aliases: ["챗지피티", "chatgpt"] },
  { name: "System Settings", aliases: ["시스템 설정", "환경설정", "설정 앱", "system settings"] },
];

const QUICK_SITE_ALIASES: Array<{ url: string; aliases: string[] }> = [
  { url: "https://www.youtube.com", aliases: ["유튜브", "youtube"] },
  { url: "https://github.com", aliases: ["깃허브", "깃헙", "github"] },
  { url: "https://www.threads.com", aliases: ["스레드", "threads"] },
  { url: "https://www.instagram.com", aliases: ["인스타", "인스타그램", "instagram"] },
  { url: "https://www.google.com", aliases: ["구글", "google"] },
  { url: "https://www.naver.com", aliases: ["네이버", "naver"] },
];

  // 앱·폴더·자주 쓰는 사이트 열기/전환
  const match = text.match(/^(.+?)\s*(?:을|를|으로|로)?\s*(열어(?:\s*줘|\s*주세요)?|켜\s*(?:줘|주세요)|전환(?:해\s*(?:줘|주세요)|하기)?)$/);
  if (!match) return;
  const [, rawName, verb] = match;
  const name = rawName.trim();
  const app = apps.find(item => (item.aliases as readonly string[]).includes(name));
  if (app) return macRequest(verb.startsWith("전환") ? "focus" : "open", app.id);
  const folder = folders.find(item => (item.aliases as readonly string[]).includes(name));
  if (folder && verb.startsWith("열어")) return macRequest("folder", folder.id);
  const extraApp = EXTRA_APP_ALIASES.find((item) => item.aliases.includes(name));
  if (extraApp) return genericMacRequest(verb.startsWith("전환") ? "focus_app" : "open_app", { name: extraApp.name });
  const site = QUICK_SITE_ALIASES.find((item) => item.aliases.includes(name));
  if (site && !verb.startsWith("전환")) return genericMacRequest("open_url", { url: site.url });
}

// AppKit에서 실행 중인 앱을 선택해 앞으로 가져온다.
const focusApp = `
ObjC.import("AppKit");
function run(args) {
  const running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(args[0]);
  if (running.count === 0) return "not-running";
  const app = running.objectAtIndex(0);
  if (app.isHidden) app.unhide;
  return app.activateWithOptions(0) ? "ok" : "failed";
}
`;

export interface MacControl {
  folderPath(id: string): string | undefined;
  /** 결과 텍스트가 있으면 돌려준다 (클립보드 읽기, UI 트리, 스크린샷 base64, AppleScript, 셸) */
  execute(request: MacRequest, resolvedFolder?: string): Promise<string | void>;
}

const jxa = {
  focus: `function run(a){ Application(a[0]).activate(); return "ok"; }`,
  quit: `function run(a){ Application(a[0]).quit(); return "ok"; }`,
  notify: `function run(a){ var app = Application.currentApplication(); app.includeStandardAdditions = true; app.displayNotification(a[1], { withTitle: a[0] }); return "ok"; }`,
  clipSet: `function run(a){ var app = Application.currentApplication(); app.includeStandardAdditions = true; app.setTheClipboardTo(a[0]); return "ok"; }`,
  uiTree: `
function run(a) {
  var limit = parseInt(a[0], 10) || 50;
  var se = Application("System Events");
  var procs = se.applicationProcesses.whose({ frontmost: true })();
  if (!procs.length) return JSON.stringify({ app: "", window: "", elements: [] });
  var p = procs[0];
  var appName = "";
  try { appName = p.name(); } catch(e) {}
  var winName = "";
  var out = [];
  function walk(el, depth) {
    if (out.length >= limit || depth > 5) return;
    var children = [];
    try { children = el.uiElements(); } catch(e) { return; }
    for (var i = 0; i < children.length && out.length < limit; i++) {
      var c = children[i];
      var role = "", title = "", desc = "", pos = null, size = null;
      try { role = String(c.role() || ""); } catch(e) {}
      try { title = String(c.title() || c.name() || c.value() || ""); } catch(e) {}
      try { desc = String(c.description() || ""); } catch(e) {}
      try { pos = c.position(); size = c.size(); } catch(e) {}
      var label = (title || desc).trim().slice(0, 80);
      if (label && /Button|TextField|TextArea|Link|MenuItem|CheckBox|RadioButton|PopUpButton|Tab|StaticText/i.test(role)) {
        out.push({
          role: role.replace(/^AX/, ""),
          name: label,
          x: pos && size ? Math.round(pos[0] + size[0] / 2) : undefined,
          y: pos && size ? Math.round(pos[1] + size[1] / 2) : undefined
        });
      }
      walk(c, depth + 1);
    }
  }
  try {
    var wins = p.windows();
    if (wins.length) {
      try { winName = wins[0].name(); } catch(e) {}
      walk(wins[0], 0);
    }
  } catch(e) {}
  return JSON.stringify({ app: appName, window: winName, elements: out });
}
`,
  pilotClick: `
function run(a) {
  var targetName = a[0];
  var se = Application("System Events");
  var procs = se.applicationProcesses.whose({ frontmost: true })();
  if (!procs.length) throw new Error("활성 창이 없습니다.");
  var wins = procs[0].windows();
  if (!wins.length) throw new Error("열린 창이 없습니다.");
  function findAndClick(el, depth) {
    if (depth > 6) return false;
    var children = [];
    try { children = el.uiElements(); } catch(e) { return false; }
    for (var i = 0; i < children.length; i++) {
      var c = children[i];
      var label = "";
      try { label = String(c.title() || c.name() || c.description() || "").trim(); } catch(e) {}
      if (label && label.toLowerCase().indexOf(targetName.toLowerCase()) >= 0) {
        try { c.click(); return true; } catch(e) {}
      }
      if (findAndClick(c, depth + 1)) return true;
    }
    return false;
  }
  if (!findAndClick(wins[0], 0)) throw new Error("요소를 찾지 못했습니다: " + targetName);
  return "clicked:" + targetName;
}
`,
  pilotClickXY: `
ObjC.import("CoreGraphics");
function run(a) {
  var x = parseFloat(a[0]);
  var y = parseFloat(a[1]);
  var pt = $.CGPointMake(x, y);
  var down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);
  var up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);
  $.CGEventPost($.kCGHIDEventTap, down);
  $.CGEventPost($.kCGHIDEventTap, up);
  return "clicked:" + Math.round(x) + "," + Math.round(y);
}
`,
  pilotType: `
function run(a) {
  var se = Application("System Events");
  se.keystroke(a[0]);
  return "typed:" + a[0].length;
}
`,
  pilotPaste: `
function run(a) {
  var cur = Application.currentApplication();
  cur.includeStandardAdditions = true;
  var prev = "";
  try { prev = cur.theClipboard(); } catch(e) {}
  cur.setTheClipboardTo(a[0]);
  delay(0.05);
  var se = Application("System Events");
  se.keystroke("v", { using: "command down" });
  delay(0.12);
  try { if (typeof prev === "string") cur.setTheClipboardTo(prev); } catch(e) {}
  return "typed:" + a[0].length;
}
`,
};

const MAX_OUT = 8000;
const clip = (s: string) => (s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}\n… (${s.length - MAX_OUT}자 생략)` : s);

function psEscape(s: string): string {
  return s.replace(/'/g, "''");
}

/** Windows(win32) 전용 데스크톱 어댑터 (PowerShell + Windows UI Automation) */
async function executeWindows(request: MacRequest, resolvedFolder?: string): Promise<string | void> {
  const options = { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true };
  const ps = (script: string, extraTimeout?: number) =>
    exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { ...options, timeout: extraTimeout ?? options.timeout });
  const a = request.args ?? {};

  switch (request.action) {
    case "open": {
      const target = request.winExec || String(request.target ?? "");
      await ps(`Start-Process '${psEscape(target)}'`);
      return;
    }
    case "focus":
    case "focus_app": {
      const name = psEscape(String(a.name ?? request.target ?? ""));
      await ps(`$p = Get-Process | Where-Object { $_.ProcessName -like '*${name}*' -or $_.MainWindowTitle -like '*${name}*' } | Select-Object -First 1; if ($p) { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null } else { throw '앱이 실행 중이 아닙니다.' }`);
      return;
    }
    case "open_app":
      await ps(`Start-Process '${psEscape(String(a.name))}'`);
      return;
    case "quit_app":
      await ps(`Get-Process -Name '${psEscape(String(a.name))}' -ErrorAction SilentlyContinue | Stop-Process`);
      return;
    case "open_url":
      await ps(`Start-Process '${psEscape(String(a.url))}'`);
      return;
    case "reveal":
      await ps(`Start-Process explorer.exe -ArgumentList '/select,"${psEscape(String(a.path))}"'`);
      return;
    case "folder":
      if (!resolvedFolder) throw new Error("먼저 프로젝트를 선택하세요.");
      await ps(`Start-Process explorer.exe -ArgumentList '"${psEscape(resolvedFolder)}"'`);
      return;
    case "notify": {
      const title = psEscape(String(a.title ?? "ACP Hub"));
      const message = psEscape(String(a.message ?? ""));
      await ps(`[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; $t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $n = $t.GetElementsByTagName('text'); $n.Item(0).AppendChild($t.CreateTextNode('${title}')) | Out-Null; $n.Item(1).AppendChild($t.CreateTextNode('${message}')) | Out-Null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('ACP Hub').Show([Windows.UI.Notifications.ToastNotification]::new($t))`);
      return;
    }
    case "volume": {
      // 0~100 단계를 WScript.Shell 키 이벤트로 근사 조정 (외부 모듈 불필요)
      const steps = Math.round(Number(a.level) / 2);
      await ps(`$w = New-Object -ComObject WScript.Shell; 1..50 | ForEach-Object { $w.SendKeys([char]174) }; 1..${steps} | ForEach-Object { $w.SendKeys([char]175) }`);
      return;
    }
    case "brightness":
      await ps(`(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, ${Number(a.level)})`);
      return;
    case "media": {
      const keyMap: Record<string, number> = { play_pause: 179, next: 176, prev: 177, mute: 173 };
      const code = keyMap[String(a.command)] ?? 179;
      await ps(`(New-Object -ComObject WScript.Shell).SendKeys([char]${code})`);
      return;
    }
    case "lock_screen":
      await ps(`rundll32.exe user32.dll,LockWorkStation`);
      return;
    case "clipboard_set":
      await ps(`Set-Clipboard -Value '${psEscape(String(a.text))}'`);
      return;
    case "clipboard_get":
      return clip((await ps(`Get-Clipboard -Raw`)).stdout);
    case "shell": {
      try {
        const r = await exec("powershell.exe", ["-NoProfile", "-Command", String(a.command)], {
          cwd: String(a.cwd), timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        });
        return clip(`${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`.trim());
      } catch (e) {
        const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
        return clip(`[exit ${err.code ?? "?"}] ${err.stdout ?? ""}${err.stderr ? `\n[stderr]\n${err.stderr}` : ""}`.trim() || err.message);
      }
    }
    case "ui_tree": {
      const limit = Number(a.maxElements ?? 50);
      const uiaScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FocusedElement
if (-not $root) { $root = [System.Windows.Automation.AutomationElement]::RootElement }
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
while ($root -and $walker.GetParent($root) -and $walker.GetParent($root) -ne [System.Windows.Automation.AutomationElement]::RootElement) {
  $root = $walker.GetParent($root)
}
$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$els = @()
for ($i = 0; $i -lt $all.Count -and $els.Count -lt ${limit}; $i++) {
  $e = $all.Item($i)
  $n = $e.Current.Name
  $t = $e.Current.ControlType.ProgrammaticName -replace '^ControlType\\.',''
  if ($n -and $t -match 'Button|Edit|Hyperlink|MenuItem|CheckBox|TabItem|ComboBox|Text') {
    $r = $e.Current.BoundingRectangle
    $els += @{ role = $t; name = $n.Substring(0, [Math]::Min(80, $n.Length)); x = [int]($r.X + $r.Width/2); y = [int]($r.Y + $r.Height/2) }
  }
}
@{ app = $root.Current.Name; window = $root.Current.Name; elements = $els } | ConvertTo-Json -Depth 4 -Compress
`;
      return (await ps(uiaScript, 15_000)).stdout.trim();
    }
    case "screenshot": {
      const tmp = path.join(os.tmpdir(), `acphub-screen-${Date.now()}.png`);
      try {
        await ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('${psEscape(tmp)}',[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()`);
        return fs.readFileSync(tmp).toString("base64");
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
    }
    case "pilot_click": {
      const targetName = psEscape(String(a.element ?? ""));
      if (targetName) {
        await ps(`
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '${targetName}')
$el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
if (-not $el) { throw '요소를 찾지 못했습니다: ${targetName}' }
$pat = $null
if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke() }
else { throw '클릭할 수 없는 요소입니다.' }
`);
        return `clicked:${targetName}`;
      }
      const x = Number(a.x);
      const y = Number(a.y);
      await ps(`Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, int i);' -Name U32 -Namespace W; [W.U32]::SetCursorPos(${x},${y}); [W.U32]::mouse_event(2,0,0,0,0); [W.U32]::mouse_event(4,0,0,0,0)`);
      return `clicked:${x},${y}`;
    }
    case "pilot_type": {
      const escaped = psEscape(String(a.text ?? "")).replace(/([+^%~(){}[\]])/g, "{$1}");
      await ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped}')`);
      return `typed:${String(a.text ?? "").length}`;
    }
    case "shortcut":
    case "applescript":
      throw new Error(`${request.action}은(는) macOS 전용 동작입니다.`);
  }
}

/** macOS + Windows 크로스플랫폼 데스크톱 제어 생성기 */
export function systemDesktopControl(
  folderPath: MacControl["folderPath"],
  opts: { captureScreenFallback?: () => Promise<string | undefined> } = {},
): MacControl {
  return {
    folderPath,
    async execute(request, resolvedFolder) {
      if (process.platform === "win32") {
        return executeWindows(request, resolvedFolder);
      }
      if (process.platform !== "darwin") {
        throw new Error(`지원하지 않는 OS입니다: ${process.platform}`);
      }
      const options = { timeout: 10_000, maxBuffer: 16_384 };
      const a = request.args ?? {};
      const osa = (script: string, ...args: string[]) => exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...args], options);
      switch (request.action) {
        case "open_app": await exec("/usr/bin/open", ["-a", String(a.name)], options); return;
        case "focus_app": await osa(jxa.focus, String(a.name)); return;
        case "quit_app": await osa(jxa.quit, String(a.name)); return;
        case "open_url": await exec("/usr/bin/open", [String(a.url)], options); return;
        case "reveal": await exec("/usr/bin/open", ["-R", String(a.path)], options); return;
        case "shortcut": {
          const r = await exec("/usr/bin/shortcuts", ["run", String(a.name)], { timeout: 120_000, maxBuffer: 1024 * 1024 });
          return clip(r.stdout.trim());
        }
        case "notify": await osa(jxa.notify, String(a.title), String(a.message)); return;
        case "volume": await exec("/usr/bin/osascript", ["-e", `set volume output volume ${Number(a.level)}`], options); return;
        case "brightness": {
          const frac = (Number(a.level) / 100).toFixed(2);
          // brightness CLI가 있으면 우선 사용, 없으면 AppleScript 키 이벤트 안내
          try {
            await exec("brightness", [frac], options);
          } catch {
            const key = Number(a.level) >= 50 ? 144 : 145;
            await exec("/usr/bin/osascript", ["-e", `tell application "System Events" to key code ${key}`], options);
          }
          return;
        }
        case "media": {
          const cmd = String(a.command);
          if (cmd === "mute") {
            await exec("/usr/bin/osascript", ["-e", "set volume output muted (not (output muted of (get volume settings)))"], options);
            return;
          }
          const musicAction = cmd === "play_pause" ? "playpause" : cmd === "next" ? "next track" : "previous track";
          await exec("/usr/bin/osascript", ["-e", `tell application "Music" to ${musicAction}`], options).catch(async () => {
            // Music 앱이 없을 경우 미디어 키 폴백
            const keyCode = cmd === "play_pause" ? 49 : cmd === "next" ? 124 : 123;
            await exec("/usr/bin/osascript", ["-e", `tell application "System Events" to key code ${keyCode}`], options);
          });
          return;
        }
        case "lock_screen":
          await exec("/usr/bin/osascript", ["-e", 'tell application "System Events" to keystroke "q" using {control down, command down}'], options);
          return;
        case "clipboard_set": await osa(jxa.clipSet, String(a.text)); return;
        case "clipboard_get": return clip((await exec("/usr/bin/pbpaste", [], { ...options, maxBuffer: 1024 * 1024 })).stdout);
        case "applescript": {
          const r = await exec("/usr/bin/osascript", ["-e", String(a.script)], { timeout: 60_000, maxBuffer: 1024 * 1024 });
          return clip(r.stdout.trim());
        }
        case "shell": {
          try {
            const r = await exec(process.env.SHELL || "/bin/zsh", ["-lc", String(a.command)], { cwd: String(a.cwd), timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
            return clip(`${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`.trim());
          } catch (e) {
            const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
            return clip(`[exit ${err.code ?? "?"}] ${err.stdout ?? ""}${err.stderr ? `\n[stderr]\n${err.stderr}` : ""}`.trim() || err.message);
          }
        }
        case "ui_tree": {
          const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa.uiTree, String(a.maxElements ?? 50)], { timeout: 12_000, maxBuffer: 512 * 1024 });
          return r.stdout.trim();
        }
        case "screenshot": {
          const tmp = path.join(os.tmpdir(), `acphub-screen-${Date.now()}.jpg`);
          try {
            await exec("/usr/sbin/screencapture", ["-x", "-t", "jpg", tmp], { timeout: 10_000 });
            if (fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
              return fs.readFileSync(tmp).toString("base64");
            }
          } catch {
            /* screencapture 실패 시 Electron desktopCapturer 폴백 시도 */
          } finally {
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          }
          const fallbackB64 = await opts.captureScreenFallback?.().catch(() => undefined);
          if (fallbackB64) return fallbackB64;
          throw new Error("화면 캡처 실패: macOS 시스템 설정 → 개인정보 보호 및 보안 → 화면 및 시스템 오디오 녹음에서 ACP Hub(또는 터미널/Electron)를 허용해 주세요.");
        }
        case "pilot_click": {
          const hasXY = typeof a.x === "number" && typeof a.y === "number" && a.x >= 0 && a.y >= 0;
          if (a.element) {
            try {
              const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa.pilotClick, String(a.element)], options);
              return r.stdout.trim();
            } catch (e) {
              if (!hasXY) throw e;
            }
          }
          if (hasXY) {
            const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa.pilotClickXY, String(a.x), String(a.y)], options);
            return r.stdout.trim();
          }
          throw new Error("클릭할 요소 이름(element) 또는 좌표(x, y)를 지정하세요.");
        }
        case "pilot_type": {
          const txt = String(a.text ?? "");
          // 한글/유니코드는 System Events keystroke가 누락하므로 클립보드 백업+Cmd+V 방식 사용
          const script = /[^\x20-\x7e]/.test(txt) ? jxa.pilotPaste : jxa.pilotType;
          const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, txt], options);
          return r.stdout.trim();
        }
        default: break;
      }
      if (request.action === "folder") {
        if (!resolvedFolder) throw new Error("먼저 프로젝트를 선택하세요.");
        await exec("/usr/bin/open", [resolvedFolder], options);
        return;
      }
      if (request.action === "open") {
        await exec("/usr/bin/open", ["-b", request.bundle!], options);
        return;
      }
      const { stdout } = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", focusApp, request.bundle!], options);
      if (stdout.trim() === "not-running") throw new Error("앱이 실행 중이 아닙니다. 먼저 앱 열기를 사용하세요.");
      if (stdout.trim() !== "ok") throw new Error("macOS가 앱 상태 변경을 완료하지 못했습니다.");
    },
  };
}

/** 하위 호환 별칭 (기존 코드·테스트 호환 유지) */
export const systemMacControl = systemDesktopControl;
