// 렌더러: 데이터는 전부 textContent로만 넣는다 (에이전트 출력에 HTML이 섞여도 실행되지 않게)
const api = window.hub;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

let state = null;
let currentSession = null; // SessionMeta
let liveAgentEl = null; // 스트리밍 중인 에이전트 메시지 요소
let livePlanEl = null; // 이번 턴에 갱신 중인 에이전트 계획 요소

let councilMode = false;
let councilLobby = false; // 회의 없이 회의실에 들어와 있음
let currentCouncil = null; // 보고 있는 회의 id
const PHASE = { gathering: "소집 중", proposing: "의견", debating: "토론", consensus: "합의", executing: "실행", reviewing: "검토", fixing: "수정", concluding: "결론 정리", done: "끝", failed: "중단", cancelled: "취소됨" };
const MEMBER_STATUS = { joining: "입장 중", idle: "대기", thinking: "생각 중", working: "작업 중", absent: "불참" };
const ENDED = ["done", "failed", "cancelled"];
const space = window.space || { go() {}, setCouncil() {}, setAgents() {}, setApproval() {}, setBusy() {}, macPulse() {}, setExplore() {}, onPick() {}, onRoom() {} };
const ROOM_NAMES = { core: "코어 스파이어", session: "포지", council: "카운슬", gate: "실드 게이트", archive: "아카이브", mac: "디바이스 링크" };
/** 명령으로 보낸 대기 위치 (agentId → 구역). 코어는 스파이어 궤도 */
const agentHome = new Map();
/** 세션이 일하는 구역 (sessionId → 구역). 요청 내용으로 정한다 */
const sessionRoom = new Map();
/** '회의해서', '다 같이' 같은 표현이면 여러 에이전트 회의로 보낸다 */
const COUNCIL_HINT = /(회의\s*(해|해서|로|열어)|다\s*같이|같이\s*의논|의논해|토론해|팀으로|합의해)/;

function councilById(id) { return (state?.councils || []).find((c) => c.id === id); }
function liveCouncil() { return (state?.councils || []).find((c) => !ENDED.includes(c.phase)); }
function memberName(c, id) { return c.members.find((m) => m.agentId === id)?.name || id; }

// ───────── HUD · 빠른 실행 · 명령 팔레트 ─────────
const narrowWindow = matchMedia("(max-width: 1080px)");
let hudOpen = !narrowWindow.matches;
function syncHudVisibility() {
  const homeVisible = !$("center").hidden && !currentSession && !currentCouncil && !councilLobby;
  const toggle = $("toggleHud");
  toggle.hidden = !homeVisible;
  $("hud").hidden = !homeVisible || !hudOpen;
  toggle.setAttribute("aria-expanded", String(!$("hud").hidden));
  toggle.title = hudOpen ? "상태 패널 접기" : "상태 패널 열기";
  toggle.setAttribute("aria-label", toggle.title);
}
$("toggleHud").onclick = () => {
  hudOpen = !hudOpen;
  syncHudVisibility();
};
narrowWindow.addEventListener("change", () => {
  hudOpen = !narrowWindow.matches;
  syncHudVisibility();
});
syncHudVisibility();

function renderHud() {
  if (!state) return;
  const health = new Map((state.agentHealth || []).map((h) => [h.id, h]));
  const busyIds = new Set(state.sessions.filter((x) => x.status === "running" && state.active.includes(x.id)).map((x) => x.agentId));
  const council = liveCouncil();
  for (const m of council?.members || []) if (["thinking", "working"].includes(m.status)) busyIds.add(m.agentId);
  const ids = [...new Set([...(state.config.council?.agents || []), ...state.config.agents.map((a) => a.id)])].filter((id) => state.config.agents.some((a) => a.id === id));
  const quotaMap = new Map((state.quotas || []).map((q) => [q.agentId, q]));
  $("hudAgents").replaceChildren(...ids.map((id, index) => {
    const a = state.config.agents.find((x) => x.id === id);
    const h = health.get(id);
    const q = quotaMap.get(id);
    const cls = !h?.installed ? "off" : busyIds.has(id) ? "busy" : "on";
    const tone = !h?.installed ? "off" : !q ? "" : q.remainingPct <= 15 ? "low" : q.remainingPct <= 40 ? "mid" : "";
    const btn = el("button", `hudAgentQuota ${cls}`);
    btn.type = "button";
    btn.title = q
      ? `${a.name} · ${q.planName} · ${q.remainingPct}% 남음 (${q.remainingUnits}/${q.limitUnits}, ${q.resetInText})`
      : h?.installed ? `${a.command} 사용 가능` : `${a.command}를 찾지 못함 (설치 필요)`;
    btn.onclick = () => showPanel("quotas");
    const top = el("div", "hudAgentTop");
    const label = !h?.installed ? "미설치" : busyIds.has(id) ? `작업·${q?.remainingPct ?? 100}%` : q ? `${q.remainingPct}%` : "대기";
    top.append(avatar(a.name, agentColors.get(id) || AVATAR_COLORS[index % AVATAR_COLORS.length], id), el("span", "", a.name), el("b", tone, label));
    const bar = el("div", "qBar");
    const fill = el("i", tone === "off" ? "" : tone);
    fill.style.width = `${!h?.installed ? 0 : (q ? q.remainingPct : 100)}%`;
    bar.append(fill);
    btn.append(top, bar);
    return btn;
  }));
  if ($("quotaStrip")) {
    const chips = (state.quotas || []).filter((q) => health.get(q.agentId)?.installed || ids.includes(q.agentId)).slice(0, 5).map((q) => {
      const tone = q.remainingPct <= 15 ? "low" : q.remainingPct <= 40 ? "mid" : "";
      const shortName = q.name.replace(/\s*(Code|CLI|\(API 키\))$/i, "");
      return el("span", `qChip ${tone}`, `${shortName} ${q.remainingPct}%`);
    });
    $("quotaStrip").replaceChildren(el("span", "", "구독 잔여"), ...chips);
  }
  $("hudLinks").replaceChildren(...(state.integrations || []).map((i) => {
    const row = el("div", `hudAgent ${i.on ? "on" : "off"}`);
    row.title = i.detail;
    row.append(el("span", "", i.name), el("em", "", i.on ? "연결" : i.detail.includes("필요") ? "키 필요" : "꺼짐"));
    return row;
  }));
  const n = state.approvals.length;
  $("hudApprovals").textContent = n;
  $("hudApprovals").classList.toggle("warn", n > 0);
  $("hudSessions").textContent = state.active.length;
  if ($("hudLinksCount")) $("hudLinksCount").textContent = state.linkCount ?? 0;
  if ($("hudDocsCount")) $("hudDocsCount").textContent = state.docCount ?? 0;
  if ($("hudNewsCount")) $("hudNewsCount").textContent = state.newsCount ?? 0;
  if ($("dockLinks")) {
    $("dockLinks").hidden = !(state.linkCount > 0);
    $("dockLinks").textContent = state.linkCount ?? 0;
  }
  if ($("dockDocs")) {
    $("dockDocs").hidden = !(state.docCount > 0);
    $("dockDocs").textContent = state.docCount ?? 0;
  }
  const activeMcpCount = (state.mcpCatalog || []).filter((m) => m.ready).length + (state.config?.sharedMcpServers?.length || 0);
  if ($("hudMcpState")) {
    $("hudMcpState").textContent = activeMcpCount ? `${activeMcpCount}개 활성` : "설정";
    $("hudMcpState").className = activeMcpCount ? "ok" : "";
  }
  if ($("dockMcp")) {
    $("dockMcp").hidden = !(activeMcpCount > 0);
    $("dockMcp").textContent = String(activeMcpCount);
  }
  if ($("hudProactiveState")) {
    const ps = state.proactiveStatus;
    const on = Boolean(ps?.clipboardWatch || ps?.routinesEnabled);
    $("hudProactiveState").textContent = on ? `ON · ${ps?.enabledRoutineCount ?? 0}루틴` : "꺼짐";
    $("hudProactiveState").className = on ? "ok" : "";
  }
  renderProactiveBanner(state.proactiveStatus?.activeSuggestion || null);
  renderHudEngines();
  if ($("hudGoogleState")) {
    const gs = state.googleStatus;
    $("hudGoogleState").textContent = gs?.connected ? "연결됨" : gs?.hasCredentials ? "로그인 필요" : "설정";
    $("hudGoogleState").className = gs?.connected ? "ok" : "";
  }
  if ($("hudGithubState")) {
    const gh = state.githubStatus;
    $("hudGithubState").textContent = gh?.connected ? `@${gh.login || "연결"}` : "설정";
    $("hudGithubState").className = gh?.connected ? "ok" : "";
  }
  if ($("hudEvolutionState")) {
    const ev = state.evolutionStatus;
    $("hudEvolutionState").textContent = ev?.running
      ? "진화 중…"
      : ev?.enabled
        ? `ON · ${ev.counts?.totalDocs ?? 0}`
        : "꺼짐";
    $("hudEvolutionState").className = ev?.running ? "warn" : ev?.enabled ? "ok" : "";
  }
  if ($("dockEvo")) {
    const ev = state.evolutionStatus;
    const total = ev?.counts?.totalDocs ?? 0;
    $("dockEvo").hidden = !(ev?.running || total > 0);
    $("dockEvo").textContent = ev?.running ? "진화" : String(total);
  }
  if ($("hudMemories")) $("hudMemories").textContent = state.memoryCount ?? 0;
  if ($("hudSkills")) $("hudSkills").textContent = state.skillCount ?? 0;
  if ($("hudPrivacyState")) {
    $("hudPrivacyState").textContent = state.config.brain?.privacyMode ? "로컬 전용" : "하이브리드";
    $("hudPrivacyState").className = state.config.brain?.privacyMode ? "ok" : "";
  }
  if ($("hudVoiceState")) {
    $("hudVoiceState").textContent = state.voiceProfile ? "등록됨" : "미등록";
    $("hudVoiceState").className = state.voiceProfile ? "ok" : "";
  }
  if ($("hudRemoteState")) {
    const r = state.remoteStatus;
    $("hudRemoteState").textContent = r?.gatewayRunning ? `:${r.gatewayPort}` : r?.telegram?.running ? "TG" : "꺼짐";
    $("hudRemoteState").className = r?.gatewayRunning || r?.telegram?.running ? "ok" : "";
  }
  if ($("privacyReadout")) {
    $("privacyReadout").hidden = !state.config.brain?.privacyMode;
    $("privacyReadout").textContent = "보안 모드 · 로컬 전용";
  }
  const online = ids.filter((id) => health.get(id)?.installed).length;
  $("hudAvailable").textContent = `${online}/${ids.length} 사용 가능`;
  $("hudIntegrations").hidden = !state.integrations?.length;
  space.setStatus?.({
    agentsOnline: online,
    agentsTotal: ids.length,
    sessions: state.active.length,
    approvals: n,
    costToday: state.usage?.todayUsd || 0,
    costLimit: state.usage?.dailyUsd || 0,
    councilPhase: council ? PHASE[council.phase] || council.phase : "",
    activity: council ? council.goal.slice(0, 40) : busyIds.size ? `${busyIds.size}명 작업 중` : state.activity?.appName ? `최근 앱 · ${state.activity.appName}` : "",
  });
}

// ───────── 로컬 AI 엔진 스위치 (Glimmer · 3D 스튜디오) ─────────
const ENGINE_LABEL = { missing: "설치 안 됨", stopped: "꺼짐", starting: "켜는 중…", running: "켜짐", external: "터미널에서 켜짐", stopping: "끄는 중…", error: "오류" };
const engineIsOn = (x) => ["starting", "running", "external"].includes(x.state);

async function toggleEngine(id) {
  const target = (state?.engines || []).find((x) => x.id === id);
  if (!target) return;
  if (engineIsOn(target)) {
    if (id === "studio3d" && target.state === "running" && !confirm("3D 스튜디오를 끌까요? 만들고 있는 모델이 있으면 취소됩니다.")) return;
    await call("engineStop", id);
    return;
  }
  const other = state.engines.find((x) => x.id !== id && ["starting", "running"].includes(x.state));
  if (other) {
    const warn = other.id === "studio3d" ? " 만들고 있는 모델이 있으면 취소됩니다." : "";
    if (!confirm(`메모리 때문에 하나만 켤 수 있어요. ${other.name}을(를) 끄고 ${target.name}을(를) 켤까요?${warn}`)) return;
  }
  await call("engineStart", id, Boolean(other));
}

function engineSwitch(x) {
  const btn = el("button", "engineSwitch");
  btn.type = "button";
  btn.setAttribute("role", "switch");
  btn.setAttribute("aria-checked", String(engineIsOn(x)));
  btn.setAttribute("aria-label", `${x.name} 켜기/끄기`);
  btn.title = x.state === "external" ? "터미널에서 켠 엔진은 그 창에서 Ctrl+C로 꺼 주세요" : `${x.name} ${engineIsOn(x) ? "끄기" : "켜기"}`;
  btn.disabled = ["missing", "stopping", "external"].includes(x.state);
  btn.append(el("i"));
  btn.onclick = async () => {
    btn.disabled = true;
    try { await toggleEngine(x.id); } catch { /* call()이 오류를 표시함 */ } finally { btn.disabled = false; }
  };
  return btn;
}

// ───────── 이미지 → 3D 모델 ─────────
const MODEL3D_LABEL = { queued: "대기", starting: "준비 중", running: "만드는 중", done: "완성", error: "실패", cancelled: "취소됨" };
const model3dLive = (j) => ["queued", "starting", "running"].includes(j.state);

let closeViewer = null;
async function openModel3d(job) {
  const dialog = $("model3dDialog");
  $("model3dTitle").textContent = job.title;
  $("model3dInfo").textContent = "불러오는 중…";
  $("model3dReveal").onclick = () => call("model3dReveal", job.id);
  dialog.showModal();
  try {
    const view = await window.show3d($("model3dView"), await call("model3dRead", job.id));
    if (!dialog.open || $("model3dTitle").textContent !== job.title) return view.dispose();
    closeViewer?.();
    closeViewer = view.dispose;
    $("model3dInfo").textContent = `삼각형 ${view.triangles.toLocaleString("ko-KR")}개 · 드래그로 회전, 휠로 확대`;
  } catch (e) {
    $("model3dInfo").textContent = `미리보기를 열 수 없습니다: ${e.message || e}`;
  }
}
$("model3dDialog").addEventListener("close", () => { closeViewer?.(); closeViewer = null; });
$("model3dClose").onclick = () => $("model3dDialog").close();

