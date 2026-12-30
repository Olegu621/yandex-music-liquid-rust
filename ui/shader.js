// Local, bounded rendering. No full-screen framebuffer or per-frame filters.
(() => {
  "use strict";
  const canvas = document.getElementById("vibe-canvas");
  const ctx = canvas.getContext("2d", {alpha:true});
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const root = document.documentElement.style;
  const {sin, cos, PI} = Math;
  const low = navigator.hardwareConcurrency <= 4 || navigator.deviceMemory <= 4 || window.AndroidBridge?.preferLiteGraphics?.();
  let mode = "auto", autoTier = low ? 1 : 2, tier = -1;
  let moving = false, overlay = false, player = false, home = true, playing = false, scroll = 0;
  let phase = .2, raf = 0, last = 0, resumeTimer;
  let width = 0, height = 0, ink, samples = [], jank = 0, slow = 0;
  const pending = new Set();

  const lenses = [["pill",.43],["round",.33],["panel",.99]];

  // Two interlaced sheets of light. Sample the centre line and twist once per column.
  const columns = new Float32Array(4 * 101);
  function paint() {
    if (!width || !height || !ctx) return;
    const count = tier === 2 ? 92 : 56;
    const threads = tier === 2 ? 43 : 24;
    const t = phase;
    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = "lighter";
    ctx.strokeStyle = ink;
    for (let sheet = 0; sheet < 2; sheet++) {
      for (let i = 0; i <= count; i++) {
        const u = i / count;
        const a = u * 8.1 + t + sheet * 2.45;
        const env = .6 + .4 * sin(PI * u);
        columns[4*i] = width * u;
        columns[4*i+1] = height * (.53 + env * (.19 * sin(a) - .064 * cos(u * 15 - t * .8)));
        columns[4*i+2] = height * env * (.17 * cos(a * .74 - t * 1.24) + .05 * sin(u * 17 + t));
        columns[4*i+3] = height * .095 * sin(a * 1.55 + t * .32);
      }
      for (let n = 0; n <= threads; n++) {
        const f = cos(PI * n / threads);
        const edge = n === 0 || n === threads;
        ctx.lineWidth = edge ? 1.15 : .72;
        ctx.globalAlpha = (sheet ? .58 : 1) * (edge ? .74 : 5.3 / threads);
        ctx.beginPath();
        for (let k = 0; k <= count * 4; k += 4) {
          ctx.lineTo(columns[k], columns[k+1] + f * columns[k+2] + (1 - f*f) * columns[k+3]);
        }
        ctx.stroke();
      }
    }
    ctx.fillStyle = ink;
    for (let n = 1; n <= 49; n++) {
      const x = ((n * .618 + t * .017) % 1) * width;
      const y = (.5 + .37 * sin(n * 51.3 + .33*t)) * height;
      ctx.globalAlpha = .38 + .29 * sin(n * 81 + t);
      ctx.beginPath();
      ctx.arc(x, y, n % 6 === 0 ? 1.45 : .78, 0, 2 * PI);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  function resize(rect) {
    if (!home || !ctx) return;
    const w = Math.round(rect?.width || canvas.clientWidth);
    const h = Math.round(rect?.height || canvas.clientHeight);
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, tier === 2 ? 1.75 : 1.15, 960 / w);
    if (width === w && height === h && canvas.width === Math.round(w*dpr)) return;
    width = w; height = h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ink = ctx.createLinearGradient(0, 0, w, 0);
    ["#1478fd","#40edff","#6b98ff","#9d62ff","#fa65be","#ff976e","#ffda9d"]
      .forEach((color, i) => ink.addColorStop(i / 6, color));
    paint();
  }
  function active() {
    return ctx && tier > 0 && !reduced.matches && !moving && home && scroll < height &&
      !player && !overlay && !document.hidden;
  }
  function sync() {
    if (!active()) {
      if (raf) cancelAnimationFrame(raf);
      raf = last = 0;
    } else if (!raf) raf = requestAnimationFrame(frame);
  }
  function frame(now) {
    raf = 0;
    if (!active()) return;
    const dt = now - last;
    const interval = tier === 2 ? (playing ? 15 : 31) : 48;
    if (last && dt < interval) return sync();
    if (last) {
      phase += Math.min(dt, 70) * (playing ? .00124 : .00055);
      samples.push(dt);
      if (samples.length > 90) samples.shift();
      if (dt > interval + 24) jank++;
      slow = dt > interval + 24 ? slow + 1 : Math.max(0, slow - 1);
      if (slow >= 8 && mode === "auto") {
        autoTier = Math.max(0, tier - 1);
        setGraphicsMode("auto");
        return;
      }
    }
    last = now;
    paint();
    sync();
  }
  function motion() {
    if (!moving) {
      moving = true;
      document.body.classList.add("is-moving");
      sync();
    }
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      moving = false;
      document.body.classList.remove("is-moving");
      for (const fn of pending) fn();
      pending.clear();
      sync();
    }, 170);
  }
  function setGraphicsMode(value, eco) {
    mode = eco ? "eco" : value;
    const next = ({eco:0, lite:1, max:2})[mode] ?? autoTier;
    if (next === tier) return;
    tier = next;
    slow = 0; samples = [];
    document.body.classList.toggle("eco-mode", tier === 0);
    document.body.classList.toggle("lite-mode", tier === 1);
    if (width || !window.ResizeObserver) resize();
    document.body.classList.toggle("lenses-ready", tier === 2);
    sync();
  }
  window.LiquidOptics = {
    setGraphicsMode,
    setScroll(y) { scroll = y; sync(); },
    setHomeVisible(v) { home = v; if (v && canvas.clientWidth !== width) resize(); sync(); },
    setPlayerOpen(v) { player = v; sync(); },
    setOverlayOpen(v) { overlay = v; sync(); },
    setPlaying(v) { playing = v; sync(); },
    setAccentRgb(rgb) { root.setProperty("--aura", rgb.join(",")); },
    whenStill(fn) { if (moving) pending.add(fn); else fn(); },
    setOpticalParams(edge, blur, dark) {
      for (const [name,strength] of lenses) {
        document.getElementById("depth-"+name).setAttribute("scale", String(edge * strength));
      }
      root.setProperty("--g-blur", blur + "px");
      root.setProperty("--g-dark-mid", dark / 165);
      root.setProperty("--g-dark-top", dark / 360);
      root.setProperty("--g-dark-bot", dark / 230);
      root.setProperty("--bend", .02 + .13 * sin(PI * edge / 160));
      root.setProperty("--skew", (edge * .24) + "deg");
    },
    getPerfStats() {
      const avg = samples.reduce((a,b) => a+b, 0) / (samples.length || 1);
      const p95 = [...samples].sort((a,b) => a-b)[Math.floor(samples.length * .95)] || 0;
      return { mode, activeTier:tier, renderer:"Canvas2D", vibeRes:canvas.width+"×"+canvas.height,
        fps:avg ? Math.round(1000/avg) : 0, avgMs:+avg.toFixed(1), p95Ms:+p95.toFixed(1), jankCount:jank };
    }
  };
  document.addEventListener("scroll", motion, {capture:true, passive:true});
  document.addEventListener("touchmove", e => {
    if (!document.getElementById("player-sheet").classList.contains("fx-active")) motion();
  }, {capture:true, passive:true});
  document.addEventListener("visibilitychange", sync);
  reduced.addEventListener?.("change", sync);
  if (window.ResizeObserver) new ResizeObserver(([entry]) => { if (entry.contentRect.width) resize(entry.contentRect); sync(); }).observe(canvas);
  else window.addEventListener("resize", resize);
  setGraphicsMode("auto");
})();
