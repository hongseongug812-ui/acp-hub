import { createHash } from "node:crypto";
import type { LoopGuardConfig } from "./types.js";

/** 한 턴 안에서 같은 도구 호출이 반복되거나 호출량이 폭주하면 중단 신호를 낸다 */
export class LoopGuard {
  private counts = new Map<string, number>();
  private seen = new Set<string>();
  private total = 0;

  constructor(private cfg: LoopGuardConfig) {}

  reset() {
    this.counts.clear();
    this.seen.clear();
    this.total = 0;
  }

  /** 반환값이 문자열이면 중단 사유 */
  observe(toolCallId: string, kind: string | undefined, title: string | undefined, rawInput: unknown): string | undefined {
    // 같은 toolCallId의 tool_call_update는 한 번만 센다
    if (this.seen.has(toolCallId)) return undefined;
    this.seen.add(toolCallId);
    this.total++;
    if (this.total > this.cfg.maxToolCallsPerTurn) return `한 턴 도구 호출 ${this.total}회 초과 (한도 ${this.cfg.maxToolCallsPerTurn})`;
    const sig = createHash("sha1")
      .update(`${kind ?? ""}|${title ?? ""}|${safeJson(rawInput)}`)
      .digest("hex");
    const n = (this.counts.get(sig) ?? 0) + 1;
    this.counts.set(sig, n);
    if (n >= this.cfg.maxRepeat) return `같은 도구 호출 ${n}회 반복: ${title ?? kind ?? "?"}`;
    return undefined;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

/**
 * ACP usage_update의 cost는 세션 누적값이다. 이전 값과의 차이만 일일 사용량에 더한다.
 */
export class CostTracker {
  private last = new Map<string, number>();

  delta(sessionId: string, cumulativeUsd: number): number {
    const prev = this.last.get(sessionId) ?? 0;
    this.last.set(sessionId, cumulativeUsd);
    return Math.max(0, cumulativeUsd - prev);
  }

  seed(sessionId: string, cumulativeUsd: number) {
    this.last.set(sessionId, cumulativeUsd);
  }
}
