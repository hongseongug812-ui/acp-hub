import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

interface Term {
  id: string;
  sessionId: string;
  proc: ChildProcess;
  chunks: Buffer[];
  bytes: number;
  limit: number;
  truncated: boolean;
  exit?: { exitCode: number | null; signal: string | null };
  exited: Promise<void>;
}

const DEFAULT_LIMIT = 1024 * 1024;

/** ACP terminal/* 구현. 출력은 limit 바이트를 넘으면 앞부분부터 잘라낸다. */
export class TerminalManager {
  private terms = new Map<string, Term>();

  create(opts: {
    sessionId: string;
    command: string;
    args?: string[];
    cwd: string;
    env?: Array<{ name: string; value: string }>;
    outputByteLimit?: number | null;
  }): string {
    const id = `term_${randomUUID().slice(0, 12)}`;
    const env = { ...process.env };
    for (const e of opts.env ?? []) env[e.name] = e.value;
    const args = opts.args ?? [];
    // 인자 없이 한 줄 명령이 오면 셸로 해석 (에이전트가 "npm test && ..." 형태로 보내는 경우)
    const useShell = args.length === 0 && /\s/.test(opts.command);
    const proc = spawn(opts.command, args, { cwd: opts.cwd, env, shell: useShell ? (process.env.SHELL || "/bin/sh") : false });
    const term: Term = {
      id,
      sessionId: opts.sessionId,
      proc,
      chunks: [],
      bytes: 0,
      limit: opts.outputByteLimit ?? DEFAULT_LIMIT,
      truncated: false,
      exited: Promise.resolve(),
    };
    const onData = (b: Buffer) => {
      term.chunks.push(b);
      term.bytes += b.length;
      while (term.bytes > term.limit && term.chunks.length) {
        const first = term.chunks[0];
        const over = term.bytes - term.limit;
        if (first.length <= over) {
          term.chunks.shift();
          term.bytes -= first.length;
        } else {
          term.chunks[0] = first.subarray(over);
          term.bytes -= over;
        }
        term.truncated = true;
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    term.exited = new Promise((resolve) => {
      proc.on("error", (err) => {
        onData(Buffer.from(`\n[spawn error] ${err.message}\n`));
        term.exit = { exitCode: 127, signal: null };
        resolve();
      });
      proc.on("close", (code, signal) => {
        term.exit = { exitCode: code, signal: signal ?? null };
        resolve();
      });
    });
    this.terms.set(id, term);
    return id;
  }

  private get(id: string, sessionId: string): Term {
    const t = this.terms.get(id);
    if (!t || t.sessionId !== sessionId) throw new Error(`terminal not found: ${id}`);
    return t;
  }

  output(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    // 잘린 경계가 UTF-8 중간일 수 있으므로 디코딩 시 깨진 문자는 대체됨
    return {
      output: Buffer.concat(t.chunks).toString("utf8"),
      truncated: t.truncated,
      exitStatus: t.exit ?? null,
    };
  }

  async waitForExit(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    await t.exited;
    return { exitCode: t.exit?.exitCode ?? null, signal: t.exit?.signal ?? null };
  }

  kill(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    if (!t.exit) t.proc.kill("SIGTERM");
  }

  release(id: string, sessionId: string) {
    const t = this.get(id, sessionId);
    if (!t.exit) t.proc.kill("SIGKILL");
    this.terms.delete(id);
  }

  killSession(sessionId: string) {
    for (const t of this.terms.values()) if (t.sessionId === sessionId && !t.exit) t.proc.kill("SIGTERM");
  }

  killAll() {
    for (const t of this.terms.values()) if (!t.exit) t.proc.kill("SIGKILL");
    this.terms.clear();
  }
}
