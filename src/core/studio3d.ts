import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";

/**
 * 이미지 → 3D 작업 관리 (AssetFurnace 스튜디오 API)
 * - 한 번에 하나씩 순서대로 만들고, 시작 전에 켜져 있던 엔진 상태로 되돌린다.
 * - 스튜디오를 직접 띄우지 않고 허브의 엔진 스위치를 거친다 (Glimmer와 동시에 올리지 않기 위해).
 */

export type Model3dState = "queued" | "starting" | "running" | "done" | "error" | "cancelled";

export interface Model3dOptions {
  /** prop: 소품(움직임 없음), character: 사람형 캐릭터(뼈대 + 동작) */
  kind?: "prop" | "character";
  /** game: 2만 면·2K, high: 5만 면·4K */
  quality?: "game" | "high";
  /** 캐릭터에 입힐 동작 id */
  move?: string;
}

/** AssetFurnace에 들어 있는 동작. 사람형 뼈대에만 맞는다. */
export const MODEL3D_MOVES: Record<string, string> = {
  idle: "대기", walk: "걷기", run_b: "가볍게 뛰기", sprint: "전력 질주", jump: "점프", wave_b: "손 흔들기",
  cheer: "환호", dance: "춤", robot_dance: "로봇 춤", sit_b: "앉기", sneak: "살금살금 걷기", zombie_walk: "좀비 걷기",
  fight_stance_b: "전투 자세", punch: "훅", one_two: "원투", kick: "발차기", roll: "구르기", hit_react: "맞기", death: "쓰러지기",
};

export interface Model3dJob {
  id: string;
  title: string;
  imagePath: string;
  kind: "prop" | "character";
  quality: "game" | "high";
  move?: string;
  /** 스튜디오 출력 폴더 기준 뼈대 모델 경로. 있으면 다른 동작을 더 만들 수 있다. */
  rigged?: string;
  state: Model3dState;
  /** 사람이 읽는 현재 단계 */
  step?: string;
  percent?: number;
  error?: string;
  note?: string;
  /** 완성된 .glb 경로 */
  file?: string;
  createdAt: number;
  finishedAt?: number;
}

/** 3D 작업이 엔진 스위치에서 필요로 하는 것만 */
export interface EngineControl {
  /** 허브가 켜 둔 엔진. 터미널에서 켠 것은 포함하지 않는다. */
  current(): "glimmer" | "studio3d" | undefined;
  /** 켜고 준비될 때까지 기다린다. 이미 켜져 있으면 바로 돌아온다. */
  ensure(id: "glimmer" | "studio3d"): Promise<void>;
  stop(id: "studio3d"): Promise<void>;
}

export interface Studio3dOptions {
  dataDir: string;
  /** 스튜디오가 결과를 쓰는 폴더 (~/image-to-3dlab/output) */
  outputDir: string;
  /** 완성본을 복사해 둘 폴더 */
  saveDir: () => string;
  engines: EngineControl;
  baseUrl?: string;
  pollMs?: number;
  onChange?: (jobs: Model3dJob[]) => void;
  onFinished?: (job: Model3dJob) => void;
}

interface Chain {
  id: string;
  status: "running" | "done" | "error" | "cancelled";
  current?: string | null;
  percent?: number | null;
  error?: string;
  note?: string;
  made?: Record<string, string>;
}

export const MODEL3D_IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp"];
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
/** 스튜디오는 다른 웹페이지의 위조 요청을 막으려고 로컬 도구에 이 헤더를 요구한다 */
const STUDIO_HEADERS = { "X-AssetFurnace-Client": "agent" };
const KEEP_JOBS = 50;
const MAX_POLL_FAILURES = 5;
const STEP_LABEL: Record<string, string> = { model: "모양 만드는 중", finished: "다듬는 중", rigged: "뼈대 넣는 중", animated: "동작 입히는 중" };
export const RIG_INSTALL_COMMAND = "cd ~/image-to-3dlab && .venv/bin/python scripts/bootstrap_autorig.py --yes";
const QUALITY = {
  game: { faces: 20_000, texture_size: 2048 },
  high: { faces: 50_000, high_detail: true, texture_size: 4096 },
};
const LIVE: Model3dState[] = ["queued", "starting", "running"];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class StudioError extends Error {
  constructor(message: string, readonly status: number, readonly needsBlender = false) {
    super(message);
  }
}

