import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION, type ClientConnection } from "@agentclientprotocol/sdk";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentDef } from "./types.js";
import { maskSecrets } from "./store.js";

/** 에이전트가 클라이언트(허브)에 보내는 요청을 처리할 핸들러. 세션 라우팅은 Hub가 한다. */
export interface ClientHandlers {
  requestPermission(p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
  readTextFile(p: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse>;
  writeTextFile(p: acp.WriteTextFileRequest): Promise<void>;
  createTerminal(p: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse>;
  terminalOutput(p: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse>;
  waitForTerminalExit(p: acp.WaitForTerminalExitRequest): Promise<acp.WaitForTerminalExitResponse>;
  killTerminal(p: acp.KillTerminalRequest): Promise<void>;
  releaseTerminal(p: acp.ReleaseTerminalRequest): Promise<void>;
  sessionUpdate(p: acp.SessionNotification): void;
  onExit(code: number | null, signal: string | null): void;
}

export class AgentProcess {
  private proc?: ChildProcess;
  conn?: ClientConnection;
  init?: acp.InitializeResponse;

  constructor(
    readonly def: AgentDef,
    readonly cwd: string,
    private handlers: ClientHandlers,
    private logDir: string,
  ) {}

  async start(): Promise<acp.InitializeResponse> {
    fs.mkdirSync(this.logDir, { recursive: true });
    const log = fs.createWriteStream(path.join(this.logDir, `agent-${this.def.id}.log`), { flags: "a", mode: 0o600 });
    const proc = spawn(this.def.command, this.def.args, {
      cwd: this.cwd,
      env: { ...process.env, ...(this.def.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    const spawnError = new Promise<never>((_, reject) => {
      proc.once("error", (err) => reject(new Error(`에이전트 실행 실패(${this.def.command}): ${err.message}`)));
    });
    proc.stderr!.on("data", (b: Buffer) => log.write(maskSecrets(b.toString("utf8"))));
    proc.on("exit", (code, signal) => {
      log.write(`\n[exit] code=${code} signal=${signal}\n`);
      log.end();
      this.conn?.close(new Error("agent exited"));
      this.handlers.onExit(code, signal);
    });

    const h = this.handlers;
    const app = client({ name: "acp-hub" })
      .onRequest("session/request_permission", ({ params }) => h.requestPermission(params))
      .onRequest("fs/read_text_file", ({ params }) => h.readTextFile(params))
      .onRequest("fs/write_text_file", ({ params }) => h.writeTextFile(params))
      .onRequest("terminal/create", ({ params }) => h.createTerminal(params))
      .onRequest("terminal/output", ({ params }) => h.terminalOutput(params))
      .onRequest("terminal/wait_for_exit", ({ params }) => h.waitForTerminalExit(params))
      .onRequest("terminal/kill", ({ params }) => h.killTerminal(params))
      .onRequest("terminal/release", ({ params }) => h.releaseTerminal(params))
      .onNotification("session/update", ({ params }) => h.sessionUpdate(params));

    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout!) as unknown as ReadableStream<Uint8Array>,
    );
    this.conn = app.connect(stream);

    const init = this.conn.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
      clientInfo: { name: "acp-hub", version: "0.3.0" },
    });
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`에이전트 initialize 시간 초과(60초): ${this.def.id}`)), 60_000).unref(),
    );
    this.init = await Promise.race([init, spawnError, timeout]);
    return this.init;
  }

  get supportsLoad(): boolean {
    return !!this.init?.agentCapabilities?.loadSession;
  }

  get supportsSystemPrompt(): boolean {
    return !!this.init?.agentCapabilities?.sessionCapabilities?.systemPrompt;
  }

  stop(): void {
    this.conn?.close();
    if (this.proc && this.proc.exitCode === null) this.proc.kill("SIGTERM");
  }
}
