(() => {
  "use strict";
  const canvas = document.getElementById("companion");
  const ctx = canvas.getContext("2d");
  const { drawHead, glow } = window.createSentinel(ctx);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let started = 0;
  let direction = 1;
  let mode = "idle";
  let frame;

  function draw(now) {
    const time = (now - started) / 1000;
    const paused = reduced.matches;
    const speed = paused ? 0 : Math.max(0, 1 - time / .55);
    const color = mode === "busy" ? "#c2abff" : "#77e4ff";
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    const scale = canvas.width / 395;
    ctx.scale(scale, scale);
    ctx.rotate(direction * speed * .22);
    glow(0, 0, 162, "#7466ff4f");
    glow(0, 74, 56, color + "85");
    if (!paused) {
      for (let i = 0; i < 9; i++) {
        const t = (time * 1.4 + i / 9) % 1;
        ctx.globalAlpha = 1 - t;
        const x = 31 * Math.sin(i * 12) - direction * speed * t * 135;
        const y = 66 + t * 88;
        glow(x, y, 13, color);
        ctx.fillStyle = "#f0ffff";
        ctx.fillRect(x - 2, y - 2, 4, 4);
      }
    }
    ctx.globalAlpha = 1;
    drawHead(color, "#ebfbff", {
      mode, time: paused ? 0 : time, pointerX: direction * .8, pointerY: .4, paused, audioLevel: 0,
    });
    ctx.restore();
    if (!paused && !document.hidden) frame = requestAnimationFrame(draw);
  }

  function redraw() {
    cancelAnimationFrame(frame);
    canvas.width = Math.round(innerWidth * devicePixelRatio);
    canvas.height = Math.round(innerHeight * devicePixelRatio);
    draw(performance.now());
  }

  window.hub.onEvent(event => {
    if (event.type !== "flight") return;
    started = performance.now();
    mode = event.typing ? "busy" : "idle";
    direction = event.direction;
    redraw();
  });
  document.addEventListener("visibilitychange", redraw);
  reduced.addEventListener("change", redraw);
  window.addEventListener("resize", redraw);
  redraw();
})();
