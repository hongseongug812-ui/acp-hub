(() => {
  "use strict";

  const canvas = document.getElementById("core");
  const ctx = canvas.getContext("2d", { alpha: true });
  const sentinelCanvas = document.getElementById("sentinelCanvas");
  const sctx = sentinelCanvas.getContext("2d");
  const TAU = Math.PI * 2;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const motionButton = document.getElementById("motion");
  let manualPause;
  let frame;
  let previousTime;
  let time = 0;
  let mode = "idle";
  let hudVisualMode = "orb";
  let intensity = 0;
  let reaction = 0;
  let speed = 1;
  let audioLevel = 0;
  let seed = 81478;
  let targetPointerX = 0;
  let targetPointerY = 0;
  let pointerX = 0;
  let pointerY = 0;
  let scanPulse = 0;
  let sentinelTelemetry = {
    fuelPct: 100,
    dbDocs: 0,
    approvals: 0,
    privacy: false,
    evolving: false,
    activeApp: "",
  };

  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const colors = {
    idle: ["#72cdff", "#8274ff", "#d79aff"],
    listening: ["#66ebff", "#37c6c2", "#85ffd3"],
    speaking: ["#87fbff", "#489eff", "#92baff"],
    approval: ["#ffe397", "#f37d49", "#ffb385"],
    pilot: ["#ff9eab", "#ff476c", "#ed8bff"],
  };
  const dust = Array.from({ length: 1100 }, () => ({
    angle: random() * TAU, radius: Math.sqrt(random()) * 2.6,
    speed: .02 + random() * .08, size: .45 + random() ** 3 * 1.65, phase: random() * TAU,
  }));
  // Cache the angular samples shared by every strand of the sphere.
  const samples = Array.from({ length: 128 }, (_, i) => {
    const a = i / 128 * TAU;
    return { a, x: Math.cos(a), z: Math.sin(a) };
  });

  function glow(x, y, radius, color, opacity) {
    const light = ctx.createRadialGradient(x, y, 0, x, y, radius);
    light.addColorStop(0, color);
    light.addColorStop(1, "transparent");
    ctx.globalAlpha = opacity;
    ctx.fillStyle = light;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  // Each loop follows a latitude with two traveling waves on its surface.
  // Folds overlap in projection, forming the bright flowing bands.
  function ribbon(tilt, twist, phase, width, count, strength) {
    ctx.save();
    ctx.rotate(tilt);
    const sin = Math.sin(twist);
    const cos = Math.cos(twist);
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const latitude = (t - .5) * width;
      const wave = phase + latitude * 2.1;
      const r = 100 + 2.4 * Math.sin(phase + t * 5);
      ctx.beginPath();
      for (const { a, x, z } of samples) {
        const b = latitude + .33 * Math.sin(a * 2 + wave) + .16 * Math.cos(a * 3 - wave * .7);
        const ring = r * Math.cos(b);
        ctx.lineTo(x * ring, r * Math.sin(b) * cos - ring * z * sin);
      }
      ctx.closePath();
      ctx.globalAlpha = strength * (.14 + .86 * Math.sin(t * Math.PI) ** 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function render() {
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return;
    ctx.resetTransform();
    ctx.clearRect(0, 0, w, h);
    const scale = Math.min(w / 385, h / 306, 1.35 * Math.min(devicePixelRatio, 2));
    ctx.save();
    ctx.translate(w / 2 + pointerX * 10 * scale, h / 2 + pointerY * 8 * scale);
    ctx.scale(scale, scale);
    const [ice, violet, pink] = colors[mode] || colors.idle;
    const pulse = reaction * .07 + audioLevel * .13 + .016 * Math.sin(time * 1.5);
    ctx.globalCompositeOperation = "lighter";
    glow(0, 0, 190, violet, .19 + intensity * .06);
    ctx.scale(1 + pulse, 1 + pulse);
    glow(-53, -27, 98, ice, .13);
    glow(46, 38, 102, pink, .12);
    const haze = ctx.createRadialGradient(0, 0, 42, 0, 0, 123);
    haze.addColorStop(0, "transparent");
    haze.addColorStop(.55, violet + "34");
    haze.addColorStop(.7, violet + "68");
    haze.addColorStop(.82, violet + "15");
    haze.addColorStop(1, "transparent");
    ctx.globalAlpha = .65;
    ctx.fillStyle = haze;
    ctx.fillRect(-125, -125, 250, 250);
    const tint = ctx.createLinearGradient(-80, -55, 74, 67);
    tint.addColorStop(0, ice);
    tint.addColorStop(.38, violet);
    tint.addColorStop(.7, pink);
    tint.addColorStop(1, violet);
    ctx.strokeStyle = tint;
    ctx.lineWidth = .52;
    const drift = time * .32;
    ribbon(-.48, .52 + .18 * Math.cos(drift), drift, 2.68, 100, .24);
    ribbon(.75, .9, -drift + 1.4, 1.3, 56, .24);
    ribbon(-.38 + .15 * Math.sin(drift), -.3, 2.3 + drift, .58, 45, .33);
    ribbon(-.45, -.18, 2.45 + drift, .13, 18, .35);
    for (const p of dust) {
      const angle = p.angle + time * p.speed;
      const d = p.radius * 100;
      const x = Math.cos(angle) * d * (d > 104 ? 1 + (d - 104) / 440 : 1);
      const y = Math.sin(angle) * d;
      const fade = Math.max(0, Math.min(1, (140 - Math.abs(y)) / 60));
      ctx.globalAlpha = fade * (.32 + .24 * Math.sin(p.phase + time));
      ctx.fillStyle = x < 0 ? ice : pink;
      ctx.fillRect(x, y, p.size, p.size);
    }
    ctx.restore();
  }

  function drawSentinel() {
    if (!sctx || !sentinelCanvas || sentinelCanvas.hidden) return;
    const w = sentinelCanvas.width;
    const h = sentinelCanvas.height;
    if (!w || !h) return;
    sctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h * 0.49;
    const scale = Math.min(w / 540, h / 430);
    const primary =
      mode === "pilot" ? "#ff3b5c"
      : mode === "approval" ? "#ff9f43"
      : mode === "listening" || mode === "speaking" ? "#4ef6ff"
      : mode === "busy" || mode === "thinking" ? "#8492ff"
      : mode === "standby" ? "#5d9aa6"
      : "#38f2c8";
    const secondary =
      mode === "pilot" ? "#ff99ac"
      : mode === "approval" ? "#ffe0a3"
      : "#82e9ff";

    const gx = pointerX * 14;
    const gy = pointerY * 10;

    sctx.save();
    sctx.translate(cx, cy);
    sctx.scale(scale, scale);

    // 1) 동심 레이더 거리 링 & 방위각 눈금
    sctx.strokeStyle = primary + "22";
    sctx.lineWidth = 1;
    for (const r of [96, 148, 198]) {
      sctx.beginPath();
      sctx.arc(0, 0, r, 0, TAU);
      sctx.stroke();
    }
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * TAU;
      const len = i % 3 === 0 ? 10 : 5;
      sctx.beginPath();
      sctx.moveTo(Math.cos(a) * 198, Math.sin(a) * 198);
      sctx.lineTo(Math.cos(a) * (198 - len), Math.sin(a) * (198 - len));
      sctx.stroke();
    }

    // 2) 회전 레이더 스윕 부채꼴
    const sweepAngle = time * (mode === "pilot" ? 1.8 : mode === "approval" ? 1.3 : 0.65);
    const sweepGrad = sctx.createRadialGradient(0, 0, 20, 0, 0, 198);
    sweepGrad.addColorStop(0, primary + "04");
    sweepGrad.addColorStop(1, primary + "28");
    sctx.fillStyle = sweepGrad;
    sctx.beginPath();
    sctx.moveTo(0, 0);
    sctx.arc(0, 0, 198, sweepAngle - 0.55, sweepAngle);
    sctx.closePath();
    sctx.fill();

    // 스캔 펄스 쇼크웨이브 (클릭 시 방출)
    if (scanPulse > 0.01) {
      const progress = 1 - scanPulse;
      const pr = 36 + progress * 220;
      sctx.strokeStyle = primary;
      sctx.globalAlpha = scanPulse * 0.85;
      sctx.lineWidth = 2.4;
      sctx.beginPath();
      sctx.arc(0, 0, pr, 0, TAU);
      sctx.stroke();
      sctx.globalAlpha = 1;
    }

    // 3) 좌·우 텔레메트리 원호 게이지 (좌: 구독 연료 %, 우: 뇌 DB / 방벽)
    const fuelRatio = Math.max(0.04, Math.min(1, (sentinelTelemetry.fuelPct ?? 100) / 100));
    const dbRatio = Math.max(0.08, Math.min(1, Math.log10((sentinelTelemetry.dbDocs || 0) + 10) / 3));
    const arcR = 176;
    // 좌측 배경 & 활성 아크 (구독 잔여량)
    sctx.lineWidth = 5;
    sctx.lineCap = "round";
    sctx.strokeStyle = primary + "22";
    sctx.beginPath();
    sctx.arc(0, 0, arcR, Math.PI * 0.72, Math.PI * 1.28);
    sctx.stroke();
    sctx.strokeStyle = fuelRatio <= 0.2 ? "#ff4d6d" : fuelRatio <= 0.45 ? "#ff9f43" : primary;
    sctx.beginPath();
    sctx.arc(0, 0, arcR, Math.PI * 1.28 - (Math.PI * 0.56) * fuelRatio, Math.PI * 1.28);
    sctx.stroke();
    // 우측 배경 & 활성 아크 (자가 발전 뇌 DB)
    sctx.strokeStyle = primary + "22";
    sctx.beginPath();
    sctx.arc(0, 0, arcR, -Math.PI * 0.28, Math.PI * 0.28);
    sctx.stroke();
    sctx.strokeStyle = sentinelTelemetry.evolving ? "#ffe07d" : secondary;
    sctx.beginPath();
    sctx.arc(0, 0, arcR, -Math.PI * 0.28, -Math.PI * 0.28 + (Math.PI * 0.56) * dbRatio);
    sctx.stroke();

    // 게이지 라벨
    sctx.font = "600 10px SFMono-Regular, Menlo, monospace";
    sctx.fillStyle = primary + "cc";
    sctx.textAlign = "right";
    sctx.fillText(`FUEL ${Math.round(fuelRatio * 100)}%`, -150, -112);
    sctx.textAlign = "left";
    sctx.fillText(`BRAIN ${sentinelTelemetry.dbDocs || 0}`, 150, -112);

    // 4) 회전 외곽 락온 링
    sctx.lineWidth = 1.4;
    sctx.strokeStyle = primary + "78";
    sctx.beginPath();
    sctx.arc(0, 0, 160, time * 0.36, time * 0.36 + Math.PI * 0.65);
    sctx.stroke();
    sctx.beginPath();
    sctx.arc(0, 0, 160, time * 0.36 + Math.PI, time * 0.36 + Math.PI * 1.65);
    sctx.stroke();

    // 5) 포인터 패럴랙스가 적용된 센티넬 홀로그램 아머 헤드
    sctx.save();
    sctx.translate(gx * 0.65, gy * 0.65);

    // 미세 스캔라인 (헤드 내부 영역)
    sctx.strokeStyle = primary + "18";
    sctx.lineWidth = 1;
    const scanY = -120 + ((time * 52) % 240);
    sctx.beginPath();
    sctx.moveTo(-115, scanY);
    sctx.lineTo(115, scanY);
    sctx.stroke();

    // 외곽 아머 실루엣
    sctx.strokeStyle = primary;
    sctx.lineWidth = 2.2;
    sctx.shadowColor = primary;
    sctx.shadowBlur = 18;
    sctx.beginPath();
    sctx.moveTo(0, -132);
    sctx.lineTo(44, -122);
    sctx.lineTo(84, -92);
    sctx.lineTo(106, -18);
    sctx.lineTo(88, 62);
    sctx.lineTo(44, 118);
    sctx.lineTo(0, 134);
    sctx.lineTo(-44, 118);
    sctx.lineTo(-88, 62);
    sctx.lineTo(-106, -18);
    sctx.lineTo(-84, -92);
    sctx.lineTo(-44, -122);
    sctx.closePath();
    sctx.fillStyle = primary + "0d";
    sctx.fill();
    sctx.stroke();

    // 내부 크레스트 · 광대 · 턱 아머 패널 라인
    sctx.lineWidth = 1.1;
    sctx.globalAlpha = 0.62;
    sctx.beginPath();
    sctx.moveTo(0, -132); sctx.lineTo(0, -48);
    sctx.moveTo(-44, -122); sctx.lineTo(-22, -52); sctx.lineTo(0, -40); sctx.lineTo(22, -52); sctx.lineTo(44, -122);
    sctx.moveTo(-84, -92); sctx.lineTo(-36, -34); sctx.lineTo(-88, 62);
    sctx.moveTo(84, -92); sctx.lineTo(36, -34); sctx.lineTo(88, 62);
    sctx.moveTo(-106, -18); sctx.lineTo(-54, 18); sctx.lineTo(0, 28); sctx.lineTo(54, 18); sctx.lineTo(106, -18);
    sctx.moveTo(-44, 118); sctx.lineTo(-28, 86); sctx.lineTo(28, 86); sctx.lineTo(44, 118);
    sctx.stroke();
    sctx.globalAlpha = 1;

    // 6) 시선 추적(Eye-Tracking) 바이저 & 코어 동공
    const eyeGlow = 0.76 + 0.24 * Math.sin(time * (mode === "pilot" || mode === "approval" ? 10 : 3.2)) + audioLevel * 0.25;
    const slant = mode === "pilot" ? 13 : mode === "approval" ? 9 : mode === "busy" || mode === "thinking" ? 6 : 2;
    for (const dir of [-1, 1]) {
      // 외곽 바이저 슬릿
      sctx.fillStyle = primary + "26";
      sctx.strokeStyle = primary;
      sctx.lineWidth = 1.6;
      sctx.beginPath();
      sctx.moveTo(dir * 18, -22 + slant * 0.45);
      sctx.lineTo(dir * 68, -36 - slant * 0.45);
      sctx.lineTo(dir * 60, -12);
      sctx.lineTo(dir * 22, -8);
      sctx.closePath();
      sctx.fill();
      sctx.stroke();

      // 커서를 따라 움직이는 광채 동공 코어
      const pupilX = dir * 42 + Math.max(-9, Math.min(9, gx * 0.85));
      const pupilY = -20 + Math.max(-5, Math.min(5, gy * 0.55));
      sctx.globalAlpha = Math.min(1, eyeGlow);
      sctx.fillStyle = "#ffffff";
      sctx.beginPath();
      sctx.arc(pupilX, pupilY, mode === "pilot" ? 5.2 : 4.2, 0, TAU);
      sctx.fill();
      sctx.fillStyle = primary;
      sctx.beginPath();
      sctx.arc(pupilX, pupilY, mode === "pilot" ? 9.5 : 7.5, 0, TAU);
      sctx.globalAlpha = 0.42;
      sctx.fill();
      sctx.globalAlpha = 1;
    }

    // 7) 15-밴드 보이스 / 연산 스펙트럼 코어 (하악부)
    const bars = 15;
    const activeAmp =
      mode === "speaking" ? 0.72 + audioLevel * 0.65
      : mode === "listening" ? 0.38 + audioLevel * 0.95
      : mode === "pilot" ? 0.55
      : mode === "busy" || mode === "thinking" ? 0.36
      : 0.1 + reaction * 0.45;
    for (let i = 0; i < bars; i++) {
      const offset = (i - (bars - 1) / 2) * 7.8;
      const env = 1 - Math.abs(i - (bars - 1) / 2) / (bars / 1.75);
      const bh = 3 + env * activeAmp * (16 + 18 * Math.abs(Math.sin(time * 12 + i * 0.85)));
      sctx.fillStyle = i % 2 === 0 ? primary : secondary;
      sctx.fillRect(offset - 2.2, 62 - bh / 2, 4.4, bh);
    }

    sctx.restore();

    // 8) 코너 타겟 브래킷 & 하단 전술 상태 코드
    sctx.shadowBlur = 0;
    sctx.strokeStyle = primary + "88";
    sctx.lineWidth = 1.6;
    const bx = 136, by = 142, bl = 16;
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      sctx.beginPath();
      sctx.moveTo(sx * bx, sy * (by - bl));
      sctx.lineTo(sx * bx, sy * by);
      sctx.lineTo(sx * (bx - bl), sy * by);
      sctx.stroke();
    }
    const statusText =
      mode === "pilot" ? "PILOT ENGAGED // AUTONOMOUS"
      : mode === "approval" ? `SHIELD ALERT // ${sentinelTelemetry.approvals || 1} PENDING`
      : mode === "listening" ? "VOICE UPLINK // LISTENING"
      : mode === "speaking" ? "VOICE BRIEFING // SPEAKING"
      : mode === "busy" || mode === "thinking" ? "TACTICAL COMPUTE // ACTIVE"
      : sentinelTelemetry.evolving ? "SELF-EVOLUTION // SYNCING DB"
      : sentinelTelemetry.privacy ? "SHIELD LOCKED // LOCAL ONLY"
      : "SENTINEL // WATCHING";
    sctx.fillStyle = primary;
    sctx.font = "700 11.5px SFMono-Regular, Menlo, monospace";
    sctx.textAlign = "center";
    sctx.fillText(statusText, 0, 166);
    sctx.restore();
  }

  function animate(timestamp) {
    frame = undefined;
    if (previousTime !== undefined && timestamp - previousTime < 30) {
      frame = requestAnimationFrame(animate);
      return;
    }
    const dt = previousTime === undefined ? 0 : Math.min(.05, (timestamp - previousTime) / 1000);
    previousTime = timestamp;
    const target = ["busy", "approval", "pilot", "listening", "speaking", "thinking"].includes(mode) ? 1 : 0;
    const targetSpeed = mode === "standby" ? .36 : mode === "pilot" ? 2.1 : 1 + intensity * .64 + audioLevel * .8;
    speed += (targetSpeed - speed) * Math.min(1, 3 * dt);
    intensity += (target - intensity) * Math.min(1, 4 * dt);
    time += dt * (speed + reaction * .34);
    reaction = Math.max(0, reaction - dt * .53);
    audioLevel = Math.max(0, audioLevel - dt * 1.8);
    scanPulse = Math.max(0, scanPulse - dt * 1.15);
    pointerX += (targetPointerX - pointerX) * Math.min(1, 7 * dt);
    pointerY += (targetPointerY - pointerY) * Math.min(1, 7 * dt);
    draw();
    frame = requestAnimationFrame(animate);
  }

  function draw() {
    if (hudVisualMode === "sentinel") drawSentinel();
    else if (hudVisualMode === "orb") render();
  }

  function syncMotion() {
    const paused = manualPause ?? reduced.matches;
    const exploring = window.space?.exploring;
    const hidden = document.hidden || !scene.clientHeight || exploring;
    window.space?.setPaused(paused || (hudVisualMode !== "nexus" && !exploring));
    const label = paused ? "애니메이션 재생" : "애니메이션 일시 정지";
    motionButton.title = label;
    motionButton.setAttribute("aria-label", label);
    motionButton.querySelector("use").setAttribute("href", paused ? "#play" : "#pause");
    if (paused || hidden || hudVisualMode === "nexus" || hudVisualMode === "vision") {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = previousTime = undefined;
      if (!hidden) draw();
    } else if (frame === undefined) {
      frame = requestAnimationFrame(animate);
    }
  }

  window.pulseCore = (strength) => {
    if (!(manualPause ?? reduced.matches)) reaction = Math.max(reaction, strength);
  };

  window.setCoreAudioLevel = (level) => {
    audioLevel = Math.max(0, Math.min(1, Number(level) || 0));
  };

  window.setCoreMode = (next) => {
    if (mode === next) return;
    mode = next;
    document.body.classList.toggle("sentinel-alert", next === "approval");
    document.body.classList.toggle("sentinel-pilot", next === "pilot");
    if (frame === undefined && scene.clientHeight) draw();
  };

  window.setSentinelTelemetry = (data) => {
    sentinelTelemetry = { ...sentinelTelemetry, ...(data || {}) };
    if (frame === undefined && hudVisualMode === "sentinel" && scene.clientHeight) draw();
  };

  window.triggerSentinelScan = () => {
    scanPulse = 1;
    reaction = Math.max(reaction, 0.9);
    if (frame === undefined && hudVisualMode === "sentinel" && scene.clientHeight) draw();
  };

  const scene = document.getElementById("scene");
  scene.addEventListener("pointermove", (e) => {
    const rect = scene.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    targetPointerX = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width - 0.5) * 2));
    targetPointerY = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height - 0.5) * 2));
  });
  scene.addEventListener("pointerleave", () => {
    targetPointerX = 0;
    targetPointerY = 0;
  });

  function resize() {
    const active = hudVisualMode === "sentinel" ? sentinelCanvas : canvas;
    if ((hudVisualMode === "orb" || hudVisualMode === "sentinel") && scene.clientHeight) {
      const density = Math.min(devicePixelRatio, 2);
      const width = Math.round(scene.clientWidth * density);
      const height = Math.round(scene.clientHeight * density);
      if (active.width !== width || active.height !== height) {
        active.width = width;
        active.height = height;
        draw();
      }
    }
    syncMotion();
  }

  window.setHudVisualMode = (next) => {
    hudVisualMode = next;
    document.body.classList.toggle("hud-orb", next === "orb" || next === "vision");
    document.body.classList.toggle("hud-vision", next === "vision");
    document.body.classList.toggle("hud-sentinel", next === "sentinel");
    sentinelCanvas.hidden = next !== "sentinel";
    const sentinelHud = document.getElementById("sentinelHud");
    if (sentinelHud) sentinelHud.hidden = next !== "sentinel";
    resize();
  };
  motionButton.onclick = () => { manualPause = !(manualPause ?? reduced.matches); syncMotion(); };
  reduced.addEventListener("change", syncMotion);
  document.addEventListener("visibilitychange", syncMotion);
  new ResizeObserver(resize).observe(scene);
  window.syncCoreMotion = syncMotion;
  resize();
})();
