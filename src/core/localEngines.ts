import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";

/**
 * 로컬 AI 엔진 스위치 (Glimmer 1.5 LLM · 3D 스튜디오)
 * - 허브에서 켠 프로세스만 끈다. 터미널에서 직접 켠 것은 "external"로 표시만 한다.
 * - 32GB 메모리 기준으로 한 번에 하나만 실행한다.
 */

export type EngineId = "glimmer" | "studio3d";
export type EngineState = "missing" | "stopped" | "starting" | "running" | "external" | "stopping" | "error";

export interface EngineStatus {
  id: EngineId;
  name: string;
  description: string;
  state: EngineState;
  port: number;
  /** 브라우저로 열 화면이 있는 엔진만 */
  openUrl?: string;
  startedAt?: number;
  error?: string;
}

export interface EngineDef {
  id: EngineId;
  name: string;
  description: string;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  port: number;
  openUrl?: string;
  startTimeoutMs: number;
  /** 포트에 응답하는 것이 정말 이 엔진인지 확인한다 (8000번은 다른 개발 서버도 자주 쓴다) */
  probe: () => Promise<boolean>;
}

const PROBE_TIMEOUT_MS = 1500;

export function defaultEngineDefs(home = os.homedir()): EngineDef[] {
  const muse = path.join(home, "muse");
  const lab = path.join(home, "image-to-3dlab");
  return [
    {
      id: "glimmer",
      name: "Glimmer 1.5",
      description: "로컬 LLM. 켜져 있는 동안 허브의 로컬 답변을 Ollama 대신 맡습니다.",
      command: path.join(muse, ".venv", "bin", "muse-inference"),
      args: ["serve", "--host", "127.0.0.1", "--port", "8000", "--context", "32768", "--concurrency", "2", "--prefix-cache-entries", "2"],
      cwd: muse,
      port: 8000,
      startTimeoutMs: 300_000,
      probe: async () => {
        const res = await fetch("http://127.0.0.1:8000/v1/models", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        if (!res.ok) return false;
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        return Boolean(data.data?.some((m) => /^glimmer/i.test(m.id ?? "")));
      },
    },
    {
      id: "studio3d",
      name: "3D 스튜디오",
      description: "이미지 한 장을 3D 모델로 변환합니다 (Pixal3D). 직접 켤 필요 없이 이미지를 고르면 알아서 켜지고 꺼집니다.",
      command: path.join(lab, ".venv", "bin", "python"),
      args: ["viewer/serve.py", "--host", "127.0.0.1", "--port", "8777", "--no-browser"],
      cwd: lab,
      env: { DO_NOT_TRACK: "1" },
      port: 8777,
      openUrl: "http://127.0.0.1:8777/viewer/studio.html",
      startTimeoutMs: 90_000,
      probe: async () => (await fetch("http://127.0.0.1:8777/viewer/studio.html", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })).ok,
    },
  ];
}

export interface EngineHooks {
  onChange?: (list: EngineStatus[]) => void;
  onReady?: (status: EngineStatus) => void;
  onFailed?: (status: EngineStatus) => void;
  /** 모델을 올리기 전에 메모리를 비우는 작업 (Ollama 모델 내리기) */
  beforeStart?: () => Promise<void>;
  /** Glimmer를 안 쓴 지 몇 분 지나면 끌지. 0이면 끄지 않는다. */
  idleMinutes?: () => number;
  onIdleOff?: (status: EngineStatus, minutes: number) => void;
}

interface Entry {
  def: EngineDef;
  state: EngineState;
  pid?: number;
  child?: ChildProcess;
  startedAt?: number;
  error?: string;
  /** 마지막으로 쓴 시각과 거기까지 읽은 로그 위치 (자동 끄기) */
  lastUsed: number;
  logPos: number;
  /** 시작·종료할 때마다 올라가며, 이전 시도의 늦은 콜백을 무시하는 데 쓴다 */
  epoch: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 프로세스 그룹 전체에 신호를 보낸다 (이미 끝났으면 무시) */
function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    /* 이미 종료됨 */
  }
}

function commandLine(pid: number): Promise<string> {
  return new Promise((resolve) => {
    execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], { timeout: 3000 }, (err, out) => resolve(err ? "" : String(out)));
  });
}

export class LocalEngines {
  private readonly entries = new Map<EngineId, Entry>();
  private readonly dir: string;
  private readonly pidFile: string;
  private queue: Promise<unknown> = Promise.resolve();
  private watchTimer?: NodeJS.Timeout;
  private closing = false;

  constructor(
    dataDir: string,
    private readonly hooks: EngineHooks = {},
    defs: EngineDef[] = defaultEngineDefs(),
    private readonly pollMs = 1000,
    private readonly stopGraceMs = 10_000,
  ) {
    this.dir = path.join(dataDir, "engines");
    this.pidFile = path.join(this.dir, "pids.json");
    for (const def of defs) this.entries.set(def.id, { def, state: this.installed(def) ? "stopped" : "missing", epoch: 0, lastUsed: Date.now(), logPos: 0 });
  }

