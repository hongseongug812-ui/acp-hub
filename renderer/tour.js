// "너 기능 뭐있어" → 에이전트 드론들이 돌아다니며 허브 기능을 직접 소개한다.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  // who: 이 이야기를 맡을 에이전트. 없으면 다른 에이전트가 대신한다.
  const STEPS = [
    { room: "core", who: "claude", title: "반가워요", text: "저희는 이 허브에서 같이 일하는 팀이에요. 돌아다니면서 뭘 할 수 있는지 보여드릴게요." },
    { room: "session", who: "codex", title: "코드 작업", text: "여기는 작업실이에요. 프로젝트를 고르고 할 일을 적으면 코드를 읽고, 고치고, 테스트까지 돌려요.", tab: "tasks" },
    { room: "council", who: "claude", title: "다 같이 회의", text: "‘회의하자’라고 하면 여기 모여요. 각자 의견을 내고 토론한 다음, 일을 나눠서 하고 서로 검토해요.", tab: "councils" },
    { room: "mac", who: "antigravity", title: "맥 조작과 일정", text: "앱을 열고, 타이머를 맞추고, 캘린더와 미리알림도 챙겨요. ‘내일 3시 회의 잡아줘’처럼 편하게 말하면 돼요.", tab: "assistant" },
    { room: "archive", who: "kiro", title: "기억과 자료", text: "링크, 문서, 뉴스, 지난 작업을 전부 여기에 모아둬요. 나중에 물어보면 바로 찾아드려요.", tab: "evolution" },
    { room: "gate", who: "codex", title: "안전 장치", text: "위험한 일은 먼저 여쭤보고 해요. 작업 전 상태도 저장해 두니까 잘못되면 되돌릴 수 있어요.", tab: "checkpoints" },
    { room: "session", who: "antigravity", title: "이미지로 3D 만들기", text: "이미지를 창에 끌어다 놓으면 3D 모델로 만들어요. 캐릭터는 뼈대랑 동작까지 넣을 수 있어요.", tab: "engines", needs: "studio3d" },
    { room: "core", who: "kiro", title: "손짓과 고갯짓", text: "카메라를 켜면 손가락으로 가리키고 꼬집어서 누를 수 있어요. 고개를 끄덕이면 제가 다음으로 넘어가요.", tab: "gestures" },
    { room: "core", who: "claude", title: "이제 시작해 볼까요?", text: "아래 입력창에 하고 싶은 걸 적어보세요. 저희가 나눠서 할게요." },
  ];

  let ctx;
  let steps = [];
  let index = -1;
  let run = 0; // 단계를 넘길 때마다 올려 이전 음성·타이머를 무효로 만든다
  let returnHud;
  let returnFocus;
  let timer;

  const wait = (ms) => new Promise((r) => { timer = setTimeout(r, ms); });
  const agents = () => {
    const cfg = ctx.state().config;
    const shown = new Set(cfg.council?.agents || []);
    return cfg.agents.filter((a) => shown.has(a.id));
  };

  function start() {
    if (index >= 0) return show(0);
    if (ctx.state().config.brain?.privacyMode) return; // 보안 모드에서는 3D 공간을 쓰지 않는다
    const engines = ctx.state().engines || [];
    steps = STEPS.filter((s) => !s.needs || engines.some((e) => e.id === s.needs && e.state !== "missing"));
    returnFocus = document.activeElement;
    ctx.closePanel();
    ctx.home();
    returnHud = window.ultronUi?.hudMode;
    if (document.body.classList.contains("has3d") && returnHud !== "nexus") window.ultronUi.setHudMode("nexus");
    document.body.classList.add("touring");
    $("tour").hidden = false;
    show(0);
    $("tourNext").focus({ preventScroll: true });
  }

  function stop() {
    if (index < 0) return;
    index = -1;
    run++;
    clearTimeout(timer);
    $("tour").hidden = true;
    document.body.classList.remove("touring");
    window.space?.endTour?.();
    void ctx.stopSpeaking();
    if (returnHud && returnHud !== "nexus" && window.ultronUi.hudMode === "nexus") window.ultronUi.setHudMode(returnHud);
    returnFocus?.isConnected && returnFocus.focus?.({ preventScroll: true });
  }

  async function show(i) {
    if (i >= steps.length) return stop();
    index = Math.max(0, i);
    const mine = ++run;
    clearTimeout(timer);
    const step = steps[index];
    const team = agents();
    const speaker = team.find((a) => a.id === step.who) || team[index % Math.max(1, team.length)];
    window.space?.startTour?.(step.room, speaker?.id);

    $("tourWho").textContent = speaker?.name || "ACP Hub";
    $("tourTitle").textContent = step.title;
    $("tourText").textContent = step.text;
    $("tourCount").textContent = `${index + 1} / ${steps.length}`;
    $("tourPrev").disabled = index === 0;
    $("tourNext").textContent = index === steps.length - 1 ? "끝내기" : "다음";
    $("tourOpen").hidden = !step.tab;
    $("tourOpen").onclick = () => { const { tab } = step; stop(); ctx.showPanel(tab); };

    // 움직임을 줄인 사람은 직접 넘긴다
    const auto = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const spoken = ctx.state().config.voice?.ttsEnabled ? ctx.speak(step.text) : Promise.resolve();
    await Promise.all([spoken, wait(Math.max(5500, step.text.length * 110))]);
    if (mine === run && auto && index < steps.length - 1) show(index + 1);
  }

  function init(context) {
    ctx = context;
    $("tourNext").onclick = () => show(index + 1);
    $("tourPrev").onclick = () => show(index - 1);
    $("tourStop").onclick = stop;
    // 말풍선을 말하는 드론 오른쪽에 붙인다
    let at = { x: -999, y: -999 };
    window.space?.onTour?.((x, y) => {
      if (Math.hypot(x - at.x, y - at.y) < 14) return; // 얼굴 따라 시점이 조금 움직여도 버튼은 제자리
      at = { x, y };
      const box = $("tour");
      const area = box.parentElement;
      const left = Math.min(Math.max(12, x + 70), Math.max(12, area.clientWidth - box.offsetWidth - 12));
      const top = Math.min(Math.max(12, y - box.offsetHeight / 2), Math.max(12, area.clientHeight - box.offsetHeight - 12));
      box.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    });
    addEventListener("keydown", (e) => {
      if (index < 0 || e.isComposing || e.target.closest?.("input, textarea, select, dialog")) return;
      const act = { Escape: stop, ArrowRight: () => show(index + 1), ArrowLeft: () => index > 0 && show(index - 1) }[e.key];
      if (!act) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      act();
    }, true);
  }

  window.tour = {
    init, start, stop,
    next: () => index >= 0 && show(index + 1),
    get active() { return index >= 0; },
  };
})();
