import { build } from "esbuild";
import { rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
rmSync("dist-test", { recursive: true, force: true });

const common = { bundle: true, platform: "node", target: "node22", format: "cjs", sourcemap: true, logLevel: "warning" };
const nativeExternals = ["electron", "node:sqlite", "@huggingface/transformers", "onnxruntime-node", "sharp"];

await build({ ...common, entryPoints: { main: "src/main/main.ts", preload: "src/main/preload.ts" }, outdir: "dist", external: nativeExternals });
await build({ ...common, entryPoints: { "hub.test": "test/hub.test.ts", "mock-agent": "test/mock-agent.ts" }, outdir: "dist-test", external: nativeExternals });
// 3D 공간 배경 (브라우저용 단일 파일, CSP script-src 'self'로 로드)
await build({ entryPoints: ["src/renderer/space.ts"], outfile: "renderer/space.js", bundle: true, platform: "browser", target: "chrome130", format: "iife", minify: true, logLevel: "warning" });
console.log("build ok");
