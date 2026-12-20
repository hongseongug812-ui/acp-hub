import { randomUUID } from "node:crypto";
import type { ApprovalRequest } from "./types.js";

export type ApprovalResult = "approved" | "approved_session" | "rejected" | "timeout" | "cancelled";

interface Pending {
  req: ApprovalRequest;
  resolve: (r: ApprovalResult) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export class ApprovalQueue {
  private pending = new Map<string, Pending>();

  constructor(
    private onRequest: (req: ApprovalRequest) => void,
    private onResolved: (id: string, result: ApprovalResult) => void,
  ) {}

  request(input: Omit<ApprovalRequest, "id" | "createdAt" | "expiresAt">, timeoutSec: number, signal?: AbortSignal): Promise<ApprovalResult> {
    if (signal?.aborted) return Promise.resolve("cancelled");
    const id = randomUUID();
    const now = Date.now();
    const req: ApprovalRequest = {
      ...input,
      id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutSec * 1000).toISOString(),
    };
    return new Promise<ApprovalResult>((resolve) => {
      const timer = setTimeout(() => this.settle(id, "timeout"), timeoutSec * 1000);
      const abort = () => this.settle(id, "cancelled");
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { req, resolve, timer, cleanup: () => signal?.removeEventListener("abort", abort) });
      this.onRequest(req);
    });
  }

  /** 같은 id를 두 번 처리해도 첫 결과만 반영 (중복 클릭 방지) */
  settle(id: string, result: ApprovalResult): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    // 세션 허용을 지원하지 않는 요청(Mac 제어, 삭제·이동 등)은 1회 승인으로 처리
    if (result === "approved_session" && !p.req.grantable) result = "approved";
    clearTimeout(p.timer);
    p.cleanup();
    this.pending.delete(id);
    p.resolve(result);
    this.onResolved(id, result);
    return true;
  }

  cancelSession(sessionId: string): void {
    for (const [id, p] of this.pending) if (p.req.sessionId === sessionId) this.settle(id, "cancelled");
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }
}
