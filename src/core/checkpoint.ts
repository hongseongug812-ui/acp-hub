import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const exec = promisify(execFile);

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

/**
 * 작업 트리 전체(추적 + .gitignore에 없는 미추적 파일)를 스냅샷 커밋으로 남긴다.
 * 임시 인덱스를 써서 사용자의 인덱스·작업 트리·HEAD는 건드리지 않는다.
 * refs/acp-hub/checkpoints/<id> 로 고정해 GC로 사라지지 않게 한다.
 */
export async function createCheckpoint(root: string, note: string): Promise<{ id: string; sha: string; ref: string }> {
  const tmpIndex = path.join(os.tmpdir(), `acp-hub-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    let head: string | undefined;
    try {
      head = await git(root, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      head = undefined; // 커밋이 없는 새 저장소
    }
    if (head) await git(root, ["read-tree", head], env);
    await git(root, ["add", "-A"], env);
    const tree = await git(root, ["write-tree"], env);
    const args = ["commit-tree", tree, "-m", `acp-hub checkpoint: ${note}`];
    if (head) args.splice(2, 0, "-p", head);
    const sha = await git(root, args, {
      ...env,
      GIT_AUTHOR_NAME: "acp-hub",
      GIT_AUTHOR_EMAIL: "acp-hub@localhost",
      GIT_COMMITTER_NAME: "acp-hub",
      GIT_COMMITTER_EMAIL: "acp-hub@localhost",
    });
    const id = randomUUID().slice(0, 8);
    const ref = `refs/acp-hub/checkpoints/${id}`;
    await git(root, ["update-ref", ref, sha]);
    return { id, sha, ref };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * 체크포인트 시점으로 작업 트리를 되돌린다.
 * - 복원 직전 상태를 먼저 새 체크포인트로 남긴다 (복원 자체도 되돌릴 수 있게).
 * - 체크포인트 이후 새로 생긴 파일은 삭제하지 않고 목록만 돌려준다.
 */
export async function restoreCheckpoint(root: string, sha: string): Promise<{ safety: { id: string; sha: string; ref: string }; addedSince: string[] }> {
  const safety = await createCheckpoint(root, `restore 직전 백업 (→ ${sha.slice(0, 8)})`);
  await git(root, ["restore", `--source=${sha}`, "--worktree", "--", "."]);
  const added = await git(root, ["diff", "--name-only", "--diff-filter=A", sha, safety.sha]);
  return { safety, addedSince: added ? added.split("\n") : [] };
}

export async function recentCommits(root: string, since = "24.hours"): Promise<string[]> {
  try {
    const out = await git(root, ["log", `--since=${since}`, "--pretty=format:%h %s", "--no-merges", "-n", "30"]);
    return out ? out.split("\n") : [];
  } catch {
    return [];
  }
}

export async function changedFileCount(root: string): Promise<number> {
  try {
    const out = await git(root, ["status", "--porcelain"]);
    return out ? out.split("\n").length : 0;
  } catch {
    return 0;
  }
}
