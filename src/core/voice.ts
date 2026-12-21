import { spawn, execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { readJson, writeJsonAtomic } from "./store.js";

const exec = promisify(execFile);

/**
 * OpenUltron 음성 파이프라인 (macOS + Windows 크로스플랫폼)
 * - 오프라인 웨이크 워드 매칭 ("울트론", "ultron", "넥서스", "허브야")
 * - Voice ID: 로컬 PCM 스펙트럼/피치 화자 지문(Voiceprint) 등록(3문장) & 코사인 유사도 검증
 * - 로컬 STT (whisper / faster-whisper CLI 또는 로컬 HTTP 서버 + 렌더러 Web Speech 폴백)
 * - 크로스플랫폼 TTS (edge-tts → macOS say / Windows SAPI → 브라우저 speechSynthesis) + 즉시 중단
 */

export interface VoiceConfig {
  enabled: boolean;
  wakeWords: string[];
  voiceIdEnabled: boolean;
  /** 코사인 유사도 통과 임계값 (0.55~0.95, 기본 0.78) */
  voiceIdThreshold: number;
  ttsEnabled: boolean;
  ttsEngine: "auto" | "edge-tts" | "system" | "browser";
  /** edge-tts 또는 OS 음성 이름 (예: ko-KR-InJoonNeural / Yuna) */
  ttsVoice: string;
  /** 발화 속도 배율 (0.7~1.5) */
  ttsRate: number;
  sttEngine: "local-whisper" | "whisper-cli" | "whisper-http";
  /** 로컬 ONNX Whisper 모델 ID (기본 Xenova/whisper-base — 한국어·영어 오프라인 지원) */
  whisperModel: string;
  /** 인식 언어 (예: korean, english) */
  sttLanguage: string;
  whisperCommand: string;
  whisperUrl: string;
}

export function defaultVoiceConfig(): VoiceConfig {
  return {
    enabled: false,
    wakeWords: ["울트론", "ultron", "넥서스", "nexus", "허브야"],
    voiceIdEnabled: false,
    voiceIdThreshold: 0.78,
    ttsEnabled: true,
    ttsEngine: "auto",
    ttsVoice: "ko-KR-InJoonNeural",
    ttsRate: 1.05,
    sttEngine: "local-whisper",
    whisperModel: "Xenova/whisper-base",
    sttLanguage: "korean",
    whisperCommand: "whisper",
    whisperUrl: "http://127.0.0.1:8080/inference",
  };
}

export interface VoiceprintProfile {
  version: number;
  enrolledAt: string;
  sampleCount: number;
  phrases: string[];
  embedding: number[];
  sampleRate: number;
}

export const VOICE_ENROLL_PHRASES = [
  "울트론, 오늘 일정과 중요 메일을 정리해 줘.",
  "넥서스 코어 활성화, 내 목소리만 인식하도록 설정해.",
  "지금 화면을 확인하고 다음 작업을 준비해 줘.",
];

/**
 * PCM Float32 오디오 샘플에서 24차원 음향 화자 특징 벡터(Voiceprint)를 추출한다.
 * - 16-band 로그 스펙트럼 에너지(Goertzel 기반 대역 필터뱅크)
 * - 프레임 에너지 평균/표준편차, 영교차율(ZCR), 스펙트럼 중심, 자기상관 기반 기본주파수(F0) 추정
 * - L2 정규화로 볼륨·마이크 거리 변화에 둔감하게 만든다.
 */
export function extractVoiceEmbedding(samples: Float32Array | number[], sampleRate = 16000): number[] {
  const n = samples.length;
  if (n < 256) throw new Error("오디오 샘플이 너무 짧습니다 (최소 256 샘플 필요).");

  // 무음 구간 제거 (활성 음성 프레임만 추출)
  const frameSize = 512;
  const hop = 256;
  const bandFreqs = [
    120, 180, 250, 340, 450, 580, 740, 930,
    1160, 1450, 1800, 2220, 2730, 3350, 4100, 5000,
  ];
  const bandAcc = new Float64Array(bandFreqs.length);
  let activeFrames = 0;
  let zcrSum = 0;
  let energySum = 0;
  let energySqSum = 0;
  let centroidSum = 0;
  let pitchSum = 0;
  let pitchFrames = 0;

  // 전체 RMS 계산
  let rmsAll = 0;
  for (let i = 0; i < n; i++) rmsAll += samples[i] * samples[i];
  rmsAll = Math.sqrt(rmsAll / n);
  const vadThreshold = Math.max(0.005, rmsAll * 0.25);

  for (let start = 0; start + frameSize <= n; start += hop) {
    let e = 0;
    let zc = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = samples[start + i];
      e += s * s;
      if (i > 0 && ((s >= 0 && samples[start + i - 1] < 0) || (s < 0 && samples[start + i - 1] >= 0))) zc++;
    }
    const rms = Math.sqrt(e / frameSize);
    if (rms < vadThreshold) continue;

    activeFrames++;
    energySum += rms;
    energySqSum += rms * rms;
    zcrSum += zc / frameSize;

    // Goertzel 대역 에너지
    let weightedFreq = 0;
    let totalMag = 0;
    for (let b = 0; b < bandFreqs.length; b++) {
      const omega = (2 * Math.PI * bandFreqs[b]) / sampleRate;
      const coeff = 2 * Math.cos(omega);
      let q0 = 0;
      let q1 = 0;
      let q2 = 0;
      for (let i = 0; i < frameSize; i++) {
        // Hann 윈도우 적용
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (frameSize - 1)));
        q0 = coeff * q1 - q2 + samples[start + i] * w;
        q2 = q1;
        q1 = q0;
      }
      const power = Math.max(1e-12, q1 * q1 + q2 * q2 - q1 * q2 * coeff);
      const logE = Math.log10(power);
      bandAcc[b] += logE;
      const mag = Math.sqrt(power);
      weightedFreq += bandFreqs[b] * mag;
      totalMag += mag;
    }
    if (totalMag > 0) centroidSum += weightedFreq / totalMag;

    // 자기상관 기반 기본주파수(F0: 75Hz~380Hz) 추정
    const minLag = Math.max(16, Math.floor(sampleRate / 380));
    const maxLag = Math.min(frameSize - 1, Math.floor(sampleRate / 75));
    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag += 2) {
      let corr = 0;
      for (let i = 0; i < frameSize - lag; i += 2) {
        corr += samples[start + i] * samples[start + i + lag];
      }
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestLag > 0 && bestCorr > e * 0.15) {
      pitchSum += sampleRate / bestLag;
      pitchFrames++;
    }
  }

  const denom = Math.max(1, activeFrames);
  const rawBands = Array.from(bandAcc, (v) => v / denom);
  // 대역 평균을 빼서 마이크 EQ/전체 게인 오프셋 제거 (cepstral mean normalization 유사)
  const bandMean = rawBands.reduce((a, b) => a + b, 0) / rawBands.length;
  const normBands = rawBands.map((v) => v - bandMean);

  const avgEnergy = energySum / denom;
  const energyStd = Math.sqrt(Math.max(0, energySqSum / denom - avgEnergy * avgEnergy));
  const avgZcr = zcrSum / denom;
  const avgCentroid = (centroidSum / denom) / 4000;
  const avgPitch = pitchFrames ? (pitchSum / pitchFrames) / 300 : 0.5;
  const lowHighRatio = (normBands.slice(0, 5).reduce((a, b) => a + b, 0) - normBands.slice(10).reduce((a, b) => a + b, 0)) / 5;
  const midRatio = normBands.slice(5, 10).reduce((a, b) => a + b, 0) / 5;
  const dynamicRange = avgEnergy > 0 ? energyStd / avgEnergy : 0;

  const vec = [
    ...normBands,
    avgZcr * 4,
    avgCentroid * 2,
    avgPitch * 2.5,
    lowHighRatio,
    midRatio,
    dynamicRange,
    Math.min(2, activeFrames / 40),
    pitchFrames / denom,
  ];

  // L2 정규화
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

