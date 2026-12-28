/* =========================================================================
   Яндекс Музыка (Rust by Olegu621) — 120 FPS Ultra-Optimized Optical Engine
   1) Physical Snell's Law (n1*sin(θi) = n2*sin(θt)) SDF & Dome Refraction Maps
   2) Zero-Blur Half-Res GPU-Scaled «Моя волна» Plasma Ring (0% idle CPU/GPU)
   3) Pre-Baked Sprite Drifting Player Bokeh Canvas (zero GC allocations/frame)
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

  function roundedRectSdf(px, py, hx, hy, radiusPx) {
    const qx = Math.abs(px) - hx;
    const qy = Math.abs(py) - hy;
    const outX = Math.max(qx, 0);
    const outY = Math.max(qy, 0);
    return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radiusPx;
  }

  // 1. Physical Snell's Law Edge-Refraction Displacement Map (Convex Toroidal Glass Bezel)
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

    const SAMPLES = 256;
    const dispLut = new Float32Array(SAMPLES + 1);
    let maxDisp = 1e-6;
    for (let i = 0; i <= SAMPLES; i++) {
      const u = Math.max(0.04, i / SAMPLES);
      const oneMinusU = 1 - u;
      const hNorm = Math.sqrt(Math.max(1e-6, 1 - oneMinusU * oneMinusU));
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
  function buildDomeDisplacementMap(size) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const img = g.createImageData(size, size);
    const d = img.data;
    const half = size * 0.5;

    const k = 0.90;
    const baseZ = 0.62;
    const rimCos = Math.sqrt(1 - k * k);

    function domeDisp(r) {
      const sinTi = k * r;
      const cosTi = Math.sqrt(Math.max(1e-5, 1 - sinTi * sinTi));
      const domeH = (cosTi - rimCos) / k;
      return (baseZ + domeH) * snellDeflectionTan(sinTi, cosTi);
    }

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

  // Build Snell's Law refraction maps asynchronously across idle animation frames
  // so first paint on Redmi 10C / low-end phones never stalls on startup!
  const mapPill = document.getElementById("fe-map-pill");
  const mapCard = document.getElementById("fe-map-card");
  const mapDome = document.getElementById("fe-map-dome");
  let mapsBuilt = false;

  function ensureRefractionMaps() {
    if (mapsBuilt || visualState.ecoMode) return;
    mapsBuilt = true;
    requestAnimationFrame(() => {
      if (visualState.ecoMode) { mapsBuilt = false; return; }
      if (mapPill) mapPill.setAttribute("href", buildSdfDisplacementMap(256, 60, 30, 15));
      requestAnimationFrame(() => {
        if (visualState.ecoMode) { mapsBuilt = false; return; }
        if (mapCard) mapCard.setAttribute("href", buildSdfDisplacementMap(192, 192, 20, 20));
        requestAnimationFrame(() => {
          if (visualState.ecoMode) { mapsBuilt = false; return; }
          if (mapDome) mapDome.setAttribute("href", buildDomeDisplacementMap(128));
        });
      });
    });
  }

  // 3. Zero-Blur Low-Res GPU-Upscaled «Моя волна» Plasma Ring & Sprite Bokeh
  const vibeCanvas = document.getElementById("vibe-canvas");
  const vCtx = vibeCanvas ? vibeCanvas.getContext("2d", { alpha: false, desynchronized: true }) : null;
  const bkCanvas = document.getElementById("fp-bokeh-canvas");
  const bCtx = bkCanvas ? bkCanvas.getContext("2d", { alpha: true, desynchronized: true }) : null;

  const CYCLE = [
    { a: [14, 224, 255], b: [42, 118, 255] },
    { a: [158, 92, 255], b: [68, 96, 255] },
    { a: [248, 86, 152], b: [168, 62, 242] },
    { a: [254, 198, 46], b: [244, 96, 54] },
    { a: [32, 224, 168], b: [14, 165, 233] },
  ];

  // Pre-allocated trigonometry tables & vertex buffers (zero GC per frame)
  const RING_STEPS = 56;
  const COS_TAB = new Float32Array(RING_STEPS);
  const SIN_TAB = new Float32Array(RING_STEPS);
  const ANG_TAB = new Float32Array(RING_STEPS);
  for (let i = 0; i < RING_STEPS; i++) {
    const ang = (i / RING_STEPS) * Math.PI * 2;
    ANG_TAB[i] = ang;
    COS_TAB[i] = Math.cos(ang);
    SIN_TAB[i] = Math.sin(ang);
  }
  const ringX = new Float32Array(RING_STEPS);
  const ringY = new Float32Array(RING_STEPS);

  // Pre-allocated flat bokeh particle buffers + offscreen glow sprite
  const BOKEH_COUNT = 34;
  const bx = new Float32Array(BOKEH_COUNT);
  const by = new Float32Array(BOKEH_COUNT);
  const br = new Float32Array(BOKEH_COUNT);
  const bvx = new Float32Array(BOKEH_COUNT);
  const bvy = new Float32Array(BOKEH_COUNT);
  const ba = new Float32Array(BOKEH_COUNT);

  const bokehSprite = document.createElement("canvas");
  bokehSprite.width = 24;
  bokehSprite.height = 24;
  const bokehSpriteCtx = bokehSprite.getContext("2d");

  function bakeBokehSprite(rgb) {
    if (!bokehSpriteCtx) return;
    const dr = Math.min(255, rgb[0] + 120);
    const dg = Math.min(255, rgb[1] + 120);
    const db = Math.min(255, rgb[2] + 120);
    bokehSpriteCtx.clearRect(0, 0, 24, 24);
    const grad = bokehSpriteCtx.createRadialGradient(12, 12, 1, 12, 12, 12);
    grad.addColorStop(0, `rgba(${dr},${dg},${db},1)`);
    grad.addColorStop(0.45, `rgba(${dr},${dg},${db},0.55)`);
    grad.addColorStop(1, `rgba(${dr},${dg},${db},0)`);
    bokehSpriteCtx.fillStyle = grad;
    bokehSpriteCtx.fillRect(0, 0, 24, 24);
  }

  const visualState = {
    playing: false,
    scrollOffset: 0,
    playerOpen: false,
    onHomeTab: true,
    overlayOpen: false,
    ecoMode: false,
    accentRgb: [72, 169, 255],
    vScale: 0.42,
    bScale: 0.5,
  };

  let measuredFps = 0;
  let fpsFrameCount = 0;
  let fpsWindowStart = 0;

  bakeBokehSprite(visualState.accentRgb);

  let vibeW = 0;
  let vibeH = 0;
  let bkW = 0;
  let bkH = 0;
  let rafId = 0;
  let lastFrameMs = 0;

  function resize() {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);

    // Cap internal resolution so even 1440p phones render <130k pixels for the ambient plasma canvas
    const vScale = Math.min(0.45, 260 / w, 460 / h);
    visualState.vScale = vScale;
    vibeW = Math.max(120, Math.round(w * vScale));
    vibeH = Math.max(180, Math.round(h * vScale));
    if (vibeCanvas) {
      vibeCanvas.width = vibeW;
      vibeCanvas.height = vibeH;
    }

    const bScale = Math.min(0.5, 300 / w, 560 / h);
    visualState.bScale = bScale;
    bkW = Math.max(140, Math.round(w * bScale));
    bkH = Math.max(200, Math.round(h * bScale));
    if (bkCanvas) {
      bkCanvas.width = bkW;
      bkCanvas.height = bkH;
    }

    for (let i = 0; i < BOKEH_COUNT; i++) {
      bx[i] = Math.random() * bkW;
      by[i] = Math.random() * bkH;
      br[i] = (2.0 + Math.random() * 4.4) * (bScale / 0.5);
      bvx[i] = (Math.random() - 0.5) * 8;
      bvy[i] = -(5 + Math.random() * 14);
      ba[i] = 0.10 + Math.random() * 0.24;
    }

    // Repaint a fresh static dark frame if needed
    if (vCtx && vibeCanvas && !shouldAnimateVibe()) {
      vCtx.fillStyle = "#06070a";
      vCtx.fillRect(0, 0, vibeW, vibeH);
    }
    syncLoop();
  }

  function shouldAnimateVibe() {
    return (
      !visualState.ecoMode &&
      !visualState.playerOpen &&
      !visualState.overlayOpen &&
      visualState.onHomeTab &&
      visualState.scrollOffset < 420
    );
  }

  function shouldAnimate() {
    if (document.hidden || visualState.ecoMode) return false;
    return visualState.playerOpen || shouldAnimateVibe();
  }

  function syncLoop() {
    if (shouldAnimate()) {
      if (!rafId) {
        lastFrameMs = performance.now();
        fpsWindowStart = lastFrameMs;
        fpsFrameCount = 0;
        rafId = requestAnimationFrame(render);
      }
    } else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
      if (vCtx && vibeCanvas && (!visualState.playerOpen || visualState.ecoMode)) {
        vCtx.fillStyle = "#06070a";
        vCtx.fillRect(0, 0, vibeW, vibeH);
      }
      if (bCtx && bkCanvas && visualState.ecoMode) {
        bCtx.clearRect(0, 0, bkW, bkH);
      }
    }
  }

  function traceSmoothClosedRing(ctx) {
    const last = RING_STEPS - 1;
    let prevX = ringX[last];
    let prevY = ringY[last];
    let midX = (prevX + ringX[0]) * 0.5;
    let midY = (prevY + ringY[0]) * 0.5;
    ctx.beginPath();
    ctx.moveTo(midX, midY);
    for (let i = 0; i < RING_STEPS; i++) {
      const cx = ringX[i];
      const cy = ringY[i];
      const nx = ringX[(i + 1) % RING_STEPS];
      const ny = ringY[(i + 1) % RING_STEPS];
      ctx.quadraticCurveTo(cx, cy, (cx + nx) * 0.5, (cy + ny) * 0.5);
    }
    ctx.closePath();
  }

  function render(now) {
    rafId = 0;
    if (!shouldAnimate()) return;

    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameMs) * 0.001));
    lastFrameMs = now;
    fpsFrameCount++;
    if (now - fpsWindowStart >= 1000) {
      measuredFps = Math.round((fpsFrameCount * 1000) / (now - fpsWindowStart));
      fpsFrameCount = 0;
      fpsWindowStart = now;
    }
    const t = now * 0.001;

    // 1. «Моя волна» glowing plasma ring (zero ctx.filter — pure additive layered halos + GPU bilinear upscale)
    if (vCtx && vibeCanvas && shouldAnimateVibe()) {
      vCtx.globalCompositeOperation = "source-over";
      vCtx.globalAlpha = 1;
      vCtx.fillStyle = "#06070a";
      vCtx.fillRect(0, 0, vibeW, vibeH);

      const fade = Math.max(0, 1 - visualState.scrollOffset / 420);
      if (fade > 0.01) {
        const s = visualState.vScale;
        const phase = (t * 0.12) % CYCLE.length;
        const i0 = phase | 0;
        const i1 = (i0 + 1) % CYCLE.length;
        const f = phase - i0;
        const sm = f * f * (3 - 2 * f);

        const a0 = CYCLE[i0].a, a1 = CYCLE[i1].a;
        const b0 = CYCLE[i0].b, b1 = CYCLE[i1].b;
        const ar = (a0[0] + (a1[0] - a0[0]) * sm) | 0;
        const ag = (a0[1] + (a1[1] - a0[1]) * sm) | 0;
        const ab = (a0[2] + (a1[2] - a0[2]) * sm) | 0;
        const brC = (b0[0] + (b1[0] - b0[0]) * sm) | 0;
        const bgC = (b0[1] + (b1[1] - b0[1]) * sm) | 0;
        const bbC = (b0[2] + (b1[2] - b0[2]) * sm) | 0;

        const cx = vibeW * 0.5;
        const cssH = window.innerHeight;
        const cssW = window.innerWidth;
        const cy = (Math.min(cssH * 0.41, 330) - visualState.scrollOffset * 0.45) * s;
        const baseR = Math.min(cssW * 0.45, 195) * s;
        const pulse = (visualState.playing ? Math.sin(t * 2.1) * 6 : Math.sin(t * 0.9) * 2) * s;

        // Ambient bottom bloom
        const bloom = vCtx.createRadialGradient(
          cx, cy + baseR * 0.58, baseR * 0.08,
          cx, cy + baseR * 0.45, baseR * 1.48
        );
        bloom.addColorStop(0, `rgba(${ar},${ag},${ab},${(0.32 * fade).toFixed(3)})`);
        bloom.addColorStop(0.55, `rgba(${brC},${bgC},${bbC},${(0.10 * fade).toFixed(3)})`);
        bloom.addColorStop(1, "rgba(6,7,10,0)");
        vCtx.fillStyle = bloom;
        vCtx.fillRect(0, 0, vibeW, vibeH);

        const grad = vCtx.createLinearGradient(cx, cy - baseR, cx, cy + baseR + 24 * s);
        grad.addColorStop(0.0, `rgba(${brC},${bgC},${bbC},0.14)`);
        grad.addColorStop(0.46, `rgba(${brC},${bgC},${bbC},0.32)`);
        grad.addColorStop(0.82, `rgba(${ar},${ag},${ab},0.92)`);
        grad.addColorStop(1.0, "rgba(255,255,255,0.92)");

        const speed = visualState.playing ? 1.35 : 0.7;
        vCtx.globalCompositeOperation = "lighter";
        vCtx.strokeStyle = grad;

        // Layer 0 (wide outer mist), Layer 1 (mid plasma glow), Layer 2 (crisp luminous core)
        const layerWidths = [24 * s, 11 * s, 3.0 * s];
        const layerAlphas = [0.15 * fade, 0.34 * fade, 0.90 * fade];
        const layerOffsets = [7 * s, 3.5 * s, 0];

        for (let layer = 0; layer < 3; layer++) {
          const amp1 = (6 + layer * 1.6) * s;
          const amp2 = 5.5 * s;
          const off = layerOffsets[layer];
          const phaseShift = t * (speed + layer * 0.22);
          const t2 = t * 0.8 - layer;

          for (let i = 0; i < RING_STEPS; i++) {
            const ang = ANG_TAB[i];
            const wave = Math.sin(ang * 3 + phaseShift) * amp1 + Math.cos(ang * 2 - t2) * amp2;
            const r = baseR + pulse + wave + off;
            ringX[i] = cx + COS_TAB[i] * r * 1.04;
            ringY[i] = cy + SIN_TAB[i] * r * 1.08;
          }

          traceSmoothClosedRing(vCtx);
          vCtx.globalAlpha = layerAlphas[layer];
          vCtx.lineWidth = layerWidths[layer];
          vCtx.stroke();
        }
        vCtx.globalCompositeOperation = "source-over";
        vCtx.globalAlpha = 1;
      }
    }

    // 2. Fullscreen player floating bokeh (pre-baked 24x24 radial sprite, dt-normalized for 60/90/120Hz!)
    if (bCtx && bkCanvas && visualState.playerOpen) {
      bCtx.clearRect(0, 0, bkW, bkH);
      const speedMul = visualState.playing ? 1.35 : 0.62;
      for (let i = 0; i < BOKEH_COUNT; i++) {
        let x = bx[i] + bvx[i] * dt;
        let y = by[i] + bvy[i] * speedMul * dt;
        if (y < -12) {
          y = bkH + 12;
          x = Math.random() * bkW;
        }
        if (x < -12) x = bkW + 12;
        else if (x > bkW + 12) x = -12;
        bx[i] = x;
        by[i] = y;
        const size = br[i] * 2;
        bCtx.globalAlpha = ba[i];
        bCtx.drawImage(bokehSprite, x - br[i], y - br[i], size, size);
      }
      bCtx.globalAlpha = 1;
    }

    rafId = requestAnimationFrame(render);
  }

  resize();
  ensureRefractionMaps();
  window.addEventListener("resize", resize, { passive: true });
  document.addEventListener("visibilitychange", syncLoop, { passive: true });

  window.LiquidOptics = {
    setPlaying(p) {
      visualState.playing = !!p;
    },
    setScroll(y) {
      visualState.scrollOffset = Math.max(0, y || 0);
      syncLoop();
    },
    setPlayerOpen(o) {
      visualState.playerOpen = !!o;
      syncLoop();
    },
    setHomeVisible(visible) {
      visualState.onHomeTab = !!visible;
      syncLoop();
    },
    setOverlayOpen(open) {
      visualState.overlayOpen = !!open;
      syncLoop();
    },
    setEcoMode(eco) {
      visualState.ecoMode = !!eco;
      document.body.classList.toggle("eco-mode", visualState.ecoMode);
      if (visualState.ecoMode) {
        if (vCtx && vibeCanvas) {
          vCtx.fillStyle = "#06070a";
          vCtx.fillRect(0, 0, vibeW, vibeH);
        }
        if (bCtx && bkCanvas) bCtx.clearRect(0, 0, bkW, bkH);
      } else {
        ensureRefractionMaps();
      }
      syncLoop();
    },
    getMeasuredFps() {
      return measuredFps;
    },
    setAccentRgb(rgb) {
      if (Array.isArray(rgb) && rgb.length === 3) {
        visualState.accentRgb = rgb;
        bakeBokehSprite(rgb);
      }
    },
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
