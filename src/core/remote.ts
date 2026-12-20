import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import * as path from "node:path";
import type { MemoryStore, SyncHistoryEntry } from "./memory.js";
import { scrubSensitiveData } from "./security.js";

/**
 * OpenUltron 원격 채널 & 모바일 페어링 (src/ultron/phone_link.py + channels/telegram.py 대응)
 * - 암호화 페어링 키 (<dataDir>/phone.key, 0600)
 * - 127.0.0.1 로컬 바인딩 게이트웨이 (/v1/ultron/status, /v1/ultron/history, /v1/ultron/command)
 * - 보안 WebSocket (/v1/ultron/ws): 쿼리스트링 토큰 금지, `ultron.auth.v1` 서브프로토콜 또는 Bearer 헤더 강제
 * - Telegram 봇 채널: 허용된 Chat ID(allowedChatIds)만 응답하는 제로 의존성 롱폴링 클라이언트
 */

export interface RemoteConfig {
  /** 로컬 모바일/원격 게이트웨이 활성화 (127.0.0.1 바인딩, Tailscale serve 등과 연동) */
  gatewayEnabled: boolean;
  gatewayPort: number;
  telegram: {
    enabled: boolean;
    botToken: string;
    /** 허용된 텔레그램 Chat ID 목록 (비어 있으면 모든 외부 명령 차단) */
    allowedChatIds: string[];
  };
}

export function defaultRemoteConfig(): RemoteConfig {
  return {
    gatewayEnabled: false,
    gatewayPort: 18765,
    telegram: {
      enabled: false,
      botToken: "",
      allowedChatIds: [],
    },
  };
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** 암호화 폰 페어링 키 관리 (<dataDir>/phone.key) */
export class PhoneLink {
  private readonly keyFile: string;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.keyFile = path.join(dataDir, "phone.key");
  }

  getKey(): string | undefined {
    try {
      const k = fs.readFileSync(this.keyFile, "utf8").trim();
      return k.length >= 32 ? k : undefined;
    } catch {
      return undefined;
    }
  }

  getOrCreateKey(): string {
    return this.getKey() ?? this.rotateKey();
  }

  rotateKey(): string {
    const key = randomBytes(32).toString("hex");
    fs.writeFileSync(this.keyFile, key + "\n", { mode: 0o600 });
    return key;
  }

  verifyBearer(authHeader: string | undefined): boolean {
    const key = this.getKey();
    if (!key || !authHeader) return false;
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    return Boolean(m && safeEqual(m[1], key));
  }

  /**
   * 브라우저 WebSocket 인증: `Sec-WebSocket-Protocol: ultron.auth.v1, auth.<base64url(key)>`
   */
  verifyWsProtocol(header: string | undefined): boolean {
    const key = this.getKey();
    if (!key || !header) return false;
    const protos = header.split(",").map((s) => s.trim()).filter(Boolean);
    if (!protos.includes("ultron.auth.v1")) return false;
    const cred = protos.find((p) => p.startsWith("auth."));
    if (!cred) return false;
    try {
      const decoded = Buffer.from(cred.slice(5), "base64url").toString("utf8");
      return safeEqual(decoded, key);
    } catch {
      return false;
    }
  }
}

/** RFC 6455 텍스트 프레임 인코딩 (서버 → 클라이언트, 비마스킹) */
function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const hdr = Buffer.alloc(2);
    hdr[0] = 0x81;
    hdr[1] = len;
    return Buffer.concat([hdr, payload]);
  }
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

export interface RemoteCommandHandler {
  getStatus: () => Record<string, unknown>;
  runCommand: (text: string, source: "mobile" | "telegram") => Promise<string>;
}

/** 127.0.0.1 로컬 모바일/원격 게이트웨이 + ultron.auth.v1 WebSocket */
export class RemoteGateway {
  private server?: Server;
  private clients = new Set<Socket>();
  private boundPort = 0;

  constructor(
    readonly phoneLink: PhoneLink,
    private readonly memory: MemoryStore,
    private readonly handler: RemoteCommandHandler,
  ) {}

  get running(): boolean {
    return Boolean(this.server?.listening);
  }

  get port(): number {
    return this.boundPort;
  }