/** 진행률이 바뀔 때마다 이 목록만 다시 그린다 */
function renderModels3d() {
  const box = $("model3dList");
  if (!box) return;
  const jobs = state?.models3d || [];
  if (!jobs.length) return box.replaceChildren(el("p", "meta", "아직 만든 모델이 없습니다. 이미지를 창에 끌어다 놓거나 위에서 골라 보세요."));
  box.replaceChildren(...jobs.slice(0, 20).map((j) => {
    const row = el("div", "model3dRow");
    const text = el("div", "model3dText");
    text.append(el("strong", "", j.title), el("span", j.state === "error" ? "meta warn" : "meta", j.error || j.step || j.note || `${j.kind === "character" ? `캐릭터 · ${state.model3dSetup.moves[j.move] || ""}` : "소품"}${j.quality === "high" ? " · 고화질" : ""} · ${fmt(new Date(j.createdAt).toISOString())}`));
    const tone = j.state === "done" ? "ok" : j.state === "error" ? "danger" : model3dLive(j) ? "warn" : "";
    row.append(text);
    if (model3dLive(j) && j.state !== "queued") {
      const bar = el("progress", "model3dBar");
      bar.max = 100;
      if (j.percent !== undefined) bar.value = j.percent;
      bar.setAttribute("aria-label", `${j.title} 진행률`);
      row.append(bar);
    }
    row.append(el("span", `pill ${tone}`, `${MODEL3D_LABEL[j.state]}${j.percent === undefined ? "" : ` ${j.percent}%`}`));
    const add = (label, cls, run) => {
      const b = el("button", cls, label);
      b.type = "button";
      b.onclick = run;
      row.append(b);
    };
    if (j.state === "done") {
      add("미리보기", "primary", () => openModel3d(j));
      if (j.rigged) {
        const sel = el("select", "model3dMove");
        sel.setAttribute("aria-label", `${j.title}에 동작 추가`);
        sel.append(new Option("동작 추가…", ""), ...Object.entries(state.model3dSetup.moves).filter(([id]) => id !== j.move).map(([id, name]) => new Option(name, id)));
        sel.onchange = () => { if (sel.value) void call("model3dAddMove", j.id, sel.value).catch(() => undefined); };
        row.append(sel);
      }
      add("Finder에서 보기", "", () => call("model3dReveal", j.id));
    } else if (model3dLive(j)) add("취소", "danger", () => call("model3dCancel", j.id));
    return row;
  }));
}

/** 3D 옵션을 고르고 시작한다. 문서함을 고르면 "docs", 닫으면 "cancel"을 돌려준다. */
async function askModel3d(paths, withDocs) {
  const dialog = $("imageDropDialog");
  const setup = state.model3dSetup;
  setup.rigInstalled = await call("model3dRigReady");
  $("imageDropNames").textContent = paths.map((p) => p.split("/").pop()).join(", ");
  $("m3dDocs").hidden = !withDocs;
  $("m3dMove").replaceChildren(...Object.entries(setup.moves).map(([id, name]) => new Option(name, id)));
  const sync = () => {
    const character = $("m3dKind").value === "character";
    for (const n of dialog.querySelectorAll(".m3dCharacter")) n.hidden = !character;
    dialog.querySelector('button[value="model3d"]').disabled = character && !setup.rigInstalled;
    $("m3dHint").textContent = !character
      ? "배경이 단순하고 물체 하나만 크게 나온 이미지가 좋아요."
      : setup.rigInstalled
        ? "사람형만 됩니다. 정면을 보고 팔을 몸에서 조금 뗀 전신 이미지가 좋아요."
        : `자동 리깅을 먼저 설치해야 합니다. 터미널에서 실행하세요: ${setup.rigCommand}`;
  };
  $("m3dKind").onchange = sync;
  sync();
  const choice = await new Promise((resolve) => {
    let picked = "cancel";
    for (const b of dialog.querySelectorAll("button")) b.onclick = () => { picked = b.value; dialog.close(); };
    dialog.addEventListener("close", () => resolve(picked), { once: true });
    dialog.showModal();
  });
  if (choice === "model3d") {
    await call("model3dCreate", paths, { kind: $("m3dKind").value, quality: $("m3dQuality").value, move: $("m3dMove").value });
    if (tab !== "engines") showPanel("engines");
  }
  return choice;
}

async function pickModel3d() {
  const paths = await call("model3dPick");
  if (paths.length) await askModel3d(paths, false);
}

function renderHudEngines() {
  const making = (state?.models3d || []).find((j) => ["starting", "running"].includes(j.state));
  const engines = state?.engines || [];
  const focused = document.activeElement?.closest?.("#hudEngines .engineRow")?.dataset.engine;
  $("hudEngines")?.replaceChildren(...engines.map((x) => {
    const row = el("div", `engineRow ${x.state}`);
    row.dataset.engine = x.id;
    const name = el("button", "engineName", x.name);
    name.type = "button";
    name.onclick = () => showPanel("engines");
    const label = x.id === "studio3d" && making && x.state === "running" ? `만드는 중${making.percent === undefined ? "" : ` ${making.percent}%`}` : ENGINE_LABEL[x.state] || x.state;
    row.append(name, el("em", "", label), engineSwitch(x));
    return row;
  }));
  if (focused) $("hudEngines").querySelector(`[data-engine="${focused}"] .engineSwitch`)?.focus();
  const on = engines.find(engineIsOn);
  if ($("dockEngines")) {
    $("dockEngines").hidden = !on;
    $("dockEngines").textContent = on ? "ON" : "";
  }
}

function paletteCommands() {
  const cmds = [
    ...Object.entries(ROOM_NAMES).map(([st, name]) => ({ label: `${name}(으)로 이동`, hint: "방", run: () => enterStation(st) })),
    { label: "자유 비행 (1인칭)", hint: "F", run: () => setExplore(true) },
    { label: "회의 모드 켜기/끄기", hint: "회의", run: () => { closePanel(); councilMode = !councilMode; renderHeader(); $("input").focus(); } },
    { label: "새 대화 시작", hint: "세션", run: () => (selectedProject() ? startSession() : ensureLab().then((p) => p && startSession())) },
    { label: "내 작업", hint: "작업실", run: () => showPanel("tasks") },
    { label: "추천 프롬프트", hint: "작성", run: () => showPanel("prompts") },
    { label: "회의 결과", hint: "기록", run: () => showPanel("councils") },
    { label: "승인 요청 보기", hint: "게이트", run: () => showPanel("approvals") },
    { label: "오늘의 브리핑", hint: "보관소", run: () => showPanel("briefing") },
    { label: "체크포인트 (되돌리기)", hint: "보관소", run: () => showPanel("checkpoints") },
    { label: "감사 로그", hint: "보관소", run: () => showPanel("audit") },
    { label: "타이머 · 활동", hint: "비서", run: () => showPanel("assistant") },
    { label: "비서 도구함 · GitHub MCP · Apple 앱", hint: "비서", run: () => showPanel("mcpHub") },
    { label: "능동 루틴 · 스마트 클립보드 비서", hint: "루틴", run: () => showPanel("routines") },
    { label: "문서 인박스 (PDF · PPTX · Word · 이미지)", hint: "문서", run: () => showPanel("docs") },
    { label: "자가 발전 · SQLite 통합 뇌 DB", hint: "진화", run: () => showPanel("evolution") },
    { label: "AI · 개발 뉴스 브레인 (최신 소식 수집 · 뇌 학습)", hint: "뉴스", run: () => showPanel("news") },
    { label: "깃허브 연동 · 프로필/레포 꾸미기", hint: "GitHub", run: () => showPanel("github") },
    { label: "링크 자료함 (스레드 · 인스타 분석)", hint: "자료", run: () => showPanel("links") },
    { label: "프로젝트 분석 · 에이전트 분담 개발", hint: "개발", run: () => showPanel("builder") },
    { label: "구글 5종 연동 (Gmail·캘린더·드라이브)", hint: "연동", run: () => showPanel("google") },
    { label: "구독 에이전트별 남은 사용량", hint: "잔여", run: () => showPanel("quotas") },
    { label: "플로팅 펫 모드로 축소", hint: "⌘⇧P", run: () => call("petToggle", true) },
    { label: "음성 · Voice ID 설정", hint: "Ultron", run: () => showPanel("voice") },
    { label: "Pilot Mode · 화면 분석", hint: "Ultron", run: () => showPanel("pilot") },
    { label: "장기 기억 관리", hint: "Ultron", run: () => showPanel("memory") },
    { label: "스킬(SKILL.md) · 자가 학습", hint: "Ultron", run: () => showPanel("skills") },
    { label: "기능 소개 (에이전트들이 직접 설명)", hint: "소개", run: () => window.tour.start() },
    { label: "손·얼굴 제스처", hint: "카메라", run: () => showPanel("gestures") },
    { label: "로컬 AI 엔진 (Glimmer · 3D 스튜디오)", hint: "엔진", run: () => showPanel("engines") },
    ...(state?.engines || []).filter((x) => !["missing", "external", "stopping"].includes(x.state)).map((x) => ({ label: `${x.name} ${engineIsOn(x) ? "끄기" : "켜기"}`, hint: "엔진", run: () => void toggleEngine(x.id).catch(() => undefined) })),
    { label: "하이브리드 브레인 · 보안 가드", hint: "Ultron", run: () => showPanel("brain") },
    { label: "원격 폰 페어링 · 텔레그램", hint: "Ultron", run: () => showPanel("remote") },
    { label: "HUD: Neural Orb 모드", hint: "HUD", run: () => window.ultronUi?.setHudMode("orb") },
    { label: "센티넬 보안 모드 · 로컬 전용", hint: "HUD", run: () => window.ultronUi?.setHudMode("sentinel") },
    { label: "HUD: Vision 웹캠 모드", hint: "HUD", run: () => window.ultronUi?.setHudMode("vision") },
    { label: "HUD: NEXUS 3D 모드", hint: "HUD", run: () => window.ultronUi?.setHudMode("nexus") },
    { label: "설정 열기", hint: "설정", run: () => showPanel("settings") },
    { label: "프로젝트 추가", hint: "설정", run: () => $("addProject").click() },
  ];
  for (const a of state?.macActions || []) for (const t of a.targets) cmds.push({ label: `${a.name} · ${t.name}`, hint: "Mac", run: () => call("macAction", a.id, t.id, selectedProject()?.id).then(() => showMacWork()) });
  for (const x of (state?.sessions || []).slice(0, 8)) cmds.push({ label: `대화 열기 · ${x.title}`, hint: "세션", run: () => openSession(x) });
  for (const c of (state?.councils || []).slice(0, 5)) cmds.push({ label: `회의 열기 · ${c.goal.slice(0, 40)}`, hint: "회의", run: () => openCouncilRecord(c) });
  return cmds;
}
let paletteSel = 0;
let paletteItems = [];
function renderPalette() {
  const raw = $("paletteInput").value.trim();
  const q = raw.toLowerCase();
  paletteItems = paletteCommands().filter((c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q));
  if (raw) paletteItems.push({ label: `“${raw}” 그대로 시키기`, hint: "↵", run: () => { closePanel(); $("input").value = raw; send(); } });
  paletteSel = Math.max(0, Math.min(paletteSel, paletteItems.length - 1));
  $("paletteList").replaceChildren(...paletteItems.map((c, i) => {
    const li = el("li", "", c.label);
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(i === paletteSel));
    li.append(el("small", "", c.hint));
    li.onclick = () => runPalette(i);
    return li;
  }));
}
function openPalette() {
  if (!state) return;
  if (space.exploring) setExplore(false);
  $("paletteInput").value = "";
  paletteSel = 0;
  renderPalette();
  $("palette").showModal();
  $("paletteInput").focus();
}
$("paletteButton").onclick = openPalette;
function runPalette(i) {
  const c = paletteItems[i];
  $("palette").close();
  c?.run();
}
$("paletteInput").addEventListener("input", () => { paletteSel = 0; renderPalette(); });
$("paletteInput").addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "ArrowDown") { e.preventDefault(); paletteSel = Math.min(paletteItems.length - 1, paletteSel + 1); renderPalette(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); paletteSel = Math.max(0, paletteSel - 1); renderPalette(); }
  else if (e.key === "Enter") { e.preventDefault(); runPalette(paletteSel); }
});
$("palette").addEventListener("click", (e) => { if (e.target === $("palette")) $("palette").close(); });
addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("palette").open ? $("palette").close() : openPalette(); }
});

/** 에이전트를 연구원처럼: 회의 중이면 회의실(실행 단계 담당자는 작업실), 대화 중이면 작업실, 아니면 아트리움 */
/** 드론 위치: 회의 > 승인 대기(게이트) > 작업 중(요청에 맞는 구역) > 명령으로 보낸 곳 > 스파이어 궤도 */
function syncResearchers() {
  if (!state) return;
  const council = liveCouncil();
  const pending = new Set(state.approvals.map((a) => a.sessionId));
  const ids = [...new Set([...(state.config.council?.agents || []), ...state.sessions.filter((x) => state.active.includes(x.id)).map((x) => x.agentId), ...agentHome.keys()])];
  const list = ids.filter((id) => state.config.agents.some((a) => a.id === id)).map((id) => {
    const name = state.config.agents.find((a) => a.id === id)?.name || id;
    const m = council?.members.find((x) => x.agentId === id);
    if (m) {
      const running = council.tasks.find((t) => t.agentId === id && t.status === "running");
      return { id, name, room: running ? "session" : "council", status: m.status };
    }
    const sess = state.sessions.filter((x) => x.agentId === id && state.active.includes(x.id));
    const waiting = sess.find((x) => pending.has(x.id));
    if (waiting) return { id, name, room: "gate", status: "thinking" };
    const run = sess.find((x) => x.status === "running");
    if (run) return { id, name, room: sessionRoom.get(run.id) || "session", status: "busy" };
    const home = agentHome.get(id);
    return { id, name, room: home && home !== "core" ? home : "orbit", status: "idle" };
  });
  space.setAgents(list);
}

function syncSpaceCouncil() {
  const c = councilById(currentCouncil) || liveCouncil();
  space.setCouncil(c ? { phase: c.phase, members: c.members.map(({ agentId, name, status }) => ({ agentId, name, status })) } : null);
}

function hideCouncil() {
  councilLobby = false;
  currentCouncil = null;
  $("center").classList.remove("inCouncil");
  $("councilView").hidden = true;
}

function showCouncil(id) {
  closePanel();
  councilLobby = !id;
  currentCouncil = id;
  currentSession = liveAgentEl = livePlanEl = null;
  $("transcript").replaceChildren();
  $("center").classList.add("inCouncil");
  $("councilView").hidden = false;
  if (!id) $("councilView").scrollTop = 0;
  renderLeft();
  renderHeader();
  renderCouncil();
  space.go("council");
}