function safeName(text: string): string {
  return text.normalize("NFC").replace(/[^\p{L}\p{N}_ -]+/gu, "").trim().replace(/\s+/g, "-").slice(0, 60) || "model";
}

/** 만들 수 있는 이미지인지 확인하고 실제 경로를 돌려준다 */
export function checkModelImage(imagePath: string): string {
  if (!path.isAbsolute(imagePath)) throw new Error("이미지는 절대 경로로 지정해야 합니다.");
  if (!MODEL3D_IMAGE_EXTS.includes(path.extname(imagePath).toLowerCase())) throw new Error("PNG, JPG, WebP 이미지만 3D로 만들 수 있습니다.");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(imagePath);
  } catch {
    throw new Error(`이미지를 찾을 수 없습니다: ${imagePath}`);
  }
  if (!stat.isFile()) throw new Error("이미지 파일이 아닙니다.");
  if (stat.size === 0 || stat.size > MAX_IMAGE_BYTES) throw new Error("이미지는 40MB 이하여야 합니다.");
  return fs.realpathSync(imagePath);
}

export class Studio3dJobs {
  private jobs: Model3dJob[];
  private readonly file: string;
  private readonly base: string;
  private readonly pollMs: number;
  private worker?: Promise<void>;
  private closed = false;
  /** 묶음 작업이 끝나면 되돌릴 상태 */
  private restoreTo?: "glimmer" | "studio3d" | "off";
  private readonly chainIds = new Map<string, string>();

  constructor(private readonly opts: Studio3dOptions) {
    this.file = path.join(opts.dataDir, "models3d.json");
    this.base = (opts.baseUrl ?? "http://127.0.0.1:8777").replace(/\/$/, "");
    this.pollMs = opts.pollMs ?? 1500;
    const saved = readJson<Model3dJob[]>(this.file, []);
    this.jobs = (Array.isArray(saved) ? saved : []).map((j) =>
      LIVE.includes(j.state) ? { ...j, state: "error", step: undefined, percent: undefined, error: "허브가 종료되어 중단됐습니다." } : j,
    );
  }

  /** 최신순 */
  list(): Model3dJob[] {
    return structuredClone(this.jobs);
  }

  get busy(): boolean {
    return this.jobs.some((j) => LIVE.includes(j.state));
  }

  /** 캐릭터 모드에 필요한 자동 리깅이 설치돼 있는지 */
  get rigInstalled(): boolean {
    const root = path.join(path.dirname(this.opts.outputDir), "vendor", "SkinTokens");
    return fs.existsSync(path.join(root, ".venv", "bin", "python")) && fs.existsSync(path.join(root, "demo.py"));
  }

  create(imagePath: string, title = "", options: Model3dOptions = {}): Model3dJob {
    const real = checkModelImage(imagePath);
    const kind = options.kind === "character" ? "character" : "prop";
    return this.enqueue({
      title: title.trim().slice(0, 80) || path.basename(real, path.extname(real)),
      imagePath: real,
      kind,
      quality: options.quality === "high" ? "high" : "game",
      move: kind === "character" ? this.checkMove(options.move ?? "idle") : undefined,
    });
  }

  /** 이미 뼈대를 넣은 캐릭터에 다른 동작을 입힌 파일을 하나 더 만든다 */
  addMove(id: string, move: string): Model3dJob {
    const from = this.jobs.find((j) => j.id === id);
    if (!from?.rigged) throw new Error("뼈대가 있는 캐릭터에만 동작을 추가할 수 있습니다.");
    this.insideOutput(from.rigged);
    const base = from.title.replace(/ · [^·]+$/, "");
    return this.enqueue({ title: `${base} · ${MODEL3D_MOVES[this.checkMove(move)]}`, imagePath: from.imagePath, kind: "character", quality: from.quality, move, rigged: from.rigged });
  }

  private checkMove(move: string): string {
    if (!this.rigInstalled) throw new Error(`자동 리깅이 설치되어 있지 않습니다. 터미널에서 설치해 주세요: ${RIG_INSTALL_COMMAND}`);
    if (!Object.hasOwn(MODEL3D_MOVES, move)) throw new Error(`없는 동작입니다: ${move} (가능: ${Object.keys(MODEL3D_MOVES).join(", ")})`);
    return move;
  }