export class VoiceIdEngine {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "voiceprint.json");
  }

  getProfile(): VoiceprintProfile | null {
    return readJson<VoiceprintProfile | null>(this.file, null);
  }

  enroll(sampleBuffers: Array<Float32Array | number[]>, sampleRate = 16000, phrases = VOICE_ENROLL_PHRASES): VoiceprintProfile {
    if (!sampleBuffers.length) throw new Error("최소 1개 이상의 음성 샘플이 필요합니다.");
    const embeds = sampleBuffers.map((buf) => extractVoiceEmbedding(buf, sampleRate));
    const dim = embeds[0].length;
    const mean = new Array<number>(dim).fill(0);
    for (const e of embeds) {
      for (let i = 0; i < dim; i++) mean[i] += e[i] / embeds.length;
    }
    const norm = Math.sqrt(mean.reduce((s, v) => s + v * v, 0)) || 1;
    const embedding = mean.map((v) => Number((v / norm).toFixed(6)));

    const profile: VoiceprintProfile = {
      version: 1,
      enrolledAt: new Date().toISOString(),
      sampleCount: sampleBuffers.length,
      phrases: phrases.slice(0, sampleBuffers.length),
      embedding,
      sampleRate,
    };
    writeJsonAtomic(this.file, profile);
    return profile;
  }

  verify(samples: Float32Array | number[], threshold = 0.78, sampleRate = 16000): {
    enrolled: boolean;
    matched: boolean;
    score: number;
    threshold: number;
  } {
    const profile = this.getProfile();
    if (!profile) return { enrolled: false, matched: true, score: 1, threshold };
    const embed = extractVoiceEmbedding(samples, sampleRate);
    const score = Number(cosineSimilarity(profile.embedding, embed).toFixed(4));
    return { enrolled: true, matched: score >= threshold, score, threshold };
  }

  clear(): boolean {
    if (!fs.existsSync(this.file)) return false;
    fs.unlinkSync(this.file);
    return true;
  }
}