/** 회의 중 실시간 발언 (agentId → 지금까지 흘러온 글) */
const councilLive = new Map();
const agentColors = new Map([
  ["claude", "#ff986e"], ["codex", "#a9d1ff"], ["antigravity", "#65d9c3"],
  ["kiro", "#b793ff"], ["gemini", "#80a4ff"],
]);
const AVATAR_COLORS = ["#65e4ff", "#ff7fa8", "#55e5c3", "#ffb870", "#b58cff", "#f4f1a0"];
function avatarColor(c, agentId) {
  if (agentColors.has(agentId)) return agentColors.get(agentId);
  const i = c ? c.members.findIndex((m) => m.agentId === agentId) : (state?.config?.council?.agents || []).indexOf(agentId);
  return AVATAR_COLORS[(i < 0 ? 0 : i) % AVATAR_COLORS.length];
}
/** 마크다운 흔적을 걷어내 말처럼 보이게 */
function plainSpeech(t) {
  return String(t || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*]\s+/gm, "· ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function avatar(name, color, id) {
  const a = el("span", "avatar", (name || "?").replace(/\s*(CLI|Code)$/i, "").slice(0, 1).toUpperCase());
  a.style.setProperty("--c", color);
  a.setAttribute("aria-hidden", "true");
  if (agentColors.has(id)) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS(svg.namespaceURI, "use");
    use.setAttribute("href", "#agent-" + id);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.append(use);
    a.replaceChildren(svg);
  }
  return a;
}
function bubble(c, agentId, text, meta, cls = "") {
  const name = memberName(c, agentId);
  const color = avatarColor(c, agentId);
  const row = el("div", `say ${cls}`);
  row.style.setProperty("--c", color);
  const body = el("div", "sayBody");
  const head = el("div", "sayHead");
  head.append(el("b", "", name));
  if (meta) head.append(el("small", "", meta));
  body.append(head, el("div", "sayText", text));
  row.append(avatar(name, color, agentId), body);
  return row;
}

/** 결론 카드: 첫 줄은 크게, '· ' 줄은 근거, '확인 필요:'는 따로 강조 */
function conclusionCard(c) {
  const card = el("section", "conclusion");
  const lines = plainSpeech(c.conclusion).split("\n").map((l) => l.trim()).filter(Boolean);
  const head = (lines.shift() || "").replace(/^결론\s*[:：]\s*/, "");
  card.append(el("div", "concLabel", "결론"), el("p", "concHead", head));
  const list = el("ul", "concList");
  const checks = [];
  for (const l of lines) {
    if (/^확인\s*필요\s*[:：]/.test(l)) checks.push(l.replace(/^확인\s*필요\s*[:：]\s*/, ""));
    else list.append(el("li", "", l.replace(/^[·•\-]\s*/, "")));
  }
  if (list.children.length) card.append(list);
  for (const ck of checks) card.append(el("p", "concCheck", `확인 필요 · ${ck}`));
  const mod = c.members.find((m) => m.agentId === (state?.config?.council?.moderator)) || c.members.find((m) => m.status !== "absent");
  if (mod) card.append(el("div", "concBy", `정리 · ${mod.name} · 참석 ${c.members.filter((m) => m.status !== "absent").length}명`));
  return card;
}

function renderCouncilChat(c) {
  const chat = $("councilChat");
  const stick = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 40;
  const nodes = [];
  if (c.parent) {
    const p = el("button", "parentLine");
    p.append(el("b", "", "이어서"), document.createTextNode(` ${c.parent.goal}`));
    if (c.parent.conclusion) p.append(el("div", "", `앞 결론 · ${plainSpeech(c.parent.conclusion).split("\n")[0].replace(/^결론\s*[:：]\s*/, "")}`));
    p.onclick = () => {
      const parent = councilById(c.parent.id);
      if (parent) openCouncilRecord(parent);
    };
    p.disabled = !councilById(c.parent.id);
    p.title = "앞 회의 열기";
    nodes.push(p);
  }
  let lastPhase = "";
  for (const l of c.log) {
    if (l.phase !== lastPhase && l.agentId !== "hub") {
      nodes.push(el("div", "phaseMark", PHASE[l.phase] || l.phase));
      lastPhase = l.phase;
    }
    if (l.agentId === "hub") nodes.push(el("div", "sysLine", plainSpeech(l.text)));
    else nodes.push(bubble(c, l.agentId, plainSpeech(l.text), ""));
  }
  if (c.conclusion) nodes.push(conclusionCard(c));
  // 회의 참석자 세션에서 대기 중인 승인 요청을 회의 채팅 안에 직접 표시
  const councilSessionIds = new Set(c.members.flatMap((m) => [m.sessionId, m.execSessionId]).filter(Boolean));
  const councilApprovals = (state?.approvals || []).filter((a) => councilSessionIds.has(a.sessionId) || a.sessionId === "-");
  for (const a of councilApprovals) nodes.push(buildApprovalCard(a));
  // 지금 말하고 있는 사람 (실시간)
  if (!ENDED.includes(c.phase)) {
    for (const m of c.members) {
      if (m.status !== "thinking" && m.status !== "working") continue;
      const live = plainSpeech(councilLive.get(m.agentId) || "");
      nodes.push(bubble(c, m.agentId, live || "", m.status === "working" ? "작업 중" : "", live ? "live" : "typing"));
    }
  }
  chat.replaceChildren(...nodes);
  if (stick || councilApprovals.length) chat.scrollTop = chat.scrollHeight;
}

function renderCouncil() {
  const c = councilById(currentCouncil);
  syncSpaceCouncil();
  if (!c) {
    const ids = state?.config?.council?.agents || [];
    $("councilPhase").textContent = "회의실 · 대기";
    $("councilGoal").textContent = "어떤 주제로 회의할까요?";
    $("councilCancel").hidden = true;
    $("councilResultButton").hidden = true;
    $("councilMembers").replaceChildren(...ids.map((id) => {
      const name = state.config.agents.find((a) => a.id === id)?.name || id;
      const chip = el("div", "member idle");
      chip.append(avatar(name, avatarColor(null, id), id), el("span", "", name));
      return chip;
    }));
    $("councilPlan").replaceChildren(el("div", "muted", "각자 의견을 내고 토론한 뒤, 합의한 작업을 나눠 실행하고 서로 검토합니다."));
    $("councilTasks").replaceChildren();
    $("councilReview").replaceChildren();
    $("councilChat").replaceChildren(el("div", "sysLine", "아직 대화가 없어요"));
    space.setCouncil({ phase: "", members: ids.map((id) => ({ agentId: id, name: id, status: "idle" })) });
    return;
  }
  $("councilPhase").textContent = `${PHASE[c.phase] || c.phase}${c.phase === "debating" ? ` · ${c.round}라운드` : ""}${c.error ? ` · ${c.error}` : ""}`;
  $("councilGoal").textContent = c.goal;
  $("councilCancel").hidden = ENDED.includes(c.phase);
  $("councilResultButton").hidden = !ENDED.includes(c.phase);
  $("councilMembers").replaceChildren(...c.members.map((m) => {
    const chip = el("div", `member ${m.status}`);
    chip.style.setProperty("--c", avatarColor(c, m.agentId));
    chip.title = MEMBER_STATUS[m.status] || m.status;
    chip.append(avatar(m.name, avatarColor(c, m.agentId), m.agentId), el("span", "", m.name), el("em", "", MEMBER_STATUS[m.status] || m.status));
    return chip;
  }));
  const sideHead = c.conclusion ? [el("div", "sideConc", plainSpeech(c.conclusion).split("\n")[0].replace(/^결론\s*[:：]\s*/, ""))] : [];
  $("councilPlan").replaceChildren(...sideHead, ...(c.plan ? [el("div", "planSummary", plainSpeech(c.plan.summary)), ...c.plan.risks.map((r) => el("div", "meta", `주의 · ${r}`))] : [el("div", "muted", "아직 정리 전")]));
  $("councilTasks").replaceChildren(...c.tasks.map((t) => {
    const n = el("div", `task ${t.status}`);
    n.append(el("div", "", `${t.id} · ${t.title}`), el("div", "meta", `${memberName(c, t.agentId)} · ${{ pending: "대기", running: "하는 중", done: "끝", failed: "실패" }[t.status]}`));
    return n;
  }));
  $("councilReview").replaceChildren();
  renderCouncilChat(c);
}
$("councilCancel").onclick = () => currentCouncil && call("cancelCouncil", currentCouncil);
$("councilResultButton").onclick = () => currentCouncil && showPanel("councilResult", currentCouncil, true);

function syncCouncilToggle() {
  $("councilToggle").setAttribute("aria-pressed", String(councilMode));
  const viewing = councilById(currentCouncil);
  if (viewing && ENDED.includes(viewing.phase)) $("input").placeholder = "이어서 물어보세요 — 같은 팀이 앞 결론을 바탕으로 더 조사해요";
  else if (councilMode) $("input").placeholder = "회의 목표 — 에이전트들이 토론·합의 후 나눠서 실행합니다";
}
$("councilToggle").onclick = () => {
  councilMode = !councilMode;
  renderHeader();
  $("input").focus();
};