  async start(port = 18765): Promise<number> {
    if (this.running) return this.boundPort;
    this.phoneLink.getOrCreateKey();

const REMOTE_WEB_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ACP Hub Remote</title>
<style>
  :root{color-scheme:dark;font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;background:#0d0e14;color:#f3f3f7}
  *{box-sizing:border-box}body{max-width:640px;margin:0 auto;padding:18px;display:grid;gap:12px}
  .card{background:#171822;border:1px solid #2b2d3c;border-radius:12px;padding:14px;display:grid;gap:9px}
  input,button{font:inherit;color:inherit;background:#1e202c;border:1px solid #353749;border-radius:9px;padding:9px 11px}
  button{cursor:pointer}button.primary{background:#b6a6ff;color:#1b1533;border-color:#b6a6ff;font-weight:700}
  .row{display:flex;gap:8px}.row input{flex:1}pre{margin:0;white-space:pre-wrap;font:12px/1.55 Menlo,monospace;color:#d6d8ea;background:#10111a;padding:10px;border-radius:8px;max-height:46vh;overflow:auto}
</style></head><body>
  <div class="card"><strong>ACP Hub 원격 콘솔 (Bearer 인증)</strong>
    <div class="row"><input id="k" type="password" placeholder="phone.key 페어링 키 붙여넣기"><button id="c" class="primary">연결</button></div>
    <pre id="st">페어링 키를 입력하고 연결을 누르세요.</pre>
  </div>
  <div class="card"><strong>원격 명령 실행</strong>
    <div class="row"><input id="cmd" placeholder="예: 지금 몇 시야 / 남은 사용량 / 최신 AI 뉴스 / 링크 붙여넣기"><button id="go" class="primary">전송</button></div>
    <pre id="out">응답 대기 중…</pre>
  </div>
  <script>
    const $=id=>document.getElementById(id);
    const hdr=()=>({Authorization:'Bearer '+$('k').value.trim(),'Content-Type':'application/json'});
    async function loadStatus(){
      const r=await fetch('/v1/ultron/status',{headers:hdr()});
      const j=await r.json();
      $('st').textContent=r.ok?JSON.stringify(j,null,2):('인증 실패: '+(j.error||r.status));
    }
    async function sendCmd(){
      const text=$('cmd').value.trim(); if(!text) return;
      $('out').textContent='실행 중…';
      const r=await fetch('/v1/ultron/command',{method:'POST',headers:hdr(),body:JSON.stringify({text})});
      const j=await r.json();
      $('out').textContent=r.ok?(j.reply||'(응답 없음)'):('오류: '+(j.error||r.status));
      if(r.ok) $('cmd').value='';
    }
    $('c').onclick=loadStatus; $('go').onclick=sendCmd;
    $('cmd').onkeydown=e=>{if(e.key==='Enter')sendCmd()};
  </script></body></html>`;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      // 쿼리스트링 토큰(?token=...)은 보안상 명시적 거부
      if (url.searchParams.has("token") || url.searchParams.has("key")) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "쿼리스트링 토큰 인증은 허용되지 않습니다. Authorization 헤더를 사용하세요." }));
        return;
      }
      // 로컬 모바일 제어 웹 콘솔 껍데기 (토큰은 사용자가 헤더로 입력)
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(REMOTE_WEB_HTML);
        return;
      }
      if (!this.phoneLink.verifyBearer(req.headers.authorization)) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "유효한 페어링 키가 필요합니다." }));
        return;
      }

      try {
        if (req.method === "GET" && url.pathname === "/v1/ultron/status") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(this.handler.getStatus()));
          return;
        }
        if (req.method === "GET" && url.pathname === "/v1/ultron/history") {
          const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ entries: this.memory.readHistory(limit) }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/v1/ultron/history") {
          const body = await readJsonBody(req);
          const items = Array.isArray(body.entries) ? body.entries : [body];
          const saved: SyncHistoryEntry[] = [];
          for (const raw of items.slice(0, 50)) {
            if (!raw || typeof raw !== "object") continue;
            const o = raw as Record<string, unknown>;
            if (typeof o.text !== "string" || !o.text.trim()) continue;
            const source = (["desktop", "voice", "telegram", "mobile", "pilot"].includes(String(o.source)) ? o.source : "mobile") as SyncHistoryEntry["source"];
            const role = (["user", "assistant", "system"].includes(String(o.role)) ? o.role : "user") as SyncHistoryEntry["role"];
            saved.push(this.memory.appendHistory({ id: typeof o.id === "string" ? o.id : undefined, t: typeof o.t === "string" ? o.t : undefined, source, role, text: o.text }));
          }
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ synced: saved.length, entries: saved }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/v1/ultron/command") {
          const body = await readJsonBody(req);
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) {
            res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "text 필드가 필요합니다." }));
            return;
          }
          this.memory.appendHistory({ source: "mobile", role: "user", text });
          const reply = await this.handler.runCommand(text, "mobile");
          this.memory.appendHistory({ source: "mobile", role: "assistant", text: reply });
          this.broadcast({ type: "remoteReply", source: "mobile", text: reply });
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, reply }));
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: (e as Error).message }));
      }
    });

    server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname !== "/v1/ultron/ws" || url.searchParams.has("token")) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const wsProto = req.headers["sec-websocket-protocol"];
      const ok = this.phoneLink.verifyWsProtocol(wsProto) || this.phoneLink.verifyBearer(req.headers.authorization);
      const wsKey = req.headers["sec-websocket-key"];
      if (!ok || !wsKey) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = createHash("sha1").update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      const protoLine = wsProto?.includes("ultron.auth.v1") ? "Sec-WebSocket-Protocol: ultron.auth.v1\r\n" : "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        protoLine +
        "\r\n",
      );
      this.clients.add(socket);
      socket.on("close", () => this.clients.delete(socket));
      socket.on("error", () => this.clients.delete(socket));
      socket.write(encodeWsTextFrame(JSON.stringify({ type: "connected", status: this.handler.getStatus() })));
    });

    this.server = server;
    server.unref();
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        this.boundPort = (server.address() as AddressInfo).port;
        resolve(this.boundPort);
      });
    });
  }

  broadcast(event: unknown): void {
    if (!this.clients.size) return;
    const frame = encodeWsTextFrame(scrubSensitiveData(JSON.stringify(event)).text);
    for (const sock of this.clients) {
      if (!sock.destroyed) sock.write(frame);
    }
  }

  stop(): void {
    for (const s of this.clients) s.destroy();
    this.clients.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.boundPort = 0;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("요청 본문이 너무 큽니다.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

/** Telegram Bot 롱폴링 채널 (allowedChatIds 화이트리스트 강제) */
export class TelegramChannel {
  private running = false;
  private offset = 0;
  private abort?: AbortController;
  private lastError?: string;

  constructor(
    private readonly getConfig: () => RemoteConfig["telegram"],
    private readonly memory: MemoryStore,
    private readonly onCommand: (text: string) => Promise<string>,
    private readonly onNotice: (level: "info" | "warn" | "error", text: string) => void,
  ) {}

  get status() {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      running: this.running,
      configured: Boolean(cfg.botToken.trim()),
      allowedChats: cfg.allowedChatIds.length,
      lastError: this.lastError,
    };
  }

  start(): void {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.botToken.trim() || this.running) return;
    this.running = true;
    this.lastError = undefined;
    this.abort = new AbortController();
    void this.pollLoop();
  }

  stop(): void {
    this.running = false;
    this.abort?.abort();
    this.abort = undefined;
  }

  async sendMessage(chatId: string, text: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.botToken.trim()) throw new Error("Telegram Bot Token이 설정되지 않았습니다.");
    const safeText = scrubSensitiveData(text).text.slice(0, 3900);
    const res = await fetch(`https://api.telegram.org/bot${cfg.botToken.trim()}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: safeText }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Telegram 전송 실패 (HTTP ${res.status})`);
  }

  async broadcastBriefing(md: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.botToken.trim() || !cfg.allowedChatIds.length) return;
    for (const chatId of cfg.allowedChatIds) {
      await this.sendMessage(chatId, md).catch(() => undefined);
    }
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      const cfg = this.getConfig();
      if (!cfg.enabled || !cfg.botToken.trim()) {
        this.running = false;
        return;
      }
      try {
        const res = await fetch(
          `https://api.telegram.org/bot${cfg.botToken.trim()}/getUpdates?timeout=25&offset=${this.offset}`,
          { signal: this.abort?.signal },
        );
        if (!res.ok) {
          this.lastError = `HTTP ${res.status}`;
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        const data = (await res.json()) as {
          ok?: boolean;
          result?: Array<{ update_id: number; message?: { chat?: { id?: number | string }; text?: string } }>;
        };
        this.lastError = undefined;
        for (const upd of data.result ?? []) {
          this.offset = upd.update_id + 1;
          const chatId = String(upd.message?.chat?.id ?? "");
          const text = (upd.message?.text ?? "").trim();
          if (!chatId || !text) continue;

          if (!cfg.allowedChatIds.includes(chatId)) {
            await this.sendMessage(chatId, `접근이 차단되었습니다. ACP Hub 설정(remote.telegram.allowedChatIds)에 Chat ID "${chatId}"를 추가하세요.`).catch(() => undefined);
            this.onNotice("warn", `허용되지 않은 Telegram Chat ID(${chatId}) 요청 차단`);
            continue;
          }
          this.memory.appendHistory({ source: "telegram", role: "user", text });
          try {
            const reply = await this.onCommand(text);
            this.memory.appendHistory({ source: "telegram", role: "assistant", text: reply });
            await this.sendMessage(chatId, reply);
          } catch (err) {
            await this.sendMessage(chatId, `오류: ${(err as Error).message}`).catch(() => undefined);
          }
        }
      } catch (e) {
        if (!this.running) return;
        this.lastError = (e as Error).message;
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }
}
