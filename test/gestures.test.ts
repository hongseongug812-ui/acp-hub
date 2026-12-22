import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { GestureAssets } from "../src/core/gestureAssets.js";
import { handPose, HeadGesture, Hold, Smooth, toScreen, type Point } from "../src/renderer/gestureLogic.js";

/** 손목이 아래(0.5, 0.9)인 손. 손가락마다 폈는지 정한다. */
function hand(open: { index?: boolean; middle?: boolean; ring?: boolean; pinky?: boolean }, thumb: "side" | "in" | "up" | "pinch"): Point[] {
  const p: Point[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.9 }));
  ([["index", 5, 0.44], ["middle", 9, 0.5], ["ring", 13, 0.56], ["pinky", 17, 0.62]] as const).forEach(([name, base, x]) => {
    p[base] = { x, y: 0.7 };
    p[base + 1] = { x, y: 0.62 };
    p[base + 2] = open[name] ? { x, y: 0.54 } : { x, y: 0.68 };
    p[base + 3] = open[name] ? { x: x + (name === "index" ? -0.03 : 0), y: 0.46 } : { x, y: 0.76 };
  });
  p[3] = { x: 0.4, y: 0.72 };
  p[4] = { side: { x: 0.3, y: 0.66 }, in: { x: 0.5, y: 0.74 }, up: { x: 0.42, y: 0.52 }, pinch: { x: p[8].x + 0.02, y: p[8].y + 0.02 } }[thumb];
  return p;
}
const all = { index: true, middle: true, ring: true, pinky: true };

test("손 모양 구분: 주먹과 꼬집기, 엄지 척을 헷갈리지 않는다", () => {
  assert.equal(handPose(hand(all, "side")), "palm");
  assert.equal(handPose(hand({}, "in")), "fist");
  assert.equal(handPose(hand({}, "up")), "thumbsUp");
  assert.equal(handPose(hand({ index: true }, "in")), "point");
  assert.equal(handPose(hand({ index: true, middle: true }, "in")), "victory");
  assert.equal(handPose(hand({ index: true }, "pinch")), "pinch");
  assert.equal(handPose(hand(all, "pinch")), "pinch");
  assert.equal(handPose([]), "none");
});

test("유지 동작은 한 번만, 손을 풀면 다시", () => {
  const h = new Hold(500);
  assert.deepEqual([0, 300, 500, 900].map((t) => h.update(true, t)), [false, false, true, false]);
  h.update(false, 1000);
  assert.deepEqual([h.update(true, 1100), h.update(true, 1600)], [false, true]);
});

test("고갯짓: 끄덕임·가로젓기만 잡고, 한 번 돌아보기와 작은 떨림은 무시", () => {
  const run = (f: (t: number) => { yaw?: number; pitch?: number }) => {
    const g = new HeadGesture();
    const out: string[] = [];
    for (let t = 0; t <= 1500; t += 100) {
      const r = g.update({ x: 0.5, y: 0.5, yaw: 0, pitch: 0.5, ...f(t) }, t);
      if (r) out.push(r);
    }
    return out;
  };
  const wave = (t: number, a: number) => Math.sin((t / 600) * Math.PI * 2) * a;
  assert.deepEqual(run((t) => ({ pitch: 0.5 + wave(t, 0.12) })), ["nod"]);
  assert.deepEqual(run((t) => ({ yaw: wave(t, 0.25) })), ["shake"]);
  assert.deepEqual(run((t) => ({ yaw: t > 700 ? 0.6 : 0 })), []);
  assert.deepEqual(run((t) => ({ yaw: wave(t, 0.03), pitch: 0.5 + wave(t, 0.02) })), []);
});

test("커서: 가운데 영역만 써도 끝까지 닿고, 떨림을 줄인다", () => {
  assert.deepEqual([toScreen(0.1, 1001), toScreen(0.5, 1001), toScreen(0.9, 1001)], [0, 500, 1000]);
  const s = new Smooth();
  const out = Array.from({ length: 40 }, (_, i) => s.next(500 + (i % 2 ? 4 : -4), i * 50)).slice(20);
  assert.ok(Math.max(...out) - Math.min(...out) < 5, "8px 떨림이 5px 아래로");
  let last = 0;
  for (let i = 0; i < 20; i++) last = s.next(1500, 2000 + i * 50);
  assert.ok(last > 1450, "크게 움직이면 1초 안에 따라온다");
});

test("인식 모델: 지문이 맞을 때만 저장", async () => {
  const body = Buffer.from("model");
  const server = createServer((_q, r) => r.end(body));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const sha256 = createHash("sha256").update(body).digest("hex");
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "gest-"));
  try {
    const ok = new GestureAssets(dir(), { hand: { url, sha256 } });
    assert.equal(ok.ready(), false);
    await Promise.all([ok.download(), ok.download()]);
    assert.equal(ok.ready(), true);
    assert.equal(ok.read("hand").toString(), "model");
    assert.throws(() => ok.read("../secret"), /알 수 없는/);
    const bad = new GestureAssets(dir(), { hand: { url, sha256: "0".repeat(64) } });
    await assert.rejects(bad.download(), /확인된 파일과 달라/);
    assert.equal(bad.ready(), false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