  private enqueue(input: Omit<Model3dJob, "id" | "state" | "createdAt">): Model3dJob {
    if (this.closed) throw new Error("허브를 종료하는 중입니다.");
    const job: Model3dJob = { ...input, id: randomUUID(), state: "queued", createdAt: Date.now() };
    const finished = this.jobs.filter((j) => !LIVE.includes(j.state)).slice(0, KEEP_JOBS - 1);
    this.jobs = [job, ...this.jobs.filter((j) => LIVE.includes(j.state) || finished.includes(j))];
    this.changed();
    this.startWorker();
    return structuredClone(job);
  }

  async cancel(id: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || !LIVE.includes(job.state)) return;
    this.finish(job, "cancelled");
    const chain = this.chainIds.get(id);
    if (chain) await this.cancelChain(chain);
  }

  /** 사용자가 엔진을 직접 끄거나 바꿀 때. 남은 작업을 모두 취소하고 엔진 상태도 되돌리지 않는다. */
  async cancelAll(): Promise<void> {
    this.restoreTo = undefined;
    await Promise.all(this.jobs.filter((j) => this.live(j)).map((j) => this.cancel(j.id)));
  }

  /** 사용자가 스튜디오 화면을 열었으면 작업이 끝나도 끄지 않는다 */
  keepStudioOn() {
    if (this.restoreTo) this.restoreTo = "studio3d";
  }

  /** 완성된 모델 파일 내용 (미리보기용) */
  readModel(id: string): Buffer {
    const file = this.jobs.find((j) => j.id === id)?.file;
    if (!file || !fs.existsSync(file)) throw new Error("모델 파일을 찾을 수 없습니다.");
    return fs.readFileSync(file);
  }

  /** 앱 종료용. 엔진은 허브가 끄므로 되돌리지 않는다. */
  close() {
    this.closed = true;
    for (const j of this.jobs) if (LIVE.includes(j.state)) this.finish(j, "error", "허브가 종료되어 중단됐습니다.");
  }

  // ───────── 내부 ─────────

  private startWorker() {
    this.worker ??= this.drain().finally(() => {
      this.worker = undefined;
      // 엔진을 되돌리는 동안 새로 들어온 작업
      if (!this.closed && this.jobs.some((j) => j.state === "queued")) this.startWorker();
    });
  }

  private changed() {
    writeJsonAtomic(this.file, this.jobs);
    this.opts.onChange?.(this.list());
  }

  private update(job: Model3dJob, patch: Partial<Model3dJob>) {
    if (Object.entries(patch).every(([k, v]) => job[k as keyof Model3dJob] === v)) return;
    Object.assign(job, patch);
    this.changed();
  }

  private finish(job: Model3dJob, state: "done" | "error" | "cancelled", error?: string) {
    this.update(job, { state, error, step: undefined, percent: undefined, finishedAt: Date.now() });
    this.opts.onFinished?.(structuredClone(job));
  }

  private live(job: Model3dJob) {
    return LIVE.includes(job.state);
  }

  private async drain() {
    this.restoreTo = this.opts.engines.current() ?? "off";
    for (;;) {
      const next = [...this.jobs].reverse().find((j) => j.state === "queued");
      if (!next || this.closed) break;
      try {
        await this.run(next);
      } catch (e) {
        if (this.live(next)) this.finish(next, "error", (e as Error).message);
      } finally {
        this.chainIds.delete(next.id);
      }
    }
    const target = this.restoreTo;
    this.restoreTo = undefined;
    // 그사이 사용자가 직접 바꿨으면 건드리지 않는다
    if (this.closed || this.opts.engines.current() !== "studio3d") return;
    try {
      if (target === "glimmer") await this.opts.engines.ensure("glimmer");
      else if (target === "off") await this.opts.engines.stop("studio3d");
    } catch {
      /* 되돌리기 실패는 엔진 쪽 알림으로 보인다 */
    }
  }

  private async run(job: Model3dJob) {
    this.update(job, { state: "starting", step: "3D 스튜디오 켜는 중" });
    await this.opts.engines.ensure("studio3d");
    if (!this.live(job)) return;

    const chain = await this.submit(job);
    this.chainIds.set(job.id, chain.id);
    if (!this.live(job)) return this.cancelChain(chain.id); // 보내는 사이 취소됨
    this.update(job, { state: "running" });

    let failures = 0;
    while (this.live(job)) {
      let c: Chain;
      try {
        c = await this.request<Chain>(`api/chains/${chain.id}`);
        failures = 0;
      } catch (e) {
        if (e instanceof StudioError || ++failures >= MAX_POLL_FAILURES) throw new Error("3D 스튜디오와 연결이 끊겨 중단됐습니다.");
        await sleep(this.pollMs);
        continue;
      }
      if (!this.live(job)) return;
      if (c.status === "error") throw new Error(c.error || "3D 생성에 실패했습니다.");
      if (c.status === "cancelled") return this.finish(job, "cancelled");
      if (c.status === "done") {
        const made = c.made ?? {};
        // 사람형이 아니면 스튜디오가 동작 없이 뼈대까지만 만들고 이유를 note로 준다
        const note = job.kind === "character" && !made.animated ? "사람형 뼈대로 인식되지 않아 동작은 넣지 못했습니다. 뼈대만 들어 있습니다." : job.note;
        this.update(job, { file: this.save(job, made), rigged: made.rigged ?? job.rigged, note });
        return this.finish(job, "done");
      }
      this.update(job, {
        step: STEP_LABEL[c.current ?? ""] ?? "준비 중",
        percent: typeof c.percent === "number" ? Math.max(0, Math.min(100, Math.round(c.percent))) : undefined,
      });
      await sleep(this.pollMs);
    }
  }

  private async submit(job: Model3dJob): Promise<Chain> {
    if (job.rigged) {
      const form = new FormData();
      form.set("title", job.title);
      form.set("steps", JSON.stringify(["animated"]));
      form.set("want", "character");
      form.set("made", JSON.stringify({ rigged: job.rigged }));
      form.set("first_move", job.move ?? "idle");
      return this.request<Chain>("api/chains", { method: "POST", body: form });
    }
    const character = job.kind === "character";
    const extra = character ? ["rigged", "animated"] : [];
    const image = await fs.promises.readFile(job.imagePath);
    const send = (steps: string[]) => {
      const form = new FormData();
      form.set("title", job.title);
      form.set("steps", JSON.stringify(steps));
      form.set("want", job.kind);
      if (character) form.set("first_move", job.move ?? "idle");
      form.set("made", "{}");
      form.set("engine", "pixal3d");
      form.set("finish_settings", JSON.stringify({ ...QUALITY[job.quality], ...(character ? { height_m: 1.8 } : { upright: true }) }));
      form.set("file", new Blob([new Uint8Array(image)]), `image${path.extname(job.imagePath).toLowerCase()}`);
      return this.request<Chain>("api/chains", { method: "POST", body: form });
    };
    try {
      return await send(["model", "finished", ...extra]);
    } catch (e) {
      if (!(e instanceof StudioError) || !e.needsBlender) throw e;
      job.note = "Blender를 찾지 못해 다듬기 전 모델입니다.";
      return send(["model", ...extra]);
    }
  }

  private async cancelChain(id: string): Promise<void> {
    await this.request(`api/chains/${id}/cancel`, { method: "POST" }).catch(() => undefined);
  }

  private async request<T>(route: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.base}/${route}`, { ...init, headers: STUDIO_HEADERS, signal: AbortSignal.timeout(60_000) });
    const data = (await res.json().catch(() => ({}))) as { error?: string; needs_blender?: boolean };
    if (!res.ok) throw new StudioError(data.error || `3D 스튜디오 오류 (HTTP ${res.status})`, res.status, data.needs_blender);
    return data as T;
  }

  private insideOutput(rel: string): string {
    const root = fs.realpathSync(this.opts.outputDir);
    let src: string;
    try {
      src = fs.realpathSync(path.resolve(root, rel));
    } catch {
      throw new Error("모델 파일이 남아 있지 않습니다. 이미지부터 다시 만들어 주세요.");
    }
    if (!src.startsWith(root + path.sep)) throw new Error("모델 경로가 올바르지 않습니다.");
    return src;
  }

  /** 스튜디오 출력 폴더 안의 파일만 복사한다 */
  private save(job: Model3dJob, made: Record<string, string>): string {
    const rel = made.animated ?? made.rigged ?? made.finished ?? made.model;
    if (!rel) throw new Error("완성된 모델 파일이 없습니다.");
    const src = this.insideOutput(rel);
    const dir = this.opts.saveDir();
    fs.mkdirSync(dir, { recursive: true });
    const stem = safeName(job.title);
    for (let n = 1; ; n++) {
      const dest = path.join(dir, `${stem}${n > 1 ? `-${n}` : ""}${path.extname(src)}`);
      try {
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL); // 같은 이름은 덮어쓰지 않는다
        return dest;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  }
}
