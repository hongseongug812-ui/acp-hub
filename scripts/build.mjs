import { build } from "esbuild";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
rmSync("dist-test", { recursive: true, force: true });

const common = { bundle: true, platform: "node", target: "node22", format: "cjs", sourcemap: true, logLevel: "warning" };
const nativeExternals = ["electron", "node:sqlite", "@huggingface/transformers", "onnxruntime-node", "sharp"];

await build({ ...common, entryPoints: { main: "src/main/main.ts", preload: "src/main/preload.ts" }, outdir: "dist", external: nativeExternals });
await build({ ...common, entryPoints: { "hub.test": "test/hub.test.ts", "mock-agent": "test/mock-agent.ts", "studio3d.test": "test/studio3d.test.ts", "gestures.test": "test/gestures.test.ts" }, outdir: "dist-test", external: nativeExternals });
// 3D 공간 배경 (브라우저용 단일 파일, CSP script-src 'self'로 로드)
await build({ entryPoints: ["src/renderer/space.ts"], outfile: "renderer/space.js", bundle: true, platform: "browser", target: "chrome130", format: "iife", minify: true, logLevel: "warning" });
// 완성한 3D 모델 미리보기
await build({ entryPoints: ["src/renderer/viewer3d.ts"], outfile: "renderer/viewer3d.js", bundle: true, platform: "browser", target: "chrome130", format: "iife", minify: true, logLevel: "warning" });
// 손·얼굴 제스처: MediaPipe 실행 파일은 앱 안에 두고 외부에서 받지 않는다
await build({ entryPoints: ["src/renderer/gestures.ts"], outfile: "renderer/gestures.js", bundle: true, platform: "browser", target: "chrome130", format: "iife", minify: true, logLevel: "warning" });
mkdirSync("renderer/vendor/mediapipe", { recursive: true });
for (const f of ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]) copyFileSync(`node_modules/@mediapipe/tasks-vision/wasm/${f}`, `renderer/vendor/mediapipe/${f}`);
console.log("build ok");
