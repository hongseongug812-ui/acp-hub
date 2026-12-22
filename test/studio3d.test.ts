import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { checkModelImage, Studio3dJobs, type Model3dJob } from "../src/core/studio3d.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s3d-"));
const img = path.join(tmp, "고양이 인형.png");
fs.writeFileSync(img, "png");
type Id = "glimmer" | "studio3d";

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`시간 초과: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function engines(start?: Id) {
  const log: string[] = [];
  let on: Id | undefined = start;
  return {
    log,
    set: (v?: Id) => { on = v; },
    current: () => on,
    ensure: async (id: Id) => { if (on !== id) log.push(`on:${id}`); on = id; },
    stop: async () => { log.push("off"); on = undefined; },
  };
}

async function studio(opts: { blender?: boolean; outcome?: "done" | "error" | "hang"; made?: Record<string, string> } = {}) {
  const posts: string[] = [];
  const cancels: string[] = [];
  let n = 0;
  const polls = new Map<string, number>();
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const send = (code: number, v: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.method === "POST" && !req.headers["x-assetfurnace-client"]) return send(403, { error: "header" });
    const cancel = /chains\/(\w+)\/cancel/.exec(req.url ?? "");
    if (cancel) { cancels.push(cancel[1]); return send(200, { cancelled: true }); }
    if (req.method === "POST") {
      const body = Buffer.concat(parts).toString("utf8");
      posts.push(body);
      if (opts.blender === false && body.includes("finished")) return send(409, { error: "no blender", needs_blender: true });
      return send(202, { id: `c${++n}`, status: "running" });
    }
    const id = (req.url ?? "").split("/").at(-1)!;
    const k = (polls.get(id) ?? 0) + 1;
    polls.set(id, k);
    if (k < 3 || opts.outcome === "hang") return send(200, { id, status: "running", current: "model", percent: 41.6 });
    if (opts.outcome === "error") return send(200, { id, status: "error", error: "메모리 부족" });
    send(200, { id, status: "done", made: opts.made ?? { model: "a/raw.glb", finished: "a/fin.glb" } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { posts, cancels, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

function setup(base: string, eng: ReturnType<typeof engines>) {
  const dir = fs.mkdtempSync(path.join(tmp, "d-"));
  const out = path.join(dir, "output");
  fs.mkdirSync(path.join(out, "a"), { recursive: true });
  fs.writeFileSync(path.join(out, "a", "raw.glb"), "raw");
  fs.writeFileSync(path.join(out, "a", "fin.glb"), "fin");
  fs.writeFileSync(path.join(dir, "secret.glb"), "secret");
  const seen: Model3dJob[] = [];
  const make = () => new Studio3dJobs({ dataDir: dir, outputDir: out, saveDir: () => path.join(dir, "save"), engines: eng, baseUrl: base, pollMs: 5, onChange: (l) => seen.push(l[0]) });
  return { dir, seen, make, jobs: make() };
}

test("완성본 저장, 이름 충돌 방지, 순서대로 처리, Glimmer로 복귀", async () => {
  const s = await studio();
  const eng = engines("glimmer");
  const { jobs, seen } = setup(s.base, eng);
  try {
    jobs.create(img);
    jobs.create(img);
    await until(() => !jobs.busy && eng.current() === "glimmer", "완료");
    const files = jobs.list().map((j) => path.basename(j.file!)).sort();
    assert.deepEqual(files, ["고양이-인형-2.glb", "고양이-인형.glb"]);
    assert.equal(jobs.readModel(jobs.list()[0].id).toString(), "fin");
    assert.deepEqual(eng.log, ["on:studio3d", "on:glimmer"], "묶음 중간에는 전환하지 않는다");
    assert.ok(seen.some((j) => j.percent === 42 && j.step === "모양 만드는 중"));
  } finally { s.close(); }
});

test("꺼져 있었으면 끄고, 화면을 열었으면 그대로 두고, 사용자가 바꿨으면 건드리지 않는다", async () => {
  for (const [start, act, log] of [
    [undefined, "none", ["on:studio3d", "off"]],
    [undefined, "open", ["on:studio3d"]],
    ["glimmer", "switch", ["on:studio3d"]],
    ["studio3d", "none", []],
  ] as Array<[Id | undefined, string, string[]]>) {
    const s = await studio();
    const eng = engines(start);
    const { jobs } = setup(s.base, eng);
    try {
      jobs.create(img);
      await until(() => jobs.list()[0].state === "running", "실행");
      if (act === "open") jobs.keepStudioOn();
      if (act === "switch") eng.set(undefined);
      await until(() => !jobs.busy, "완료");
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(eng.log, log, `${start}/${act}`);
    } finally { s.close(); }
  }
});

test("Blender 없으면 다듬기 없이, 실패·취소·경로 이탈 처리", async () => {
  const a = await studio({ blender: false, made: { model: "a/raw.glb" } });
  const A = setup(a.base, engines());
  A.jobs.create(img);
  await until(() => !A.jobs.busy, "Blender 없음");
  assert.equal(A.jobs.readModel(A.jobs.list()[0].id).toString(), "raw");
  assert.match(A.jobs.list()[0].note ?? "", /Blender/);
  a.close();

  const b = await studio({ outcome: "error" });
  const B = setup(b.base, engines());
  B.jobs.create(img);
  await until(() => !B.jobs.busy, "실패");
  assert.deepEqual([B.jobs.list()[0].state, B.jobs.list()[0].error], ["error", "메모리 부족"]);
  b.close();

  const c = await studio({ outcome: "hang" });
  const C = setup(c.base, engines());
  const job = C.jobs.create(img);
  await until(() => C.jobs.list()[0].state === "running", "실행");
  const reopened = C.make();
  assert.match(reopened.list()[0].error ?? "", /중단/, "허브가 죽었다 켜지면 중단으로 표시");
  await C.jobs.cancel(job.id);
  assert.equal(C.jobs.list()[0].state, "cancelled");
  assert.deepEqual(c.cancels, ["c1"]);
  c.close();

  const d = await studio({ made: { model: "../secret.glb" } });
  const D = setup(d.base, engines());
  D.jobs.create(img);
  await until(() => !D.jobs.busy, "경로");
  assert.match(D.jobs.list()[0].error ?? "", /경로/);
  d.close();
});

test("엔진을 직접 끄면 남은 작업을 모두 취소하고 다시 켜지 않는다", async () => {
  const s = await studio({ outcome: "hang" });
  const eng = engines("glimmer");
  const { jobs } = setup(s.base, eng);
  try {
    jobs.create(img);
    jobs.create(img);
    await until(() => jobs.list().some((j) => j.state === "running"), "실행");
    await jobs.cancelAll();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(jobs.list().map((j) => j.state), ["cancelled", "cancelled"]);
    assert.deepEqual(eng.log, ["on:studio3d"]);
  } finally { s.close(); }
});

test("캐릭터: 설치 확인, 뼈대·동작 요청, 동작 추가, 사람형이 아니면 뼈대만", async () => {
  const s = await studio({ made: { model: "a/raw.glb", finished: "a/fin.glb", rigged: "a/rig.glb", animated: "a/walk.glb" } });
  const { dir, jobs } = setup(s.base, engines());
  assert.throws(() => jobs.create(img, "", { kind: "character" }), /bootstrap_autorig/);
  const rig = path.join(dir, "vendor", "SkinTokens");
  fs.mkdirSync(path.join(rig, ".venv", "bin"), { recursive: true });
  fs.writeFileSync(path.join(rig, ".venv", "bin", "python"), "");
  fs.writeFileSync(path.join(rig, "demo.py"), "");
  fs.writeFileSync(path.join(dir, "output", "a", "rig.glb"), "rig");
  fs.writeFileSync(path.join(dir, "output", "a", "walk.glb"), "walk");
  assert.throws(() => jobs.create(img, "", { kind: "character", move: "fly" }), /없는 동작/);
  jobs.create(img, "기사", { kind: "character", move: "walk", quality: "high" });
  await until(() => !jobs.busy, "캐릭터");
  const first = jobs.list()[0];
  assert.equal(jobs.readModel(first.id).toString(), "walk");
  assert.match(s.posts[0], /\["model","finished","rigged","animated"\]/);
  assert.match(s.posts[0], /"faces":50000,"high_detail":true,"texture_size":4096,"height_m":1.8/);
  jobs.addMove(first.id, "dance");
  await until(() => !jobs.busy, "동작 추가");
  assert.equal(jobs.list()[0].title, "기사 · 춤");
  assert.match(s.posts[1], /\["animated"\]/);
  assert.match(s.posts[1], /\{"rigged":"a\/rig.glb"\}/);
  s.close();

  const n = await studio({ made: { finished: "a/fin.glb", rigged: "a/rig.glb" } });
  const N = new Studio3dJobs({ dataDir: fs.mkdtempSync(path.join(tmp, "n-")), outputDir: path.join(dir, "output"), saveDir: () => path.join(dir, "save"), engines: engines(), baseUrl: n.base, pollMs: 5 });
  N.create(img, "", { kind: "character" });
  await until(() => !N.busy, "뼈대만");
  assert.equal(N.readModel(N.list()[0].id).toString(), "rig");
  assert.match(N.list()[0].note ?? "", /사람형/);
  n.close();
});

test("이미지 검사", () => {
  assert.throws(() => checkModelImage("a.png"), /절대/);
  assert.throws(() => checkModelImage(path.join(tmp, "x.gif")), /PNG/);
  assert.throws(() => checkModelImage(path.join(tmp, "없음.png")), /찾을 수/);
});
