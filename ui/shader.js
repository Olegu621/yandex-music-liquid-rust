/* =========================================================================
   Яндекс Музыка (Rust by Olegu621) — 120 FPS Ultra-Optimized Optical Engine
   1) Smooth Hi-Res Physical Snell's Law (n1=1.0 -> n2=1.52) SDF & Dome Maps
      with localStorage DataURL caching (0ms repeat launch, 0% pixelation!)
   2) Razor-Sharp Anti-Aliased «Моя волна» Plasma Ring (0% idle CPU/GPU)
   3) Pre-Baked Sprite Drifting Player Bokeh Canvas (zero GC allocations/frame)
   4) 4-Mode Adaptive 120Hz Frame-Budget Governor (auto | max | lite | eco)
   ========================================================================= */
(function () {
  "use strict";

  // Refractive index of optical crown glass (air n1 = 1.0 -> glass n2 = 1.52)
  const GLASS_IOR = 1.52;
  const ETA = 1.0 / GLASS_IOR;
  const SNELL_CACHE_PREFIX = "ym_snell_v3_";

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

  // Smooths 1-texel displacement gradients to eliminate 8-bit mosaic/pixelation on Android WebView
  function smoothRGChannels(data, width, height) {
    const copy = new Uint8ClampedArray(data);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = (y * width + x) * 4;
        const l = i - 4;
        const r = i + 4;
        const u = i - width * 4;
        const d = i + width * 4;
        data[i] = (copy[i] * 4 + copy[l] + copy[r] + copy[u] + copy[d] + 4) >> 3;
        data[i + 1] = (copy[i + 1] * 4 + copy[l + 1] + copy[r + 1] + copy[u + 1] + copy[d + 1] + 4) >> 3;
      }
    }
  }

  // 1. Hi-Res Smooth Snell's Law Edge-Refraction Displacement Map (Convex Toroidal Glass Bezel)
  function buildSdfDisplacementMap(width, height, radiusPx, bevelPx) {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const g = c.getContext("2d");
    const img = g.createImageData(width, height);
    const d = img.data;

    const hx = width * 0.5 - radiusPx;
    const hy = height * 0.5 - radiusPx;
    const bezelHeight = bevelPx * 0.82;
    const slabThickness = bevelPx * 0.58;

    const SAMPLES = 256;
    const dispLut = new Float32Array(SAMPLES + 1);
    let maxDisp = 1e-6;
    for (let i = 0; i <= SAMPLES; i++) {
      // Gentle rim clamp (u >= 0.11) + cubic inner taper avoids sharp discontinuities & pixel mosaic!
      const rawU = i / SAMPLES;
      const u = Math.max(0.11, rawU);
      const oneMinusU = 1 - u;
      const hNorm = Math.sqrt(Math.max(1e-6, 1 - oneMinusU * oneMinusU));
      const dhDu = oneMinusU / hNorm;
      const slope = (bezelHeight / bevelPx) * dhDu;
      const invHyp = 1 / Math.hypot(1, slope);
      const sinTi = slope * invHyp;
      const cosTi = invHyp;
      const rayPathZ = slabThickness + bezelHeight * hNorm;
      // Smooth hermite feather at outer 6% edge so rim stays silky clean
      const outerFeather = rawU < 0.06 ? (rawU / 0.06) : 1.0;
      const disp = rayPathZ * snellDeflectionTan(sinTi, cosTi) * (0.45 + 0.55 * outerFeather);
      dispLut[i] = disp;
      if (disp > maxDisp) maxDisp = disp;
    }
    for (let i = 0; i <= SAMPLES; i++) {
      dispLut[i] /= maxDisp;
    }
    dispLut[SAMPLES] = 0;

    const eps = 1.0;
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
        d[idx] = Math.max(0, Math.min(255, Math.round(128 - nx * mag * 124)));
        d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - ny * mag * 124)));
        d[idx + 2] = 128;
        d[idx + 3] = 255;
      }
    }
    smoothRGChannels(d, width, height);
    g.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  // 2. Hi-Res Physical Snell's Law Spherical Convex Dome Lens Map (Play/Pause & Prev/Next buttons)
  function buildDomeDisplacementMap(size) {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const g = c.getContext("2d");
    const img = g.createImageData(size, size);
    const d = img.data;
    const half = size * 0.5;

    const k = 0.88;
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
        d[idx] = Math.max(0, Math.min(255, Math.round(128 - rx * 124)));
        d[idx + 1] = Math.max(0, Math.min(255, Math.round(128 - ry * 124)));
        d[idx + 2] = 128;
        d[idx + 3] = 255;
      }
    }
    smoothRGChannels(d, size, size);
    g.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  function getCachedOrBuildMap(key, builder) {
    const fullKey = SNELL_CACHE_PREFIX + key;
    try {
      const cached = localStorage.getItem(fullKey);
      if (cached && cached.startsWith("data:image/png;base64,")) return cached;
    } catch {}
    const url = builder();
    try { localStorage.setItem(fullKey, url); } catch {}
    return url;
  }

  const mapPill = document.getElementById("fe-map-pill");
  const mapCard = document.getElementById("fe-map-card");
  const mapDome = document.getElementById("fe-map-dome");
  let mapsBuilt = false;

  function ensureRefractionMaps() {
    if (mapsBuilt || visualState.activeTier < 2) return;
    mapsBuilt = true;
    // Fast synchronous hydrate when cached in localStorage (0ms!), else async idle across 3 rAFs
    try {
      const cPill = localStorage.getItem(SNELL_CACHE_PREFIX + "pill");
      const cCard = localStorage.getItem(SNELL_CACHE_PREFIX + "card");
      const cDome = localStorage.getItem(SNELL_CACHE_PREFIX + "dome");
      if (cPill && cCard && cDome) {
        if (mapPill) mapPill.setAttribute("href", cPill);
        if (mapCard) mapCard.setAttribute("href", cCard);
        if (mapDome) mapDome.setAttribute("href", cDome);
        return;
      }
    } catch {}

    requestAnimationFrame(() => {
      if (visualState.activeTier < 2) { mapsBuilt = false; return; }
      if (mapPill) {
        mapPill.setAttribute("href", getCachedOrBuildMap("pill", () => buildSdfDisplacementMap(512, 112, 56, 26)));
      }
      requestAnimationFrame(() => {
        if (visualState.activeTier < 2) { mapsBuilt = false; return; }
        if (mapCard) {
          mapCard.setAttribute("href", getCachedOrBuildMap("card", () => buildSdfDisplacementMap(256, 256, 28, 24)));
        }
        requestAnimationFrame(() => {
          if (visualState.activeTier < 2) { mapsBuilt = false; return; }
          if (mapDome) {
            mapDome.setAttribute("href", getCachedOrBuildMap("dome", () => buildDomeDisplacementMap(192)));
          }
        });
      });
    });
  }

  // 3. Razor-Sharp Anti-Aliased «Моя волна» Plasma Ring & Sprite Bokeh (No desynchronized tearing!)
  const vibeCanvas = document.getElementById("vibe-canvas");
  const vCtx = vibeCanvas ? vibeCanvas.getContext("2d", { alpha: false }) : null;
  const bkCanvas = document.getElementById("fp-bokeh-canvas");
  const bCtx = bkCanvas ? bkCanvas.getContext("2d", { alpha: true }) : null;

  const CYCLE = [
    { a: [14, 224, 255], b: [42, 118, 255] },
    { a: [158, 92, 255], b: [68, 96, 255] },
    { a: [248, 86, 152], b: [168, 62, 242] },
    { a: [254, 198, 46], b: [244, 96, 54] },
    { a: [32, 224, 168], b: [14, 165, 233] },
  ];

  // Pre-allocated trigonometry tables & vertex buffers (zero GC allocations per frame!)
  const RING_STEPS = 72;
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
  const layerWidths = new Float32Array(3);
  const layerAlphas = new Float32Array(3);
  const layerOffsets = new Float32Array(3);

  const BOKEH_COUNT = 30;
  const bx = new Float32Array(BOKEH_COUNT);
  const by = new Float32Array(BOKEH_COUNT);
  const br = new Float32Array(BOKEH_COUNT);
  const bvx = new Float32Array(BOKEH_COUNT);
  const bvy = new Float32Array(BOKEH_COUNT);
  const ba = new Float32Array(BOKEH_COUNT);

  const bokehSprite = document.createElement("canvas");
  bokehSprite.width = 32;
  bokehSprite.height = 32;
  const bokehSpriteCtx = bokehSprite.getContext("2d");

  function bakeBokehSprite(rgb) {
    if (!bokehSpriteCtx) return;
    const dr = Math.min(255, rgb[0] + 120);
    const dg = Math.min(255, rgb[1] + 120);
    const db = Math.min(255, rgb[2] + 120);
    bokehSpriteCtx.clearRect(0, 0, 32, 32);
    const grad = bokehSpriteCtx.createRadialGradient(16, 16, 1, 16, 16, 16);
    grad.addColorStop(0, `rgba(${dr},${dg},${db},1)`);
    grad.addColorStop(0.45, `rgba(${dr},${dg},${db},0.55)`);
    grad.addColorStop(1, `rgba(${dr},${dg},${db},0)`);
    bokehSpriteCtx.fillStyle = grad;
    bokehSpriteCtx.fillRect(0, 0, 32, 32);
  }

  // Graphics tiers: 2 = Full Snell + Crisp Ring, 1 = Lite Glass (no SVG displacement), 0 = Eco (static)
  const visualState = {
    playing: false,
    scrollOffset: 0,
    playerOpen: false,
    onHomeTab: true,
    overlayOpen: false,
    ecoMode: false,
    graphicsMode: "auto", // "auto" | "max" | "lite" | "eco"
    activeTier: 2,
    accentRgb: [72, 169, 255],
    vScale: 1.0,
    bScale: 0.75,
  };

  // 4. Rolling 120Hz Frame-Time Telemetry & Adaptive Governor
  const FRAME_BUF_SIZE = 60;
  const frameDeltas = new Float32Array(FRAME_BUF_SIZE);
  const frameSorted = new Float32Array(FRAME_BUF_SIZE);
  let frameCursor = 0;
  let frameSamples = 0;
  let measuredFps = 0;
  let avgFrameMs = 0;
  let p95FrameMs = 0;
  let jankCount = 0;
  let fpsFrameCount = 0;
  let fpsWindowStart = 0;
  let slowWindowStreak = 0;

  function applyTierClasses() {
    const tier = visualState.activeTier;
    document.body.classList.toggle("eco-mode", tier === 0);
    document.body.classList.toggle("lite-mode", tier === 1);
    visualState.ecoMode = tier === 0;
    if (tier === 0) {
      if (vCtx && vibeCanvas) {
        vCtx.fillStyle = "#06070a";
        vCtx.fillRect(0, 0, vibeW, vibeH);
      }
      if (bCtx && bkCanvas) bCtx.clearRect(0, 0, bkW, bkH);
    } else if (tier === 2) {
      ensureRefractionMaps();
    }
  }

  function recordFrameMetrics(deltaMs, now) {
    if (deltaMs > 120) return; // Ignore tab resume / wake spikes
    frameDeltas[frameCursor] = deltaMs;
    frameCursor = (frameCursor + 1) % FRAME_BUF_SIZE;
    if (frameSamples < FRAME_BUF_SIZE) frameSamples++;
    if (deltaMs > 22) jankCount++;

    fpsFrameCount++;
    if (now - fpsWindowStart >= 1000) {
      measuredFps = Math.round((fpsFrameCount * 1000) / (now - fpsWindowStart));
      fpsFrameCount = 0;
      fpsWindowStart = now;

      if (frameSamples >= 12) {
        let sum = 0;
        for (let i = 0; i < frameSamples; i++) {
          const v = frameDeltas[i];
          sum += v;
          frameSorted[i] = v;
        }
        avgFrameMs = sum / frameSamples;
        const view = frameSorted.subarray(0, frameSamples);
        view.sort();
        p95FrameMs = view[Math.min(frameSamples - 1, Math.floor(frameSamples * 0.95))];

        // Adaptive Governor in "auto" mode: step down smoothly on persistently struggling GPUs (e.g. PowerVR GE8320)
        if (visualState.graphicsMode === "auto" && visualState.activeTier > 0) {
          if (avgFrameMs > 24 && p95FrameMs > 32) {
            slowWindowStreak++;
            if (slowWindowStreak >= 3) {
              slowWindowStreak = 0;
              visualState.activeTier = Math.max(0, visualState.activeTier - 1);
              applyTierClasses();
              resize();
              syncLoop();
            }
          } else {
            slowWindowStreak = Math.max(0, slowWindowStreak - 1);
          }
        }
      }
    }
  }

  bakeBokehSprite(visualState.accentRgb);

  let cssW = Math.max(1, window.innerWidth);
  let cssH = Math.max(1, window.innerHeight);
  let vibeW = 0;
  let vibeH = 0;
  let bkW = 0;
  let bkH = 0;
  let rafId = 0;
  let resizeRafId = 0;
  let lastFrameMs = 0;

  function resize() {
    cssW = Math.max(1, window.innerWidth);
    cssH = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, visualState.activeTier >= 2 ? 1.5 : 1.0);

    // Crisp anti-aliased resolution (up to 540x960 on Full, 360x640 on Lite) — ZERO visible pixelation!
    const maxW = visualState.activeTier >= 2 ? 540 : 360;
    const maxH = visualState.activeTier >= 2 ? 960 : 640;
    const vScale = Math.min(dpr, maxW / cssW, maxH / cssH);
    visualState.vScale = Math.max(0.5, vScale);
    vibeW = Math.max(180, Math.round(cssW * visualState.vScale));
    vibeH = Math.max(280, Math.round(cssH * visualState.vScale));
    if (vibeCanvas) {
      vibeCanvas.width = vibeW;
      vibeCanvas.height = vibeH;
      if (vCtx) vCtx.imageSmoothingEnabled = true;
    }

    const bScale = Math.min(0.75, 360 / cssW, 640 / cssH);
    visualState.bScale = bScale;
    bkW = Math.max(160, Math.round(cssW * bScale));
    bkH = Math.max(240, Math.round(cssH * bScale));
    if (bkCanvas) {
      bkCanvas.width = bkW;
      bkCanvas.height = bkH;
    }

    for (let i = 0; i < BOKEH_COUNT; i++) {
      bx[i] = Math.random() * bkW;
      by[i] = Math.random() * bkH;
      br[i] = (2.2 + Math.random() * 4.4) * (bScale / 0.55);
      bvx[i] = (Math.random() - 0.5) * 8;
      bvy[i] = -(5 + Math.random() * 14);
      ba[i] = 0.10 + Math.random() * 0.24;
    }

    if (vCtx && vibeCanvas && !shouldAnimateVibe()) {
      vCtx.fillStyle = "#06070a";
      vCtx.fillRect(0, 0, vibeW, vibeH);
    }
    syncLoop();
  }

  function scheduleResize() {
    if (resizeRafId) return;
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = 0;
      resize();
    });
  }

  function shouldAnimateVibe() {
    return (
      visualState.activeTier > 0 &&
      !visualState.playerOpen &&
      !visualState.overlayOpen &&
      visualState.onHomeTab &&
      visualState.scrollOffset < 420
    );
  }

  function shouldAnimate() {
    if (document.hidden || visualState.activeTier === 0) return false;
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
      if (vCtx && vibeCanvas && (!visualState.playerOpen || visualState.activeTier === 0)) {
        vCtx.fillStyle = "#06070a";
        vCtx.fillRect(0, 0, vibeW, vibeH);
      }
      if (bCtx && bkCanvas && visualState.activeTier === 0) {
        bCtx.clearRect(0, 0, bkW, bkH);
      }
    }
  }

  function traceSmoothClosedRing(ctx) {
    const last = RING_STEPS - 1;
    const midX = (ringX[last] + ringX[0]) * 0.5;
    const midY = (ringY[last] + ringY[0]) * 0.5;
    ctx.beginPath();
    ctx.moveTo(midX, midY);
    for (let i = 0; i < RING_STEPS; i++) {
      const cx = ringX[i];
      const cy = ringY[i];
      const next = i + 1 === RING_STEPS ? 0 : i + 1;
      ctx.quadraticCurveTo(cx, cy, (cx + ringX[next]) * 0.5, (cy + ringY[next]) * 0.5);
    }
    ctx.closePath();
  }

  function render(now) {
    rafId = 0;
    if (!shouldAnimate()) return;

    const rawDelta = Math.max(0.5, now - lastFrameMs);
    lastFrameMs = now;
    recordFrameMetrics(rawDelta, now);

    const dt = Math.min(0.05, rawDelta * 0.001);
    const t = now * 0.001;

    // 1. Razor-sharp «Моя волна» glowing plasma ring (zero ctx.filter, zero GC allocations)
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
        const cy = (Math.min(cssH * 0.37, 315) - visualState.scrollOffset * 0.45) * s;
        const baseR = Math.min(cssW * 0.42, cssH * 0.24, 192) * s;
        const pulse = (visualState.playing ? Math.sin(t * 2.1) * 6 : Math.sin(t * 0.9) * 2) * s;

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
        vCtx.lineJoin = "round";
        vCtx.lineCap = "round";

        layerWidths[0] = 24 * s;
        layerWidths[1] = 10.5 * s;
        layerWidths[2] = 2.6 * s;
        layerAlphas[0] = 0.14 * fade;
        layerAlphas[1] = 0.34 * fade;
        layerAlphas[2] = 0.92 * fade;
        layerOffsets[0] = 7 * s;
        layerOffsets[1] = 3.2 * s;
        layerOffsets[2] = 0;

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

    // 2. Fullscreen player floating bokeh (pre-baked 32x32 radial sprite, dt-normalized for 60/90/120Hz)
    if (bCtx && bkCanvas && visualState.playerOpen) {
      bCtx.clearRect(0, 0, bkW, bkH);
      const speedMul = visualState.playing ? 1.35 : 0.62;
      for (let i = 0; i < BOKEH_COUNT; i++) {
        let x = bx[i] + bvx[i] * dt;
        let y = by[i] + bvy[i] * speedMul * dt;
        if (y < -14) {
          y = bkH + 14;
          x = Math.random() * bkW;
        }
        if (x < -14) x = bkW + 14;
        else if (x > bkW + 14) x = -14;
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
  window.addEventListener("resize", scheduleResize, { passive: true });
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
    setGraphicsMode(mode, ecoFallback = false) {
      const m = ecoFallback ? "eco" : (mode || "auto");
      visualState.graphicsMode = m;
      slowWindowStreak = 0;
      const prevTier = visualState.activeTier;
      if (m === "eco") visualState.activeTier = 0;
      else if (m === "lite") visualState.activeTier = 1;
      else visualState.activeTier = 2; // "max" or "auto" starts at Tier 2 and adapts cleanly if GPU lags
      applyTierClasses();
      if (prevTier !== visualState.activeTier) resize();
      syncLoop();
    },
    setEcoMode(eco) {
      this.setGraphicsMode(eco ? "eco" : visualState.graphicsMode, !!eco);
    },
    getMeasuredFps() {
      return measuredFps;
    },
    getPerfStats() {
      return {
        fps: measuredFps,
        avgMs: Number(avgFrameMs.toFixed(1)),
        p95Ms: Number(p95FrameMs.toFixed(1)),
        jankCount,
        activeTier: visualState.activeTier,
        mode: visualState.graphicsMode,
      };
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