  list(): EngineStatus[] {
    return [...this.entries.values()].map((e) => this.toStatus(e));
  }

  isOn(id: EngineId): boolean {
    const s = this.entries.get(id)?.state;
    return s === "running" || s === "external";
  }

  /** 허브가 직접 켠 엔진이 남아 있는지 */
  hasOwned(): boolean {
    return [...this.entries.values()].some((e) => e.pid !== undefined);
  }

  /** 앱이 켜진 동안 밖에서 켜고 끈 상태를 따라간다 */
  startWatch(intervalMs = 15_000) {
    clearInterval(this.watchTimer);
    void this.refresh();
    this.watchTimer = setInterval(() => void this.refresh().then(() => this.checkIdle()), intervalMs);
    this.watchTimer.unref?.();
  }

  stopWatch() {
    clearInterval(this.watchTimer);
  }

  /** 실제 포트·프로세스를 보고 상태를 맞춘다 */
  async refresh(): Promise<EngineStatus[]> {
    await Promise.all([...this.entries.values()].map((e) => this.refreshEntry(e)));
    return this.list();
  }

  /**
   * 엔진을 켠다. 프로세스를 띄운 시점에 돌아오고, 준비 완료는 onReady로 알린다.
   * 다른 엔진이 켜져 있으면 switchOver일 때만 끄고 넘어간다 (3D 생성 중인 작업이 날아갈 수 있어서).
   */
  start(id: EngineId, opts: { switchOver?: boolean } = {}): Promise<EngineStatus> {
    return this.enqueue(async () => {
      const entry = this.must(id);
      if (this.closing) throw new Error("허브를 종료하는 중입니다.");
      if (!this.installed(entry.def)) {
        this.set(entry, "missing");
        throw new Error(`${entry.def.name}이(가) 설치되어 있지 않습니다 (${entry.def.command}).`);
      }
      await this.refresh();
      if (entry.state === "running" || entry.state === "external" || entry.state === "starting") return this.toStatus(entry);

      for (const other of this.entries.values()) {
        if (other === entry) continue;
        if (other.state === "external") throw new Error(`${other.def.name}이(가) 터미널에서 켜져 있습니다. 그 창에서 Ctrl+C로 끈 뒤 다시 켜 주세요.`);
        if (other.pid === undefined) continue;
        if (!opts.switchOver) throw new Error(`${other.def.name}이(가) 켜져 있습니다. 메모리 때문에 하나만 켤 수 있으니 먼저 꺼 주세요.`);
        await this.stopEntry(other);
      }
      if (await this.portBusy(entry.def.port)) {
        throw new Error(`${entry.def.port}번 포트를 다른 프로그램이 쓰고 있어 ${entry.def.name}을(를) 켤 수 없습니다.`);
      }
      await this.hooks.beforeStart?.().catch(() => undefined);
      this.spawnEntry(entry);
      return this.toStatus(entry);
    });
  }

  /** 켜고 쓸 수 있을 때까지 기다린다 */
  async ensure(id: EngineId): Promise<void> {
    await this.start(id, { switchOver: true });
    const entry = this.must(id);
    while (entry.state === "starting") await sleep(Math.min(this.pollMs, 200));
    if (!this.isOn(id)) throw new Error(entry.error ? `${entry.def.name}: ${entry.error}` : `${entry.def.name}이(가) 꺼졌습니다.`);
  }

  /** 허브가 켠 엔진 (터미널에서 켠 것은 제외) */
  current(): EngineId | undefined {
    return [...this.entries.values()].find((e) => e.pid !== undefined && e.state !== "stopping")?.def.id;
  }

  /** 오래 안 쓴 Glimmer를 끈다. 3D 스튜디오는 만들 때만 모델을 올리므로 대상이 아니다. */
  async checkIdle(now = Date.now()): Promise<void> {
    const minutes = this.hooks.idleMinutes?.() ?? 0;
    const e = this.entries.get("glimmer");
    if (!e || e.state !== "running" || e.pid === undefined) return;
    if (this.usedSinceLastCheck(e)) e.lastUsed = now;
    if (minutes <= 0 || now - e.lastUsed < minutes * 60_000) return;
    await this.stop("glimmer");
    this.hooks.onIdleOff?.(this.toStatus(e), minutes);
  }

  stop(id: EngineId): Promise<EngineStatus> {
    return this.enqueue(async () => {
      const entry = this.must(id);
      if (entry.pid === undefined) await this.refreshEntry(entry);
      if (entry.state === "external") throw new Error(`${entry.def.name}은(는) 터미널에서 켠 것이라 허브가 끄지 않습니다. 그 창에서 Ctrl+C로 꺼 주세요.`);
      await this.stopEntry(entry);
      return this.toStatus(entry);
    });
  }

