/**
 * 연구소 자연어 명령 해석.
 *   "클로드 작업실로 가"            → 이동만
 *   "다들 회의실 모여"              → 전원 이동
 *   "코덱스 장비실 가서 슬랙 열어"   → 이동 + 작업
 *   "키로한테 로그 정리 시켜"        → 작업 (방은 내용으로 추론)
 * 에이전트 이름이 없으면 undefined를 돌려주고, 일반 요청 흐름으로 넘어간다.
 */
export type Room = "core" | "session" | "council" | "gate" | "archive" | "mac";

export interface LabCommand {
  /** 대상 에이전트 id. "all"이면 회의 참석자 전원 */
  agents: string[] | "all";
  room?: Room;
  task?: string;
}

const ROOM_WORDS: Array<[Room, string[]]> = [
  ["session", ["작업실", "포지", "forge", "워크스테이션", "책상"]],
  ["council", ["회의실", "카운슬", "council", "원탁", "돔"]],
  ["archive", ["기록 보관소", "아카이브", "archive", "보관소", "기록실", "서버실", "자료실"]],
  ["gate", ["실드 게이트", "보안 게이트", "게이트", "실드", "보안실"]],
  ["mac", ["디바이스 링크", "장비실", "링크", "안테나", "맥실", "제어실"]],
  ["core", ["스파이어", "코어", "아트리움", "리액터", "로비", "중앙", "가운데"]],
];

const AGENT_WORDS: Record<string, string[]> = {
  claude: ["클로드", "claude", "클코"],
  codex: ["코덱스", "codex"],
  antigravity: ["안티그래비티", "안티", "그래비티", "antigravity", "agy"],
  gemini: ["제미나이", "제미니", "gemini"],
  kiro: ["키로", "kiro"],
};
const ALL_WORDS = ["다들", "전원", "모두", "애들", "전부", "다 같이", "다같이", "모든 에이전트"];

const PARTICLE = "(?:이|가|은|는|아|야|한테|에게|랑|하고|도)?";
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 방 이름 → id */
export function roomOf(text: string): Room | undefined {
  for (const [room, words] of ROOM_WORDS) if (words.some((w) => text.includes(w))) return room;
  return undefined;
}

/** 작업 내용으로 일할 방을 고른다: Mac 조작은 장비실, 조사·기록은 보관소, 나머지는 작업실 */
export function inferRoom(task: string): Room {
  if (/(열어|켜\s*줘|실행해|꺼\s*줘|종료해|앱|브라우저|사파리|크롬|슬랙|카톡|카카오톡|노션|음악|볼륨|알림|클립보드|파인더|단축어|스크린샷|맥\s|맥에서)/i.test(task)) return "mac";
  if (/(로그(?!인|아웃)|기록|조사|리서치|찾아\s*봐|찾아봐|검색|분석|정리해|요약|문서\s*읽|읽어\s*봐|감사)/.test(task)) return "archive";
  return "session";
}

export function parseLabCommand(input: string, agentIds: string[]): LabCommand | undefined {
  const text = input.normalize("NFC").trim().replace(/[.!?。~]+$/, "");
  if (!text) return undefined;

  // 문장 앞부분에서 에이전트 지목 찾기
  let agents: string[] | "all" | undefined;
  let rest = text;
  const allRe = new RegExp(`^(?:${ALL_WORDS.map(esc).join("|")})${PARTICLE}\\s*`, "i");
  const allMatch = allRe.exec(text);
  if (allMatch) {
    agents = "all";
    rest = text.slice(allMatch[0].length);
  } else {
    const picked: string[] = [];
    let cursor = text;
    // "클로드랑 코덱스" 처럼 여러 명
    for (;;) {
      let hit = false;
      for (const [id, words] of Object.entries(AGENT_WORDS)) {
        if (!agentIds.includes(id)) continue;
        const m = new RegExp(`^(?:${words.map(esc).join("|")})${PARTICLE}\\s*`, "i").exec(cursor);
        if (m) {
          if (!picked.includes(id)) picked.push(id);
          cursor = cursor.slice(m[0].length);
          hit = true;
          break;
        }
      }
      if (!hit) break;
    }
    if (picked.length) {
      agents = picked;
      rest = cursor;
    }
  }
  if (!agents) return undefined;
  rest = rest.trim();

  // "<방>(으)로/에 <이동 동사>(서 <작업>)?"
  const roomRe = new RegExp(`^(${ROOM_WORDS.flatMap(([, w]) => w).map(esc).join("|")})\\s*(?:에서|으로|로|에)?\\s*`);
  const moveVerb = /^(?:가\s*줘|가라|가|가세요|이동해\s*줘|이동해|이동|모여|모여\s*줘|와|와\s*줘|들어가|들어가\s*줘|집합)(?:\s*서|\s*가지고|\s*$)/;
  const rm = roomRe.exec(rest);
  if (rm) {
    const room = roomOf(rm[1])!;
    const after = rest.slice(rm[0].length);
    const vm = moveVerb.exec(after);
    if (vm) {
      const task = after.slice(vm[0].length).trim();
      return { agents, room, task: task || undefined };
    }
    // "회의실에서 설계 검토해" → 방 + 작업
    if (after) return { agents, room, task: after.replace(/\s*(?:시켜|해\s*줘)$/, "").trim() || after };
    return { agents, room };
  }

  // "<작업> 시켜" / 그냥 "<작업>"
  const task = rest.replace(/\s*(?:좀\s*)?(?:시켜\s*줘|시켜|맡겨|해\s*줘|해라|해)$/, "").trim();
  if (!task) return undefined;
  return { agents, task: rest.trim() };
}
