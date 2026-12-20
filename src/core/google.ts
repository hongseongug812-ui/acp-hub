import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { readJson, writeJsonAtomic } from "./store.js";
import { scrubSensitiveData, wrapUntrustedData } from "./security.js";

/**
 * 구글 5종 통합 연동 (Gmail · Calendar · Drive · Docs · Sheets)
 * - uv/uvx 없이 Node 22 내장 fetch + PKCE OAuth 2.0 루프백 서버로 1클릭 로그인
 * - Google Cloud Console에서 받은 client_secret_*.json 붙여넣기/파일 임포트 지원
 * - 토큰은 <dataDir>/google-token.json (0600)에 로컬 저장 및 자동 리프레시
 * - Gmail 읽기/초안(자동 발송 금지), Calendar 일정 조회/추가, Drive/Docs/Sheets 검색 지원
 */

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.readonly",
];

export interface GoogleTokenData {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email?: string;
  scope?: string;
  updatedAt: string;
}

export interface GoogleConfigInput {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  tools: string;
}

export interface GmailSummary {
  id: string;
  from: string;
  subject: string;
  snippet: string;
  date: string;
  unread: boolean;
}

export interface CalendarEventSummary {
  id: string;
  title: string;
  start: string;
  end: string;
  location?: string;
  htmlLink?: string;
}

export interface DriveFileSummary {
  id: string;
  name: string;
  mimeType: string;
  kind: "doc" | "sheet" | "slide" | "folder" | "file";
  modifiedTime: string;
  webViewLink?: string;
}

/** Google Cloud Console의 데스크톱 앱 OAuth JSON 파일에서 clientId/clientSecret 추출 */
export function parseGoogleCredentialsJson(rawJson: string): { clientId: string; clientSecret: string } {
  const parsed = JSON.parse(rawJson) as {
    installed?: { client_id?: string; client_secret?: string };
    web?: { client_id?: string; client_secret?: string };
    client_id?: string;
    client_secret?: string;
  };
  const src = parsed.installed ?? parsed.web ?? parsed;
  const clientId = String(src.client_id ?? "").trim();
  const clientSecret = String(src.client_secret ?? "").trim();
  if (!clientId || !clientSecret) {
    throw new Error("유효한 Google OAuth JSON이 아닙니다 (client_id / client_secret 누락).");
  }
  return { clientId, clientSecret };
}

export class GoogleWorkspace {
  private readonly tokenFile: string;
  private authServer?: Server;

  constructor(
    readonly dataDir: string,
    private readonly getConfig: () => GoogleConfigInput,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.tokenFile = path.join(dataDir, "google-token.json");
  }

  getToken(): GoogleTokenData | null {
    return readJson<GoogleTokenData | null>(this.tokenFile, null);
  }

  getStatus() {
    const cfg = this.getConfig();
    const tok = this.getToken();
    const hasCredentials = Boolean(cfg.clientId.trim() && cfg.clientSecret.trim());
    const connected = Boolean(hasCredentials && tok?.refreshToken);
    return {
      enabled: cfg.enabled,
      hasCredentials,
      connected,
      email: tok?.email || "",
      tools: cfg.tools || "gmail drive calendar docs sheets",
      expiresAt: tok?.expiresAt ?? 0,
      updatedAt: tok?.updatedAt ?? "",
    };
  }

  disconnect(): boolean {
    this.stopAuthServer();
    if (!fs.existsSync(this.tokenFile)) return false;
    fs.unlinkSync(this.tokenFile);
    return true;
  }

  stopAuthServer() {
    this.authServer?.close();
    this.authServer?.closeAllConnections();
    this.authServer = undefined;
  }

