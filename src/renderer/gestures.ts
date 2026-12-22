// 웹캠으로 손과 얼굴을 읽어 허브를 조작한다. 영상은 이 창을 벗어나지 않는다.
import { FaceLandmarker, HandLandmarker, type WasmFileset } from "@mediapipe/tasks-vision";
import { handPose, HeadGesture, headPose, Hold, Smooth, toScreen, type HandPose, type Point } from "./gestureLogic.js";

export interface GestureActions {
  /** 상태가 바뀔 때 (끄기 버튼·표시용) */
  onState(on: boolean): void;
  onSeen(label: string): void;
  onPalm(): void;
  onVictory(): void;
  onThumbsUp(): void;
  onNod(): void;
  onShake(): void;
  /** 자리를 비웠다가 돌아옴 (비운 시간 ms) */
  onReturn(awayMs: number): void;
  /** 주먹으로 끌기. 화면 px */
  onDrag(dx: number, dy: number, x: number, y: number): void;
  /** 두 손 꼬집어 벌리기. 1보다 작으면 확대 */
  onZoom(factor: number): void;
  onClick(target: HTMLElement): void;
  onBlocked(): void;
  /** 얼굴 위치 -1~1 */
  onFace(x: number, y: number): void;
}

type Hub = { call(method: string, ...args: unknown[]): Promise<unknown> };
const hub = () => (window as unknown as { hub: Hub }).hub;

const HAND_MS = 50;
const FACE_EVERY = 3; // 손 3번에 얼굴 1번
const AWAY_MS = 8000;
const POSE_LABEL: Record<HandPose, string> = {
  point: "☝️ 가리키기", pinch: "🤏 누르기", palm: "✋ 멈춤", fist: "✊ 끌기", victory: "✌️ 음성", thumbsUp: "👍 다음", none: "손 보임",
};
/** 되돌리기 어렵거나 권한이 걸린 것은 손짓으로 누를 수 없다 */
const NO_GESTURE = "#chatApprovals, .danger, .dangerOp, .approvalActions, [data-no-gesture]";
const RISKY_LABEL = /승인|허용|거부|삭제|제거|커밋|푸시|초기화|복원|되돌리기/;

export function gestureBlocked(target: Element, label: string): boolean {
  return Boolean(target.closest(NO_GESTURE)) || RISKY_LABEL.test(label);
}

let actions: GestureActions;
let stream: MediaStream | undefined;
let hands: HandLandmarker | undefined;
let face: FaceLandmarker | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let starting: Promise<void> | undefined;
let generation = 0;

const $ = (id: string) => document.getElementById(id)!;
const cursor = document.createElement("div");
cursor.className = "gestureCursor";
cursor.setAttribute("aria-hidden", "true");
cursor.hidden = true;
cursor.popover = "manual"; // 대화상자 위에서도 보이게 최상위 층에 띄운다

async function fileset(): Promise<WasmFileset> {
  const wasm = (await hub().call("gestureWasm")) as Uint8Array;
  return {
    wasmLoaderPath: "", // runLoader가 대신 불러온다
    wasmBinaryPath: URL.createObjectURL(new Blob([wasm as BlobPart], { type: "application/wasm" })),
  };
}

/** 라이브러리는 crossorigin 태그로 불러오는데 file:// 페이지에서는 막힌다. 인식기를 만들 때마다 한 번씩 필요하다. */
function runLoader(): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "vendor/mediapipe/vision_wasm_internal.js";
    script.onload = () => { script.remove(); resolve(); };
    script.onerror = () => { script.remove(); reject(new Error("인식 엔진 파일이 없습니다. npm start로 다시 빌드해 주세요.")); };
    document.body.append(script);
  });
}

async function load() {
  const files = await fileset();
  const [handModel, faceModel] = (await Promise.all([hub().call("gestureModel", "hand"), hub().call("gestureModel", "face")])) as Uint8Array[];
  const make = async (delegate: "GPU" | "CPU") => {
    await runLoader();
    const h = await HandLandmarker.createFromOptions(files, { baseOptions: { modelAssetBuffer: handModel.slice(), delegate }, runningMode: "VIDEO", numHands: 2 });
    await runLoader();
    const f = await FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetBuffer: faceModel.slice(), delegate }, runningMode: "VIDEO", numFaces: 1 });
    return [h, f] as const;
  };
  try {
    [hands, face] = await make("GPU").catch(() => make("CPU"));
  } finally {
    URL.revokeObjectURL(files.wasmBinaryPath);
  }
}

async function open() {
  const mine = ++generation;
  const video = $("gestureVideo") as HTMLVideoElement;
  const camera = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, frameRate: 30 }, audio: false });
  if (mine !== generation) return camera.getTracks().forEach((t) => t.stop());
  stream = camera;
  // 카메라를 뽑거나 다른 앱이 가져가면 끈다
  camera.getVideoTracks()[0]?.addEventListener("ended", stop);
  video.srcObject = camera;
  $("gesturePreview").hidden = false;
  actions.onState(true);
  try {
    await video.play();
    if (!hands) await load();
  } catch (e) {
    if (mine === generation) stop();
    throw e;
  }
  if (mine === generation) loop(video, mine);
}

function start(): Promise<void> {
  if (stream) return Promise.resolve();
  return (starting ??= open().finally(() => {
    starting = undefined;
  }));
}

