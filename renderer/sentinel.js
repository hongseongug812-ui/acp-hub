// 작업 화면과 Mac 위의 투명 창에서 같은 센티넬을 그린다.
window.createSentinel = function createSentinel(sctx) {
  "use strict";

  function paintPanel(path, fill, outline, width = 1) {
    const shape = new Path2D(path);
    if (fill) {
      sctx.fillStyle = fill;
      sctx.fill(shape);
    }
    if (outline) {
      sctx.strokeStyle = outline;
      sctx.lineWidth = width;
      sctx.stroke(shape);
    }
    return shape;
  }

  function sentinelGlow(x, y, radius, color) {
    const glow = sctx.createRadialGradient(x, y, 0, x, y, radius);
    glow.addColorStop(0, color);
    glow.addColorStop(1, color.slice(0, 7) + "00");
    sctx.fillStyle = glow;
    sctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  function sentinelGradient(x1, y1, x2, y2, ...colors) {
    const gradient = sctx.createLinearGradient(x1, y1, x2, y2);
    colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
    return gradient;
  }

  function drawSentinelOptics(primary, gleam, { mode, time, pointerX, pointerY, paused, audioLevel }) {
    const talking = mode === "listening" || mode === "speaking";
    const blink = paused ? 0 : Math.pow(Math.max(0, Math.cos(time * 1.44 + 2)), 175);
    const aperture = mode === "standby" ? .14 : 1 - .9 * blink;
    sctx.save();
    sctx.translate(pointerX * 12, pointerY * 8);
    for (const side of [-1, 1]) {
      sctx.save();
      sctx.translate(side * 34, 1);
      sentinelGlow(0, 0, 35, primary + "48");
      sctx.rotate(side * (mode === "pilot" ? .4 : mode === "approval" ? -.22 : .045));
      const height = (mode === "pilot" ? 23 : 33) * aperture;
      sctx.shadowColor = primary;
      sctx.shadowBlur = 14;
      sctx.beginPath();
      sctx.roundRect(-7, -height / 2, 14, height, 7);
      sctx.fillStyle = sentinelGradient(0, -height / 2, 0, height / 2, gleam, "#ffffff", primary);
      sctx.fill();
      sctx.shadowBlur = 0;
      sctx.restore();
    }
    sctx.lineCap = "round";
    sctx.shadowColor = primary;
    sctx.shadowBlur = 6;
    if (talking || mode === "thinking" || mode === "busy") {
      for (let i = -4; i <= 4; i++) {
        const amplitude = (1 - Math.abs(i) / 5) * (talking ? .55 + audioLevel : .44);
        const h = 2 + amplitude * (4 + 9 * Math.abs(Math.sin(time * 8 + i)));
        sctx.fillStyle = i % 2 ? gleam : primary;
        sctx.fillRect(i * 5 - 1.3, 22 - h / 2, 2.6, h);
      }
    } else if (mode === "approval" || mode === "pilot" || mode === "standby") {
      paintPanel("M-7 22 H7", null, primary, 2.6);
    } else {
      paintPanel("M-9 19 Q0 28 9 19", null, primary, 3);
    }
    sctx.restore();
  }

  function drawHead(primary, gleam, pose) {
    const { time, pointerX, pointerY } = pose;
    sctx.save();
    sctx.translate(pointerX * 5, -9 + Math.sin(time * 1.65) * 4 + pointerY * 3);
    sctx.rotate(pointerX * .042);
    const inner = sentinelGradient(0, -68, 0, 80, "#d2d2fd", "#504d7c", "#171631", "#8e81c3");
    const pearl = sentinelGradient(-28, -85, 15, 90, "#ffffff", "#dde1ff", "#9c9bdc", "#575387", "#d7caff");
    const edge = sentinelGradient(-95, -35, 94, 50, "#91deff", "#ffffff", "#a48bff", "#ffccfd");

    // 양옆 수신기와 빛이 들어오는 이음새
    for (const side of [-1, 1]) {
      sctx.save();
      sctx.scale(side, 1);
      const casing = sentinelGradient(88, -44, 125, 38, "#fff", "#bebdf2", "#42416c", "#b2a7f4");
      paintPanel("M87 -27 Q98 -34 104 -47 L118 -76 Q121 -81 122 -75 L119 -14Z", casing, "#e1dfff");
      paintPanel("M111 -42 L118 -60 L116 -35Z", inner);
      paintPanel("M87 -36 Q117 -45 121 -21 Q127 3 120 25 Q117 41 88 38Z", inner, "#373154", 3);
      paintPanel("M101 -33 Q115 -35 119 -22 Q125 -1 119 22 Q116 32 101 32Z", casing, "#e2e5ff");
      paintPanel("M113 -24 Q120 0 113 24", null, "#363361", 5);
      sctx.shadowColor = primary;
      sctx.shadowBlur = 7;
      paintPanel("M113 -20 Q118 0 113 20", null, primary, 2.8);
      sctx.restore();
    }
    // 세라믹 외장과 강화 유리 사이의 금속 프레임
    paintPanel("M-103 -4 C-103 -67 -63 -95 0 -95 C64 -95 103 -67 103 -4 C103 55 69 84 0 84 C-69 84 -103 55 -103 -4Z", pearl, edge, 1.8);
    paintPanel("M-98 -23 Q-88 -92 0 -92 Q61 -92 84 -58 C35 -83 -53 -74 -98 -23Z", "#ffffff6a");
    paintPanel("M-67 -78 Q-55 -75 -51 -61 M67 -78 Q55 -75 51 -61", null, "#716ea1a6", 1.2);
    paintPanel("M-22 -86 Q0 -89 22 -86 L16 -81 Q0 -83 -16 -81Z", "#8484b2");
    paintPanel("M-12 -84 H12", null, gleam, 1.6);

    sctx.save();
    sctx.translate(pointerX * 4, pointerY * 3);
    paintPanel("M-95 0 C-95 -49 -73 -65 0 -65 C73 -65 95 -49 95 0 C95 46 68 60 0 60 C-68 60 -95 46 -95 0Z", inner, "#f4efff", 1.5);
    const glass = sentinelGradient(0, -60, 0, 55, "#5f5a99", "#211e50", "#070b23", "#101338", "#393568");
    const visor = paintPanel("M-90 -2 C-90 -47 -68 -58 0 -58 C68 -58 90 -47 90 -2 C90 41 66 54 0 54 C-66 54 -90 41 -90 -2Z", glass, "#0c1029", 3);
    sctx.save();
    sctx.clip(visor);
    sentinelGlow(-76, -37, 53, "#66cfff65");
    sentinelGlow(75, 39, 62, "#e87bff52");
    paintPanel("M-92 -16 Q-35 -49 86 -30 L86 -68 H-92Z", sentinelGradient(0, -57, 0, -23, "#e9e6ff55", "#deeaff00"));
    paintPanel("M-85 -23 Q-79 -44 -52 -49", null, "#efffffad", 2.4);
    paintPanel("M24 52 Q76 50 84 22", null, "#cc9bff8a", 1.6);
    drawSentinelOptics(primary, gleam, pose);
    sctx.restore();
    sctx.restore();
    for (const side of [-1, 1]) {
      sctx.save();
      sctx.scale(side, 1);
      for (let i = 0; i < 3; i++) {
        sctx.translate(5, -2);
        paintPanel("M43 62 l2 4", null, "#4e4d77", 2);
      }
      sctx.restore();
    }
    paintPanel("M-15 69 Q0 71 15 69", null, "#4f4972", 5);
    paintPanel("M-11 69 Q0 71 11 69", null, primary, 2.7);
    sctx.restore();
  }

  return { drawHead, paintPanel, glow: sentinelGlow, gradient: sentinelGradient };
};
