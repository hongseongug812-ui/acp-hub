import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { readJson, writeJsonAtomic } from "./store.js";

const execFileAsync = promisify(execFile);

/**
 * GitHub 통합 연동 · 프로필/레포 꾸미기 엔진 (GitHubWorkspace)
 * - gh CLI 기존 로그인 자동 가져오기 OR GitHub Personal Access Token(PAT) 1회 저장 (github-token.json, 0600)
 * - 내 프로필 · 프로필 README(<login>/<login>) · 레포 목록 · 파일 읽기/쓰기 · 설명/토픽 꾸미기 · 새 레포 생성 · 이슈 관리
 * - 에이전트(Claude/Codex/Antigravity/Kiro)가 MCP 도구(github_*)로 직접 프로필과 레포를 꾸밀 수 있으며,
 *   모든 쓰기 작업(파일 수정 · 레포 생성 · 설정 변경)은 채팅 내 승인 게이트를 거친다.
 */

export interface GitHubAuthFile {
  token: string;
  login?: string;
  name?: string;
  avatarUrl?: string;
  source: "pat" | "gh-cli";
  connectedAt: string;
}

export interface GitHubUser {
  login: string;
  name: string;
  bio: string;
  avatarUrl: string;
  htmlUrl: string;
  publicRepos: number;
  followers: number;
  following: number;
}

export interface GitHubRepo {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  description: string;
  homepage: string;
  htmlUrl: string;
  language: string;
  stars: number;
  forks: number;
  openIssues: number;
  commitCount: number;
  topics: string[];
  defaultBranch: string;
  updatedAt: string;
}

export interface GitHubStatus {
  connected: boolean;
  login?: string;
  name?: string;
  avatarUrl?: string;
  source?: "pat" | "gh-cli";
}

export interface GitHubOverview {
  user: GitHubUser;
  hasProfileRepo: boolean;
  profileRepoFullName: string;
  repos: GitHubRepo[];
}

const API = "https://api.github.com";

export class GitHubWorkspace {
  private readonly tokenFile: string;
  private cachedOverview?: { at: number; data: GitHubOverview };
  private optimisticFloors = new Map<string, { minCommits: number; until: number }>();

  constructor(readonly dataDir: string) {
    this.tokenFile = path.join(dataDir, "github-token.json");
  }

  private loadAuth(): GitHubAuthFile | undefined {
    const raw = readJson<Partial<GitHubAuthFile> | null>(this.tokenFile, null);
    if (!raw?.token) return undefined;
    return raw as GitHubAuthFile;
  }

  private saveAuth(auth: GitHubAuthFile) {
    writeJsonAtomic(this.tokenFile, auth);
    try { fs.chmodSync(this.tokenFile, 0o600); } catch { /* Windows */ }
    this.cachedOverview = undefined;
  }

  getStatus(): GitHubStatus {
    const auth = this.loadAuth();
    return {
      connected: Boolean(auth?.token),
      login: auth?.login,
      name: auth?.name,
      avatarUrl: auth?.avatarUrl,
      source: auth?.source,
    };
  }

  disconnect() {
    try { if (fs.existsSync(this.tokenFile)) fs.unlinkSync(this.tokenFile); } catch { /* ignore */ }
    this.cachedOverview = undefined;
  }

