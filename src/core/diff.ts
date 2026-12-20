/**
 * 승인 화면용 줄 단위 unified diff.
 * 공통 앞뒤를 먼저 잘라내고 가운데만 LCS로 비교한다. 비교 범위가 너무 크면 요약만 돌려준다.
 */
export interface DiffResult {
  text: string;
  added: number;
  removed: number;
  /** 비교 범위가 커서 전체 diff를 만들지 못함 */
  truncated: boolean;
}

const MAX_CELLS = 4_000_000; // LCS 표 크기 상한 (약 2000×2000줄)
const MAX_OUTPUT_LINES = 400;

type Op = { t: " " | "+" | "-"; line: string; a: number; b: number };

function splitLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function lineDiff(oldText: string, newText: string, context = 3): DiffResult {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);

  if (am.length * bm.length > MAX_CELLS) {
    return {
      text: `(변경 범위가 커서 diff 생략: 기존 ${a.length}줄 → 새 ${b.length}줄, 앞 ${pre}줄·뒤 ${suf}줄 동일)`,
      added: bm.length,
      removed: am.length,
      truncated: true,
    };
  }

  // LCS 길이 표 (뒤에서부터)
  const n = am.length;
  const m = bm.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }

  const ops: Op[] = [];
  for (let k = 0; k < pre; k++) ops.push({ t: " ", line: a[k], a: k, b: k });
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      ops.push({ t: " ", line: am[i], a: pre + i, b: pre + j });
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i * w + j + 1] >= dp[(i + 1) * w + j])) {
      ops.push({ t: "+", line: bm[j], a: pre + i, b: pre + j });
      j++;
    } else {
      ops.push({ t: "-", line: am[i], a: pre + i, b: pre + j });
      i++;
    }
  }
  for (let k = 0; k < suf; k++) ops.push({ t: " ", line: a[a.length - suf + k], a: a.length - suf + k, b: b.length - suf + k });

  const added = ops.filter((o) => o.t === "+").length;
  const removed = ops.filter((o) => o.t === "-").length;

  // 변경 주변 context줄만 남겨 hunk로 묶는다
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, idx) => {
    if (o.t === " ") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) keep[k] = 1;
  });
  const out: string[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (!keep[idx]) {
      idx++;
      continue;
    }
    let end = idx;
    while (end < ops.length && keep[end]) end++;
    const hunk = ops.slice(idx, end);
    const aStart = hunk[0].a + 1;
    const bStart = hunk[0].b + 1;
    const aLen = hunk.filter((o) => o.t !== "+").length;
    const bLen = hunk.filter((o) => o.t !== "-").length;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`);
    for (const o of hunk) out.push(`${o.t}${o.line}`);
    idx = end;
  }

  let truncated = false;
  if (out.length > MAX_OUTPUT_LINES) {
    const rest = out.length - MAX_OUTPUT_LINES;
    out.length = MAX_OUTPUT_LINES;
    out.push(`… (${rest}줄 더 있음)`);
    truncated = true;
  }
  return { text: out.join("\n") || "(내용 변경 없음)", added, removed, truncated };
}