/**
 * 웨이크 워드 감지 및 명령어 추출.
 * 예: "울트론, 지금 몇 시야" → { triggered: true, wakeWord: "울트론", command: "지금 몇 시야" }
 */
export function extractWakeCommand(
  transcript: string,
  wakeWords: string[],
): { triggered: boolean; wakeWord?: string; command: string } {
  const clean = transcript.normalize("NFC").trim();
  if (!clean) return { triggered: false, command: "" };
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const rawWord of wakeWords) {
    const w = rawWord.normalize("NFC").trim();
    if (!w) continue;
    const re = new RegExp(`^(?:헤이\\s+|hey\\s+)?${esc(w)}(?:아|야|,|:|\\s|$)\\s*(.*)$`, "i");
    const m = re.exec(clean);
    if (m) {
      return { triggered: true, wakeWord: w, command: (m[1] ?? "").replace(/^[,:.\s]+/, "").trim() };
    }
  }
  return { triggered: false, command: clean };
}

/**
 * 크로스플랫폼 TTS 스피커 (macOS + Windows)
 * - edge-tts → OS 네이티브(macOS say / Windows SAPI) → 브라우저 폴백
 * - 실행 중인 발화를 즉시 중단(stop) 가능
 */
export class VoiceSpeaker {
  private activeChild?: ChildProcess;
  private tempFile?: string;

  get speaking(): boolean {
    return Boolean(this.activeChild && !this.activeChild.killed);
  }

  stop(): boolean {
    const was = this.speaking;
    if (this.activeChild) {
      try { this.activeChild.kill("SIGTERM"); } catch { /* ignore */ }
      this.activeChild = undefined;
    }
    if (this.tempFile) {
      try { fs.unlinkSync(this.tempFile); } catch { /* ignore */ }
      this.tempFile = undefined;
    }
    return was;
  }

