// 손·얼굴 좌표를 동작으로 해석한다. 카메라나 화면 없이 테스트할 수 있게 계산만 둔다.
export interface Point {
  x: number;
  y: number;
}
export type HandPose = "point" | "pinch" | "palm" | "fist" | "victory" | "thumbsUp" | "none";

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** MediaPipe 손 좌표 21개 → 손 모양. aspect는 영상 가로/세로 비율 */
export function handPose(raw: Point[], aspect = 1): HandPose {
  if (raw.length < 21) return "none";
  const p = raw.map(({ x, y }) => ({ x: x * aspect, y }));
  const wrist = p[0];
  const palm = dist(wrist, p[9]) || 1e-6;
  // 손끝이 중간 마디보다 손목에서 확실히 멀면 편 손가락
  const open = [8, 12, 16, 20].map((tip) => dist(p[tip], wrist) > dist(p[tip - 2], wrist) * 1.12);
  const [index, middle, ring, pinky] = open;
  const count = open.filter(Boolean).length;

  // 주먹도 엄지와 검지가 가깝다. 검지 끝이 손목에서 떨어져 있을 때만 꼬집기로 본다.
  if (dist(p[4], p[8]) < palm * 0.3 && dist(p[8], wrist) > palm * 1.2) return "pinch";
  if (count === 4 && dist(p[4], p[17]) > palm * 0.7) return "palm";
  if (index && middle && !ring && !pinky && dist(p[8], p[12]) > palm * 0.28) return "victory";
  if (index && !middle && !ring && !pinky) return "point";
  if (count === 0) {
    if (p[4].y < p[5].y - palm * 0.45 && p[4].y < p[3].y) return "thumbsUp";
    if (dist(p[4], p[8]) < palm * 0.7) return "fist"; // 엄지를 옆이나 아래로 뺀 손은 주먹이 아니다
  }
  return "none";
}

/** 같은 상태가 ms 동안 이어지면 한 번만 true. 손을 풀어야 다시 켜진다. */
export class Hold {
  private since?: number;
  private fired = false;
  constructor(private readonly ms: number) {}
  update(on: boolean, now: number): boolean {
    if (!on) {
      this.since = undefined;
      this.fired = false;
      return false;
    }
    this.since ??= now;
    if (this.fired || now - this.since < this.ms) return false;
    this.fired = true;
    return true;
  }
}

/** 느린 움직임의 떨림은 줄이고 빠른 움직임은 바로 따라간다 (One Euro 필터) */
export class Smooth {
  private value?: number;
  private speed = 0;
  private at = 0;
  constructor(private readonly minCutoff = 1.3, private readonly beta = 0.012) {}
  next(v: number, now: number): number {
    if (this.value === undefined || now - this.at > 400) {
      this.value = v;
      this.speed = 0;
    } else {
      const dt = Math.max(1, now - this.at) / 1000;
      const alpha = (cutoff: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
      this.speed += alpha(1) * ((v - this.value) / dt - this.speed);
      this.value += alpha(this.minCutoff + this.beta * Math.abs(this.speed)) * (v - this.value);
    }
    this.at = now;
    return this.value;
  }
}

export interface HeadPose {
  /** 화면 속 얼굴 위치 0~1 (거울 기준) */
  x: number;
  y: number;
  /** 얼굴 크기로 나눈 고개 방향 */
  yaw: number;
  pitch: number;
}

/** 얼굴 좌표 478개 중 두 눈과 코끝으로 고개 방향을 구한다 */
export function headPose(raw: Point[], aspect = 1): HeadPose | undefined {
  const left = raw[33];
  const right = raw[263];
  const nose = raw[1];
  if (!left || !right || !nose) return undefined;
  const eyes = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
  const size = Math.hypot((right.x - left.x) * aspect, right.y - left.y) || 1e-6;
  return { x: 1 - eyes.x, y: eyes.y, yaw: -((nose.x - eyes.x) * aspect) / size, pitch: (nose.y - eyes.y) / size };
}

const WINDOW_MS = 1500;
const COOLDOWN_MS = 1800;

/** 고개를 끄덕이면 "nod", 가로저으면 "shake" */
export class HeadGesture {
  private samples: Array<{ t: number; yaw: number; pitch: number }> = [];
  private quietUntil = 0;

  update(pose: HeadPose, now: number): "nod" | "shake" | undefined {
    this.samples.push({ t: now, yaw: pose.yaw, pitch: pose.pitch });
    this.samples = this.samples.filter((s) => now - s.t <= WINDOW_MS);
    if (now < this.quietUntil) return undefined;
    const pitch = swings(this.samples.map((s) => s.pitch), 0.09);
    const yaw = swings(this.samples.map((s) => s.yaw), 0.16);
    // 한 번 보는 동작과 구분하려고 왕복이 있어야 하고, 다른 축은 조용해야 한다
    const found = pitch >= 3 && yaw < 2 ? "nod" : yaw >= 3 && pitch < 3 ? "shake" : undefined;
    if (found) {
      this.quietUntil = now + COOLDOWN_MS;
      this.samples = [];
    }
    return found;
  }
}

/** min보다 크게 방향을 바꾼 횟수 */
function swings(values: number[], min: number): number {
  let count = 0;
  let direction = 0;
  let low = values[0];
  let high = values[0];
  for (const v of values) {
    low = Math.min(low, v);
    high = Math.max(high, v);
    if (direction <= 0 && v - low > min) {
      direction = 1;
      count++;
      high = v;
    } else if (direction >= 0 && high - v > min) {
      direction = -1;
      count++;
      low = v;
    }
  }
  return count;
}

/** 카메라 가운데 70%만 써도 화면 끝까지 닿게 늘린다 */
export function toScreen(v: number, size: number): number {
  return Math.min(1, Math.max(0, (v - 0.15) / 0.7)) * (size - 1);
}
