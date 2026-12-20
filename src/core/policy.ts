import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Decision, PolicyConfig, ProjectDef } from "./types.js";

export interface Verdict {
  decision: Decision;
  reason: string;
  /** inside: 프로젝트 안에서 끝나는 동작 (자율 모드 대상). outside/unknown은 자율 모드에서도 정책 그대로 */
  scope?: "inside" | "outside" | "unknown";
}

/** 존재하지 않는 경로는 가장 가까운 존재하는 부모의 realpath + 나머지로 해석 (심볼릭 링크 탈출 방지) */
export function realResolve(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInside(child: string, root: string): boolean {
  const rel = path.relative(realResolve(root), realResolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

export function matchesDenyPath(p: string, patterns: string[]): string | undefined {
  const abs = path.resolve(p);
  const segments = abs.split(path.sep).filter(Boolean);
  const base = path.basename(abs);
  for (const pat of patterns) {
    if (pat.endsWith("/")) {
      const dir = pat.slice(0, -1);
      if (segments.slice(0, -1).some((s) => s.toLowerCase() === dir.toLowerCase())) return pat;
    } else if (globToRegex(pat).test(base)) {
      return pat;
    }
  }
  return undefined;
}

const SHELL_META = /[;&|`$<>(){}\n]|\*\*/;

export class PolicyEngine {
  constructor(private cfg: () => PolicyConfig) {}

  read(filePath: string, project: ProjectDef): Verdict {
    if (!path.isAbsolute(filePath)) return { decision: "deny", reason: "절대경로가 아님" };
    const deny = matchesDenyPath(realResolve(filePath), this.cfg().denyPaths);
    if (deny) return { decision: "deny", reason: `차단 경로 패턴(${deny})` };
    if (isInside(filePath, project.root)) return { decision: this.cfg().readInside, reason: "프로젝트 내부 읽기", scope: "inside" };
    return { decision: this.cfg().readOutside, reason: "프로젝트 외부 읽기", scope: "outside" };
  }

  write(filePath: string, project: ProjectDef): Verdict {
    if (!path.isAbsolute(filePath)) return { decision: "deny", reason: "절대경로가 아님" };
    const deny = matchesDenyPath(realResolve(filePath), this.cfg().denyPaths);
    if (deny) return { decision: "deny", reason: `차단 경로 패턴(${deny})` };
    if (!isInside(filePath, project.root)) return { decision: "deny", reason: "프로젝트 외부 쓰기는 금지" };
    if (realResolve(filePath).split(path.sep).includes(".git")) return { decision: "deny", reason: ".git 내부 직접 쓰기 금지" };
    return { decision: this.cfg().write, reason: "프로젝트 내부 쓰기", scope: "inside" };
  }

  command(cmdline: string, cwd: string | undefined, project: ProjectDef, opts: { env?: boolean } = {}): Verdict {
    const c = this.cfg();
    const line = cmdline.trim();
    for (const re of c.denyCommands) {
      if (new RegExp(re, "i").test(line)) return { decision: "deny", reason: `차단 명령 패턴(${re})` };
    }
    if (cwd && !isInside(cwd, project.root)) return { decision: "deny", reason: "작업 디렉터리가 프로젝트 외부" };
    const meta = SHELL_META.test(line);
    const auto = meta ? undefined : c.autoApproveCommands.find((re) => new RegExp(re, "i").test(line));
    if (auto) {
      const blocker = this.autoApproveBlocker(line, cwd ?? project.root, project, opts);
      if (!blocker) return { decision: "allow", reason: `자동 승인 패턴(${auto})`, scope: "inside" };
      return { decision: c.execute === "deny" ? "deny" : "ask", reason: `자동 승인 제외: ${blocker.why}`, scope: blocker.scope };
    }
    const outside = this.outsidePathArg(line, cwd ?? project.root, project);
    if (outside) return { decision: c.execute === "deny" ? "deny" : "ask", reason: outside, scope: "outside" };
    // 셸 메타문자가 있으면 기본 정책이 allow여도 사람 확인
    if (meta && c.execute === "allow") return { decision: "ask", reason: "셸 메타문자 포함", scope: "inside" };
    return { decision: c.execute, reason: "명령 실행 기본 정책", scope: "inside" };
  }

  /**
   * 자동 승인 패턴에 맞은 명령이 실제로는 읽기 전용이 아닐 수 있는 경우를 찾는다.
   * - 환경변수 지정 (GIT_EXTERNAL_DIFF, NODE_OPTIONS 등으로 임의 코드 실행 가능)
   * - 파일을 쓰거나 외부 프로그램을 부르는 인자 (autoApproveExclude)
   * - 프로젝트 밖 경로나 차단 경로를 가리키는 인자 (readOutside 정책 우회 방지)
   */
  private autoApproveBlocker(line: string, cwd: string, project: ProjectDef, opts: { env?: boolean }): { why: string; scope: "inside" | "outside" } | undefined {
    const c = this.cfg();
    // 경로를 먼저 본다: --output=/tmp/x 처럼 위험 인자이면서 밖을 가리키면 outside로 분류
    const outside = this.outsidePathArg(line, cwd, project);
    if (outside) return { why: outside, scope: "outside" };
    const ex = (c.autoApproveExclude ?? []).find((re) => new RegExp(re, "i").test(line));
    if (ex) return { why: `위험 인자(${ex})`, scope: "inside" };
    if (opts.env) return { why: "환경변수 지정 포함", scope: "inside" };
    return undefined;
  }

  /**
   * 명령 인자 중 프로젝트 밖 경로나 차단 경로를 가리키는 것이 있으면 사유를 돌려준다.
   * 셸 해석 전 문자열 기준이라 변수·치환은 잡지 못한다 (그런 명령은 메타문자로 따로 확인됨).
   */
  outsidePathArg(line: string, cwd: string, project: ProjectDef): string | undefined {
    const c = this.cfg();
    for (const raw of line.split(/\s+/).slice(1)) {
      let tok = raw.replace(/^['"]|['"]$/g, "");
      if (tok.startsWith("-")) {
        const eq = tok.indexOf("=");
        if (eq < 0) continue;
        tok = tok.slice(eq + 1).replace(/^['"]|['"]$/g, "");
      }
      if (!tok) continue;
      const looksPath = tok.startsWith("/") || tok.startsWith("~") || tok === ".." || tok.startsWith("../") || tok.includes("/../") || tok.endsWith("/..");
      const abs = tok.startsWith("~") ? path.join(os.homedir(), tok.slice(1)) : path.resolve(cwd, tok);
      if (looksPath && !isInside(abs, project.root)) return `프로젝트 밖 경로(${tok})`;
      const deny = matchesDenyPath(realResolve(abs), c.denyPaths);
      if (deny) return `차단 경로 패턴(${deny})`;
    }
    return undefined;
  }

  /** 에이전트가 자기 도구로 실행하기 전에 보내는 session/request_permission 판정 */
  permission(
    toolCall: { kind?: string | null; title?: string | null; rawInput?: unknown; locations?: Array<{ path: string }> | null },
    project: ProjectDef,
  ): Verdict {
    const kind = toolCall.kind ?? "other";
    const locs = (toolCall.locations ?? []).map((l) => l.path).filter(Boolean);
    const input = (toolCall.rawInput ?? {}) as Record<string, unknown>;
    const inputPath = [input.file_path, input.path, input.notebook_path].find((v): v is string => typeof v === "string");
    if (inputPath) locs.push(inputPath);

    const worst = (vs: Verdict[], fallback: Verdict): Verdict => {
      if (!vs.length) return fallback;
      return vs.find((v) => v.decision === "deny") ?? vs.find((v) => v.decision === "ask") ?? vs[0];
    };

    switch (kind) {
      case "read":
      case "search":
        return worst(
          locs.map((p) => this.read(p, project)),
          { decision: "allow", reason: "읽기/검색 (경로 정보 없음)", scope: "inside" },
        );
      case "think":
        return { decision: "allow", reason: "think", scope: "inside" };
      case "edit":
      case "delete":
      case "move": {
        const v = worst(
          locs.map((p) => this.write(p, project)),
          { decision: "ask", reason: `${kind} (경로 정보 없음)`, scope: "unknown" },
        );
        // 삭제/이동은 쓰기 정책이 allow여도 사람 확인
        if ((kind === "delete" || kind === "move") && v.decision === "allow") return { decision: "ask", reason: `${kind}는 항상 확인`, scope: "inside" };
        return v;
      }
      case "execute": {
        const cmd = typeof input.command === "string" ? input.command : toolCall.title ?? "";
        const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
        return cmd ? this.command(cmd, cwd, project) : { decision: "ask", reason: "명령 정보 없음", scope: "unknown" };
      }
      case "fetch":
        return { decision: "ask", reason: "외부 네트워크 요청", scope: "outside" };
      default:
        return { decision: "ask", reason: `분류되지 않은 도구(${kind})`, scope: "unknown" };
    }
  }
}
