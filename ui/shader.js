/* =========================================================================
   Яндекс Музыка (Rust by Olegu621)
   1) Physical Snell's Law (n1*sin(θi) = n2*sin(θt)) SDF & Dome Refraction Maps
   2) Auto-Cycling «Моя волна» Glowing Plasma Ring Canvas
   3) Subtle Drifting Player Bokeh Stardust Canvas
   ========================================================================= */
(function () {
  "use strict";

  // Refractive index of optical crown glass (air n1 = 1.0 -> glass n2 = 1.52)
  const GLASS_IOR = 1.52;
  const ETA = 1.0 / GLASS_IOR;

  // Exact Snell's Law deflection tan(θi - θt) for an orthographic view ray
  // hitting a glass surface whose outward normal tilts at angle θi (sinTi, cosTi).
  function snellDeflectionTan(sinTi, cosTi) {
    const sinTt = ETA * sinTi;
    const cosTt = Math.sqrt(Math.max(0, 1 - sinTt * sinTt));
    const num = sinTi * cosTt - cosTi * sinTt;
    const den = Math.max(1e-5, cosTi * cosTt + sinTi * sinTt);
    return num / den;
  }

  // Rounded-rectangle signed distance function (negative inside, 0 on border)
  function roundedRectSdf(px, py, hx, hy, radiusPx) {
    const qx = Math.abs(px) - hx;
    const qy = Math.abs(py) - hy;
    const outX = Math.max(qx, 0);
    const outY = Math.max(qy, 0);
    return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radiusPx;
  }

  // 1. Physical Snell's Law Edge-Refraction Displacement Map (Convex Toroidal Glass Bezel)
  // Cross-section profile h(u) = H * sqrt(1 - (1 - u)^2) over bezel width u in [0, 1]:
  // - True convex cylindrical/toroidal glass edge with n1 = 1.0 (air) -> n2 = 1.52 (glass)
  // - Strong nonlinear Snell deflection tan(θi - θt) along the rim, smoothly reaching 0 at u = 1
  function buildSdfDisplacementMap(width, height, radiusPx, bevelPx) {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const g = c.getContext("2d");
    const img = g.createImageData(width, height);
    const d = img.data;

    const hx = width * 0.5 - radiusPx;
    const hy = height * 0.5 - radiusPx;
    const bezelHeight = bevelPx * 0.88;
    const slabThickness = bevelPx * 0.60;

    // Precompute exact 1D Snell's Law radial displacement table along u in [0, 1]
    const SAMPLES = 256;
    const dispLut = new Float32Array(SAMPLES + 1);
    let maxDisp = 1e-6;
    for (let i = 0; i <= SAMPLES; i++) {
      // Avoid vertical-tangent singularity at exact rim (u = 0) while preserving steep rim refraction
      const u = Math.max(0.04, i / SAMPLES);
      const oneMinusU = 1 - u;
      const hNorm = Math.sqrt(Math.max(1e-6, 1 - oneMinusU * oneMinusU));
      // Exact derivative of quarter-circle bezel: dh/du = (1 - u) / sqrt(1 - (1 - u)^2)
      const dhDu = oneMinusU / hNorm;
      const slope = (bezelHeight / bevelPx) * dhDu;
      const invHyp = 1 / Math.hypot(1, slope);
      const sinTi = slope * invHyp;
      const cosTi = invHyp;
      const rayPathZ = slabThickness + bezelHeight * hNorm;
      const disp = rayPathZ * snellDeflectionTan(sinTi, cosTi);
      dispLut[i] = disp;
      if (disp > maxDisp) maxDisp = disp;
    }
    for (let i = 0; i <= SAMPLES; i++) {
      dispLut[i] /= maxDisp;
    }
    dispLut[SAMPLES] = 0;

    const eps = 0.75;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const px = x + 0.5 - width * 0.5;
        const py = y + 0.5 - height * 0.5;
        const sdf = roundedRectSdf(px, py, hx, hy, radiusPx);
        const distFromEdge = Math.max(0, -sdf);

        let nx = 0;
        let ny = 0;
        let mag = 0;

        if (distFromEdge < bevelPx) {
          const u = distFromEdge / bevelPx;
          const pos = u * SAMPLES;
          const i0 = Math.min(SAMPLES - 1, pos | 0);
          const frac = pos - i0;
          mag = dispLut[i0] + (dispLut[i0 + 1] - dispLut[i0]) * frac;

          // Smooth central-difference gradient of SDF (eliminates 45-deg corner seams)
          const gx =
            roundedRectSdf(px + eps, py, hx, hy, radiusPx) -
            roundedRectSdf(px - eps, py, hx, hy, radiusPx);
          const gy =
            roundedRectSdf(px, py + eps, hx, hy, radiusPx) -
            roundedRectSdf(px, py - eps, hx, hy, radiusPx);
          const glen = Math.hypot(gx, gy);
          if (glen > 1e-5) {
            nx = gx / glen;
            ny = gy / glen;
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

  // 2. Physical Snell's Law Spherical Convex Dome Lens Map (Play/Pause & Prev/Next buttons)
  // Spherical cap with rim incidence sin(θi) = k * r, refracted through crown glass (n = 1.52).
  function buildDomeDisplacementMap(size) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const img = g.createImageData(size, size);
    const d = img.data;
    const half = size * 0.5;

    const k = 0.90; // Spherical cap curvature (rim angle θi ≈ 64.2°)
    const baseZ = 0.62;
    const rimCos = Math.sqrt(1 - k * k);

    function domeDisp(r) {
      const sinTi = k * r;
      const cosTi = Math.sqrt(Math.max(1e-5, 1 - sinTi * sinTi));
      const domeH = (cosTi - rimCos) / k;
      return (baseZ + domeH) * snellDeflectionTan(sinTi, cosTi);
    }

    // Normalize by true peak Snell displacement across r in [0, 1]
    let maxDisp = 1e-6;
    for (let i = 1; i <= 256; i++) {
      const v = domeDisp(i / 256);
      if (v > maxDisp) maxDisp = v;
    }

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x + 0.5 - half) / half;
        const v = (y + 0.5 - half) / half;
        const rawR = Math.hypot(u, v);
        const r = Math.min(1, rawR);

        let rx = 0;
        let ry = 0;
        if (rawR > 1e-5) {
          const mag = domeDisp(r) / maxDisp;
          rx = (u / rawR) * mag;
          ry = (v / rawR) * mag;
        }

        const idx = (y * size + x) * 4;
        d[idx] = Math.max(0, Math.min(255, Math.round(128 - rx * 126)));
        d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - ry * 126)));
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
