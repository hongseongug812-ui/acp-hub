import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { powerMonitor } from "electron";
import type { ActivitySnapshot } from "../core/assistant.js";

const exec = promisify(execFile);
const frontmost = `
ObjC.import("AppKit");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
JSON.stringify({ pid: app.processIdentifier, name: ObjC.unwrap(app.localizedName), bundle: ObjC.unwrap(app.bundleIdentifier) });
`;

const winFrontmost = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinFG { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); }'
$h = [WinFG]::GetForegroundWindow()
$pidOut = 0
[WinFG]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null
$p = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
if ($p) { @{ pid = $p.Id; name = $p.ProcessName; bundle = $p.ProcessName } | ConvertTo-Json -Compress }
`;

export class DesktopActivity {
  private snapshot: ActivitySnapshot = { enabled: false, phase: "unknown" };
  private watch?: NodeJS.Timeout;
  private request?: AbortController;
  private locked = false;
  private lastApp?: { name: string; bundle: string };

  constructor(private readonly publish: (snapshot: ActivitySnapshot) => void) {}

  get current() { return this.snapshot; }
  get previousApp() { return this.snapshot.enabled && !this.locked ? this.lastApp : undefined; }

  start(enabled: boolean) {
    powerMonitor.on("lock-screen", this.onLock);
    powerMonitor.on("unlock-screen", this.onUnlock);
    powerMonitor.on("suspend", this.onLock);
    powerMonitor.on("resume", this.onUnlock);
    this.setEnabled(enabled);
  }

  setEnabled(enabled: boolean) {
    clearInterval(this.watch);
    this.request?.abort();
    if (!enabled) this.lastApp = undefined;
    this.set({ enabled, phase: this.locked && enabled ? "locked" : "unknown" });
    if (enabled) {
      this.watch = setInterval(this.sample, 2000);
      void this.sample();
    }
  }

  stop() {
    clearInterval(this.watch);
    this.request?.abort();
    powerMonitor.off("lock-screen", this.onLock);
    powerMonitor.off("unlock-screen", this.onUnlock);
    powerMonitor.off("suspend", this.onLock);
    powerMonitor.off("resume", this.onUnlock);
  }

  sample = async () => {
    if (!this.snapshot.enabled || this.locked) return;
    const phase = powerMonitor.getSystemIdleState(90);
    if (phase === "locked") {
      this.request?.abort();
      this.set({ enabled: true, phase });
      return;
    }
    if (phase !== "active" || (process.platform !== "darwin" && process.platform !== "win32")) {
      this.request?.abort();
      this.set({ ...this.snapshot, phase });
      return;
    }
    if (this.request && !this.request.signal.aborted) return;
    const request = new AbortController();
    this.request = request;
    let appName = this.snapshot.appName;
    try {
      const { stdout } = process.platform === "darwin"
        ? await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", frontmost], {
            timeout: 1500, maxBuffer: 8192, signal: request.signal,
          })
        : await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", winFrontmost], {
            timeout: 2000, maxBuffer: 8192, signal: request.signal, windowsHide: true,
          });
      const result = JSON.parse(stdout || "{}");
      if (!request.signal.aborted && result.pid !== process.pid && typeof result.name === "string") {
        const name = String(result.name).trim().slice(0, 80);
        appName = name || undefined;
        if (name && typeof result.bundle === "string" && /^[a-z0-9][a-z0-9._-]{0,180}$/i.test(result.bundle)) {
          this.lastApp = { name, bundle: result.bundle };
        } else this.lastApp = undefined;
      }
    } catch {
      // 입력 대기 상태는 앱 이름 확인과 별도로 표시한다.
    } finally {
      if (this.request === request) this.request = undefined;
    }
    if (!request.signal.aborted && this.snapshot.enabled && !this.locked) this.set({ enabled: true, phase, appName });
  };

  private onLock = () => {
    this.locked = true;
    this.lastApp = undefined;
    this.request?.abort();
    if (this.snapshot.enabled) this.set({ enabled: true, phase: "locked" });
  };

  private onUnlock = () => {
    this.locked = false;
    void this.sample();
  };

  private set(next: ActivitySnapshot) {
    if (this.snapshot.enabled === next.enabled && this.snapshot.phase === next.phase && this.snapshot.appName === next.appName) return;
    this.snapshot = next;
    this.publish(next);
  }
}