  /** 앱 종료용: 허브가 켠 엔진을 모두 끈다 */
  async stopAll(): Promise<void> {
    this.closing = true;
    this.stopWatch();
    await this.enqueue(async () => {
      await Promise.all([...this.entries.values()].map((e) => this.stopEntry(e)));
    });
  }

  readLog(id: EngineId, maxBytes = 6000): string {
    try {
      const file = this.logFile(this.must(id).def.id);
      const size = fs.statSync(file).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, "r");
      try {
        fs.readSync(fd, buf, 0, len, size - len);
      } finally {
        fs.closeSync(fd);
      }
      // 터미널 색상 코드 제거
      return buf.toString("utf8").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trim();
    } catch {
      return "";
    }
  }

  // ───────── 내부 ─────────

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private must(id: EngineId): Entry {
    const e = this.entries.get(id);
    if (!e) throw new Error(`알 수 없는 엔진입니다: ${String(id)}`);
    return e;
  }

  private installed(def: EngineDef): boolean {
    return fs.existsSync(def.command) && fs.existsSync(def.cwd);
  }

  private logFile(id: EngineId) {
    return path.join(this.dir, `${id}.log`);
  }

  private toStatus(e: Entry): EngineStatus {
    const { id, name, description, port, openUrl } = e.def;
    return { id, name, description, state: e.state, port, openUrl, startedAt: e.startedAt, error: e.error };
  }

  private set(e: Entry, state: EngineState, error?: string) {
    if (e.state === state && e.error === error) return;
    e.state = state;
    e.error = error;
    this.hooks.onChange?.(this.list());
  }

  private async probe(def: EngineDef): Promise<boolean> {
    try {
      return await def.probe();
    } catch {
      return false;
    }
  }

  private async portBusy(port: number): Promise<boolean> {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return true;
    } catch (e) {
      const code = ((e as Error).cause as NodeJS.ErrnoException | undefined)?.code;
      return code !== "ECONNREFUSED";
    }
  }

  /** 서버 로그의 새 부분에 답변 요청이 있었는지 (Open WebUI 등 허브 밖의 사용도 잡는다) */
  private usedSinceLastCheck(e: Entry): boolean {
    try {
      const file = this.logFile(e.def.id);
      const size = fs.statSync(file).size;
      const from = size < e.logPos ? 0 : e.logPos;
      e.logPos = size;
      if (size === from) return false;
      const len = Math.min(size - from, 1_000_000);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, "r");
      try {
        fs.readSync(fd, buf, 0, len, size - len);
      } finally {
        fs.closeSync(fd);
      }
      return buf.includes("/v1/chat/completions");
    } catch {
      return true; // 확인할 수 없으면 쓰는 중으로 본다
    }
  }

  private savedPids(): Partial<Record<EngineId, number>> {
    return readJson<Partial<Record<EngineId, number>>>(this.pidFile, {});
  }

  private savePid(id: EngineId, pid: number | undefined) {
    const pids = this.savedPids();
    if (pid === undefined) delete pids[id];
    else pids[id] = pid;
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.pidFile, pids);
  }

  private async refreshEntry(e: Entry) {
    if (e.state === "starting" || e.state === "stopping") return;
    const epoch = e.epoch;
    if (e.pid !== undefined) {
      // 허브 재시작 뒤 이어받은 프로세스는 exit 이벤트가 없어 직접 확인한다
      if (!e.child && !processAlive(e.pid)) {
        this.savePid(e.def.id, undefined);
        e.pid = e.startedAt = undefined;
        this.set(e, "stopped");
      }
      return;
    }
    if (!this.installed(e.def)) return this.set(e, "missing");
    const up = await this.probe(e.def);
    if (epoch !== e.epoch || e.pid !== undefined) return;
    if (!up) {
      if (e.state !== "error") this.set(e, "stopped");
      return;
    }
    // 허브가 비정상 종료됐을 때 남은 프로세스면 이어받아 끌 수 있게 한다
    const saved = this.savedPids()[e.def.id];
    const mine = saved !== undefined && processAlive(saved) && (await commandLine(saved)).includes(e.def.args.join(" "));
    if (epoch !== e.epoch || e.pid !== undefined) return;
    if (mine) {
      e.pid = saved;
      e.lastUsed = Date.now();
      this.set(e, "running");
    } else {
      this.set(e, "external");
    }
  }

  private spawnEntry(e: Entry) {
    fs.mkdirSync(this.dir, { recursive: true });
    const log = fs.openSync(this.logFile(e.def.id), "w");
    const epoch = ++e.epoch;
    let child: ChildProcess;
    try {
      child = spawn(e.def.command, e.def.args, {
        cwd: e.def.cwd,
        env: { ...process.env, PYTHONUNBUFFERED: "1", ...e.def.env },
        stdio: ["ignore", log, log],
        detached: true, // 자식까지 한 그룹으로 묶어 끌 때 남기지 않는다
      });
    } finally {
      fs.closeSync(log);
    }
    e.child = child;
    e.pid = child.pid;
    e.startedAt = e.lastUsed = Date.now();
    e.logPos = 0;
    if (child.pid !== undefined) this.savePid(e.def.id, child.pid);
    this.set(e, "starting");

    const ended = (reason: string) => {
      if (epoch !== e.epoch) return;
      const pid = e.pid;
      e.epoch++;
      e.child = e.pid = e.startedAt = undefined;
      if (pid !== undefined) signalGroup(pid, "SIGKILL"); // 본체만 죽고 남은 작업 프로세스 정리
      this.savePid(e.def.id, undefined);
      this.set(e, "error", reason);
      this.hooks.onFailed?.(this.toStatus(e));
    };
    child.once("error", (err) => ended(`실행 실패: ${err.message}`));
    child.once("exit", (code, signal) => ended(`예기치 않게 종료됨 (${signal ?? `코드 ${code}`})`));
    void this.waitReady(e, epoch);
  }

  private async waitReady(e: Entry, epoch: number) {
    const deadline = Date.now() + e.def.startTimeoutMs;
    while (epoch === e.epoch && e.state === "starting") {
      if (await this.probe(e.def)) {
        if (epoch !== e.epoch || e.state !== "starting") return;
        this.set(e, "running");
        e.lastUsed = Date.now();
        this.hooks.onReady?.(this.toStatus(e));
        return;
      }
      if (Date.now() > deadline) {
        await this.enqueue(async () => {
          if (epoch !== e.epoch) return;
          await this.stopEntry(e);
          this.set(e, "error", `${Math.round(e.def.startTimeoutMs / 1000)}초 안에 준비되지 않아 껐습니다.`);
          this.hooks.onFailed?.(this.toStatus(e));
        });
        return;
      }
      await sleep(this.pollMs);
    }
  }

  private async stopEntry(e: Entry) {
    const pid = e.pid;
    if (pid === undefined) {
      if (e.state === "error") this.set(e, "stopped");
      return;
    }
    e.epoch++; // 이후의 exit 이벤트는 정상 종료로 취급
    this.set(e, "stopping");
    // 본체에만 먼저 알려 스스로 정리하게 하고, 끝나면 남은 그룹을 정리한다
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* 이미 종료됨 */
    }
    const deadline = Date.now() + this.stopGraceMs;
    while (this.alive(e, pid) && Date.now() < deadline) await sleep(100);
    signalGroup(pid, "SIGKILL");
    e.child = e.pid = e.startedAt = undefined;
    this.savePid(e.def.id, undefined);
    this.set(e, "stopped");
  }

  private alive(e: Entry, pid: number): boolean {
    if (e.child) return e.child.exitCode === null && e.child.signalCode === null;
    return processAlive(pid);
  }
}