function stop() {
  generation++;
  clearTimeout(timer);
  stream?.getTracks().forEach((t) => t.stop());
  const was = Boolean(stream);
  stream = undefined;
  ($("gestureVideo") as HTMLVideoElement).srcObject = null;
  $("gesturePreview").hidden = true;
  hideCursor();
  if (!was) return;
  actions.onFace(0, 0);
  actions.onState(false);
}

function hideCursor() {
  if (cursor.matches(":popover-open")) cursor.hidePopover();
  cursor.hidden = true;
}

function showCursor(x: number, y: number, pressed: boolean) {
  cursor.hidden = false;
  if (!cursor.matches(":popover-open")) cursor.showPopover();
  cursor.style.transform = `translate(${x}px, ${y}px)`;
  cursor.classList.toggle("pressed", pressed);
}

function loop(video: HTMLVideoElement, mine: number) {
  const sx = new Smooth();
  const sy = new Smooth();
  const palm = new Hold(500);
  const victory = new Hold(700);
  const thumb = new Hold(600);
  const head = new HeadGesture();
  let point: { x: number; y: number } | undefined; // 마지막으로 가리킨 곳
  let pinching = false;
  let grab: { x: number; y: number } | undefined;
  let spread: number | undefined;
  let seenAt = performance.now();
  let away = false;
  let tick = 0;
  let last = -1;

  const step = () => {
    if (mine !== generation) return;
    const began = performance.now();
    if (!document.hidden && video.readyState >= 2 && video.currentTime !== last) {
      last = video.currentTime;
      const aspect = video.videoWidth / video.videoHeight || 1;
      readHands(hands!.detectForVideo(video, began).landmarks, aspect, began);
      if (tick++ % FACE_EVERY === 0) readFace(face!.detectForVideo(video, began).faceLandmarks[0], aspect, began);
    }
    timer = setTimeout(step, Math.max(10, HAND_MS - (performance.now() - began)));
  };

  const readHands = (all: Point[][], aspect: number, now: number) => {
    const poses = all.map((h) => handPose(h, aspect));
    // 두 손 모두 꼬집으면 확대·축소
    if (all.length === 2 && poses.every((p) => p === "pinch")) {
      const next = Math.hypot((all[0][8].x - all[1][8].x) * aspect, all[0][8].y - all[1][8].y);
      if (spread) actions.onZoom(Math.min(1.25, Math.max(0.8, spread / Math.max(0.02, next))));
      spread = next;
      pinching = true; // 풀 때 눌린 것으로 보지 않게
      grab = undefined;
      hideCursor();
      return actions.onSeen("🤏🤏 확대·축소");
    }
    spread = undefined;

    const hand = all[0];
    const pose = poses[0];
    if (palm.update(pose === "palm", now)) actions.onPalm();
    if (victory.update(pose === "victory", now)) actions.onVictory();
    if (thumb.update(pose === "thumbsUp", now)) actions.onThumbsUp();
    if (!hand) {
      pinching = false;
      grab = point = undefined;
      hideCursor();
      return actions.onSeen("");
    }
    actions.onSeen(POSE_LABEL[pose]);

    // 주먹은 손바닥 가운데, 가리키기는 검지 끝을 따라간다. 화면은 거울처럼 좌우를 뒤집는다.
    const at = pose === "fist" ? hand[9] : hand[8];
    const x = sx.next(toScreen(1 - at.x, innerWidth), now);
    const y = sy.next(toScreen(at.y, innerHeight), now);
    if (pose === "fist") {
      if (grab) actions.onDrag(x - grab.x, y - grab.y, grab.x, grab.y);
      grab = { x, y };
      pinching = false;
      return showCursor(x, y, true);
    }
    grab = undefined;
    if (pose === "point") {
      pinching = false;
      point = { x, y };
      return showCursor(x, y, false);
    }
    if (pose === "pinch") {
      // 꼬집는 순간 손끝이 밀리므로 직전에 가리킨 자리를 누른다
      const target = point ?? { x, y };
      if (!pinching) press(target.x, target.y);
      pinching = true;
      return showCursor(target.x, target.y, true);
    }
    pinching = false;
    hideCursor();
  };

  const readFace = (points: Point[] | undefined, aspect: number, now: number) => {
    const pose = points && headPose(points, aspect);
    if (!pose) {
      if (!away && now - seenAt > AWAY_MS) {
        away = true;
        actions.onFace(0, 0);
      }
      return;
    }
    if (away) actions.onReturn(now - seenAt);
    away = false;
    seenAt = now;
    actions.onFace(pose.x * 2 - 1, pose.y * 2 - 1);
    const gesture = head.update(pose, now);
    if (gesture === "nod") actions.onNod();
    if (gesture === "shake") actions.onShake();
  };

  step();
}

function press(x: number, y: number) {
  const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("button, a, summary, select, input, textarea, [role=button], [role=option]");
  if (!target || target.matches(":disabled")) return;
  const label = `${target.textContent ?? ""} ${target.getAttribute("aria-label") ?? ""} ${target.title}`;
  if (gestureBlocked(target, label)) return actions.onBlocked();
  actions.onClick(target);
  if (target.matches("select, textarea, input:not([type=checkbox], [type=radio], [type=button])")) target.focus();
  else target.click();
}

const api = {
  init(a: GestureActions) {
    actions = a;
    document.body.append(cursor);
  },
  start,
  stop,
  get on() {
    return Boolean(stream);
  },
};
export type GestureApi = typeof api;
(window as unknown as { gestures: GestureApi }).gestures = api;