// ───────── 공간 이동 ─────────
function viewStationName() { return currentCouncil || councilLobby ? "council" : currentSession ? "session" : "core"; }
function updateDock() {
  syncHudVisibility();
  const here = tab ? ({
    tasks: "session", approvals: "gate", mac: "mac", archive: "archive",
    checkpoints: "archive", audit: "archive", briefing: "archive", decisions: "archive",
  })[tab] : viewStationName();
  for (const b of document.querySelectorAll("#dock button, .sidebarAction")) {
    const active = b.dataset.station ? b.dataset.station === here :
      b.dataset.tab === tab || (b.dataset.tab === "councils" && tab === "councilResult");
    b.classList.toggle("here", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  const n = state?.approvals?.length || 0;
  $("dockApprovals").hidden = !n;
  $("dockApprovals").textContent = n;
}

function enterStation(st) {
  if (!state) return;
  if (space.exploring) setExplore(false);
  if (st === "core") {
    councilMode = false;
    home();
  } else if (st === "session") {
    showPanel("tasks");
  } else if (st === "council") {
    councilMode = true;
    const target = scopedCouncils().find((c) => !ENDED.includes(c.phase));
    showCouncil(target?.id || null);
    $("input").focus();
  } else if (st === "gate") {
    showPanel("approvals");
  } else if (st === "archive") {
    showPanel("archive");
  } else if (st === "mac") {
    if (state.macActions?.length) showPanel("mac");
    else {
      space.go("mac");
      toast("디바이스 제어는 macOS와 Windows에서 쓸 수 있어요.");
    }
  }
  updateDock();
}
document.querySelectorAll("#dock [data-station]").forEach((b) => (b.onclick = () => enterStation(b.dataset.station)));

function setExplore(on) {
  if (on && !document.body.classList.contains("has3d")) return;
  if (on) {
    for (const m of document.querySelectorAll("[popover]:popover-open")) m.hidePopover();
    document.activeElement?.blur?.();
  }
  document.body.classList.toggle("exploring", on);
  $("exploreHint").hidden = !on;
  $("exploreToggle").setAttribute("aria-pressed", String(on));
  space.setExplore(on);
  window.syncCoreMotion();
  if (on) $("exitExplore").focus();
  else if (tab) $("panelTitle").focus();
  else if (!$("exploreToggle").getClientRects().length) $("home").focus();
  else $("exploreToggle").focus();
}
$("exploreToggle").onclick = () => setExplore(!space.exploring);
$("exitExplore").onclick = () => setExplore(false);
space.onPick?.((st) => enterStation(st));
space.onRoom?.((st, customLabel) => { $("walkRoom").textContent = customLabel || (st ? `${ROOM_NAMES[st]} 접근 · Enter 진입` : "NEXUS 상공"); });

// ───────── 3D GitHub 스카이라인 도시 연동 (저장소 = 건물 · 1커밋 = 1층 · 클릭 편집) ─────────
let repo3dActive = null;
async function sync3dGithubRepos(fresh = false) {
  if (!state?.githubStatus?.connected) {
    space.setGithubRepos?.([]);
    if ($("repo3dCount")) $("repo3dCount").textContent = "GitHub 연결";
    return;
  }
  try {
    const ov = await api.call("githubOverview", Boolean(fresh));
    const profName = (ov.profileRepoFullName || "").toLowerCase();
    const list = (ov.repos || []).map((r) => ({
      ...r,
      isProfileRepo: r.fullName.toLowerCase() === profName,
    }));
    space.setGithubRepos?.(list);
    if ($("repo3dCount")) $("repo3dCount").textContent = `건물 ${Math.min(18, list.length)}채`;
  } catch {
    /* 오프라인 시 무시 */
  }
}
window.sync3dGithubRepos = sync3dGithubRepos;

async function openRepo3dEditor(repo) {
  if (!repo) return;
  if (space.exploring) setExplore(false);
  repo3dActive = repo;
  space.focusRepo?.(repo.fullName);
  const [owner, name] = repo.fullName.split("/");
  $("repo3dTitle").textContent = repo.fullName;
  $("repo3dPills").replaceChildren(
    el("span", "pill ok", `${repo.commitCount ?? 1}층 (${repo.commitCount ?? 1} 커밋)`),
    ...(repo.language ? [el("span", "pill accent", repo.language)] : []),
    el("span", "pill", repo.private ? "Private" : "Public"),
    el("span", "pill", `★ ${repo.stars ?? 0}`),
    ...(repo.isProfileRepo ? [el("span", "pill warn", "★ 프로필 README 레포")] : []),
  );
  $("repo3dDesc").value = repo.description || "";
  $("repo3dTopics").value = (repo.topics || []).join(", ");
  $("repo3dMsg").value = `docs: update README in ${name}`;
  $("repo3dReadme").value = "";
  $("repo3dStatus").textContent = "README.md 불러오는 중…";
  $("repo3dDialog").showModal();

  try {
    const file = await api.call("githubReadFile", owner, name, "README.md");
    if (repo3dActive?.fullName !== repo.fullName) return;
    $("repo3dReadme").value = file.content || "";
    $("repo3dStatus").textContent = "로드 완료 — 수정 후 커밋하면 건물이 +1층 높아집니다!";
  } catch {
    if (repo3dActive?.fullName !== repo.fullName) return;
    $("repo3dReadme").value = `# ${name}\n\n${repo.description || "프로젝트 소개를 작성하세요."}\n`;
    $("repo3dStatus").textContent = "README.md 없음 — 새로 작성해 커밋하면 +1층 상승!";
  }
}

space.onPickRepo?.((repo) => { void openRepo3dEditor(repo); });

$("repo3dClose")?.addEventListener("click", () => $("repo3dDialog").close());
$("repo3dOpenGh")?.addEventListener("click", () => { if (repo3dActive?.htmlUrl) void call("linksOpenUrl", repo3dActive.htmlUrl); });
$("repo3dSaveMeta")?.addEventListener("click", async () => {
  if (!repo3dActive) return;
  const [owner, repo] = repo3dActive.fullName.split("/");
  await call("githubUpdateRepo", {
    owner,
    repo,
    description: $("repo3dDesc").value,
    topics: $("repo3dTopics").value.split(",").map((s) => s.trim()).filter(Boolean),
  });
  toast(`${repo3dActive.fullName} 소개와 토픽을 저장했습니다!`);
  await sync3dGithubRepos(true);
});
$("repo3dCommit")?.addEventListener("click", async () => {
  if (!repo3dActive) return;
  const btn = $("repo3dCommit");
  btn.disabled = true;
  btn.textContent = "커밋 & 증축 중…";
  try {
    const [owner, repo] = repo3dActive.fullName.split("/");
    const r = await call("githubUpsertFile", {
      owner,
      repo,
      filePath: "README.md",
      content: $("repo3dReadme").value,
      message: $("repo3dMsg").value.trim() || `docs: update README in ${repo}`,
    });
    const nextFloors = (repo3dActive.commitCount ?? 0) + 1;
    repo3dActive = { ...repo3dActive, commitCount: nextFloors };
    $("repo3dDialog").close();
    toast(`커밋 완료 (${r.commitSha.slice(0, 7)})! 🏢 ${repo} 건물이 ${nextFloors}층으로 높아졌습니다!`);
    await sync3dGithubRepos(true);
    space.focusRepo?.(`${owner}/${repo}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "커밋 & 건물 +1층 올리기";
  }
});
$("repo3dAgentPolish")?.addEventListener("click", () => {
  if (!repo3dActive) return;
  const full = repo3dActive.fullName;
  $("repo3dDialog").close();
  closePanel();
  councilMode = false;
  renderHeader();
  $("input").value =
    `내 GitHub 저장소 '${full}' 건물을 멋지게 꾸며줘!\n` +
    `1) github_read_file로 현재 README.md를 읽고 배지·기능·설치·구조를 보강해 github_update_file로 커밋해줘 (커밋하면 3D 건물이 +1층 올라감).\n` +
    `2) github_update_repo로 매력적인 한 줄 소개와 토픽 태그 5~8개를 반영해줘.`;
  syncSend();
  void send();
});
$("sync3dReposBtn")?.addEventListener("click", async () => {
  if (!state?.githubStatus?.connected) return showPanel("github");
  await sync3dGithubRepos(true);
  toast("3D GitHub 저장소 스카이라인을 최신 커밋 층수로 동기화했습니다!");
});
$("newRepo3dBtn")?.addEventListener("click", () => {
  if (!state?.githubStatus?.connected) return showPanel("github");
  $("newRepo3dForm").reset();
  $("newRepo3dDialog").returnValue = "";
  $("newRepo3dDialog").showModal();
});
$("newRepo3dDialog")?.addEventListener("close", async () => {
  if ($("newRepo3dDialog").returnValue !== "ok") return;
  const name = $("nr3Name").value.trim();
  if (!name) return;
  try {
    const created = await call("githubCreateRepo", {
      name,
      description: $("nr3Desc").value.trim(),
      isPrivate: $("nr3Priv").checked,
    });
    toast(`🏢 새 저장소 건물 '${created.fullName}' (1층)이 3D 공간에 세워졌습니다!`);
    await sync3dGithubRepos(true);
    space.focusRepo?.(created.fullName);
  } catch { /* toast handled in call */ }
});

addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if (space.exploring && e.key === "Escape") { e.preventDefault(); setExplore(false); return; }
  if (document.querySelector("dialog[open]")) return;
  if (e.key === "Escape" && !tab && document.body.classList.contains("sentinel-solo") && $("scene").clientHeight) {
    e.preventDefault();
    window.ultronUi.setSentinelSolo(false);
    return;
  }
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
  // 메인 홈 화면에서 Esc 누르면 플로팅 오브 펫으로 부드럽게 축소 전환 (패널 열려 있으면 패널 닫기)
  if (e.key === "Escape" && state?.pilot?.status !== "running") {
    if (tab) { e.preventDefault(); closePanel(); return; }
    if (!currentSession && !currentCouncil && !councilLobby) {
      e.preventDefault();
      void call("petToggle", true);
      return;
    }
  }
  const map = { 1: "core", 2: "session", 3: "council", 4: "gate", 5: "archive", 6: "mac" };
  if (map[e.key]) { e.preventDefault(); enterStation(map[e.key]); }
  else if (!space.exploring && e.key.toLowerCase() === "f") { e.preventDefault(); setExplore(true); }
});

/** 프로젝트가 없으면 기본 연구소 작업 공간(~/ACP-Lab)을 만들어 선택한다 */
async function ensureLab() {
  const preferredAgent = $("agent").value;
  try {
    const p = await call("ensureLab");
    state = await call("state");
    renderLeft();
    $("project").value = p.id;
    $("project").onchange?.();
    if (state.config.agents.some((agent) => agent.id === preferredAgent)) {
      $("agent").value = preferredAgent;
      $("agent").onchange();
    }
    return p;
  } catch {
    return undefined;
  }
}

/** Mac 동작이 실행되면 장비실을 잠깐 비춘다 */
let macReturn;
function showMacWork() {
  space.macPulse(5);
  if (space.exploring || tab) return;
  space.go("mac");
  clearTimeout(macReturn);
  macReturn = setTimeout(() => { if (!tab && !space.exploring) space.go(viewStationName()); }, 3200);
}

async function startCouncil(text, parentId) {
  const p = selectedProject();
  if (!p) {
    toast("회의를 열려면 프로젝트를 먼저 추가하세요.", "warn");
    return;
  }
  const c = await call("startCouncil", p.id, text, parentId);
  councilLobby = false;
  if ($("input").value.trim() === text) $("input").value = "";
  state.councils = [c, ...(state.councils || []).filter((x) => x.id !== c.id)];
  showCouncil(c.id);
}

const PLAN_MARK = { completed: "✓", in_progress: "▸", pending: "○" };
function fillPlan(node, entries) {
  node.replaceChildren(el("div", "planTitle", `계획 ${entries.filter((x) => x.status === "completed").length}/${entries.length}`));
  for (const x of entries) node.append(el("div", `planItem ${x.status}`, `${PLAN_MARK[x.status] || "○"} ${x.content}`));
  return node;
}

/** unified diff 텍스트를 줄별 색상 span으로 (textContent만 사용) */
function diffPre(text) {
  const pre = el("pre", "diff");
  for (const line of text.split("\n")) {
    const cls = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    pre.append(el("span", cls, line + "\n"));
  }
  return pre;
}
let tab = null;
let starting = false;
let checkingAssistant = false;
let hubDraft = "";
let lastTypingPulse = 0;
const sending = new Set();
function tick() {
  $("clock").textContent = new Date().toTimeString().slice(0, 8);
  renderTimerClocks();
}
tick();
setInterval(tick, 1000);

const fmt = (iso) => new Date(iso).toLocaleString("ko-KR", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function toast(text, level = "info") {
  const t = $("toast");
  t.textContent = text;
  t.className = level;
  t.showPopover();
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.hidePopover(), level === "error" ? 6000 : 3000);
}

async function call(method, ...args) {
  try {
    return await api.call(method, ...args);
  } catch (e) {
    const message = String(e.message || e).replace(/^Error invoking remote method 'hub': (Error: )?/, "");
    if (method === "sentinelText" && /^(?:Error: )?unknown method: sentinelText$/.test(message)) {
      toast("이전 버전의 ACP Hub가 실행 중이에요. ⌘Q로 앱을 완전히 종료한 뒤 다시 열어주세요.", "error");
    } else {
      toast(message, "error");
    }
    throw e;
  }
}

async function refresh() {
  state = await call("state");
  renderLeft();
  renderHeader();
  renderActivity();
  renderTimerClocks();
  renderPanel();
  if (state.githubStatus?.connected) void sync3dGithubRepos(false);
}

// ───────── 왼쪽 ─────────
function renderLeft() {
  const proj = $("project");
  const prev = proj.value;
  proj.replaceChildren(...state.config.projects.map((p) => {
    const o = el("option", "", `${p.name}${p.zone === "work" ? " (회사)" : ""}`);
    o.value = p.id;
    return o;
  }));
  proj.disabled = !state.config.projects.length;
  if (proj.disabled) proj.append(el("option", "", "프로젝트 없음"));
  if (prev && state.config.projects.some((p) => p.id === prev)) proj.value = prev;

  const ag = $("agent");
  const prevAg = ag.value;
  const p = selectedProject();
  ag.replaceChildren(...state.config.agents.map((a) => {
    const o = el("option", "", a.name);
    o.value = a.id;
    return o;
  }));
  ag.value = state.config.agents.some(a => a.id === prevAg) ? prevAg : (p?.defaultAgent || state.config.agents[0]?.id || "");

  document.querySelector('#tabs [data-tab="mac"]').hidden = !state.macActions?.length;
  const u = state.usage;
  $("usage").textContent = `$${u.todayUsd.toFixed(2)}${u.dailyUsd ? ` / ${u.dailyUsd}` : ""}`;

  $("cost").value = u.dailyUsd ? Math.min(1, u.todayUsd / u.dailyUsd) : 0;
  $("cost").classList.toggle("limit", $("cost").value >= .85);
  $("cost").hidden = !u.dailyUsd;
  $("newSession").querySelector("span").textContent = starting ? "연결 중…" : p ? "새 세션" : "프로젝트 추가";
  $("newSession").disabled = starting || Boolean(p && !ag.value);
  $("agent").disabled = starting || !ag.value;
  $("agent").title = ag.selectedOptions[0]?.textContent || "";
  proj.title = p?.name || "";
  $("project").disabled ||= starting;
}

function selectedProject() {
  return state?.config.projects.find((p) => p.id === $("project").value);
}

// ───────── 채팅 내 인라인 승인 요청 카드 & 자동 사유 표시 ─────────
const APPROVAL_KIND = {
  "fs.write": "파일 쓰기",
  "fs.read": "파일 읽기",
  terminal: "터미널 명령",
  permission: "도구 권한",
  mac: "디바이스 제어",
  pilot: "Pilot 제어",
};
const APPROVAL_RESULT = {
  approved: { label: "✓ 승인됨", pill: "ok" },
  approved_session: { label: "✓ 이번 세션 동안 허용됨", pill: "ok" },
  rejected: { label: "✕ 거부됨", pill: "danger" },
  timeout: { label: "⏱ 시간 만료", pill: "warn" },
  cancelled: { label: "— 취소됨", pill: "" },
};

function defaultApprovalReason(a) {
  if (a.reason && a.reason.trim()) return a.reason.trim();
  if (a.kind === "fs.write") return "에이전트가 파일을 새로 쓰거나 수정하려고 합니다. 보안 정책상 파일 변경 전 사용자 확인이 필요합니다.";
  if (a.kind === "fs.read") return "프로젝트 폴더 바깥의 파일에 접근하려는 요청이라 보안 확인이 필요합니다.";
  if (a.kind === "terminal") return "터미널 명령은 시스템·파일 변경 또는 외부 통신을 일으킬 수 있어 실행 전 승인이 필요합니다.";
  if (a.kind === "mac") return "앱 또는 시스템 상태를 바꾸는 데스크톱 제어 동작이라 실행 전 승인이 필요합니다.";
  if (a.kind === "pilot") return "Pilot Mode가 화면의 민감한 동작을 자율 수행하기 전 안전 확인이 필요합니다.";
  return "자동 허용 정책에 해당하지 않는 도구/권한 요청이라 실행 전 사용자 확인이 필요합니다.";
}

function buildApprovalCard(a, { compact = false } = {}) {
  const card = el("div", compact ? "approvalInline compact" : "msg approvalInline");
  card.dataset.approvalId = a.id;

  const head = el("div", "approvalHead");
  const badge = el("span", "pill warn", `승인 필요 · ${APPROVAL_KIND[a.kind] || a.kind}`);
  badge.dataset.role = "badge";
  const meta = el("span", "meta", `${a.projectId === "-" ? "이 Mac" : a.projectId} · 만료 ${fmt(a.expiresAt)}`);
  head.append(badge, meta);

  const summary = el("strong", "approvalSummary", a.summary);
  const reason = el("div", "approvalReason", `승인 사유 · ${defaultApprovalReason(a)}`);

  card.append(head, summary, reason);

  if (a.detail && a.detail.trim()) {
    const body = a.format === "diff" ? diffPre(a.detail) : el("pre", "approvalDetail", a.detail);
    body.dataset.role = "detail";
    if (compact && a.detail.length > 180) {
      const det = el("details");
      det.append(el("summary", "", "변경/명령 상세 보기"), body);
      card.append(det);
    } else {
      card.append(body);
    }
  }

  const actions = el("div", "approvalActions");
  const settle = async (choice) => {
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    try {
      await call("approve", a.id, choice);
    } catch {
      for (const b of actions.querySelectorAll("button")) b.disabled = false;
    }
  };
  const no = el("button", "danger", "거부");
  no.type = "button";
  no.onclick = () => settle(false);
  actions.append(no);
  if (a.grantable) {
    const always = el("button", "", "이 세션 동안 허용");
    always.type = "button";
    always.title = "같은 파일·같은 명령은 이 세션이 끝날 때까지 다시 묻지 않음";
    always.onclick = () => settle("session");
    actions.append(always);
  }
  const ok = el("button", "primary", "승인");
  ok.type = "button";
  ok.onclick = () => settle(true);
  actions.append(ok);
  card.append(actions);
  return card;
}

function markApprovalResolved(id, result = "approved") {
  const info = APPROVAL_RESULT[result] || { label: `처리됨 (${result})`, pill: "" };
  for (const card of document.querySelectorAll(`.approvalInline[data-approval-id="${id}"]`)) {
    if (card.closest("#chatApprovals")) {
      card.remove();
      continue;
    }
    card.classList.add("resolved");
    const badge = card.querySelector('[data-role="badge"]');
    if (badge) {
      badge.className = `pill ${info.pill}`.trim();
      badge.textContent = info.label;
    }
    card.querySelector(".approvalActions")?.remove();
    const detail = card.querySelector(':scope > [data-role="detail"]');
    if (detail) {
      const det = el("details");
      det.append(el("summary", "", "요청 상세 보기"), detail);
      card.append(det);
    }
  }
}

/** 현재 열려 있는 화면(세션/회의/홈)에 해당하는 대기 승인 목록 */
function visiblePendingApprovals() {
  const all = state?.approvals || [];
  if (!all.length) return [];
  if (currentSession) {
    const mine = all.filter((a) => a.sessionId === currentSession.id || a.sessionId === "-");
    return mine.length ? mine : all;
  }
  if (currentCouncil) {
    const c = councilById(currentCouncil);
    if (c) {
      const sids = new Set(c.members.flatMap((m) => [m.sessionId, m.execSessionId]).filter(Boolean));
      const mine = all.filter((a) => sids.has(a.sessionId) || a.sessionId === "-");
      return mine.length ? mine : all;
    }
  }
  return all;
}

/** 채팅 영역(#transcript / #councilChat / #chatApprovals)에 승인 카드를 중복 없이 동기화 */
function syncInlineApprovals() {
  if (!state) return;
  const pending = state.approvals || [];
  const pendingIds = new Set(pending.map((a) => a.id));
  const shownInFeed = new Set();

  // 1) 1:1 세션 채팅(#transcript) 내부에 직접 삽입
  if (currentSession && !currentCouncil && !councilLobby) {
    const box = $("transcript");
    for (const old of box.querySelectorAll(".approvalInline:not(.resolved)")) {
      if (!pendingIds.has(old.dataset.approvalId)) markApprovalResolved(old.dataset.approvalId, "approved");
    }
    let appended = false;
    for (const a of pending) {
      if (a.sessionId === currentSession.id || a.sessionId === "-") {
        shownInFeed.add(a.id);
        if (!box.querySelector(`.approvalInline[data-approval-id="${a.id}"]:not(.resolved)`)) {
          box.append(buildApprovalCard(a));
          appended = true;
        }
      }
    }
    if (appended) box.scrollTop = box.scrollHeight;
  }

  // 2) 회의 채팅(#councilChat)에 이미 표시되는 승인 제외
  if (currentCouncil) {
    const c = councilById(currentCouncil);
    if (c) {
      const sids = new Set(c.members.flatMap((m) => [m.sessionId, m.execSessionId]).filter(Boolean));
      for (const a of pending) {
        if (sids.has(a.sessionId) || a.sessionId === "-") shownInFeed.add(a.id);
      }
    }
  }

  // 3) 홈 화면이거나 다른 세션/백그라운드 작업에서 온 승인 → 입력창 바로 위(#chatApprovals)에 표시
  const dock = $("chatApprovals");
  if (!dock) return;
  const extra = pending.filter((a) => !shownInFeed.has(a.id));
  dock.hidden = !extra.length;
  dock.replaceChildren(...extra.map((a) => buildApprovalCard(a, { compact: Boolean(currentSession || currentCouncil) })));
}

// ───────── 가운데 ─────────
function renderHeader() {
  const s = currentSession && (state.sessions.find((x) => x.id === currentSession.id) || currentSession);
  currentSession = s;
  const active = s && state.active.includes(s.id);
  const running = active && s.status === "running";
  const waitingApproval = visiblePendingApprovals().length > 0;
  const agentName = state.config.agents.find(a => a.id === s?.agentId)?.name || s?.agentId;
  const projectName = state.config.projects.find(p => p.id === s?.projectId)?.name || s?.projectId;
  $("center").classList.toggle("inSession", !!s);
  document.querySelector(".sessionHead").hidden = !s;
  $("title").textContent = s?.title || "새 세션";
  $("subtitle").textContent = s ? `${projectName} · ${agentName} · ${!active ? "비활성" : waitingApproval ? "승인 대기 중" : running ? "응답 중" : s.status === "error" ? "오류" : "대기 중"} · $${s.costUsd.toFixed(2)}` : "";
  $("cancel").hidden = !running;
  $("resume").hidden = !s || active;
  $("input").placeholder = waitingApproval
    ? "승인 대기 중 — 위 카드 버튼을 누르거나 '승인' · '세션 허용' · '거부' 입력 후 Enter"
    : running ? "에이전트가 작업 중…"
    : s && !active ? "세션을 이어서 열어주세요"
    : window.ultronUi?.hudMode === "sentinel"
      ? "로컬 전용 · 무엇을 할까요?"
      : "메시지나 작업 요청을 입력하세요 (Enter 전송 · Shift+Enter 줄바꿈)";
  $("input").disabled = starting || (Boolean(running) && !waitingApproval);
  syncCouncilToggle();
  syncSend();
  updateCore();
  updateDock();
  syncInlineApprovals();
}

function syncSend() {
  const text = $("input").value.trim();
  const waitingApproval = visiblePendingApprovals().length > 0;
  $("send").disabled = checkingAssistant || (!waitingApproval && sending.has(currentSession?.id)) || $("input").disabled || !text || text.includes(TEMPLATE_GOAL);
}
$("input").oninput = () => {
  syncSend();
  $("assistantReply").hidden = true;
  const now = performance.now();
  if (now - lastTypingPulse > 160 && state?.activity?.enabled) {
    lastTypingPulse = now;
    window.pulseCore(.36);
  }
};
$("agent").onchange = () => { $("agent").title = $("agent").selectedOptions[0]?.textContent || ""; };
function home() {
  closePanel();
  if (currentSession) $("input").value = "";
  $("assistantReply").hidden = true;
  currentSession = liveAgentEl = livePlanEl = null;
  $("transcript").replaceChildren();
  hideCouncil();
  renderLeft();
  renderHeader();
  space.go("core");
}
$("backHome").onclick = () => showPanel("tasks");
$("home").onclick = () => { if (state) enterStation("core"); };

function addEntry(e) {
  const box = $("transcript");
  if (e.type === "agent" && liveAgentEl) {
    // 스트리밍으로 이미 그린 내용을 확정본으로 교체
    liveAgentEl.textContent = e.text;
    liveAgentEl = null;
    return;
  }
  if (e.type === "plan") {
    // 턴 종료 시 확정본: 이미 그려 둔 실시간 계획이 있으면 그것을 갱신
    if (livePlanEl) {
      fillPlan(livePlanEl, e.entries);
      livePlanEl = null;
      return;
    }
    box.append(fillPlan(el("div", "msg plan"), e.entries));
    box.scrollTop = box.scrollHeight;
    return;
  }
  let node;
  if (e.type === "tool") node = el("div", `msg tool ${e.status || ""}`, `⚙ ${e.title || e.kind || "tool"} — ${e.status || ""}`);
  else node = el("div", `msg ${e.type}`, e.text);
  box.append(node);
  box.scrollTop = box.scrollHeight;
}

async function openSession(s) {
  closePanel();
  if (currentSession?.id !== s.id) $("input").value = "";
  hideCouncil();
  councilMode = false;
  space.go("session");
  currentSession = s;
  $("assistantReply").hidden = true;
  liveAgentEl = livePlanEl = null;
  const entries = await call("transcript", s.id);
  if (currentSession?.id !== s.id) return;
  $("transcript").replaceChildren();
  renderLeft();
  renderHeader();
  entries.forEach(addEntry);
  syncInlineApprovals();
}

async function startSession() {
  const p = selectedProject();
  if (!p || starting) return;
  starting = true;
  renderLeft();
  renderHeader();
  try {
    const s = await call("newSession", p.id, $("agent").value);
    await refresh();
    await openSession(s);
    return s;
  } finally {
    starting = false;
    renderLeft();
    renderHeader();
    $("input").focus();
  }
}
$("newSession").onclick = () => selectedProject() ? startSession() : $("addProject").click();

$("resume").onclick = async () => {
  const s = await call("resumeSession", currentSession.id);
  await refresh();
  await openSession(s);
};

$("cancel").onclick = () => call("cancel", currentSession.id);
$("compactSessionBtn").onclick = async () => {
  if (!currentSession) return;
  const r = await call("compactSession", currentSession.id);
  if (!r.summary) return toast("압축할 대화 내용이 아직 없습니다.", "warn");
  showAssistantReply(`[Residual Memory 압축: ${r.originalChars}자 → ${r.compactedChars}자]\n${r.summary}`);
};
$("pilotQuickBtn").onclick = () => showPanel("pilot");
$("pilotAbortBtn").onclick = async () => {
  if (await call("pilotAbort", "버튼으로 긴급 중단")) toast("Pilot Mode를 즉시 중단했습니다.", "warn");
};
$("petModeBtn").onclick = () => call("petToggle", true);

async function send() {
  const text = $("input").value.trim();
  const pendingForView = visiblePendingApprovals();
  const waitingApproval = pendingForView.length > 0;
  if (!state || checkingAssistant || (!waitingApproval && sending.has(currentSession?.id)) || !text || $("input").disabled) return;
  // 대기 중인 승인 요청이 있을 때 채팅 입력으로 바로 승인/세션 허용/거부 처리
  if (waitingApproval) {
    const norm = text.toLowerCase().replace(/[.!?~]/g, "").trim();
    const target = pendingForView[0];
    if (/^(승인|허용|수락|확인|ㅇㅇ|응|네|예|ok|okay|yes|y|approve|allow)$/.test(norm)) {
      $("input").value = "";
      syncSend();
      await call("approve", target.id, true);
      return;
    }
    if (target.grantable && /^(세션\s*허용|이\s*세션\s*동안\s*허용|항상\s*허용|계속\s*허용|always|session)$/.test(norm)) {
      $("input").value = "";
      syncSend();
      await call("approve", target.id, "session");
      return;
    }
    if (/^(거부|거절|반려|아니|아니오|안돼|취소|ㄴㄴ|no|n|reject|deny)$/.test(norm)) {
      $("input").value = "";
      syncSend();
      await call("approve", target.id, false);
      return;
    }
    if (currentSession && state.active.includes(currentSession.id) && currentSession.status === "running") {
      toast("먼저 위의 승인 카드에서 ‘승인’ 또는 ‘거부’를 누르거나 ‘승인’ / ‘거부’를 입력하세요.", "warn");
      return;
    }
  }
  if (text.includes(TEMPLATE_GOAL)) {
    toast("프롬프트에 작업 목표를 입력하세요.", "warn");
    return;
  }
  if (window.tour.active && /^(그만|멈춰|됐어|스톱|stop)[.!~]*$/i.test(text)) {
    $("input").value = "";
    syncSend();
    window.tour.stop();
    return;
  }
  // 0) "pilot: 목표" / "파일럿: 목표" → 즉시 Pilot Mode 자율 화면 제어
  const pilotMatch = text.match(/^(?:pilot|파일럿)\s*[:：]\s*(.+)$/i);
  if (pilotMatch) {
    const goal = pilotMatch[1].trim();
    $("input").value = "";
    syncSend();
    window.triggerSentinelScan?.();
    window.ultronUi?.onSentinelLog?.("PILOT", `자율 제어 시작: ${goal}`, "warn");
    try {
      const res = await call("pilotRun", goal, 6);
      const steps = res?.logs?.length ?? res?.step ?? 0;
      window.ultronUi?.onSentinelLog?.("PILOT", `완료 (${res?.status || "done"} · ${steps}단계)${res?.summary ? ` — ${res.summary}` : ""}`, res?.status === "error" ? "danger" : "ok");
      if (res?.summary) showAssistantReply(`[Pilot · ${res.status}]\n${res.summary}`);
    } catch { /* call에서 토스트 */ }
    return;
  }
  // 센티넬 요청은 회의·ACP 자동 분기 전에 로컬 경로로 보낸다.
  if (state.config.brain?.privacyMode) {
    checkingAssistant = true;
    syncSend();
    window.setCoreMode("thinking");
    try {
      const reply = await call("sentinelText", text, selectedProject()?.id);
      if (!state.config.brain?.privacyMode) return;
      if ($("input").value.trim() === text) $("input").value = "";
      showAssistantReply(reply);
    } catch { /* 로컬 모델 오류는 call에서 표시하고 입력을 유지한다. */ }
    finally {
      checkingAssistant = false;
      syncSend();
      updateCore();
    }
    return;
  }
  // 1) "클로드 포지로 가서 …" 같은 지휘 명령
  let route = { cmd: null, workRoom: "session" };
  try { route = await call("parseCommand", text); } catch { /* 해석 실패 시 일반 요청 */ }
  let forceAgent;
  let taskText = text;
  if (route.cmd) {
    const all = state.config.council?.agents || [];
    const ids = route.cmd.agents === "all" ? all : route.cmd.agents;
    const names = ids.map((id) => state.config.agents.find((a) => a.id === id)?.name || id).join(", ");
    if (!route.cmd.task) {
      for (const id of ids) agentHome.set(id, route.cmd.room);
      $("input").value = "";
      showAssistantReply(`${names} → ${ROOM_NAMES[route.cmd.room]}`);
      syncResearchers();
      if (ids[0]) space.followAgent(ids[0], 3);
      setTimeout(() => space.go(route.cmd.room), 2600);
      return;
    }
    taskText = route.cmd.task;
    if (ids.length > 1) councilMode = true;
    else {
      forceAgent = ids[0];
      for (const id of ids) agentHome.set(id, route.workRoom);
    }
  }
  // 끝난 회의를 보고 있을 때 묻는 말은 같은 팀의 후속 조사로
  const viewing = councilById(currentCouncil);
  if (!route.cmd && viewing && !ENDED.includes(viewing.phase)) {
    toast("회의가 아직 진행 중이에요. 끝나면 이어서 물어볼 수 있어요.", "warn");
    return;
  }
  if (!route.cmd && viewing && ENDED.includes(viewing.phase)) {
    checkingAssistant = true;
    syncSend();
    try { await startCouncil(text, viewing.id); } catch { /* 토스트로 알림 */ } finally { checkingAssistant = false; syncSend(); }
    return;
  }
  if (!councilMode && COUNCIL_HINT.test(text)) councilMode = true;
  if (councilMode) {
    if (!selectedProject()) await ensureLab();
    checkingAssistant = true;
    syncSend();
    try { await startCouncil(taskText); } catch { /* call()이 토스트로 알림 */ } finally { checkingAssistant = false; syncSend(); }
    return;
  }
  if (forceAgent) {
    // 지목한 에이전트로 새 세션: 그 드론이 작업 구역으로 날아가서 일한다
    if (!selectedProject() && !(await ensureLab())) return;
    $("agent").value = forceAgent;
    currentSession = null;
    const started = await startSession();
    if (!started) return;
    $("input").value = taskText;
  }
  checkingAssistant = true;
  syncSend();
  try {
    const message = forceAgent ? undefined : await call("assistantText", text, selectedProject()?.id);
    if (message) {
      if ($("input").value.trim() === text) $("input").value = "";
      showAssistantReply(message);
      if (/^완료 · /.test(message)) showMacWork();
      return;
    }
  } catch {
    return;
  } finally {
    checkingAssistant = false;
    syncSend();
  }
  if ($("input").value.trim() !== taskText) return;
  if (currentSession && !state.active.includes(currentSession.id)) {
    toast("대화를 계속하려면 세션을 이어서 열어주세요.", "warn");
    return;
  }
  if (!currentSession) {
    if (!selectedProject() && !(await ensureLab())) return;
    const started = await startSession();
    if (!started || currentSession?.id !== started.id) return;
  }
  $("input").value = "";
  sending.add(currentSession.id);
  syncSend();
  const sid = currentSession.id;
  sessionRoom.set(sid, route.workRoom);
  syncResearchers();
  if (route.workRoom !== "session") space.go(route.workRoom);
  space.followAgent(currentSession.agentId, 2.8);
  try {
    const mode = $("orchMode")?.value || "standard";
    const stop = await call("prompt", sid, taskText, { mode });
    if (stop !== "end_turn") toast(`턴 종료: ${stop}`, "warn");
  } catch {
    if (currentSession?.id === sid && !$("input").value) $("input").value = taskText;
  } finally {
    sending.delete(sid);
    if (tab && tab !== "approvals") {
      state = await call("state");
      renderLeft();
      renderHeader();
      updateCounts();
    } else await refresh();
  }
}
$("send").onclick = send;
$("input").addEventListener("keydown", (e) => {
  if (!e.isComposing && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
$("project").onchange = () => {
  const previous = tab;
  const p = selectedProject();
  if (p) $("agent").value = p.defaultAgent;
  home();
  $("input").value = "";
  syncSend();
  if (["tasks", "councils", "decisions", "checkpoints"].includes(previous)) showPanel(previous);
};

// ───────── 작업 공간 페이지 ─────────
const titles = {
  tasks: "내 작업", prompts: "추천 프롬프트", archive: "기록 보관소", councils: "회의 결과", councilResult: "회의 결과 보기",
  assistant: "활동 및 타이머", mac: "디바이스 제어", approvals: "승인 요청", checkpoints: "체크포인트", decisions: "결정 기록",
  audit: "감사 로그", briefing: "오늘의 브리핑", settings: "설정",
  links: "링크 자료함 (스레드 · 인스타 · 웹)", builder: "프로젝트 분석 · 에이전트 분담 개발",
  mcpHub: "개인 비서 도구함 · GitHub MCP · Apple 앱",
  routines: "Heartbeat 능동 루틴 · 스마트 클립보드",
  engines: "로컬 AI 엔진",
  gestures: "손·얼굴 제스처",
  docs: "문서 인박스 (PDF · PPTX · Word · Excel · 이미지)",
  google: "구글 5종 통합 연동", quotas: "구독 에이전트별 남은 사용량",
  news: "AI · 개발 뉴스 브레인 (자동 수집 · 뇌 학습)",
  evolution: "자가 발전 · SQLite FTS5 통합 뇌 DB",
  github: "GitHub 연동 · 에이전트 프로필/레포 꾸미기",
  voice: "음성 · Voice ID", pilot: "Pilot Mode · 화면 제어", memory: "장기 기억 · 지식 저장소",
  skills: "스킬(SKILL.md) · 자가 학습", brain: "하이브리드 브레인 · 보안", remote: "원격 페어링 · 텔레그램",
};
const TEMPLATE_GOAL = "[작업 목표]";
const destination = $("destination");
let resultId = null;
let templateInstructions = "";
const previousPages = [];

function showPanel(id, detailId = null, drillDown = false) {
  if (!state) return;
  if (!drillDown) previousPages.length = 0;
  else if (tab && (tab !== id || resultId !== detailId)) previousPages.push({ id: tab, detailId: resultId });
  displayPanel(id, detailId);
}

function displayPanel(id, detailId) {
  if (space.exploring) setExplore(false);
  for (const menu of document.querySelectorAll("[popover]:popover-open")) menu.hidePopover();
  if (tab !== id || resultId !== detailId) $("panel").replaceChildren();
  tab = destination.dataset.tab = id;
  resultId = detailId;
  $("panelTitle").textContent = titles[id];
  $("center").hidden = true;
  destination.hidden = false;
  $("panel").scrollTop = 0;
  $("panelTitle").focus({ preventScroll: true });
  renderPanel();
  updateDock();
}

function closePanel() {
  if (!tab) return;
  tab = resultId = null;
  previousPages.length = 0;
  $("panel").replaceChildren();
  destination.hidden = true;
  $("center").hidden = false;
  space.go(viewStationName());
  updateDock();
}

document.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => showPanel(b.dataset.tab));
$("dismiss").onclick = () => {
  const previous = previousPages.pop();
  if (previous) return displayPanel(previous.id, previous.detailId);
  closePanel();
  (document.querySelector("#dock [aria-current]") || $("home")).focus();
};

function showAssistantReply(message) {
  $("assistantReply").textContent = message;
  $("assistantReply").hidden = false;
  window.pulseCore(.78);
  if (window.ultronUi?.hudMode === "sentinel" && !/^\[(?:Sentinel|Vision) /.test(String(message || ""))) {
    window.ultronUi?.onSentinelLog?.("REPLY", String(message || "").split("\n")[0], "ok");
    if (window.ultronUi?.sentinelAutoSpeak) void window.ultronUi.speakText(String(message || "").slice(0, 260));
  }
}

function activityLabel() {
  const activity = state?.activity;
  if (!activity?.enabled) return "활동 반응 꺼짐";
  if (activity.phase === "locked") return "화면 잠김";
  if (activity.phase === "idle") return "Mac 대기 중";
  return activity.appName ? `최근 앱 · ${activity.appName}` : "활동 반응 켜짐";
}

function renderActivity() {
  const readout = $("activityReadout");
  readout.textContent = readout.title = activityLabel();
  readout.hidden = !state?.activity?.enabled;
  const summary = $("activitySummary");
  if (summary) summary.textContent = activityLabel();
  if ($("returnToApp")) $("returnToApp").disabled = !state?.activity?.enabled || !state.activity.appName;
}

function timeLeft(deadline) {
  const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const hh = Math.floor(seconds / 3600);
  const mm = String(Math.floor(seconds % 3600 / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderTimerClocks() {
  const readout = $("timerReadout");
  const timers = state?.timers || [];
  readout.hidden = !timers.length;
  if (timers.length) {
    $("timerClock").textContent = timeLeft(timers[0].deadline);
    readout.title = `${timers[0].label} · 타이머 ${timers.length}개`;
  }
  document.querySelectorAll("[data-deadline]").forEach(e => {
    e.textContent = timeLeft(Number(e.dataset.deadline));
  });
}

function renderTimerList() {
  const list = $("timerList");
  if (!list) return;
  const timers = state?.timers || [];
  list.replaceChildren(...timers.map(timer => {
    const row = el("div", "timerRow");
    const time = el("time");
    time.dataset.deadline = String(timer.deadline);
    const cancel = el("button", "danger", "취소");
    cancel.setAttribute("aria-label", `${timer.label} 취소`);
    cancel.onclick = () => call("cancelTimer", timer.id);
    row.append(el("span", "", timer.label), time, cancel);
    return row;
  }));
  if (!timers.length) list.append(el("p", "muted", "실행 중인 타이머 없음"));
  renderTimerClocks();
}

function renderAssistantPanel(panel) {
  const summary = el("div", "muted", activityLabel());
  summary.id = "activitySummary";
  const label = el("label", "activityToggle", "Mac 활동에 반응");
  const toggle = el("input");
  toggle.type = "checkbox";
  toggle.checked = !!state.activity?.enabled;
  label.prepend(toggle);
  toggle.onchange = async () => {
    toggle.disabled = true;
    try {
      state.activity = await call("setActivity", toggle.checked);
      renderActivity();
      updateCore();
    } catch {
      toggle.checked = !!state.activity?.enabled;
    } finally {
      toggle.disabled = false;
    }
  };
  const privacy = el("p", "muted", "최근 앱 이름과 대기 상태를 이 Mac에서만 사용합니다.");
  const back = el("button", "", "이전 앱으로 돌아가기");
  back.id = "returnToApp";
  back.disabled = !state.activity?.enabled || !state.activity.appName;
  back.onclick = async () => {
    try {
      toast(await call("assistantText", "이전 앱으로 돌아가줘", selectedProject()?.id));
    } catch {
      /* 오류는 call에서 표시 */
    }
  };
  const form = el("form", "timerForm");
  const minutes = el("input");
  minutes.type = "number";
  minutes.min = "1";
  minutes.max = "1440";
  minutes.value = "10";
  minutes.required = true;
  minutes.setAttribute("aria-label", "타이머 분");
  const name = el("input");
  name.maxLength = 120;
  name.placeholder = "이름 (선택)";
  name.setAttribute("aria-label", "타이머 이름");
  const start = el("button", "primary", "타이머 시작");
  start.type = "submit";
  const list = el("div");
  list.id = "timerList";
  form.append(name, minutes, el("span", "muted", "분"), start);
  form.onsubmit = async (e) => {
    e.preventDefault();
    start.disabled = true;
    try {
      const timer = await call("startTimer", minutes.valueAsNumber * 60, name.value);
      toast(`타이머 시작 · ${timer.label}`);
      name.value = "";
      window.pulseCore(.9);
    } catch {
      /* 오류는 call에서 표시 */
    } finally {
      start.disabled = false;
    }
  };
  panel.replaceChildren(label, summary, privacy, back, form, list);
  renderTimerList();
}

function updateCore() {
  const busy = state.sessions.some(s => s.status === "running" && state.active.includes(s.id));
  const approval = state.approvals.length > 0;
  const pilotActive = state.pilot?.status === "running";
  const voiceState = window.ultronUi?.voiceState || "idle";
  if ($("pilotAbortBtn")) $("pilotAbortBtn").hidden = !pilotActive;
  space.setApproval(approval || pilotActive);
  space.setBusy(busy || pilotActive || !!liveCouncil());
  syncResearchers();
  renderHud();
  const standby = state.activity?.enabled && ["idle", "locked"].includes(state.activity.phase);
  $("status").textContent = pilotActive ? "PILOT 제어 중" : approval ? "승인 대기" : voiceState === "listening" ? "음성 청취 중" : voiceState === "transcribing" ? "음성 인식 중" : voiceState === "speaking" ? "음성 응답 중" : busy || liveCouncil() ? "작업 중" : standby ? "대기 중" : "시스템 연결됨";
  document.body.classList.toggle("busy", busy || approval || pilotActive);
  const coreMode = pilotActive ? "pilot" : approval ? "approval" : voiceState === "transcribing" ? "thinking" : voiceState !== "idle" ? voiceState : busy ? "busy" : standby ? "standby" : "idle";
  window.setCoreMode(coreMode);
  window.ultronUi?.onStateUpdate?.(state);
}

function updateCounts() {
  const n = state.approvals.length;
  $("approvalCount").hidden = !n;
  $("approvalCount").textContent = n;
  $("pendingCount").textContent = n;
  $("pendingCount").hidden = !n;
  updateCore();
  updateDock();
  return n;
}

function scopedCouncils() {
  const project = selectedProject();
  return (state.councils || []).filter((c) => !project || c.projectId === project.id);
}

function openCouncilRecord(c) {
  if (ENDED.includes(c.phase)) showPanel("councilResult", c.id, true);
  else {
    councilMode = true;
    showCouncil(c.id);
  }
}

function workButton(title, detail, status, tone, open) {
  const button = el("button", "workItem");
  const text = el("div");
  text.append(el("strong", "", title), el("span", "meta", detail));
  const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  arrow.setAttribute("viewBox", "0 0 24 24");
  arrow.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", "#arrow");
  arrow.append(use);
  button.append(text, el("span", `workState ${tone}`, status), arrow);
  button.onclick = open;
  return button;
}

function emptyState(message, label, action) {
  const box = el("div", "emptyState", message);
  if (label) {
    const button = el("button", "", label);
    button.onclick = action;
    box.append(button);
  }
  return box;
}

function renderTasks(panel) {
  const project = selectedProject();
  const councils = state.councils || [];
  const meetingSessions = new Set(councils.flatMap((c) => c.members.flatMap((m) => [m.sessionId, m.execSessionId])));
  const awaiting = new Set(state.approvals.map((a) => a.sessionId));
  const active = new Set(state.active);
  const projectName = (id) => state.config.projects.find((p) => p.id === id)?.name || id;
  const agentName = (id) => state.config.agents.find((a) => a.id === id)?.name || id;
  const sessions = state.sessions.filter((s) =>
    (!project || s.projectId === project.id) && !meetingSessions.has(s.id) && !/^회의(?: 실행)? · /.test(s.title));
  const work = sessions.map((s) => {
    const [label, tone] = awaiting.has(s.id) ? ["승인 대기", "waiting"] :
      s.status === "error" ? ["오류", "error"] :
      !active.has(s.id) ? ["비활성", ""] : s.status === "running" ? ["작업 중", "active"] : ["대기", ""];
    return {
      title: s.latestRequest || s.title,
      detail: `${agentName(s.agentId)} · ${projectName(s.projectId)} · ${fmt(s.updatedAt)}`,
      label, tone, updated: s.updatedAt, open: () => openSession(s),
    };
  });
  for (const c of scopedCouncils()) {
    const waiting = c.members.some((m) => awaiting.has(m.sessionId) || awaiting.has(m.execSessionId));
    const tone = waiting ? "waiting" : c.phase === "failed" ? "error" : ENDED.includes(c.phase) ? "" : "active";
    work.push({
      title: c.goal,
      detail: `회의 · ${projectName(c.projectId)} · ${fmt(c.updatedAt)}`,
      label: waiting ? "승인 대기" : c.phase === "done" ? "완료" : PHASE[c.phase],
      tone, updated: c.updatedAt, open: () => openCouncilRecord(c),
    });
  }
  if (!work.length) return panel.replaceChildren(emptyState("이 작업 공간에 기록된 대화나 회의가 없습니다.", "NEXUS 홈에서 작업 시작", () => enterStation("core")));
  const summary = el("div", "workSummary");
  for (const [label, count] of [
    ["진행 중", work.filter((x) => x.tone === "active").length],
    ["승인 대기", work.filter((x) => x.tone === "waiting").length],
    ["전체", work.length],
  ]) {
    const item = el("span", "workCount", label);
    item.append(el("b", "", count));
    summary.append(item);
  }
  const list = el("div", "workList");
  const priority = { waiting: 0, active: 1, error: 2, "": 2 };
  work.sort((a, b) => priority[a.tone] - priority[b.tone] || b.updated.localeCompare(a.updated));
  list.append(...work.map((item) => workButton(item.title, item.detail, item.label, item.tone, item.open)));
  panel.replaceChildren(summary, list);
}

function renderPrompts(panel) {
  const roles = new Map(state.agentRoles.map((role) => [role.id, role]));
  const available = new Set((state.agentHealth || []).filter((agent) => agent.installed).map((agent) => agent.id));
  const cards = el("div", "promptGrid");
  for (const agent of state.config.agents) {
    const role = roles.get(agent.id);
    if (!role) continue;
    const card = el("section", "card promptCard");
    const name = el("div", "row");
    name.append(el("h2", "", agent.name), el("span", `workState ${available.has(agent.id) ? "active" : ""}`, available.has(agent.id) ? "사용 가능" : "미설치"));
    const use = el("button", "", "입력창에 넣기");
    use.onclick = () => {
      const input = $("input");
      let goal = input.value.trim();
      if (templateInstructions && goal.endsWith(templateInstructions)) {
        goal = goal.slice(0, -templateInstructions.length).trim();
      }
      goal ||= TEMPLATE_GOAL;
      councilMode = false;
      home();
      $("agent").value = agent.id;
      $("agent").onchange();
      templateInstructions = role.instructions;
      input.value = `${goal}\n\n${templateInstructions}`;
      input.focus();
      input.setSelectionRange(goal === TEMPLATE_GOAL ? 0 : goal.length, goal.length);
      syncSend();
    };
    card.append(name, el("div", "roleName", role.focus), el("p", "promptPreview", role.instructions), use);
    cards.append(card);
  }
  panel.replaceChildren(cards.children.length ? cards : emptyState("설정에 등록된 에이전트가 없습니다."));
}

function councilPreview(c) {
  return c.conclusion ? plainSpeech(c.conclusion).split("\n").find((line) => line.trim())?.replace(/^결론\s*[:：]\s*/, "") : "";
}

function renderCouncilRecords(panel) {
  const list = el("div", "workList");
  for (const c of scopedCouncils()) {
    const status = c.phase === "done" ? "완료" : PHASE[c.phase];
    const tone = c.phase === "failed" ? "error" : ENDED.includes(c.phase) ? "" : "active";
    const summary = councilPreview(c);
    const meta = [fmt(c.updatedAt), summary].filter(Boolean).join(" · ");
    list.append(workButton(c.goal, meta, status, tone, () => openCouncilRecord(c)));
  }
  panel.replaceChildren(list.children.length ? list : emptyState("이 작업 공간에 기록된 회의가 없습니다.", "회의실 열기", () => enterStation("council")));
}

function renderCouncilResult(panel) {
  const c = councilById(resultId);
  if (!c) return panel.replaceChildren(emptyState("회의 기록을 찾을 수 없습니다.", "회의 목록", () => showPanel("councils")));
  const intro = el("header", "resultIntro");
  const heading = el("div");
  heading.append(el("h2", "", c.goal), el("div", "meta", `${PHASE[c.phase]} · ${fmt(c.updatedAt)} · 참석 ${c.members.filter((m) => m.status !== "absent").length}명`));
  const transcript = el("button", "", "회의 대화 열기");
  transcript.onclick = () => {
    councilMode = true;
    showCouncil(c.id);
    $("councilGoal").tabIndex = -1;
    $("councilGoal").focus();
  };
  intro.append(heading, transcript);
  const nodes = [intro, c.conclusion ? conclusionCard(c) : emptyState(c.error || "이 회의에는 저장된 결론이 없습니다.")];
  if (c.plan || c.tasks.length || c.review) {
    const result = el("section", "resultBody");
    if (c.plan) result.append(el("h2", "", "합의"), el("p", "planSummary", plainSpeech(c.plan.summary)));
    if (c.tasks.length) result.append(el("h2", "", "분담 작업"));
    for (const task of c.tasks) {
      const item = el("div", `task ${task.status}`);
      item.append(el("strong", "", task.title), el("div", "meta", `${memberName(c, task.agentId)} · ${{ pending: "대기", running: "작업 중", done: "완료", failed: "실패" }[task.status]}`));
      if (task.result) {
        const detail = el("details");
        detail.append(el("summary", "", "실행 결과"), el("p", "", plainSpeech(task.result)));
        item.append(detail);
      }
      result.append(item);
    }
    if (c.review) result.append(el("h2", "", "교차 검토"), el("p", "planSummary", plainSpeech(c.review)));
    nodes.push(result);
  }
  panel.replaceChildren(...nodes);
}

async function renderPanel() {
  const n = updateCounts();
  if (!tab) return;
  const panel = $("panel");
  const p = selectedProject();

  if (tab === "tasks") {
    renderTasks(panel);
  } else if (tab === "prompts") {
    renderPrompts(panel);
  } else if (tab === "councilResult") {
    renderCouncilResult(panel);
  } else if (tab === "assistant") {
    renderAssistantPanel(panel);
  } else if (tab === "mac") {
    const actions = state.macActions || [];
    const action = el("select");
    const target = el("select");
    const request = el("button", "primary", "실행 요청");
    const makeOption = ({id, name}) => {
      const option = el("option", "", name);
      option.value = id;
      return option;
    };
    action.id = "macAction";
    target.id = "macTarget";
    action.replaceChildren(...actions.map(makeOption));
    const fillTargets = () => {
      const current = actions.find(item => item.id === action.value);
      target.replaceChildren(...(current?.targets ?? []).filter(item => item.id !== "project" || p).map(makeOption));
      request.disabled = !target.value;
    };
    action.onchange = fillTargets;
    fillTargets();
    request.onclick = async () => {
      request.disabled = true;
      try {
        toast(await call("macAction", action.value, target.value, p?.id));
      } catch {
        /* 오류는 call에서 표시 */
      } finally {
        request.disabled = false;
      }
    };
    const actionLabel = el("label", "", "동작");
    actionLabel.htmlFor = action.id;
    const targetLabel = el("label", "", "대상");
    targetLabel.htmlFor = target.id;
    const form = el("div", "macControls");
    form.append(actionLabel, action, targetLabel, target, request);
    panel.replaceChildren(form);
  } else if (["mcpHub", "engines", "gestures", "routines", "docs", "briefing", "news", "evolution", "github", "links", "builder", "google", "quotas", "voice", "pilot", "memory", "skills", "brain", "remote"].includes(tab) && window.ultronUi) {
    const launchAgentPrompt = (promptText, useCouncil = false) => {
      closePanel();
      councilMode = Boolean(useCouncil);
      renderHeader();
      $("input").value = promptText;
      syncSend();
      void send();
    };
    await window.ultronUi.renderPanel(tab, panel, { state, selectedProject, call, toast, refresh, el, fmt, showAssistantReply, showPanel, launchAgentPrompt, engineSwitch, ENGINE_LABEL, renderModels3d, pickModel3d, toggleGestures });
  } else if (tab === "archive") {
    const items = [
      ["mcpHub", "skill", "비서 도구함 · MCP"],
      ["engines", "chip", "로컬 AI 엔진"],
      ["routines", "timer", "능동 루틴 · 클립보드"],
      ["docs", "audit", "문서 인박스"],
      ["briefing", "brief", "비주얼 브리핑"],
      ["evolution", "brain", "자가 발전 · 뇌 DB"],
      ["news", "spark", "AI·개발 뉴스 브레인"],
      ["github", "github", "깃허브 꾸미기"],
      ["links", "link", "링크 자료함"],
      ["builder", "blocks", "프로젝트 분해 개발"],
      ["google", "cloud", "구글 5종 연동"],
      ["quotas", "gauge", "구독 잔여량"],
      ["councils", "council", "회의 결과"],
      ["memory", "memory", "장기 기억 · 지식"],
      ["skills", "skill", "스킬 · 자가 학습"],
      ["brain", "brain", "브레인 · 보안"],
      ["checkpoints", "history", "체크포인트"],
      ["decisions", "check", "결정 기록"],
      ["audit", "audit", "감사 로그"],
    ];
    const grid = el("div", "archiveGrid");
    for (const [id, icon, name] of items) {
      const b = el("button");
      b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#${icon}"/></svg>`;
      b.append(el("span", "", name));
      b.onclick = () => showPanel(id, null, true);
      grid.append(b);
    }
    panel.replaceChildren(grid);
  } else if (tab === "councils") {
    renderCouncilRecords(panel);
  } else if (tab === "approvals") {
    const extra = [];
    if (currentSession && state.active.includes(currentSession.id)) {
      const clear = el("button", "", "이 세션의 ‘세션 동안 허용’ 모두 해제");
      clear.onclick = async () => toast(`세션 허용 ${await call("clearGrants", currentSession.id)}건 해제`);
      extra.push(clear);
    }
    if (!n) return panel.replaceChildren(el("div", "muted", "대기 중인 승인 없음"), ...extra);
    panel.replaceChildren(...extra, ...state.approvals.map((a) => {
      const c = el("div", "card");
      const ok = el("button", "ok", "승인");
      const no = el("button", "danger", "거부");
      ok.onclick = () => call("approve", a.id, true);
      no.onclick = () => call("approve", a.id, false);
      const row = el("div", "row end");
      row.append(no);
      if (a.grantable) {
        const always = el("button", "", "이 세션 동안 허용");
        always.title = "같은 파일·같은 명령은 이 세션이 끝날 때까지 다시 묻지 않음";
        always.onclick = () => call("approve", a.id, "session");
        row.append(always);
      }
      row.append(ok);
      const body = a.format === "diff" ? diffPre(a.detail) : el("pre", "", a.detail);
      c.append(
        el("strong", "", a.summary),
        el("div", "meta", `${a.projectId === "-" ? "이 Mac" : a.projectId} · 만료 ${fmt(a.expiresAt)}`),
        el("div", "approvalReason", `승인 사유 · ${defaultApprovalReason(a)}`),
        body,
        row,
      );
      return c;
    }));
  } else if (tab === "checkpoints") {
    const cps = state.checkpoints.filter((c) => !p || c.projectId === p.id);
    if (!cps.length) return panel.replaceChildren(el("div", "muted", "체크포인트 없음 (git 저장소에서 턴마다 생성)"));
    panel.replaceChildren(...cps.map((cp) => {
      const c = el("div", "card");
      const btn = el("button", "", "이 시점으로 복원");
      btn.onclick = async () => {
        if (!confirm(`작업 트리를 ${cp.sha.slice(0, 8)} 시점으로 되돌립니다.\n현재 상태는 백업 체크포인트로 먼저 저장됩니다.`)) return;
        const r = await call("restore", cp.id);
        toast(`복원 완료. 이후 새로 생긴 파일 ${r.addedSince.length}개는 그대로 둠`);
        refresh();
      };
      c.append(el("strong", "", cp.note || "(메모 없음)"), el("div", "meta", `${fmt(cp.createdAt)} · ${cp.sha.slice(0, 10)} · ${cp.id}`), btn);
      return c;
    }));
  } else if (tab === "decisions") {
    if (!p) return panel.replaceChildren(el("div", "muted", "프로젝트를 먼저 추가하세요"));
    const input = el("textarea");
    input.rows = 3;
    input.placeholder = "이 프로젝트에서 정한 것 (새 세션 컨텍스트에 자동 주입)";
    const add = el("button", "primary", "추가");
    add.onclick = async () => {
      if (!input.value.trim()) return;
      await call("addDecision", p.id, input.value);
      await refresh();
    };
    const items = state.decisions.filter((d) => d.projectId === p.id).reverse().map((d) => {
      const c = el("div", "card");
      const del = el("button", "danger", "삭제");
      del.onclick = async () => {
        await call("removeDecision", d.id);
        refresh();
      };
      c.append(el("div", "", d.text), el("div", "meta", d.createdAt.slice(0, 10)), del);
      return c;
    });
    panel.replaceChildren(input, add, ...items);
  } else if (tab === "audit") {
    const rows = await call("audit");
    if (tab !== "audit") return;
    if (!rows.length) return panel.replaceChildren(el("div","muted","아직 감사 기록이 없습니다."));
    panel.replaceChildren(...rows.map((a) => {
      const c = el("div", "card");
      c.append(el("div", "", `${a.action} · ${a.target}`), el("div", `meta ${a.decision}`, `${a.decision} — ${a.reason}`), el("div", "meta", `${fmt(a.t)} · ${a.projectId}`));
      return c;
    }));
  } else if (tab === "settings") {
    const ta = el("textarea");
    ta.value = JSON.stringify(state.config, null, 2);
    const save = el("button", "primary", "저장");
    save.onclick = async () => {
      let cfg;
      try {
        cfg = JSON.parse(ta.value);
      } catch (e) {
        return toast(`JSON 오류: ${e.message}`, "error");
      }
      await call("saveConfig", cfg);
      toast("저장됨. 이미 실행 중인 에이전트에는 새 세션부터 반영");
      refresh();
    };
    const open = el("button", "", "데이터 폴더 열기");
    open.onclick = () => call("openDataDir");
    const row = el("div", "row");
    row.append(save, open);
    panel.replaceChildren(el("div", "muted", `데이터: ${state.dataDir}`), row, ta);
  }
}

// ───────── 프로젝트 추가 ─────────
$("addProject").onclick = () => {
  const f = $("projectForm");
  f.reset();
  f.defaultAgent.replaceChildren(...state.config.agents.map((a) => {
    const o = el("option", "", a.name);
    o.value = a.id;
    return o;
  }));
  f.elements.defaultAgent.value = $("agent").value;
  $("projectDialog").returnValue = "";
  $("projectDialog").showModal();
};
$("pickRoot").onclick = async () => {
  const dir = await call("pickFolder");
  if (dir) $("projectForm").root.value = dir;
};
$("projectForm").onsubmit = (e) => {
  if (e.submitter?.value === "ok" && !$("root").value) {
    e.preventDefault();
    toast("프로젝트 폴더를 선택하세요.", "warn");
    $("pickRoot").focus();
  }
};
$("projectDialog").addEventListener("close", async () => {
  if ($("projectDialog").returnValue !== "ok") return;
  const f = $("projectForm").elements;
  const p = { id: f.id.value, name: f.name.value, root: f.root.value, defaultAgent: f.defaultAgent.value, zone: f.zone.value, profile: f.profile.value };
  try {
    await call("upsertProject", p);
    await refresh();
    $("project").value = p.id;
    $("project").onchange();
  } catch {
    /* toast 처리됨 */
  }
});

// ───────── 이벤트 ─────────
api.onEvent((e) => {
  if (e.type === "securityMode") {
    if (!state) return void refresh();
    if (e.enabled) window.tour.stop();
    state.config.brain.privacyMode = e.enabled;
    updateCore();
  } else if (e.type === "sentinelFlight") {
    document.body.classList.toggle("sentinel-away", e.active);
  } else if (e.type === "activity" && state) {
    const previous = state.activity;
    state.activity = e.activity;
    renderActivity();
    updateCore();
    if (previous?.enabled && e.activity.enabled && e.activity.phase === "active" &&
        (previous.phase !== "active" || previous.appName !== e.activity.appName)) window.pulseCore(1);
  } else if (e.type === "timers" && state) {
    state.timers = e.timers;
    renderTimerClocks();
    renderTimerList();
  } else if (e.type === "timerDue") {
    showAssistantReply(`시간 됐어요 · ${e.timer.label}`);
    toast(`시간 됐어요 · ${e.timer.label}`);
  } else if (e.type === "agentChunk" && state && (state.councils || []).some((c) => !ENDED.includes(c.phase) && c.members.some((m) => m.sessionId === e.sessionId || m.execSessionId === e.sessionId))) {
    const c = state.councils.find((x) => !ENDED.includes(x.phase) && x.members.some((m) => m.sessionId === e.sessionId || m.execSessionId === e.sessionId));
    const m = c.members.find((x) => x.sessionId === e.sessionId || x.execSessionId === e.sessionId);
    councilLive.set(m.agentId, (councilLive.get(m.agentId) || "") + e.text);
    if (c.id === currentCouncil) renderCouncilChat(c);
  } else if (e.type === "agentChunk" && e.sessionId === currentSession?.id) {
    if (!liveAgentEl) {
      liveAgentEl = el("div", "msg agent", "");
      $("transcript").append(liveAgentEl);
    }
    liveAgentEl.textContent += e.text;
    $("transcript").scrollTop = $("transcript").scrollHeight;
  } else if (e.type === "council" && state) {
    for (const m of e.council.members) if (m.status !== "thinking" && m.status !== "working") councilLive.delete(m.agentId);
    state.councils = [e.council, ...(state.councils || []).filter((c) => c.id !== e.council.id)];
    if (e.council.id === currentCouncil) { renderCouncil(); syncCouncilToggle(); }
    else syncSpaceCouncil();
    if (["councils", "councilResult", "tasks"].includes(tab)) renderPanel();
    updateCore();
  } else if (e.type === "plan" && e.sessionId === currentSession?.id) {
    if (!livePlanEl) {
      livePlanEl = el("div", "msg plan");
      $("transcript").append(livePlanEl);
    }
    fillPlan(livePlanEl, e.entries);
    $("transcript").scrollTop = $("transcript").scrollHeight;
  } else if (e.type === "transcript" && e.sessionId === currentSession?.id) {
    addEntry(e.entry);
  } else if (e.type === "approval" || e.type === "approvalResolved") {
    if (e.type === "approval") {
      if (state && !state.approvals.some((x) => x.id === e.request.id)) {
        state.approvals = [...state.approvals, e.request];
      }
      toast(`승인 필요: ${e.request.summary}`, "warn");
      window.ultronUi?.onSentinelLog?.("SHIELD", `승인 요청: ${e.request.summary}`, "warn");
      renderHeader();
      if (currentCouncil) renderCouncil();
    } else if (e.type === "approvalResolved") {
      if (state) state.approvals = state.approvals.filter((x) => x.id !== e.id);
      markApprovalResolved(e.id, e.result);
      window.ultronUi?.onSentinelLog?.("SHIELD", `승인 처리: ${e.result}`, e.result === "rejected" ? "danger" : "ok");
      renderHeader();
      if (currentCouncil) renderCouncil();
    }
    call("state").then((s) => {
      state = s;
      if (["approvals", "tasks"].includes(tab)) renderPanel();
      else {
        updateCounts();
        renderHeader();
        if (currentCouncil) renderCouncil();
      }
    });
  } else if (e.type === "session" || e.type === "budget") {
    call("state").then((s) => {
      state = s;
      renderLeft();
      renderHeader();
      if (tab === "tasks") renderPanel();
    });
  } else if (e.type === "audit") {
    if (e.entry) {
      const tone = e.entry.decision === "deny" ? "danger" : e.entry.decision === "ask" ? "warn" : "ok";
      window.ultronUi?.onSentinelLog?.(String(e.entry.action || "AUDIT").toUpperCase(), `${e.entry.target || ""} — ${e.entry.reason || e.entry.decision}`.trim(), tone);
    }
    if (e.entry?.action === "mac" && e.entry.decision === "info" && /완료/.test(e.entry.reason)) {
      showMacWork();
    }
  } else if (e.type === "pilot" && state) {
    state.pilot = e.pilot;
    const lastStep = e.pilot?.logs?.[e.pilot.logs.length - 1];
    if (lastStep) {
      window.ultronUi?.onSentinelLog?.("PILOT", `${lastStep.action || "step"}: ${lastStep.detail || lastStep.status}`, lastStep.status === "error" || lastStep.status === "blocked" ? "danger" : "ok");
    }
    updateCore();
    if (tab === "pilot") renderPanel();
  } else if (e.type === "voice") {
    window.ultronUi?.onVoiceEvent(e);
    updateCore();
  } else if (e.type === "hudMode") {
    window.ultronUi?.setHudMode(e.mode);
  } else if (e.type === "tour" && state) {
    window.tour.start();
  } else if (e.type === "openTab") {
    showPanel(e.tab);
  } else if (e.type === "forwardPrompt") {
    closePanel();
    $("input").value = e.text;
    void send();
  } else if (e.type === "linkSaved" && state) {
    state.linkCount = (state.linkCount || 0) + 1;
    renderHud();
    if (tab === "links") renderPanel();
  } else if (e.type === "blueprint" && state) {
    if (tab === "builder") renderPanel();
  } else if (e.type === "quotas" && state) {
    state.quotas = e.quotas;
    renderHud();
    if (tab === "quotas") renderPanel();
  } else if (e.type === "githubUpdated") {
    void api.call("githubStatus").then((gh) => {
      if (state) state.githubStatus = gh;
      renderHud();
      void sync3dGithubRepos(true);
      if (tab === "github") renderPanel();
    }).catch(() => undefined);
  } else if (e.type === "evolution" && state) {
    state.evolutionStatus = e.status;
    renderHud();
    window.ultronUi?.onStateUpdate?.(state);
    if (e.cycle) {
      toast(`자가 발전 완료: ${e.cycle.summary}`);
      window.ultronUi?.onSentinelLog?.("EVOLVE", e.cycle.summary, "ok");
    }
    if (tab === "evolution" || tab === "news" || tab === "briefing") renderPanel();
  } else if (e.type === "proactive" && state) {
    state.proactiveStatus = { ...(state.proactiveStatus || {}), activeSuggestion: e.suggestion || null };
    renderProactiveBanner(e.suggestion || null);
    if (e.suggestion) {
      window.pulseCore?.(0.7);
      window.ultronUi?.onSentinelLog?.("CLIPBOARD", `${e.suggestion.title} — ${e.suggestion.preview}`, "ok");
    }
  } else if (e.type === "engines" && state) {
    state.engines = e.engines;
    renderHudEngines();
    if (tab === "engines") renderPanel();
  } else if (e.type === "models3d" && state) {
    state.models3d = e.jobs;
    renderModels3d();
    renderHudEngines();
  } else if (e.type === "routines" && state) {
    state.routines = e.routines;
    if (state.proactiveStatus) {
      state.proactiveStatus.routineCount = e.routines.length;
      state.proactiveStatus.enabledRoutineCount = e.routines.filter((r) => r.enabled).length;
    }
    renderHud();
    if (tab === "routines") renderPanel();
  } else if (e.type === "proactiveResult") {
    if (e.reply) showAssistantReply(e.reply);
    window.ultronUi?.onSentinelLog?.("ASSISTANT", String(e.reply || "").split("\n")[0], "ok");
  } else if (e.type === "docSaved" && state) {
    state.docCount = (state.docCount || 0) + 1;
    renderHud();
    window.ultronUi?.onSentinelLog?.("DOC", `#${e.doc?.num ?? ""} ${e.doc?.title ?? ""} 흡수 완료`, "ok");
    if (tab === "docs" || tab === "evolution") renderPanel();
  } else if (e.type === "notice") {
    toast(e.text, e.level);
  }
});

// ───────── 능동 클립보드 제안 배너 & 전역 파일 드래그&드롭 인박스 ─────────
let currentProactiveSuggestion = null;
function renderProactiveBanner(sug) {
  currentProactiveSuggestion = sug || null;
  const bar = $("proactiveBanner");
  if (!bar) return;
  bar.hidden = !sug;
  if (!sug) return;
  $("proactiveTitle").textContent = `💡 ${sug.title}`;
  $("proactivePreview").textContent = sug.preview || "";
  $("proactiveAcceptBtn").textContent = sug.ctaLabel || "실행";
}
$("proactiveDismissBtn")?.addEventListener("click", () => {
  const id = currentProactiveSuggestion?.id;
  renderProactiveBanner(null);
  void call("proactiveDismiss", id);
});
$("proactiveAcceptBtn")?.addEventListener("click", async () => {
  const sug = currentProactiveSuggestion;
  if (!sug) return;
  const btn = $("proactiveAcceptBtn");
  btn.disabled = true;
  btn.textContent = "처리 중…";
  try {
    const res = await call("proactiveAccept", sug.id);
    renderProactiveBanner(null);
    if (res?.reply) showAssistantReply(res.reply);
    if (res?.openTab) showPanel(res.openTab);
    await refresh();
  } finally {
    btn.disabled = false;
  }
});

let dragDepth = 0;
function hasDroppedFiles(e) {
  return Array.from(e.dataTransfer?.types || []).includes("Files");
}
window.addEventListener("dragenter", (e) => {
  if (!hasDroppedFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  if ($("dropOverlay")) $("dropOverlay").hidden = false;
});
window.addEventListener("dragover", (e) => {
  if (!hasDroppedFiles(e)) return;
  e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!hasDroppedFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 && $("dropOverlay")) $("dropOverlay").hidden = true;
});
window.addEventListener("drop", async (e) => {
  if (!hasDroppedFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  if ($("dropOverlay")) $("dropOverlay").hidden = true;
  const files = Array.from(e.dataTransfer?.files || []);
  const paths = files.map((f) => api.getPathForFile?.(f) || "").filter(Boolean);
  if (!paths.length) return;
  const images = paths.filter((p) => /\.(png|jpe?g|webp)$/i.test(p));
  if (images.length === paths.length && (state?.engines || []).some((x) => x.id === "studio3d" && x.state !== "missing")) {
    await call("imagesDropped", images);
    const choice = await askModel3d(images, true).catch(() => "cancel"); // 오류는 call에서 토스트
    if (choice !== "docs") return;
  }
  toast(`문서 ${paths.length}건 분석·요약 중…`);
  try {
    const res = await call("docIngestFiles", paths);
    if (res?.items?.length) {
      toast(`문서 인박스 저장 완료 (${res.items.length}건) — SQLite 뇌 DB·옵시디언 자동 흡수!`);
      showAssistantReply(res.items.map((d) => `[문서 #${d.num} · ${d.title}]\n${d.summary}`).join("\n\n"));
      await refresh();
    }
    if (res?.errors?.length) toast(`일부 처리 실패: ${res.errors.join(" / ")}`, "warn");
  } catch { /* call에서 토스트 */ }
});

window.tour.init({
  state: () => state,
  home,
  closePanel,
  showPanel,
  speak: (text) => call("voiceSpeak", text).catch(() => undefined),
  stopSpeaking: () => window.ultronUi?.stopSpeaking(),
});

// ───────── 손·얼굴 제스처 ─────────
async function toggleGestures() {
  if (window.gestures.on) return window.gestures.stop();
  try {
    if (!(await call("gestureReady"))) await call("gestureDownload");
    await window.gestures.start();
  } catch (e) {
    const denied = e?.name === "NotAllowedError";
    toast(denied ? "카메라 권한이 없습니다. 시스템 설정 → 개인정보 보호 및 보안 → 카메라에서 허용해 주세요." : `제스처를 켤 수 없습니다: ${e?.message || e}`, "warn");
  }
}

window.gestures.init({
  onState: (on) => {
    $("gestureTab").classList.toggle("live", on);
    $("gestureSeen").textContent = "손이나 얼굴을 보여주세요";
    if (tab === "gestures") renderPanel();
  },
  onSeen: (label) => { $("gestureSeen").textContent = label || "손이나 얼굴을 보여주세요"; },
  onPalm: () => {
    window.tour.stop();
    void window.ultronUi.stopSpeaking();
  },
  onVictory: () => void window.ultronUi.toggleVoiceListening(),
  onThumbsUp: () => (window.tour.active ? window.tour.next() : window.tour.start()),
  onNod: () => window.tour.next(),
  onShake: () => window.tour.stop(),
  onReturn: (ms) => {
    if (ms < 60_000) return;
    const waiting = state?.approvals.length;
    toast(waiting ? `다시 오셨네요. 승인을 기다리는 일이 ${waiting}건 있어요.` : "다시 오셨네요.");
    window.pulseCore(.8);
  },
  onDrag: (dx, dy, x, y) => {
    const under = document.elementFromPoint(x, y);
    if (under?.closest("#scene") && window.ultronUi.hudMode === "nexus") return space.orbitBy(-dx * .006, dy * .004);
    for (let n = under; n; n = n.parentElement) {
      if (n.scrollHeight > n.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return n.scrollBy(0, -dy * 1.6);
    }
  },
  onZoom: (factor) => { if (!tab && window.ultronUi.hudMode === "nexus") space.zoomBy(factor); },
  onClick: () => window.pulseCore(.4),
  onBlocked: () => toast("이 버튼은 손짓으로 누를 수 없어요. 직접 눌러 주세요.", "warn"),
  onFace: (x, y) => space.setLook?.(x * -.16, y * .07),
});
$("gestureOff").onclick = () => window.gestures.stop();

window.ultronUi?.init({
  call,
  toast,
  refresh,
  showPanel,
  securityHome: (enabled) => {
    if (enabled) hubDraft = currentSession || currentCouncil ? "" : $("input").value;
    enterStation("core");
    $("input").value = enabled ? "" : hubDraft;
    syncSend();
  },
  syncPlaceholder: () => { if (state) renderHeader(); },
  emergencyStop: async () => {
    const actions = [];
    const pilotAborted = await api.call("pilotAbort", "센티넬 긴급 정지").catch(() => false);
    if (pilotAborted) actions.push("Pilot 중단");
    const runningSessions = (state?.sessions || []).filter((s) => s.status === "running" && (state?.active || []).includes(s.id));
    for (const s of runningSessions) {
      await api.call("cancel", s.id).catch(() => undefined);
    }
    if (runningSessions.length) actions.push(`세션 ${runningSessions.length}건 취소`);
    const lc = liveCouncil();
    if (lc) {
      await api.call("cancelCouncil", lc.id).catch(() => undefined);
      actions.push("회의 취소");
    }
    await refresh();
    return actions.length ? `긴급 정지: ${actions.join(" · ")}` : "긴급 정지: 진행 중인 작업 없음 (음성 발화 중지 완료)";
  },
  sendText: (t) => {
    closePanel();
    $("input").value = t;
    syncSend();
    void send();
  },
  updateCore,
  showAssistantReply,
});
refresh();
