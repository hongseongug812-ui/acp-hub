import { BrowserWindow, screen, systemPreferences, type Point, type Rectangle } from "electron";
import * as path from "node:path";
import type { MacControl, MacRequest } from "../core/mac.js";
import type { UiElement } from "../core/pilot.js";

const size = 160;
const visibleActions = new Set<MacRequest["action"]>([
  "open", "focus", "folder", "open_app", "focus_app", "quit_app", "open_url", "reveal",
  "shortcut", "volume", "brightness", "media", "pilot_click", "pilot_type",
]);

function fit(point: Point, area: Rectangle): Point {
  return {
    x: Math.round(Math.max(area.x, Math.min(point.x, area.x + area.width - size))),
    y: Math.round(Math.max(area.y, Math.min(point.y, area.y + area.height - size))),
  };
}

/** 이미 승인 검사를 통과한 OS 동작만 시각화한다. 입력 내용과 화면 텍스트는 창에 전달하지 않는다. */
export class SentinelFlight {
  private overlay?: BrowserWindow;
  private loading?: Promise<BrowserWindow>;
  private animation?: NodeJS.Timeout;
  private sequence = 0;

  constructor(
    private readonly main: () => BrowserWindow | null,
    private readonly elements: () => UiElement[],
  ) {}

  observe(desktop: MacControl, enabled: () => boolean): MacControl {
    return {
      folderPath: desktop.folderPath,
      execute: (request, folder) => {
        if (request.action === "screenshot" || request.action === "lock_screen") this.stop();
        if (enabled() && visibleActions.has(request.action)) {
          // 창이 준비되는 동안에도 실제 동작과 긴급 중단은 지연시키지 않는다.
          const id = ++this.sequence;
          void this.fly(request, id).catch(() => {
            if (id === this.sequence) this.stop();
          });
        }
        return desktop.execute(request, folder);
      },
    };
  }

  private target(request: MacRequest): Point {
    if (request.action === "pilot_click") {
      const { x, y, element } = request.args ?? {};
      if (typeof element === "string" && element) {
        const label = element.toLowerCase();
        const match = this.elements().find(item => item.name?.toLowerCase().includes(label));
        if (match && Number.isFinite(match.x) && Number.isFinite(match.y)) {
          return { x: match.x!, y: match.y! };
        }
      }
      if (typeof x === "number" && typeof y === "number" && x >= 0 && y >= 0 && Number.isFinite(x + y)) {
        return { x, y };
      }
    }
    return screen.getCursorScreenPoint();
  }

  private async createOverlay() {
    const overlay = new BrowserWindow({
      show: false, width: size, height: size, frame: false, transparent: true,
      hasShadow: false, focusable: false, resizable: false, skipTaskbar: true,
      alwaysOnTop: true, backgroundColor: "#00000000",
      webPreferences: {
        preload: path.join(__dirname, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      },
    });
    this.overlay = overlay;
    overlay.setIgnoreMouseEvents(true);
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    overlay.webContents.on("will-navigate", event => event.preventDefault());
    overlay.on("closed", () => {
      if (this.overlay === overlay) this.stop();
    });
    await overlay.loadFile(path.join(__dirname, "..", "renderer", "sentinel-flight.html"));
    return overlay;
  }

  private async fly(request: MacRequest, id: number) {
    const point = this.target(request);
    const area = screen.getDisplayNearestPoint(point).workArea;
    const right = point.x < area.x + area.width / 2;
    const destination = fit({
      x: point.x + (right ? 32 : -size - 32),
      y: point.y - size * .8,
    }, area);
    const main = this.main();
    const bounds = main?.isVisible() && main.isFocused() ? main.getContentBounds() : area;
    const origin = fit({
      x: bounds.x + (bounds.width - size) / 2,
      y: bounds.y + (bounds.height - size) / 2,
    }, area);
    const overlay = await (this.loading ??= this.createOverlay());
    if (id !== this.sequence || overlay.isDestroyed()) return;
    clearInterval(this.animation);
    const continuing = overlay.isVisible();
    const from = continuing ? fit(overlay.getBounds(), area) : origin;
    const reduced = systemPreferences.getAnimationSettings().prefersReducedMotion;
    overlay.webContents.send("hub:event", { type: "flight", direction: right ? -1 : 1, typing: request.action === "pilot_type" });
    const initial = reduced ? destination : from;
    overlay.setPosition(initial.x, initial.y);
    overlay.setOpacity(reduced || continuing ? 1 : 0);
    overlay.showInactive();
    if (main && !main.isDestroyed()) main.webContents.send("hub:event", { type: "sentinelFlight", active: true });

    const start = performance.now();
    const duration = 530;
    const returnAt = 1800;
    let arrived = reduced;
    this.animation = setInterval(() => {
      if (id !== this.sequence || overlay.isDestroyed()) return;
      const elapsed = performance.now() - start;
      const returning = elapsed > returnAt;
      if (elapsed >= returnAt + duration || (reduced && returning)) {
        this.stop();
        return;
      }
      if (arrived && !returning) return;
      const t = Math.min(1, (returning ? elapsed - returnAt : elapsed) / duration);
      if (t === 1) arrived = true;
      const a = returning ? destination : from;
      const b = returning ? origin : destination;
      const ease = t * t * (3 - 2 * t);
      const lift = Math.sin(t * Math.PI) * 65;
      const pos = fit({ x: a.x + (b.x - a.x) * ease, y: a.y + (b.y - a.y) * ease - lift }, area);
      overlay.setPosition(pos.x, pos.y);
      if (returning || !continuing) overlay.setOpacity(Math.min(1, (returning ? 1 - t : t) * 3));
    }, 1000 / 60);
  }

  stop() {
    this.sequence++;
    clearInterval(this.animation);
    const overlay = this.overlay;
    if (!overlay && !this.loading) return;
    this.overlay = undefined;
    this.loading = undefined;
    if (overlay && !overlay.isDestroyed()) overlay.destroy();
    const main = this.main();
    if (main && !main.isDestroyed()) main.webContents.send("hub:event", { type: "sentinelFlight", active: false });
  }
}