  async speak(text: string, cfg: VoiceConfig): Promise<{ engine: string; ok: boolean; fallbackBrowser?: boolean }> {
    const clean = text.replace(/```[\s\S]*?```/g, "코드 블록").replace(/[#*_`]/g, "").trim().slice(0, 1200);
    if (!clean) return { engine: "none", ok: true };
    this.stop();

    if (cfg.ttsEngine === "browser") {
      return { engine: "browser", ok: true, fallbackBrowser: true };
    }

    // 1) edge-tts 시도 (auto 또는 edge-tts)
    if (cfg.ttsEngine === "auto" || cfg.ttsEngine === "edge-tts") {
      try {
        const tmpMp3 = path.join(os.tmpdir(), `acphub-tts-${Date.now()}.mp3`);
        const ratePct = `${Math.round((cfg.ttsRate - 1) * 100) >= 0 ? "+" : ""}${Math.round((cfg.ttsRate - 1) * 100)}%`;
        await exec("edge-tts", ["--voice", cfg.ttsVoice || "ko-KR-InJoonNeural", `--rate=${ratePct}`, "--text", clean, "--write-media", tmpMp3], { timeout: 15_000 });
        this.tempFile = tmpMp3;
        await this.playAudioFile(tmpMp3);
        return { engine: "edge-tts", ok: true };
      } catch {
        if (cfg.ttsEngine === "edge-tts") return { engine: "browser", ok: false, fallbackBrowser: true };
      }
    }

    // 2) OS 네이티브 TTS (macOS say / Windows SAPI)
    if (process.platform === "darwin") {
      const rateWpm = String(Math.round(185 * Math.max(0.7, Math.min(1.6, cfg.ttsRate))));
      const hasKorean = /[가-힣]/.test(clean);
      const customVoice = cfg.ttsVoice && !/Neural$/i.test(cfg.ttsVoice) ? cfg.ttsVoice.trim() : "";
      const voiceArgs = customVoice ? ["-v", customVoice] : hasKorean ? ["-v", "Yuna"] : [];
      try {
        await this.spawnAndWait("/usr/bin/say", [...voiceArgs, "-r", rateWpm, clean]);
      } catch {
        // 지정 보이스가 없는 시스템이면 기본 보이스로 안전 폴백
        await this.spawnAndWait("/usr/bin/say", ["-r", rateWpm, clean]);
      }
      return { engine: "macos-say", ok: true };
    }

    if (process.platform === "win32") {
      const safe = clean.replace(/'/g, "''");
      const rateSapi = Math.max(-5, Math.min(5, Math.round((cfg.ttsRate - 1) * 6)));
      const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = ${rateSapi}; $s.Speak('${safe}')`;
      await this.spawnAndWait("powershell.exe", ["-NoProfile", "-Command", ps]);
      return { engine: "windows-sapi", ok: true };
    }

    return { engine: "browser", ok: true, fallbackBrowser: true };
  }

  private playAudioFile(file: string): Promise<void> {
    if (process.platform === "darwin") {
      return this.spawnAndWait("/usr/bin/afplay", [file]);
    }
    if (process.platform === "win32") {
      const safe = file.replace(/'/g, "''");
      const ps = `Add-Type -AssemblyName presentationCore; $p = New-Object System.Windows.Media.MediaPlayer; $p.Open([uri]'${safe}'); $p.Play(); Start-Sleep -Milliseconds 300; while ($p.Position -lt $p.NaturalDuration.TimeSpan) { Start-Sleep -Milliseconds 150 }`;
      return this.spawnAndWait("powershell.exe", ["-NoProfile", "-Command", ps]);
    }
    return this.spawnAndWait("ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", file]);
  }

  private spawnAndWait(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
      this.activeChild = child;
      child.once("error", (err) => {
        if (this.activeChild === child) this.activeChild = undefined;
        reject(err);
      });
      child.once("exit", () => {
        if (this.activeChild === child) this.activeChild = undefined;
        if (this.tempFile) {
          try { fs.unlinkSync(this.tempFile); } catch { /* ignore */ }
          this.tempFile = undefined;
        }
        resolve();
      });
    });
  }
}

/** Float32Array (16kHz Mono)를 표준 16-bit PCM WAV 버퍼로 인코딩 */
export function encodeWav16k(samples: Float32Array | number[], sampleRate = 16000): Buffer {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), 44 + i * 2);
  }
  return buf;
}

const dynamicImport = new Function("m", "return import(m)") as (m: string) => Promise<Record<string, unknown>>;

export interface SttProgress {
  status: "loading" | "ready" | "error";
  model: string;
  progress?: number;
  detail?: string;
}

/**
 * 로컬 ONNX Whisper 오프라인 STT 엔진 (@huggingface/transformers)
 * - API 키·Xcode·Python·ffmpeg 없이 macOS & Windows 모두에서 동작
 * - 최초 1회 모델 다운로드 후 <dataDir>/models 에 영구 캐시
 */
export class LocalWhisperStt {
  private loadedModel = "";
  private pipePromise?: Promise<(audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>>;
  private currentStatus: SttProgress = { status: "loading", model: "", detail: "미로드" };

  constructor(
    private readonly dataDir: string,
    private readonly onProgress?: (p: SttProgress) => void,
  ) {}

  get status(): SttProgress {
    return { ...this.currentStatus };
  }

  private publish(p: SttProgress) {
    this.currentStatus = p;
    this.onProgress?.(p);
  }

  async ensureLoaded(modelId = "Xenova/whisper-base") {
    if (this.pipePromise && this.loadedModel === modelId) return this.pipePromise;
    this.loadedModel = modelId;
    this.publish({ status: "loading", model: modelId, progress: 0, detail: `로컬 Whisper 모델 준비 중 (${modelId})…` });

    this.pipePromise = (async () => {
      try {
        const tf = (await dynamicImport("@huggingface/transformers")) as {
          env: { cacheDir: string; allowLocalModels: boolean };
          pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<(audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>>;
        };
        const cacheDir = path.join(this.dataDir, "models");
        fs.mkdirSync(cacheDir, { recursive: true });
        tf.env.cacheDir = cacheDir;
        tf.env.allowLocalModels = true;

        const transcriber = await tf.pipeline("automatic-speech-recognition", modelId, {
          dtype: "q8",
          progress_callback: (ev: { status?: string; file?: string; progress?: number }) => {
            if (typeof ev?.progress === "number") {
              this.publish({
                status: "loading",
                model: modelId,
                progress: Math.round(ev.progress),
                detail: `모델 다운로드 중: ${ev.file ?? ""} (${Math.round(ev.progress)}%)`,
              });
            }
          },
        });
        this.publish({ status: "ready", model: modelId, progress: 100, detail: "오프라인 Whisper 준비 완료" });
        return transcriber;
      } catch (e) {
        this.pipePromise = undefined;
        const msg = e instanceof Error ? e.message : String(e);
        this.publish({ status: "error", model: modelId, detail: msg });
        throw new Error(`로컬 Whisper 로드 실패: ${msg}`);
      }
    })();

    return this.pipePromise;
  }

  async transcribePcm(samples: Float32Array | number[], cfg: VoiceConfig): Promise<{ text: string; engine: string; durationMs: number }> {
    const started = Date.now();
    const pcm = samples instanceof Float32Array ? samples : Float32Array.from(samples);
    if (pcm.length < 800) return { text: "", engine: cfg.sttEngine, durationMs: 0 };

    // 무음 체크 (순수 배경잡음에 대한 Whisper 환각 방지)
    let sumSq = 0;
    for (let i = 0; i < pcm.length; i++) sumSq += pcm[i] * pcm[i];
    const rms = Math.sqrt(sumSq / pcm.length);
    if (rms < 0.003) return { text: "", engine: cfg.sttEngine, durationMs: Date.now() - started };

    if (cfg.sttEngine === "whisper-http" || cfg.sttEngine === "whisper-cli") {
      const tmpWav = path.join(os.tmpdir(), `acphub-rec-${Date.now()}.wav`);
      try {
        fs.writeFileSync(tmpWav, encodeWav16k(pcm, 16000));
        const text = await transcribeAudioFile(tmpWav, cfg);
        return { text, engine: cfg.sttEngine, durationMs: Date.now() - started };
      } finally {
        try { fs.unlinkSync(tmpWav); } catch { /* ignore */ }
      }
    }

    const modelId = cfg.whisperModel || "Xenova/whisper-base";
    const transcriber = await this.ensureLoaded(modelId);
    const result = await transcriber(pcm, {
      language: cfg.sttLanguage || "korean",
      task: "transcribe",
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    const rawText = (result?.text ?? "").trim();
    // Whisper 무음·잡음 환각 문구 제거 (문장부호 포함)
    const normalized = rawText.replace(/[.!?,~…\s]+$/g, "").trim();
    const cleaned =
      /^\[(?:BLANK_AUDIO|음악|박수|웃음|Silence|Music)\]$/i.test(rawText) ||
      /^\((?:음악|박수|웃음|무음)\)$/i.test(rawText) ||
      /^(?:시청해\s*주셔서\s*감사합니다|구독과\s*좋아요.*|이\s*영상은.*감사합니다|영상.*감사합니다|다음\s*영상에서.*|자막\s*(?:제공|제작|번역).*|(?:MBC|KBS|SBS|YTN)\s*뉴스.*|고맙습니다|감사합니다|Thank\s+you\s+for\s+watching|Thanks\s+for\s+watching|Subtitles\s+by.*)$/i.test(normalized)
        ? ""
        : rawText;
    return { text: cleaned, engine: `local-whisper:${modelId}`, durationMs: Date.now() - started };
  }
}

/** 로컬 Whisper CLI 또는 HTTP 서버를 이용한 오프라인 STT */
export async function transcribeAudioFile(audioPath: string, cfg: VoiceConfig): Promise<string> {
  if (!fs.existsSync(audioPath)) throw new Error(`오디오 파일이 없습니다: ${audioPath}`);
  if (cfg.sttEngine === "whisper-http") {
    const buf = fs.readFileSync(audioPath);
    const form = new FormData();
    form.append("file", new Blob([buf], { type: "audio/wav" }), path.basename(audioPath));
    form.append("response_format", "json");
    const res = await fetch(cfg.whisperUrl, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`로컬 Whisper HTTP 오류 (${res.status})`);
    const data = (await res.json()) as { text?: string };
    return (data.text ?? "").trim();
  }
  if (cfg.sttEngine === "whisper-cli") {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "acphub-stt-"));
    try {
      await exec(cfg.whisperCommand || "whisper", [audioPath, "--model", "tiny", "--language", "Korean", "--output_format", "txt", "--output_dir", outDir], { timeout: 45_000 });
      const txtFile = path.join(outDir, `${path.basename(audioPath, path.extname(audioPath))}.txt`);
      return fs.existsSync(txtFile) ? fs.readFileSync(txtFile, "utf8").trim() : "";
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
  throw new Error("local-whisper 모드는 transcribePcm을 사용하세요.");
}