  /**
   * PKCE OAuth 2.0 로컬 루프백 로그인 시작:
   * - 127.0.0.1 임시 포트로 콜백 서버를 열고 브라우저에서 열 authUrl을 반환한다.
   * - 사용자가 브라우저에서 동의하면 자동으로 토큰을 교환해 google-token.json(0600)에 저장한다.
   */
  async startOAuthFlow(openUrl: (url: string) => Promise<void> | void): Promise<GoogleTokenData> {
    const cfg = this.getConfig();
    const clientId = cfg.clientId.trim();
    const clientSecret = cfg.clientSecret.trim();
    if (!clientId || !clientSecret) {
      throw new Error("먼저 Google OAuth 클라이언트 ID와 시크릿을 입력(또는 JSON 불러오기)하세요.");
    }
    this.stopAuthServer();

    const state = randomBytes(16).toString("hex");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    return new Promise<GoogleTokenData>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, data?: GoogleTokenData) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.stopAuthServer();
        if (err) reject(err);
        else resolve(data!);
      };

      const timeout = setTimeout(() => done(new Error("Google 로그인 시간 초과 (3분). 다시 시도해 주세요.")), 180_000);

      const server = createServer(async (req, res) => {
        try {
          const port = (server.address() as AddressInfo).port;
          const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
          const u = new URL(req.url || "/", redirectUri);
          if (u.pathname !== "/oauth2callback") {
            res.writeHead(404).end("not found");
            return;
          }
          const err = u.searchParams.get("error");
          if (err) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end("<h2>Google 연결이 취소되었습니다. 창을 닫으셔도 됩니다.</h2>");
            done(new Error(`Google 인증 취소/오류: ${err}`));
            return;
          }
          if (u.searchParams.get("state") !== state) {
            res.writeHead(400).end("state mismatch");
            done(new Error("OAuth state 검증 실패"));
            return;
          }
          const code = u.searchParams.get("code");
          if (!code) {
            res.writeHead(400).end("missing code");
            done(new Error("OAuth code 누락"));
            return;
          }

          const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              code,
              client_id: clientId,
              client_secret: clientSecret,
              redirect_uri: redirectUri,
              grant_type: "authorization_code",
              code_verifier: verifier,
            }),
          });
          if (!tokenRes.ok) {
            const body = await tokenRes.text();
            throw new Error(`토큰 교환 실패 (${tokenRes.status}): ${body.slice(0, 200)}`);
          }
          const tok = (await tokenRes.json()) as {
            access_token: string;
            refresh_token?: string;
            expires_in?: number;
            scope?: string;
          };
          const prev = this.getToken();
          let email = prev?.email;
          try {
            const ui = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
              headers: { Authorization: `Bearer ${tok.access_token}` },
            });
            if (ui.ok) email = ((await ui.json()) as { email?: string }).email;
          } catch { /* ignore */ }

          const saved: GoogleTokenData = {
            accessToken: tok.access_token,
            refreshToken: tok.refresh_token || prev?.refreshToken || "",
            expiresAt: Date.now() + Math.max(300, (tok.expires_in ?? 3600) - 60) * 1000,
            email,
            scope: tok.scope,
            updatedAt: new Date().toISOString(),
          };
          writeJsonAtomic(this.tokenFile, saved);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
            "<html><body style='font-family:sans-serif;background:#0c0d16;color:#f2f0fb;display:grid;place-items:center;height:100vh'><div><h2>✓ ACP Hub Google 연동 완료!</h2><p>이 브라우저 탭을 닫고 ACP Hub로 돌아가세요.</p></div></body></html>",
          );
          done(null, saved);
        } catch (e) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end(`인증 오류: ${(e as Error).message}`);
          done(e as Error);
        }
      });

      this.authServer = server;
      server.once("error", (err) => done(err));
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port;
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
        const authUrl =
          "https://accounts.google.com/o/oauth2/v2/auth?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: "code",
            scope: GOOGLE_SCOPES.join(" "),
            access_type: "offline",
            prompt: "consent",
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          }).toString();
        void Promise.resolve(openUrl(authUrl)).catch((e) => done(e as Error));
      });
    });
  }

  /** 만료 시 자동으로 refresh_token으로 새 액세스 토큰 발급 */
  async getValidAccessToken(): Promise<string> {
    const tok = this.getToken();
    if (!tok) throw new Error("Google 계정이 연결되어 있지 않습니다. 구글 연동 패널에서 로그인하세요.");
    if (tok.accessToken && tok.expiresAt > Date.now() + 30_000) return tok.accessToken;
    if (!tok.refreshToken) throw new Error("Google refresh token이 없습니다. 다시 로그인해 주세요.");

    const cfg = this.getConfig();
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId.trim(),
        client_secret: cfg.clientSecret.trim(),
        refresh_token: tok.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) throw new Error(`Google 토큰 갱신 실패 (${res.status}). 다시 로그인해 주세요.`);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    const next: GoogleTokenData = {
      ...tok,
      accessToken: j.access_token,
      expiresAt: Date.now() + Math.max(300, (j.expires_in ?? 3600) - 60) * 1000,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.tokenFile, next);
    return next.accessToken;
  }

  private async api<T>(url: string, init?: RequestInit): Promise<T> {
    const token = await this.getValidAccessToken();
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Google API 오류 (${res.status}): ${body.slice(0, 180)}`);
    }
    return (await res.json()) as T;
  }

  // ───────── Gmail ─────────

  async listGmail(query = "in:inbox", maxResults = 8): Promise<GmailSummary[]> {
    const list = await this.api<{ messages?: Array<{ id: string }> }>(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(20, maxResults)}&q=${encodeURIComponent(query)}`,
    );
    const ids = (list.messages ?? []).slice(0, maxResults);
    const out: GmailSummary[] = [];
    for (const m of ids) {
      try {
        const msg = await this.api<{
          id: string;
          snippet?: string;
          labelIds?: string[];
          payload?: { headers?: Array<{ name: string; value: string }> };
        }>(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
        const hdr = (name: string) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
        out.push({
          id: msg.id,
          from: hdr("from").slice(0, 80),
          subject: hdr("subject").slice(0, 140) || "(제목 없음)",
          snippet: scrubSensitiveData(msg.snippet ?? "").text.slice(0, 200),
          date: hdr("date"),
          unread: Boolean(msg.labelIds?.includes("UNREAD")),
        });
      } catch { /* skip broken msg */ }
    }
    return out;
  }

  /** Gmail 초안만 생성 (안전 정책: 절대 자동 발송하지 않음) */
  async createGmailDraft(to: string, subject: string, body: string): Promise<{ id: string }> {
    const cleanTo = to.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanTo)) throw new Error("유효한 수신자 이메일 주소가 아닙니다.");
    const rawMime = [
      `To: ${cleanTo}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject.trim(), "utf8").toString("base64")}?=`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body.trim(),
    ].join("\r\n");
    const encoded = Buffer.from(rawMime, "utf8").toString("base64url");
    const res = await this.api<{ id: string }>("https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
      method: "POST",
      body: JSON.stringify({ message: { raw: encoded } }),
    });
    return { id: res.id };
  }

  // ───────── Google Calendar ─────────

  async listCalendarEvents(days = 7, maxResults = 15): Promise<CalendarEventSummary[]> {
    const timeMin = new Date().toISOString();
    const timeMax = new Date(Date.now() + days * 86_400_000).toISOString();
    const data = await this.api<{
      items?: Array<{
        id: string;
        summary?: string;
        location?: string;
        htmlLink?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
      }>;
    }>(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=${Math.min(30, maxResults)}&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`,
    );
    return (data.items ?? []).map((e) => ({
      id: e.id,
      title: e.summary || "(제목 없음)",
      start: e.start?.dateTime ?? e.start?.date ?? "",
      end: e.end?.dateTime ?? e.end?.date ?? "",
      location: e.location,
      htmlLink: e.htmlLink,
    }));
  }

  async createCalendarEvent(input: { title: string; startIso: string; endIso?: string; description?: string }): Promise<CalendarEventSummary> {
    const startMs = Date.parse(input.startIso);
    if (Number.isNaN(startMs)) throw new Error("시작 시각은 ISO 형식이어야 합니다 (예: 2026-12-20T14:00:00+09:00).");
    const endIso = input.endIso && !Number.isNaN(Date.parse(input.endIso)) ? input.endIso : new Date(startMs + 3600_000).toISOString();
    const created = await this.api<{ id: string; summary?: string; htmlLink?: string; start?: { dateTime?: string }; end?: { dateTime?: string } }>(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      {
        method: "POST",
        body: JSON.stringify({
          summary: input.title.trim().slice(0, 140),
          description: input.description?.slice(0, 1000),
          start: { dateTime: new Date(startMs).toISOString() },
          end: { dateTime: endIso },
        }),
      },
    );
    return {
      id: created.id,
      title: created.summary || input.title,
      start: created.start?.dateTime ?? input.startIso,
      end: created.end?.dateTime ?? endIso,
      htmlLink: created.htmlLink,
    };
  }

  // ───────── Google Drive / Docs / Sheets ─────────

  async listDriveFiles(query = "", kind: "all" | "doc" | "sheet" | "slide" = "all", maxResults = 12): Promise<DriveFileSummary[]> {
    const filters = ["trashed = false"];
    if (kind === "doc") filters.push("mimeType = 'application/vnd.google-apps.document'");
    else if (kind === "sheet") filters.push("mimeType = 'application/vnd.google-apps.spreadsheet'");
    else if (kind === "slide") filters.push("mimeType = 'application/vnd.google-apps.presentation'");
    if (query.trim()) {
      const safe = query.trim().replace(/'/g, "\\'");
      filters.push(`name contains '${safe}'`);
    }
    const q = filters.join(" and ");
    const data = await this.api<{
      files?: Array<{ id: string; name: string; mimeType: string; modifiedTime?: string; webViewLink?: string }>;
    }>(
      `https://www.googleapis.com/drive/v3/files?pageSize=${Math.min(30, maxResults)}&orderBy=modifiedTime desc&fields=files(id,name,mimeType,modifiedTime,webViewLink)&q=${encodeURIComponent(q)}`,
    );
    return (data.files ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      kind:
        f.mimeType.includes("document") ? "doc"
        : f.mimeType.includes("spreadsheet") ? "sheet"
        : f.mimeType.includes("presentation") ? "slide"
        : f.mimeType.includes("folder") ? "folder"
        : "file",
      modifiedTime: f.modifiedTime ?? "",
      webViewLink: f.webViewLink,
    }));
  }

  /** 에이전트/브리핑용 통합 대시보드 스냅샷 (OWASP 비신뢰 데이터 래핑 옵션 지원) */
  async fetchOverview(wrapForAgent = false): Promise<{
    emails: GmailSummary[];
    events: CalendarEventSummary[];
    files: DriveFileSummary[];
    summaryText: string;
  }> {
    const [emails, events, files] = await Promise.all([
      this.listGmail("in:inbox", 6).catch(() => []),
      this.listCalendarEvents(3, 8).catch(() => []),
      this.listDriveFiles("", "all", 8).catch(() => []),
    ]);
    const raw = [
      `[Google 일정 (${events.length}건)]`,
      ...(events.length ? events.map((e) => `- ${e.start.slice(0, 16).replace("T", " ")} · ${e.title}`) : ["- 예정 일정 없음"]),
      "",
      `[Gmail 최근 수신 (${emails.length}건, 미읽음 ${emails.filter((m) => m.unread).length}건)]`,
      ...(emails.length ? emails.map((m) => `- ${m.unread ? "[미읽음] " : ""}${m.subject} (${m.from})`) : ["- 메일 없음"]),
      "",
      `[Google Drive / Docs / Sheets 최근 파일 (${files.length}건)]`,
      ...(files.length ? files.map((f) => `- [${f.kind.toUpperCase()}] ${f.name}`) : ["- 파일 없음"]),
    ].join("\n");
    const summaryText = wrapForAgent ? wrapUntrustedData("google_workspace", raw).wrapped : raw;
    return { emails, events, files, summaryText };
  }
}
