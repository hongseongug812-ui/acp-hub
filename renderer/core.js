(() => {
  "use strict";

  const canvas = document.getElementById("core");
  const ctx = canvas.getContext("2d", { alpha: true });
  const sentinelCanvas = document.getElementById("sentinelCanvas");
  const sentinelStage = sentinelCanvas.parentElement;
  const sctx = sentinelCanvas.getContext("2d");
  const { drawHead, paintPanel, glow: sentinelGlow, gradient: sentinelGradient } = window.createSentinel(sctx);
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
    evolving: false,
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

  function sentinelArc(radius, start, end, color, width = 1) {
    sctx.beginPath();
    sctx.strokeStyle = color;
    sctx.lineWidth = width;
    sctx.arc(0, 0, radius, start, end);
    sctx.stroke();
  }

  function drawRadar(primary) {
    const halo = sctx.createRadialGradient(0, -20, 35, 0, 0, 172);
    halo.addColorStop(0, "#8963ff66");
    halo.addColorStop(.72, "#7854ff20");
    halo.addColorStop(1, primary + "00");
    sctx.fillStyle = halo;
    sctx.fillRect(-178, -178, 356, 356);

    for (const radius of [94, 114, 136, 151]) sentinelArc(radius, 0, TAU, primary + "25");
    for (let i = 0; i < 72; i++) {
      const start = i * TAU / 72;
      sentinelArc(i % 6 === 0 ? 158 : 155, start, start + .023, primary + (i % 6 === 0 ? "b4" : "46"), i % 6 === 0 ? 2.7 : 1.3);
    }

    const sweep = time * .83;
    for (let i = 0; i < 16; i++) {
      const angle = sweep - i * .037;
      const alpha = (20 - i).toString(16).padStart(2, "0");
      sctx.beginPath();
      sctx.moveTo(0, 0);
      sctx.arc(0, 0, 149, angle - .038, angle);
      sctx.closePath();
      sctx.fillStyle = primary + alpha;
      sctx.fill();
    }
    sentinelArc(148, sweep - .18, sweep + .014, primary, 2);
    sentinelArc(148, sweep + Math.PI - .22, sweep + Math.PI, primary + "80", 2);

    const fuel = Math.max(0, Math.min(1, (sentinelTelemetry.fuelPct ?? 0) / 100));
    let fuelColor = primary;
    if (sentinelTelemetry.fuelPct != null && fuel <= .45) {
      fuelColor = fuel <= .2 ? "#ff9eaf" : "#ffd092";
    }
    const knowledge = Math.min(1, Math.log10(Math.max(0, sentinelTelemetry.dbDocs || 0) + 1) / 3);
    const gauges = [
      { start: Math.PI * .76, value: fuel, color: fuelColor },
      { start: -Math.PI * .24, value: knowledge, color: sentinelTelemetry.evolving ? "#ffd092" : "#a6bfff" },
    ];
    for (const gauge of gauges) {
      const length = Math.PI * .48;
      sentinelArc(136, gauge.start, gauge.start + length, gauge.color + "33", 3);
      if (gauge.value > 0) sentinelArc(136, gauge.start, gauge.start + length * gauge.value, gauge.color, 3);
    }
    if (scanPulse > .01) {
      const radius = 66 + (1 - scanPulse) * 108;
      sctx.globalAlpha = scanPulse * .8;
      sentinelArc(radius, 0, TAU, primary, 2);
      sctx.globalAlpha = 1;
    }
  }

  function drawSentinelSky(primary) {
    sctx.save();
    for (const p of dust.slice(0, 190)) {
      const radius = 104 + p.radius * 121;
      const x = Math.cos(p.angle) * radius + pointerX * p.size * 4;
      const y = Math.sin(p.angle) * radius * .64 + 5 * Math.sin(p.phase + time * .4);
      const size = p.size * .72;
      sctx.globalAlpha = .35 + .24 * Math.sin(p.phase + time);
      sctx.fillStyle = x < 0 ? primary : "#c8acff";
      sctx.fillRect(x, y, size, size);
    }
    sctx.globalAlpha = 1;
    sentinelGlow(-64, -20, 167, primary + "24");
    sentinelGlow(84, 44, 148, "#b279ff40");
    sctx.restore();
  }

  function drawProjection(primary) {
    sctx.save();
    sctx.translate(0, 119);
    sctx.scale(1, .16);
    sentinelGlow(0, 0, 113, primary + "7a");
    for (const r of [47, 66, 92, 100]) {
      sentinelArc(r, 0, TAU, primary + (r === 66 ? "b0" : "55"), r === 66 ? 3 : 1.5);
    }
    sentinelArc(92, -time, 1.2 - time, "#f0ecff", 3);
    sentinelArc(92, Math.PI - time, 4.3 - time, primary, 3);
    sctx.restore();
    const beam = sentinelGradient(0, 56, 0, 121, primary + "00", primary + "0f", primary + "36");
    paintPanel("M-69 56 L-35 119 Q0 126 35 119 L69 56Z", beam);
  }

  function drawSentinel() {
    if (!sctx || sentinelCanvas.hidden) return;
    const w = sentinelCanvas.width;
    const h = sentinelCanvas.height;
    if (!w || !h) return;
    sctx.clearRect(0, 0, w, h);

    const primary =
      mode === "pilot" ? "#ff89a5"
      : mode === "approval" ? "#ffbf77"
      : mode === "listening" || mode === "speaking" ? "#8cecff"
      : mode === "busy" || mode === "thinking" ? "#b8b4ff"
      : mode === "standby" ? "#85b0bd"
      : "#77e4ff";
    const gleam = mode === "pilot" ? "#ffe0ed" : mode === "approval" ? "#fff0cc" : "#dbfbff";
    const density = w / Math.max(1, sentinelCanvas.clientWidth);
    const solo = document.body.classList.contains("sentinel-solo");
    const scale = solo ? Math.min(w / 510, h / 435) : Math.min(w / 338, (h - 31 * density) / 328);
    if (scale <= 0) return;
    sctx.save();
    sctx.translate(w / 2, solo ? h * .48 : (h - 28 * density) / 2);
    sctx.scale(scale, scale);
    if (solo) drawSentinelSky(primary);
    else drawRadar(primary);
    drawProjection(primary);
    drawHead(primary, gleam, { mode, time, pointerX, pointerY, paused: manualPause ?? reduced.matches, audioLevel });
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
    const target = hudVisualMode === "sentinel" ? sentinelStage : scene;
    const rect = target.getBoundingClientRect();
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
    const viewport = hudVisualMode === "sentinel" ? sentinelStage : scene;
    if ((hudVisualMode === "orb" || hudVisualMode === "sentinel") && scene.clientHeight) {
      const density = Math.min(devicePixelRatio, 2);
      const width = Math.round(viewport.clientWidth * density);
      const height = Math.round(viewport.clientHeight * density);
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
  const sceneObserver = new ResizeObserver(resize);
  sceneObserver.observe(scene);
  sceneObserver.observe(sentinelStage);
  window.syncCoreMotion = syncMotion;
  resize();
})();
