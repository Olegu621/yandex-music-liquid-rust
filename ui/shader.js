/* =========================================================================
   Яндекс Музыка (Rust by Olegu621)
   1) Procedural SDF Edge-Refraction & Full-Dome Optical Displacement Maps
   2) Auto-Cycling «Моя волна» Glowing Plasma Ring Canvas
   3) Subtle Drifting Player Bokeh Stardust Canvas
   ========================================================================= */
(function () {
  "use strict";

  // 1. Procedural Rounded-Rectangle SDF Edge-Refraction Displacement Map
  function buildSdfDisplacementMap(width, height, radiusPx, bevelPx) {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const g = c.getContext("2d");
    const img = g.createImageData(width, height);
    const d = img.data;

    const hx = width * 0.5 - radiusPx;
    const hy = height * 0.5 - radiusPx;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const px = x + 0.5 - width * 0.5;
        const py = y + 0.5 - height * 0.5;
        const qx = Math.abs(px) - hx;
        const qy = Math.abs(py) - hy;

        const outX = Math.max(qx, 0);
        const outY = Math.max(qy, 0);
        const outside = Math.hypot(outX, outY);
        const inside = Math.min(Math.max(qx, qy), 0);
        const sdf = outside + inside - radiusPx;

        const distFromEdge = Math.max(0, -sdf);
        let nx = 0, ny = 0, mag = 0;

        if (distFromEdge < bevelPx) {
          const t = 1 - distFromEdge / bevelPx;
          mag = t * t * (3 - 2 * t);
          if (qx > 0 || qy > 0) {
            const len = Math.max(outside, 1e-4);
            nx = (outX / len) * Math.sign(px);
            ny = (outY / len) * Math.sign(py);
          } else if (qx > qy) {
            nx = Math.sign(px);
          } else {
            ny = Math.sign(py);
          }
        }

        const idx = (y * width + x) * 4;
        d[idx] = Math.max(0, Math.min(255, Math.round(128 - nx * mag * 126)));
        d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - ny * mag * 126)));
        d[idx + 2] = 128;
        d[idx + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  // 2. Full-Surface Spherical Convex Dome Lens Map (for Play/Pause & Prev/Next buttons)
  function buildDomeDisplacementMap(size) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const img = g.createImageData(size, size);
    const d = img.data;
    const half = size * 0.5;

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5 - half) / half;
        const v = (y + 0.5 - half) / half;
        const dist = Math.min(1, Math.hypot(u, v));
        const bend = Math.sin(dist * Math.PI * 0.5) * (0.45 + 0.55 * dist);
        const len = Math.max(dist, 1e-4);
        const nx = (u / len) * bend;
        const ny = (v / len) * bend;
        const idx = (y * size + x) * 4;
        d[idx] = Math.max(0, Math.min(255, Math.round(128 - nx * 126)));
        d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - ny * 126)));
        d[idx + 2] = 128;
        d[idx + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  const mapPill = document.getElementById("fe-map-pill");
  const mapCard = document.getElementById("fe-map-card");
  const mapDome = document.getElementById("fe-map-dome");
  if (mapPill) mapPill.setAttribute("href", buildSdfDisplacementMap(320, 72, 36, 18));
  if (mapCard) mapCard.setAttribute("href", buildSdfDisplacementMap(240, 240, 24, 24));
  if (mapDome) mapDome.setAttribute("href", buildDomeDisplacementMap(160));

  // 3. Auto-Cycling «Моя волна» Glowing Ring Canvas
  const vibeCanvas = document.getElementById("vibe-canvas");
  const vCtx = vibeCanvas ? vibeCanvas.getContext("2d") : null;
  const bkCanvas = document.getElementById("fp-bokeh-canvas");
  const bCtx = bkCanvas ? bkCanvas.getContext("2d") : null;

  const CYCLE = [
    { a: [14, 224, 255], b: [42, 118, 255] },
    { a: [158, 92, 255], b: [68, 96, 255] },
    { a: [248, 86, 152], b: [168, 62, 242] },
    { a: [254, 198, 46], b: [244, 96, 54] },
    { a: [32, 224, 168], b: [14, 165, 233] },
  ];

  const visualState = {
    playing: false,
    scrollOffset: 0,
    playerOpen: false,
    accentRgb: [72, 169, 255],
  };

  let bokehDots = [];

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (vibeCanvas) {
      vibeCanvas.width = w;
      vibeCanvas.height = h;
    }
    if (bkCanvas) {
      bkCanvas.width = w;
      bkCanvas.height = h;
    }
    bokehDots = Array.from({ length: 44 }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 0.7 + Math.random() * 1.9,
      vy: -0.08 - Math.random() * 0.22,
      vx: (Math.random() - 0.5) * 0.14,
      a: 0.08 + Math.random() * 0.22,
    }));
  }

  function lerp(a, b, t) { return a + (b - a) * t; }

  function render(now) {
    const t = now * 0.001;

    // Draw «Моя волна» glowing ring when fullscreen player isn't covering it
    if (vCtx && vibeCanvas && !visualState.playerOpen) {
      const w = vibeCanvas.width;
      const h = vibeCanvas.height;
      vCtx.fillStyle = "#06070a";
      vCtx.fillRect(0, 0, w, h);

      const fade = Math.max(0, 1 - visualState.scrollOffset / 420);
      if (fade > 0.01) {
        const phase = (t * 0.12) % CYCLE.length;
        const i0 = Math.floor(phase);
        const i1 = (i0 + 1) % CYCLE.length;
        const f = phase - i0;
        const sm = f * f * (3 - 2 * f);

        const curA = [0, 1, 2].map((k) => lerp(CYCLE[i0].a[k], CYCLE[i1].a[k], sm));
        const curB = [0, 1, 2].map((k) => lerp(CYCLE[i0].b[k], CYCLE[i1].b[k], sm));

        const cx = w * 0.5;
        const cy = Math.min(h * 0.41, 330) - visualState.scrollOffset * 0.45;
        const baseR = Math.min(w * 0.45, 195);
        const pulse = visualState.playing ? Math.sin(t * 2.1) * 6 : Math.sin(t * 0.9) * 2;

        const bloom = vCtx.createRadialGradient(cx, cy + baseR * 0.58, 12, cx, cy + baseR * 0.45, baseR * 1.45);
        bloom.addColorStop(0, `rgba(${curA[0]|0},${curA[1]|0},${curA[2]|0},${(0.32 * fade).toFixed(3)})`);
        bloom.addColorStop(0.55, `rgba(${curB[0]|0},${curB[1]|0},${curB[2]|0},${(0.09 * fade).toFixed(3)})`);
        bloom.addColorStop(1, "rgba(6,7,10,0)");
        vCtx.fillStyle = bloom;
        vCtx.fillRect(0, 0, w, h);

        vCtx.save();
        vCtx.globalAlpha = fade;
        for (let layer = 0; layer < 4; layer++) {
          vCtx.beginPath();
          const steps = 110;
          for (let i = 0; i <= steps; i++) {
            const ang = (i / steps) * Math.PI * 2;
            const speed = visualState.playing ? 1.35 : 0.7;
            const wave =
              Math.sin(ang * 3 + t * (speed + layer * 0.22)) * (5 + layer * 2) +
              Math.cos(ang * 2 - t * 0.8 + layer) * 6;
            const r = baseR + pulse + wave + layer * 3.5;
            const x = cx + Math.cos(ang) * r * 1.04;
            const y = cy + Math.sin(ang) * r * 1.08;
            if (i === 0) vCtx.moveTo(x, y);
            else vCtx.lineTo(x, y);
          }
          vCtx.closePath();

          const grad = vCtx.createLinearGradient(cx, cy - baseR, cx, cy + baseR + 24);
          grad.addColorStop(0.0, `rgba(${curB[0]|0},${curB[1]|0},${curB[2]|0},${0.06 + layer * 0.03})`);
          grad.addColorStop(0.45, `rgba(${curB[0]|0},${curB[1]|0},${curB[2]|0},${0.16 + layer * 0.04})`);
          grad.addColorStop(0.82, `rgba(${curA[0]|0},${curA[1]|0},${curA[2]|0},${0.80 - layer * 0.14})`);
          grad.addColorStop(1.0, `rgba(255,255,255,${layer === 0 ? 0.85 : 0.22})`);

          vCtx.strokeStyle = grad;
          vCtx.lineWidth = layer === 0 ? 3.2 : 8 + layer * 6;
          vCtx.filter = layer === 0 ? "blur(1.5px)" : `blur(${6 + layer * 6}px)`;
          vCtx.stroke();
        }
        vCtx.restore();
      }
    }

    // Draw subtle bokeh stardust inside fullscreen player
    if (bCtx && bkCanvas && visualState.playerOpen) {
      const w = bkCanvas.width;
      const h = bkCanvas.height;
      bCtx.clearRect(0, 0, w, h);
      const [ar, ag, ab] = visualState.accentRgb;
      const dr = Math.min(255, ar + 120);
      const dg = Math.min(255, ag + 120);
      const db = Math.min(255, ab + 120);

      for (const p of bokehDots) {
        p.x += p.vx;
        p.y += p.vy * (visualState.playing ? 1.3 : 0.6);
        if (p.y < -4) { p.y = h + 4; p.x = Math.random() * w; }
        if (p.x < -4) p.x = w + 4;
        if (p.x > w + 4) p.x = -4;
        bCtx.fillStyle = `rgba(${dr},${dg},${db},${p.a})`;
        bCtx.beginPath();
        bCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        bCtx.fill();
      }
    }

    requestAnimationFrame(render);
  }

  resize();
  window.addEventListener("resize", resize);
  requestAnimationFrame(render);

  window.LiquidOptics = {
    setPlaying(p) { visualState.playing = !!p; },
    setScroll(y) { visualState.scrollOffset = Math.max(0, y || 0); },
    setPlayerOpen(o) { visualState.playerOpen = !!o; },
    setAccentRgb(rgb) { if (Array.isArray(rgb) && rgb.length === 3) visualState.accentRgb = rgb; },
    setOpticalParams(edge, blurPx, darkPct) {
      const dispPill = document.getElementById("fe-disp-pill");
      const dispCard = document.getElementById("fe-disp-card");
      if (dispPill) dispPill.setAttribute("scale", String(edge));
      if (dispCard) dispCard.setAttribute("scale", String(Math.round(edge * 0.72)));

      const root = document.documentElement.style;
      root.setProperty("--g-blur", `${blurPx}px`);
      root.setProperty("--g-dark-top", (darkPct * 0.007).toFixed(3));
      root.setProperty("--g-dark-mid", (darkPct * 0.01).toFixed(3));
      root.setProperty("--g-dark-bot", (darkPct * 0.0086).toFixed(3));
      root.setProperty("--g-bright", (1.02 - darkPct * 0.0055).toFixed(3));
    },
  };
})();