/** Ollama가 메모리에 올려 둔 모델을 내린다. 설치된 모델은 지우지 않는다. */
export async function unloadOllamaModels(baseUrl: string): Promise<string[]> {
  const base = baseUrl.replace(/\/$/, "");
  if (!base) return [];
  try {
    const res = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const names = (data.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    await Promise.all(
      names.map((model) =>
        fetch(`${base}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, keep_alive: 0 }),
          signal: AbortSignal.timeout(10_000),
        }).then((r) => r.arrayBuffer()),
      ),
    );
    return names;
  } catch {
    return [];
  }
}

/** "글리머 켜줘", "3D 스튜디오 꺼줘", "로컬 엔진 상태" */
export function parseEngineText(input: string): { action: "start" | "stop"; engine: EngineId } | { action: "status" } | undefined {
  const text = input.normalize("NFC").trim().replace(/[.!?。]+$/, "");
  if (/^로컬\s*(?:ai\s*)?엔진(?:\s*상태)?(?:\s*(?:보여|알려)\s*(?:줘|주세요))?$/i.test(text)) return { action: "status" };
  const m = text.match(
    /^(?:(글리머|글리머\s*1\.5|glimmer(?:\s*1\.5)?)|(3d\s*(?:스튜디오|툴|제작|생성기?)|픽살\s*3d|pixal\s*3d))(?:을|를)?\s*(켜|시작|실행|꺼|종료|중지)(?:\s*(?:해\s*)?(?:줘|주세요)|해)?$/i,
  );
  if (!m) return undefined;
  return { action: /^(?:켜|시작|실행)$/.test(m[3]) ? "start" : "stop", engine: m[1] ? "glimmer" : "studio3d" };
}