  /** GitHub REST API v3 공통 요청 */
  private async request<T>(endpoint: string, init: RequestInit = {}, overrideToken?: string): Promise<T> {
    const token = overrideToken ?? this.loadAuth()?.token;
    if (!token) throw new Error("GitHub 계정이 연결되어 있지 않습니다. 깃허브 연동 탭에서 토큰 또는 gh CLI로 연결하세요.");
    const res = await fetch(`${API}${endpoint}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ACP-Hub-GitHub/2.0",
        Authorization: `Bearer ${token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`GitHub API 오류 (${res.status}): ${errText.slice(0, 220)}`);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** PAT(Personal Access Token)로 연결 및 계정 검증 */
  async connectWithToken(token: string, source: "pat" | "gh-cli" = "pat"): Promise<GitHubStatus> {
    const clean = token.trim();
    if (!clean) throw new Error("GitHub 토큰을 입력하세요.");
    const me = await this.request<{ login: string; name?: string; avatar_url?: string }>("/user", {}, clean);
    this.saveAuth({
      token: clean,
      login: me.login,
      name: me.name || me.login,
      avatarUrl: me.avatar_url || "",
      source,
      connectedAt: new Date().toISOString(),
    });
    return this.getStatus();
  }

  /** PC에 이미 로그인된 GitHub CLI (`gh auth token`)에서 자동으로 토큰 가져오기 */
  async connectFromGhCli(): Promise<GitHubStatus> {
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], { timeout: 5000 });
      const token = stdout.trim();
      if (!token) throw new Error("gh CLI에 로그인된 토큰이 없습니다. 터미널에서 `gh auth login`을 실행하거나 PAT를 입력하세요.");
      return this.connectWithToken(token, "gh-cli");
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (/ENOENT/i.test(msg)) {
        throw new Error("GitHub CLI(gh)가 설치되어 있지 않습니다. 아래에 GitHub PAT 토큰을 붙여넣어 연결하세요.");
      }
      throw new Error(`gh CLI 연동 실패: ${msg}`);
    }
  }

  /** 내 프로필 + 주요 레포 + 프로필 README(<login>/<login>) 존재 여부 조회 */
  async fetchOverview(useCache = true): Promise<GitHubOverview> {
    if (useCache && this.cachedOverview && Date.now() - this.cachedOverview.at < 90_000) {
      return this.cachedOverview.data;
    }
    const [me, rawRepos] = await Promise.all([
      this.request<{
        login: string; name?: string; bio?: string; avatar_url?: string; html_url: string;
        public_repos: number; followers: number; following: number;
      }>("/user"),
      this.request<Array<{
        id: number; name: string; full_name: string; private: boolean; description?: string;
        homepage?: string; html_url: string; language?: string; stargazers_count: number;
        forks_count: number; open_issues_count: number; topics?: string[]; default_branch: string; updated_at: string;
      }>>("/user/repos?sort=updated&per_page=30&affiliation=owner,collaborator"),
    ]);

    const user: GitHubUser = {
      login: me.login,
      name: me.name || me.login,
      bio: me.bio || "",
      avatarUrl: me.avatar_url || "",
      htmlUrl: me.html_url,
      publicRepos: me.public_repos ?? 0,
      followers: me.followers ?? 0,
      following: me.following ?? 0,
    };

    const repos: GitHubRepo[] = (Array.isArray(rawRepos) ? rawRepos : []).map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      private: Boolean(r.private),
      description: r.description || "",
      homepage: r.homepage || "",
      htmlUrl: r.html_url,
      language: r.language || "",
      stars: r.stargazers_count ?? 0,
      forks: r.forks_count ?? 0,
      openIssues: r.open_issues_count ?? 0,
      commitCount: 1,
      topics: Array.isArray(r.topics) ? r.topics : [],
      defaultBranch: r.default_branch || "main",
      updatedAt: r.updated_at || "",
    }));

    // 상위 20개 레포의 실제 총 커밋 수를 경량 HEAD/per_page=1 Link 헤더로 병렬 조회 (건물 층수 = 커밋 수)
    const token = this.loadAuth()?.token;
    const now = Date.now();
    if (token) {
      await Promise.allSettled(
        repos.slice(0, 20).map(async (repo) => {
          const [owner, name] = repo.fullName.split("/");
          const live = await this.fetchCommitCount(owner, name, token);
          const opt = this.optimisticFloors.get(repo.fullName.toLowerCase());
          repo.commitCount = opt && opt.until > now ? Math.max(live, opt.minCommits) : live;
        }),
      );
    }

    const profileRepoFullName = `${user.login}/${user.login}`;
    const hasProfileRepo = repos.some((r) => r.fullName.toLowerCase() === profileRepoFullName.toLowerCase());
    const data: GitHubOverview = { user, hasProfileRepo, profileRepoFullName, repos };
    this.cachedOverview = { at: Date.now(), data };
    return data;
  }

  /** per_page=1 + Link rel="last" 헤더로 O(1) 호출에 레포 총 커밋 수 조회 */
  private async fetchCommitCount(owner: string, repo: string, token: string): Promise<number> {
    try {
      const res = await fetch(
        `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?per_page=1`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ACP-Hub-GitHub/2.0",
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(6000),
        },
      );
      if (res.status === 409 || res.status === 404) return 0; // 빈 레포
      if (!res.ok) return 1;
      const link = res.headers.get("link") || "";
      const m = /[?&]page=(\d+)>;\s*rel="last"/i.exec(link);
      if (m) return Math.max(1, Number(m[1]));
      const arr = (await res.json().catch(() => [])) as unknown[];
      return Array.isArray(arr) ? arr.length : 1;
    } catch {
      return 1;
    }
  }

  /** 레포지토리 파일 읽기 (예: README.md) */
  async readFile(owner: string, repo: string, filePath = "README.md"): Promise<{ content: string; sha: string; htmlUrl: string }> {
    const cleanPath = filePath.replace(/^\/+/, "");
    const res = await this.request<{ content?: string; sha: string; html_url?: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${cleanPath.split("/").map(encodeURIComponent).join("/")}`,
    );
    const content = res.content ? Buffer.from(res.content.replace(/\n/g, ""), "base64").toString("utf8") : "";
    return { content, sha: res.sha, htmlUrl: res.html_url || `https://github.com/${owner}/${repo}/blob/main/${cleanPath}` };
  }

  /** 레포지토리 파일 생성 또는 업데이트 (프로필 README / 레포 README 꾸미기 핵심 API) */
  async upsertFile(input: {
    owner: string;
    repo: string;
    filePath: string;
    content: string;
    message?: string;
    branch?: string;
  }): Promise<{ commitSha: string; htmlUrl: string }> {
    const cleanPath = input.filePath.replace(/^\/+/, "");
    let existingSha: string | undefined;
    try {
      const cur = await this.readFile(input.owner, input.repo, cleanPath);
      existingSha = cur.sha;
    } catch { /* 새 파일 생성 */ }

    const body: Record<string, unknown> = {
      message: input.message?.trim() || `docs: update ${cleanPath} via ACP Hub`,
      content: Buffer.from(input.content, "utf8").toString("base64"),
    };
    if (existingSha) body.sha = existingSha;
    if (input.branch) body.branch = input.branch;

    const res = await this.request<{ commit?: { sha?: string; html_url?: string }; content?: { html_url?: string } }>(
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${cleanPath.split("/").map(encodeURIComponent).join("/")}`,
      { method: "PUT", body: JSON.stringify(body) },
    );
    const key = `${input.owner}/${input.repo}`.toLowerCase();
    const prevCount =
      this.cachedOverview?.data.repos.find((r) => r.fullName.toLowerCase() === key)?.commitCount ??
      this.optimisticFloors.get(key)?.minCommits ??
      0;
    this.optimisticFloors.set(key, { minCommits: prevCount + 1, until: Date.now() + 30_000 });
    this.cachedOverview = undefined;
    return {
      commitSha: res.commit?.sha || "",
      htmlUrl: res.content?.html_url || res.commit?.html_url || `https://github.com/${input.owner}/${input.repo}`,
    };
  }

  /** 레포지토리 소개(description) · 홈페이지 · 토픽(topics) 꾸미기 */
  async updateRepoMeta(input: {
    owner: string;
    repo: string;
    description?: string;
    homepage?: string;
    topics?: string[];
  }): Promise<{ fullName: string; description: string; topics: string[] }> {
    const patchBody: Record<string, unknown> = {};
    if (input.description !== undefined) patchBody.description = input.description.trim();
    if (input.homepage !== undefined) patchBody.homepage = input.homepage.trim();
    let updatedDesc = input.description ?? "";
    if (Object.keys(patchBody).length) {
      const r = await this.request<{ description?: string }>(
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`,
        { method: "PATCH", body: JSON.stringify(patchBody) },
      );
      updatedDesc = r.description || "";
    }
    let updatedTopics = input.topics ?? [];
    if (Array.isArray(input.topics)) {
      const normalized = [...new Set(
        input.topics
          .map((t) => t.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, ""))
          .filter(Boolean),
      )].slice(0, 20);
      const tRes = await this.request<{ names?: string[] }>(
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/topics`,
        { method: "PUT", body: JSON.stringify({ names: normalized }) },
      );
      updatedTopics = tRes.names ?? normalized;
    }
    this.cachedOverview = undefined;
    return { fullName: `${input.owner}/${input.repo}`, description: updatedDesc, topics: updatedTopics };
  }

  /** 새 GitHub 레포지토리 생성 (프로필 꾸미기용 <login>/<login> 포함) */
  async createRepo(input: {
    name: string;
    description?: string;
    isPrivate?: boolean;
    autoInit?: boolean;
  }): Promise<GitHubRepo> {
    const name = input.name.trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error("유효한 레포지토리 이름을 입력하세요 (영문/숫자/./_/-).");
    const r = await this.request<{
      id: number; name: string; full_name: string; private: boolean; description?: string;
      homepage?: string; html_url: string; language?: string; stargazers_count: number;
      forks_count: number; open_issues_count: number; topics?: string[]; default_branch: string; updated_at: string;
    }>("/user/repos", {
      method: "POST",
      body: JSON.stringify({
        name,
        description: input.description?.trim() || "",
        private: Boolean(input.isPrivate),
        auto_init: input.autoInit !== false,
      }),
    });
    this.cachedOverview = undefined;
    return {
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      private: Boolean(r.private),
      description: r.description || "",
      homepage: r.homepage || "",
      htmlUrl: r.html_url,
      language: r.language || "",
      stars: r.stargazers_count ?? 0,
      forks: r.forks_count ?? 0,
      openIssues: r.open_issues_count ?? 0,
      commitCount: input.autoInit !== false ? 1 : 0,
      topics: r.topics ?? [],
      defaultBranch: r.default_branch || "main",
      updatedAt: r.updated_at || new Date().toISOString(),
    };
  }

  /** 이슈 생성 */
  async createIssue(owner: string, repo: string, title: string, body = ""): Promise<{ number: number; htmlUrl: string }> {
    const res = await this.request<{ number: number; html_url: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      { method: "POST", body: JSON.stringify({ title: title.trim(), body }) },
    );
    return { number: res.number, htmlUrl: res.html_url };
  }

  /** 멋진 기본 프로필 README 템플릿 생성기 (에이전트나 사용자가 바로 수정해서 커밋 가능) */
  buildProfileTemplate(overview: GitHubOverview): string {
    const { user, repos } = overview;
    const langs = [...new Set(repos.map((r) => r.language).filter(Boolean))].slice(0, 8);
    const topRepos = repos
      .filter((r) => !r.private && r.name.toLowerCase() !== user.login.toLowerCase())
      .sort((a, b) => b.stars - a.stars || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5);

    const badge = (label: string) =>
      `![${label}](https://img.shields.io/badge/${encodeURIComponent(label)}-181A2A?style=for-the-badge&logoColor=b6a6ff)`;

    return [
      `# Hi, I'm ${user.name} (@${user.login}) 👋`,
      "",
      user.bio || "AI 에이전트와 자동화 도구로 아이디어를 빠르게 제품으로 만드는 개발자입니다.",
      "",
      "## 🛠 Tech Stack",
      langs.length ? langs.map(badge).join(" ") : `${badge("TypeScript")} ${badge("Node.js")} ${badge("Python")} ${badge("AI Agents")}`,
      "",
      "## 🚀 Featured Projects",
      ...(topRepos.length
        ? topRepos.map((r) => `- **[${r.name}](${r.htmlUrl})**${r.language ? ` \`${r.language}\`` : ""}${r.stars ? ` ★${r.stars}` : ""} — ${r.description || "진행 중인 프로젝트"}`)
        : ["- 곧 멋진 프로젝트들이 올라올 예정입니다!"]),
      "",
      "## 📊 GitHub Stats",
      `![GitHub Stats](https://github-readme-stats.vercel.app/api?username=${encodeURIComponent(user.login)}&show_icons=true&theme=tokyonight&hide_border=true)`,
      `![Top Langs](https://github-readme-stats.vercel.app/api/top-langs/?username=${encodeURIComponent(user.login)}&layout=compact&theme=tokyonight&hide_border=true)`,
      "",
      "---",
      "*Crafted & kept fresh with ACP Hub Multi-Agent Studio*",
      "",
    ].join("\n");
  }
}
