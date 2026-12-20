// 플로팅 오브 펫 · 드래그 · 링크 저장 · 음성 입력 · 상태별 표정 · Esc 절전/부활
(() => {
  "use strict";

  const api = window.hub;
  const $ = (id) => document.getElementById(id);
  const canvas = $("petCanvas");
  const ctx = canvas.getContext("2d");

  let mode = "idle"; // "idle" | "listening" | "transcribing" | "busy" | "speaking" | "pilot" | "approval"
  let audioLevel = 0;
  let t = 0;
  let blinkTimer = 3.2;
  let happyUntil = 0;
  let approvals = 0;
  let pilot = false;
  let building = "";
  let voice = "idle";
  let recording = false;
  let micPending = false;
  let transcribing = false;
  let dropping = false;
  let sleeping = false;
  let sleepScale = 1;
  let lookX = 0, lookY = 0, targetX = 0, targetY = 0;
  let bubbleTimeout;
  let notice = null;
  let pendingSuggestion = null;

  // 음성 녹음 (메인 렌더러와 동일한 16kHz PCM + 자동 무음 감지)
  let micStream = null;
  let audioCtx = null;
  let micProc = null;
  let micChunks = [];
  let micRate = 48000;
  let hasSpeech = false;
  let speechFrames = 0;
  let silenceMs = 0;

  function notify(text, cls) {
    notice = { text, cls };
    clearTimeout(bubbleTimeout);
    bubbleTimeout = setTimeout(() => {
      notice = null;
      renderStatus();
    }, 2700);
    renderStatus();
  }

  function paintBubble(text, cls = "") {
    const b = $("bubble");
    b.textContent = text;
    b.title = text;
    const root = $("petRoot");
    root.classList.toggle("ok", cls === "ok");
    root.classList.toggle("warn", cls === "warn");
  }

  function showHappy(text) {
    happyUntil = performance.now() + 2600;
    notify(text, "ok");
  }

  function setSleeping(on) {
    sleeping = Boolean(on);
    $("petRoot").classList.toggle("sleeping", sleeping);
    if (sleeping) {
      $("quickForm").hidden = true;
    } else {
      showHappy("다시 켜졌어요!");
    }
  }

  const TAU = Math.PI * 2;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const palettes = {
    idle: ["#81e7ff", "#8a7bff", "#ec9fff"],
    listening: ["#a3fff9", "#2bbbad", "#96ffba"],
    speaking: ["#bafaff", "#3988ff", "#acaaff"],
    busy: ["#b7faff", "#487aff", "#9ad4ff"],
    approval: ["#fff0b5", "#fd8856", "#ffbc59"],
    pilot: ["#ffccdd", "#fa4275", "#fa82ff"],
    happy: ["#c2faff", "#a580ff", "#ff99dc"],
  };

  function disc(x, y, r, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  }

  function glow(x, y, r, color) {
    const fade = ctx.createRadialGradient(x, y, 0, x, y, r);
    fade.addColorStop(0, color);
    fade.addColorStop(1, color.slice(0, 7) + "00");
    disc(x, y, r, fade);
  }

  function star(x, y, r, color) {
    glow(x, y, r * 2, color + "50");
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    for (const [dx, dy] of [[.74, 0], [0, 1], [-.74, 0], [0, -1]]) {
      ctx.quadraticCurveTo(x, y, x + r * dx, y + r * dy);
    }
    ctx.fill();
  }

  // Draw the two halves separately so the satellite passes behind the orb.
  function orbit(front, ice, accent) {
    ctx.save();
    ctx.rotate(-.34);
    const band = ctx.createLinearGradient(-152, 0, 152, 0);
    band.addColorStop(0, ice);
    band.addColorStop(.36, ice + "66");
    band.addColorStop(.7, accent + "bb");
    band.addColorStop(1, "#fff4ff");
    ctx.strokeStyle = band;
    ctx.lineWidth = front ? 2.3 : 1.6;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.ellipse(0, 0, 153, 58, 0, front ? 0 : Math.PI, front ? Math.PI : TAU);
    ctx.stroke();
    ctx.shadowBlur = 0;
    const angle = t * .53 + 2.25;
    if ((Math.sin(angle) >= 0) === front) {
      const x = 153 * Math.cos(angle), y = 58 * Math.sin(angle);
      glow(x, y, 21, ice + "bb");
      disc(x, y, 6, ice);
      disc(x - 1, y - 1, 3.4, "#ffffff");
    }
    ctx.restore();
  }

  function drawFace(ice, happy) {
    ctx.save();
    ctx.translate(lookX, lookY - 3);
    ctx.lineCap = "round";
    const blink = sleeping || (!reducedMotion.matches && blinkTimer < .15);
    for (const dir of [-1, 1]) {
      const x = 32 * dir;
      glow(x, -4, 28, ice + "49");
      ctx.fillStyle = ctx.strokeStyle = "#e2fcff";
      ctx.lineWidth = 6;
      ctx.shadowColor = ice;
      ctx.shadowBlur = 9;
      ctx.beginPath();
      if (happy || blink || mode === "pilot") {
        const arch = happy ? -21 : blink ? -2 : -7;
        ctx.moveTo(x - 10 * dir, happy ? -3 : 0);
        ctx.quadraticCurveTo(x, arch, x + 10 * dir, mode === "pilot" ? -11 : happy ? -3 : 0);
        ctx.stroke();
      } else {
        const h = mode === "approval" ? 32 : 27;
        const eye = ctx.createLinearGradient(x, -19, x, 9);
        eye.addColorStop(0, "#ffffff");
        eye.addColorStop(1, ice);
        ctx.fillStyle = eye;
        ctx.roundRect(x - 7.5, -5 - h / 2, 15, h, 8);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
      if (mode !== "pilot") {
        ctx.fillStyle = "#ff91ca";
        ctx.beginPath();
        ctx.ellipse(47 * dir, 16, 10, 4, 0, 0, TAU);
        ctx.fill();
        glow(47 * dir, 16, 17, "#fd6fbd59");
      }
    }
    ctx.strokeStyle = ice;
    ctx.lineWidth = 4;
    ctx.beginPath();
    if (mode === "speaking" || mode === "listening" || mode === "transcribing") {
      for (let i = -2; i <= 2; i++) {
        const height = 2 + (3 - Math.abs(i)) * (1 + audioLevel * 2 + Math.sin(10 * t + i));
        ctx.moveTo(i * 6, 16 - height);
        ctx.lineTo(i * 6, 16 + height);
      }
    } else if (mode === "approval") {
      ctx.arc(0, 17, 6, 0, TAU);
    } else {
      ctx.moveTo(-10, 14);
      ctx.quadraticCurveTo(0, happy ? 32 : 25, 10, 14);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawOrb(now) {
    const happy = now < happyUntil && mode === "idle" && !dropping && !sleeping;
    const [ice, violet, pink] = palettes[dropping ? "listening" : happy ? "happy" : mode] || palettes.idle;
    ctx.save();
    ctx.translate(192, 146 + Math.sin(t * 2) * 5 * sleepScale);
    const sc = sleepScale * (1 + audioLevel * .06);
    ctx.scale(sc, sc);
    ctx.globalAlpha = 0.52 + 0.48 * sleepScale;
    glow(0, 0, 144, violet + "94");
    for (const [i, [x, y, size]] of [[-128, -50, 13], [-107, -78, 6], [129, 49, 10], [90, 90, 5], [118, -86, 8]].entries()) {
      star(x, y + 3 * Math.sin(t + i), size * (1 + .21 * Math.sin(t * 3 + i)), i % 2 ? pink : ice);
    }
    orbit(false, ice, pink);

    const glass = ctx.createRadialGradient(-7, -11, 8, 0, 0, 104);
    glass.addColorStop(0, "#12132d");
    glass.addColorStop(.52, "#1a1942");
    glass.addColorStop(.77, "#342c63");
    glass.addColorStop(.93, violet);
    glass.addColorStop(1, "#edeaff");
    disc(0, 0, 103, glass);
    ctx.save();
    ctx.clip();
    ctx.globalCompositeOperation = "lighter";
    glow(-67, -46, 86, ice + "68");
    glow(70, 43, 86, pink + "65");
    // Flowing filaments around the rim leave the middle clear for expressions.
    const silk = ctx.createLinearGradient(-86, -44, 88, 51);
    silk.addColorStop(0, ice);
    silk.addColorStop(.46, violet);
    silk.addColorStop(1, pink);
    ctx.strokeStyle = silk;
    ctx.lineWidth = .95;
    for (let i = 0; i < 44; i++) {
      const f = i / 43;
      ctx.beginPath();
      for (let j = 0; j < 96; j++) {
        const a = j * TAU / 96;
        const wave = Math.sin(3 * a + t * .66 + 3 * f) * 13 + Math.cos(2 * a - t * .48 + 2 * f) * 9;
        const radius = 80 + f * 18 + wave * (1 - f * .52);
        ctx.lineTo(Math.cos(a) * radius, Math.sin(a) * radius);
      }
      ctx.closePath();
      ctx.globalAlpha = .12 + .2 * Math.sin(f * Math.PI);
      ctx.stroke();
    }
    ctx.restore();
    ctx.fillStyle = "#ffffff3d";
    ctx.beginPath();
    ctx.ellipse(-46, -67, 24, 6, -.54, 0, TAU);
    ctx.fill();
    star(-61, -56, 10, "#ffffff");
    star(69, 24, 5, "#fffaff");
    drawFace(ice, happy);
    orbit(true, ice, pink);
    if (happy) {
      ctx.translate(91, -79 + Math.sin(t * 5) * 4);
      ctx.fillStyle = "#ff89bb";
      ctx.beginPath();
      ctx.moveTo(0, 16);
      ctx.bezierCurveTo(-35, -7, -10, -24, 0, -10);
      ctx.bezierCurveTo(10, -24, 35, -7, 0, 16);
      ctx.fill();
    }
    ctx.restore();
  }

  let prev = 0;
  let animation;
  function frame(now) {
    const dt = Math.min(.08, (now - prev) / 1000);
    if (dt >= .03) {
      prev = now;
      if (!reducedMotion.matches) {
        t += dt * (sleeping ? .45 : ["busy", "pilot", "transcribing"].includes(mode) ? 2 : 1);
        blinkTimer -= dt;
        if (blinkTimer < 0) blinkTimer = 2.6 + Math.random() * 3.5;
      }
      const targetSleepScale = sleeping ? .52 : 1;
      sleepScale += (targetSleepScale - sleepScale) * Math.min(1, dt * 8);
      lookX += (targetX - lookX) * .22;
      lookY += (targetY - lookY) * .22;
      audioLevel = Math.max(0, audioLevel - dt * 2.2);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawOrb(now);
    }
    animation = requestAnimationFrame(frame);
  }
  function syncMotion() {
    cancelAnimationFrame(animation);
    if (!document.hidden) animation = requestAnimationFrame(frame);
  }
  document.addEventListener("visibilitychange", syncMotion);
  syncMotion();

  // ───────── 빠른 링크/명령 전송 ─────────

  async function submitText(text) {
    const clean = text.trim();
    if (!clean) return;
    if (sleeping) setSleeping(false);
    notice = null;
    happyUntil = 0;
    clearTimeout(bubbleTimeout);
    paintBubble("처리 중…");
    try {
      if (/https?:\/\//i.test(clean)) {
        const res = await api.call("linksCurateText", clean);
        if (res?.items?.length) {
          showHappy(`자료함 #${res.items[0].num} 저장 완료!`);
          return;
        }
      }
      const reply = await api.call("assistantText", clean);
      if (reply) {
        showHappy(String(reply).split("\n")[0].slice(0, 32));
        return;
      }
      await api.call("petForwardPrompt", clean);
      showHappy("메인 창으로 전달했어요");
    } catch (e) {
      notify(`오류: ${String(e.message || e).slice(0, 26)}`, "warn");
    }
  }

  // ───────── 펫에서 바로 오프라인 음성 명령 ─────────

  function releaseMic() {
    if (micProc) { try { micProc.onaudioprocess = null; micProc.disconnect(); } catch { /* ignore */ } micProc = null; }
    if (audioCtx) { void audioCtx.close(); audioCtx = null; }
    if (micStream) { for (const tr of micStream.getTracks()) tr.stop(); micStream = null; }
  }

  async function finishMic() {
    const chunks = micChunks;
    const rate = micRate;
    const spoke = hasSpeech;
    micChunks = [];
    hasSpeech = false;
    speechFrames = 0;
    silenceMs = 0;
    releaseMic();
    recording = false;
    if (!spoke || !chunks.length) {
      renderStatus();
      notify("목소리가 안 들렸어요", "warn");
      return;
    }
    transcribing = true;
    renderStatus();
    try {
      const total = chunks.reduce((a, b) => a + b.length, 0);
      const merged = new Float32Array(total);
      let off = 0;
      for (const ch of chunks) { merged.set(ch, off); off += ch.length; }
      const targetLen = Math.max(800, Math.round((merged.length * 16000) / rate));
      const pcm = new Array(targetLen);
      const ratio = merged.length / targetLen;
      for (let i = 0; i < targetLen; i++) pcm[i] = Number(merged[Math.min(merged.length - 1, Math.floor(i * ratio))].toFixed(5));

      const r = await api.call("voiceTranscribePcm", pcm);
      if (r?.rejectedByVoiceId) {
        notify("Voice ID 불일치", "warn");
      } else if (r?.command || r?.text) {
        await submitText(r.command || r.text);
      } else {
        notify("다시 말해 주세요", "warn");
      }
    } catch {
      notify("인식 오류", "warn");
    } finally {
      transcribing = false;
      renderStatus();
    }
  }

  $("petMic").onclick = async () => {
    if (recording) { await finishMic(); return; }
    if (sleeping) setSleeping(false);
    micPending = true;
    renderStatus();
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      audioCtx = new AudioContext();
      micRate = audioCtx.sampleRate || 48000;
      const src = audioCtx.createMediaStreamSource(micStream);
      const proc = audioCtx.createScriptProcessor(4096, 1, 1);
      micChunks = [];
      hasSpeech = false;
      speechFrames = 0;
      silenceMs = 0;
      const chunkMs = (4096 / micRate) * 1000;
      proc.onaudioprocess = (ev) => {
        if (!recording) return;
        const buf = ev.inputBuffer.getChannelData(0);
        micChunks.push(new Float32Array(buf));
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        audioLevel = Math.min(1, rms * 7);
        if (rms > 0.015) {
          speechFrames++;
          if (speechFrames >= 2) { hasSpeech = true; silenceMs = 0; }
        } else if (hasSpeech) {
          silenceMs += chunkMs;
          if (silenceMs >= 1400) void finishMic();
        } else {
          speechFrames = 0;
        }
      };
      src.connect(proc);
      proc.connect(audioCtx.destination);
      micProc = proc;
      recording = true;
      micPending = false;
      renderStatus();
    } catch {
      releaseMic();
      micPending = false;
      renderStatus();
      notify("마이크 권한 필요", "warn");
    }
  };

  // ───────── 드래그 & 드롭 · 인터랙션 · Esc 절전/부활 ─────────

  const stage = $("stage");
  $("face").addEventListener("pointermove", (e) => {
    if (reducedMotion.matches) return;
    targetX = (e.offsetX - 44) * .22;
    targetY = (e.offsetY - 38) * .18;
  });
  $("face").addEventListener("pointerleave", () => { targetX = targetY = 0; });
  async function acceptPendingSuggestion() {
    const sug = pendingSuggestion;
    if (!sug) return;
    pendingSuggestion = null;
    paintBubble("비서 처리 중…");
    try {
      const res = await api.call("proactiveAccept", sug.id);
      const firstLine = String(res?.reply || "완료했어요!").split("\n")[0].slice(0, 32);
      showHappy(firstLine);
    } catch (e) {
      notify(`오류: ${String(e.message || e).slice(0, 24)}`, "warn");
    }
  }

  $("face").addEventListener("click", () => {
    if (sleeping) { setSleeping(false); return; }
    if (pendingSuggestion) { void acceptPendingSuggestion(); return; }
    if (mode === "idle") showHappy("안녕하세요!");
  });
  $("bubble").addEventListener("click", () => {
    if (pendingSuggestion) void acceptPendingSuggestion();
  });
  stage.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (sleeping) setSleeping(false);
    if (!dropping) {
      dropping = true;
      renderStatus();
    }
  });
  stage.addEventListener("dragleave", (e) => {
    if (stage.contains(e.relatedTarget)) return;
    dropping = false;
    renderStatus();
  });
  stage.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropping = false;
    renderStatus();
    const files = Array.from(e.dataTransfer?.files || []);
    const paths = files.map((f) => api.getPathForFile?.(f) || "").filter(Boolean);
    if (paths.length) {
      paintBubble("문서 요약 중…");
      try {
        const res = await api.call("docIngestFiles", paths);
        if (res?.items?.length) showHappy(`문서 #${res.items[0].num} 흡수 완료!`);
        else if (res?.errors?.length) notify(res.errors[0].slice(0, 28), "warn");
      } catch (err) {
        notify(`오류: ${String(err.message || err).slice(0, 24)}`, "warn");
      }
      return;
    }
    const dropped = e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "";
    if (dropped.trim()) void submitText(dropped.trim());
  });

  stage.addEventListener("dblclick", () => { void api.call("petExpandMain"); });
  $("petExpand").onclick = () => { void api.call("petExpandMain"); };
  $("petBadge").onclick = (e) => {
    e.stopPropagation();
    void api.call("petExpandMain", "approvals");
  };
  $("petBadge").ondblclick = (e) => e.stopPropagation();

  function showInput(open) {
    $("quickForm").hidden = !open;
    (open ? $("quickInput") : $("petInputBtn")).focus();
  }
  $("petInputBtn").onclick = () => showInput(true);
  $("quickClose").onclick = () => showInput(false);
  $("quickForm").onkeydown = (e) => {
    if (e.key === "Escape" && !e.isComposing) {
      e.stopPropagation();
      showInput(false);
    }
  };
  $("quickForm").onsubmit = async (e) => {
    e.preventDefault();
    const val = $("quickInput").value.trim();
    if (!val) return;
    $("quickInput").value = "";
    showInput(false);
    await submitText(val);
  };

  // Esc 키로 절전 미니 오브 축소 ↔ 다시 켜기 토글
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.isComposing) return;
    if (!$("quickForm").hidden) {
      showInput(false);
      return;
    }
    e.preventDefault();
    setSleeping(!sleeping);
  });

  // 승인 수와 녹음 상태는 독립적으로 유지한다.
  function renderStatus() {
    const badge = $("petBadge");
    badge.hidden = !approvals;
    badge.textContent = approvals > 99 ? "99+" : String(approvals);
    badge.setAttribute("aria-label", `승인 요청 ${approvals}건 열기`);
    $("petMic").setAttribute("aria-pressed", String(recording));
    $("petMic").title = recording ? "음성 입력 종료" : "음성 입력";
    $("petMic").setAttribute("aria-label", $("petMic").title);
    $("petMic").disabled = micPending || transcribing;
    $("petInputBtn").disabled = micPending || recording || transcribing;
    if (recording) mode = "listening";
    else if (transcribing) mode = "transcribing";
    else if (approvals > 0) mode = "approval";
    else if (pilot) mode = "pilot";
    else if (voice !== "idle") mode = voice;
    else if (building) mode = "busy";
    else mode = "idle";
    $("petRoot").dataset.mode = mode;
    $("petRoot").classList.toggle("hasSuggestion", Boolean(pendingSuggestion && mode === "idle"));
    if (dropping) return paintBubble("놓으면 문서·링크 자동 흡수", "ok");
    if (mode === "idle" && pendingSuggestion) return paintBubble(`💡 ${pendingSuggestion.ctaLabel} (클릭)`, "ok");
    if (mode === "idle" && notice) return paintBubble(notice.text, notice.cls);
    const labels = {
      idle: "대기 중", approval: `승인 대기 ${approvals}건`, pilot: "Pilot 실행 중",
      listening: "듣고 있어요", transcribing: "음성 인식 중", speaking: "말하는 중",
      busy: `개발 중 · ${building}`,
    };
    paintBubble(labels[mode]);
  }

  api.onEvent((e) => {
    if (e.type === "pilot") {
      pilot = e.pilot?.status === "running";
      if (pilot && sleeping) setSleeping(false);
    } else if (e.type === "approval") {
      approvals++;
      if (sleeping) setSleeping(false);
    } else if (e.type === "approvalResolved") {
      approvals = Math.max(0, approvals - 1);
    } else if (e.type === "voice") {
      voice = e.state;
    } else if (e.type === "linkSaved") {
      if (sleeping) setSleeping(false);
      showHappy(`자료함 #${e.link?.num ?? ""} 저장 완료`);
    } else if (e.type === "docSaved") {
      if (sleeping) setSleeping(false);
      showHappy(`문서 #${e.doc?.num ?? ""} 뇌 DB 흡수!`);
    } else if (e.type === "proactive") {
      pendingSuggestion = e.suggestion || null;
      if (pendingSuggestion && sleeping) setSleeping(false);
    } else if (e.type === "blueprint") {
      building = e.blueprint?.status === "building" ? e.blueprint.projectName : "";
      if (e.blueprint?.status === "done") showHappy(`개발 완료 · ${e.blueprint.projectName}`);
    } else return;
    renderStatus();
  });

  void api.call("state").then((st) => {
    approvals = st.approvals?.length || 0;
    pilot = st.pilot?.status === "running";
    renderStatus();
  }).catch(() => undefined);
})();
