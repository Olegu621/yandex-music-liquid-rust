/* =========================================================================
   Яндекс Музыка · Rust Native Client (by Olegu621 · github.com/Olegu621)
   ========================================================================= */
(function () {
  "use strict";

  const isAndroidNative = () => typeof window.AndroidBridge !== "undefined";

  const PLAY_SVG = '<path d="M7 4.5v15l13-7.5z"/>';
  const PAUSE_SVG = '<rect x="6" y="4" width="4.4" height="16" rx="1.4"/><rect x="13.6" y="4" width="4.4" height="16" rx="1.4"/>';
  const HEART_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
  const DL_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

  const EQ_PRESETS = {
    flat: [0, 0, 0, 0, 0],
    bass: [8, 5, 0, 2, 3],
    vocal: [-2, 1, 6, 4, 1],
    electronic: [6, 3, -1, 4, 7],
    club: [5, 4, 2, 3, 5],
  };

  const SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0];

  const state = {
    tab: "home",
    account: { authenticated: false },
    settings: { glassEdge: 39, glassBlur: 1.0, glassDark: 30 },
    likedIds: new Set(),
    offlineTracks: [],
    searchHistory: [],
    home: { chartTracks: [], newReleases: [], personalPlaylists: [], vibeTracks: [], vibeSessionId: null, vibeBatchId: null },
    collection: { likedTracks: [], playlists: [], offlineTracks: [] },
    search: { query: "", filter: "all", results: null },
    detail: { open: false, tracks: [] },
    // Playback
    queue: [],
    queueIndex: -1,
    sourceTitle: "Моя волна",
    currentTrack: null,
    isPlaying: false,
    isVibeMode: false,
    vibeSessionId: null,
    vibeBatchId: null,
    positionMs: 0,
    durationMs: 0,
    shuffle: false,
    repeat: "off",
    speedIdx: 1,
    seeking: false,
    autoLikedTrackId: null,
    sleepTimerId: null,
    sleepMinutes: 0,
    // Player submode: "art" | "lyrics" | "queue"
    playerView: "art",
    lyrics: { synced: false, lines: [], source: "" },
    activeLyricIdx: -1,
    activeDownloads: new Map(),
  };

  const $ = (id) => document.getElementById(id);
  const webAudio = $("web-audio");

  // =========================================================================
  // Helpers
  // =========================================================================
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const text = await res.text();
    try { return { ok: res.ok, status: res.status, data: JSON.parse(text) }; }
    catch { return { ok: res.ok, status: res.status, data: text }; }
  }

  function coverUrl(uri, size = "400x400") {
    if (!uri) {
      return "data:image/svg+xml," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#233a54"/><path fill="#b8d9f8" d="M63 32v34.5c-2.2-1.3-4.8-2-7.6-2-7.9 0-14.4 6-14.4 13.5S47.5 91.5 55.4 91.5s14.3-6 14.3-13.5V46.2L83 42.6V29l-20 3z"/></svg>'
      );
    }
    const clean = uri.replace(/^https?:\/\//, "");
    return `/cover/${size}/${clean}`;
  }

  function artistNames(track) {
    if (!track || !track.artists || !track.artists.length) return "Неизвестный исполнитель";
    return track.artists.map((a) => a.name).join(", ");
  }

  function fmtTime(ms) {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  }

  function esc(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
  }

  // =========================================================================
  // Dynamic Cover Palette & Locked-in Optical Liquid Glass Calibration
  // =========================================================================
  function applyPalette(pal) {
    if (!pal || !pal.rgbPrimary) return;
    const [r, g, b] = pal.rgbPrimary;
    const [r2, g2, b2] = pal.rgbSecondary || [56, 130, 246];
    document.documentElement.style.setProperty("--accent", pal.primary);
    document.documentElement.style.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);
    document.documentElement.style.setProperty("--accent-2-rgb", `${r2}, ${g2}, ${b2}`);
    window.LiquidOptics?.setAccentRgb(pal.rgbPrimary);
  }

  async function updateCoverPalette(coverUri) {
    if (!coverUri) return;
    const res = await api(`/api/palette?cover=${encodeURIComponent(coverUri)}`);
    if (res.ok && res.data?.primary) applyPalette(res.data);
  }

  function applySettingsToUI() {
    const s = state.settings;
    const edge = s.glassEdge ?? 39;
    const blur = s.glassBlur ?? 1.0;
    const dark = s.glassDark ?? 30;
    const scale = s.uiScale ?? 1.0;

    window.LiquidOptics?.setOpticalParams(edge, blur, dark);
    document.documentElement.style.setProperty("--ui-scale", String(scale));
    document.body.classList.remove("font-rounded", "font-mono");
    if (s.fontFamily === "rounded") document.body.classList.add("font-rounded");
    if (s.fontFamily === "mono") document.body.classList.add("font-mono");

    $("opt-auto-quality").checked = s.autoBestQuality !== false;
    $("opt-auto-liker").checked = !!s.autoLikerEnabled;
    $("opt-glass-edge").value = edge;
    $("val-edge").textContent = String(edge);
    $("opt-glass-blur").value = blur;
    $("val-blur").textContent = `${Number(blur).toFixed(1)}px`;
    $("opt-glass-dark").value = dark;
    $("val-dark").textContent = `${dark}%`;
    $("opt-ui-scale").value = Math.round(scale * 100);
    $("val-scale").textContent = `${Math.round(scale * 100)}%`;

    document.querySelectorAll("#opt-quality-pills .chip").forEach((b) => {
      b.classList.toggle("on", b.dataset.quality === (s.quality || "lossless"));
    });
    document.querySelectorAll("#opt-font-chips .chip").forEach((b) => {
      b.classList.toggle("on", b.dataset.font === (s.fontFamily || "system"));
    });
    document.querySelectorAll("#opt-eq-presets .chip").forEach((b) => {
      b.classList.toggle("on", b.dataset.eq === (s.eqPreset || "flat"));
    });
    document.querySelectorAll("#vibe-mood-group .chip").forEach((b) => {
      b.classList.toggle("on", b.dataset.mood === (s.vibeMood || "all"));
    });
    document.querySelectorAll("#vibe-div-group .chip").forEach((b) => {
      b.classList.toggle("on", b.dataset.div === (s.vibeDiversity || "default"));
    });

    const bands = s.eqBands || [0, 0, 0, 0, 0];
    document.querySelectorAll(".eq-range").forEach((inp) => {
      inp.value = bands[Number(inp.dataset.band)] ?? 0;
    });
    if (isAndroidNative() && window.AndroidBridge.setEqualizerBands) {
      window.AndroidBridge.setEqualizerBands(JSON.stringify(bands));
    }
  }

  async function saveSettings(patch) {
    state.settings = { ...state.settings, ...patch };
    applySettingsToUI();
    await api("/api/settings", { method: "PUT", body: JSON.stringify(state.settings) });
  }

  // =========================================================================
  // Audio Engine (Native Android AudioPlaybackService OR HTML5 Audio fallback)
  // =========================================================================
  async function copyTextSafe(text) {
    if (!text) return false;
    if (isAndroidNative() && window.AndroidBridge.copyToClipboard) {
      try {
        window.AndroidBridge.copyToClipboard(String(text));
        return true;
      } catch {}
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(String(text));
        return true;
      } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = String(text);
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function openExternalSafe(url) {
    if (!url || !url.startsWith("https://")) return;
    if (isAndroidNative() && window.AndroidBridge.openExternalUrl) {
      window.AndroidBridge.openExternalUrl(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  async function playQueue(tracks, index = 0, options = {}) {
    if (!tracks || !tracks.length) return;
    state.queue = tracks.slice();
    state.queueIndex = Math.max(0, Math.min(index, tracks.length - 1));
    state.isVibeMode = !!options.vibe;
    state.sourceTitle = options.source || (options.vibe ? "Моя волна" : "Очередь");
    if (options.sessionId !== undefined) state.vibeSessionId = options.sessionId;
    if (options.batchId !== undefined) state.vibeBatchId = options.batchId;
    await playCurrentIndex();
  }

  async function playCurrentIndex() {
    const track = state.queue[state.queueIndex];
    if (!track) return;
    state.currentTrack = track;
    state.positionMs = 0;
    state.durationMs = track.durationMs || 0;
    state.autoLikedTrackId = null;
    state.activeLyricIdx = -1;

    renderPlayerUI();
    renderQueue();
    highlightPlayingRows();
    updateNextVibeArtists();
    updateCoverPalette(track.coverUri);
    loadLyricsForTrack(track);

    $("fp-codec-lbl").textContent = "ЗАГРУЗКА…";
    const metaRes = await api(`/api/stream-meta/${encodeURIComponent(track.id)}`);
    if (!metaRes.ok || !metaRes.data?.streamUrl) {
      showToast("Не удалось загрузить трек");
      $("fp-codec-lbl").textContent = "";
      return;
    }

    const meta = metaRes.data;
    $("fp-codec-lbl").textContent = meta.offline
      ? `OFFLINE · ${meta.codec.toUpperCase()}`
      : meta.isPreview
        ? "PREVIEW 30s"
        : `${meta.codec.toUpperCase()} · ${meta.bitrateKbps}k`;

    const fullStreamUrl = `${window.location.origin}${meta.streamUrl}`;
    const fullCoverUrl = `${window.location.origin}${coverUrl(track.coverUri, "600x600")}`;

    if (isAndroidNative()) {
      window.AndroidBridge.playTrack(
        fullStreamUrl,
        track.title || "Трек",
        artistNames(track),
        fullCoverUrl,
        Number(track.durationMs || 0)
      );
      if (window.AndroidBridge.setPlaybackSpeed) {
        window.AndroidBridge.setPlaybackSpeed(SPEEDS[state.speedIdx]);
      }
      state.isPlaying = true;
      updatePlayButtons();
    } else {
      webAudio.src = fullStreamUrl;
      webAudio.playbackRate = SPEEDS[state.speedIdx];
      webAudio.play().then(() => {
        state.isPlaying = true;
        updatePlayButtons();
      }).catch(() => {
        showToast("Нажмите Play для запуска звука");
      });
    }

    if (state.isVibeMode) {
      api("/api/vibe/feedback", {
        method: "POST",
        body: JSON.stringify({
          sessionId: state.vibeSessionId,
          batchId: state.vibeBatchId,
          feedbackType: "trackStarted",
          trackId: track.id,
        }),
      });
      if (state.queueIndex >= state.queue.length - 2) refillVibeQueue();
    }
  }

  async function refillVibeQueue() {
    const recentIds = state.queue
      .slice(Math.max(0, state.queueIndex - 5), state.queueIndex + 1)
      .map((t) => t.id)
      .filter(Boolean)
      .join(",");
    const qs = new URLSearchParams();
    if (recentIds) qs.set("last", recentIds);
    if (state.vibeSessionId) qs.set("sessionId", state.vibeSessionId);
    const res = await api(`/api/vibe?${qs.toString()}`);
    if (res.ok && res.data?.tracks?.length) {
      state.vibeSessionId = res.data.sessionId || state.vibeSessionId;
      state.vibeBatchId = res.data.batchId || state.vibeBatchId;
      const seen = new Set(state.queue.map((t) => t.id));
      const fresh = res.data.tracks.filter((t) => !seen.has(t.id));
      state.queue.push(...fresh);
      renderQueue();
      updateNextVibeArtists();
    }
  }

  function updateNextVibeArtists() {
    const pool = state.isVibeMode && state.queue.length
      ? state.queue.slice(state.queueIndex + 1, state.queueIndex + 8)
      : (state.home.vibeTracks || state.home.chartTracks || []);
    const names = [];
    for (const tr of pool) {
      const n = tr?.artists?.[0]?.name;
      if (n && !names.includes(n)) names.push(n);
      if (names.length >= 3) break;
    }
    $("vibe-next-artists").textContent = names.length ? names.join(", ") : "Персональные рекомендации";
  }

  function togglePlayPause() {
    if (!state.currentTrack) {
      startMyVibe();
      return;
    }
    if (isAndroidNative()) {
      window.AndroidBridge.togglePlayPause();
    } else {
      if (webAudio.paused) webAudio.play().catch(() => {});
      else webAudio.pause();
    }
  }

  function seekToMs(ms) {
    state.positionMs = Math.max(0, Math.min(ms, state.durationMs || ms));
    if (isAndroidNative()) {
      window.AndroidBridge.seekTo(Math.floor(state.positionMs));
    } else if (!isNaN(webAudio.duration)) {
      webAudio.currentTime = state.positionMs / 1000;
    }
    updateTimeUI();
  }

  function nextTrack(autoEnded = false) {
    if (!state.queue.length) return;
    if (autoEnded && state.repeat === "one") {
      seekToMs(0);
      if (!isAndroidNative()) webAudio.play().catch(() => {});
      else window.AndroidBridge.togglePlayPause();
      return;
    }
    if (state.isVibeMode && state.currentTrack) {
      api("/api/vibe/feedback", {
        method: "POST",
        body: JSON.stringify({
          sessionId: state.vibeSessionId,
          batchId: state.vibeBatchId,
          feedbackType: autoEnded ? "trackFinished" : "skip",
          trackId: state.currentTrack.id,
          playedSeconds: state.positionMs / 1000,
        }),
      });
    }
    if (state.shuffle && state.queue.length > 1) {
      let n = state.queueIndex;
      while (n === state.queueIndex) n = Math.floor(Math.random() * state.queue.length);
      state.queueIndex = n;
      playCurrentIndex();
      return;
    }
    if (state.queueIndex + 1 < state.queue.length) {
      state.queueIndex++;
      playCurrentIndex();
    } else if (state.repeat === "all") {
      state.queueIndex = 0;
      playCurrentIndex();
    } else {
      state.isPlaying = false;
      updatePlayButtons();
    }
  }

  function prevTrack() {
    if (state.positionMs > 4000) { seekToMs(0); return; }
    if (state.queueIndex > 0) { state.queueIndex--; playCurrentIndex(); }
    else seekToMs(0);
  }

  async function startMyVibe() {
    const mood = state.settings.vibeMood || "all";
    const div = state.settings.vibeDiversity || "default";
    const res = await api(`/api/vibe?mood=${encodeURIComponent(mood)}&diversity=${encodeURIComponent(div)}`);
    if (res.ok && res.data?.promoBan) {
      showToast("Моя волна ограничена для аккаунта — слушайте из поиска или коллекции");
      return;
    }
    if (res.ok && res.data?.tracks?.length) {
      playQueue(res.data.tracks, 0, {
        vibe: true,
        source: "Моя волна",
        sessionId: res.data.sessionId || null,
        batchId: res.data.batchId || null,
      });
    } else if (state.home.chartTracks.length) {
      playQueue(state.home.chartTracks, 0, { vibe: true, source: "Моя волна" });
    }
  }

  webAudio.addEventListener("play", () => { state.isPlaying = true; updatePlayButtons(); });
  webAudio.addEventListener("pause", () => { state.isPlaying = false; updatePlayButtons(); });
  webAudio.addEventListener("ended", () => nextTrack(true));
  webAudio.addEventListener("timeupdate", () => {
    if (isAndroidNative()) return;
    state.positionMs = webAudio.currentTime * 1000;
    if (!isNaN(webAudio.duration) && webAudio.duration > 0) state.durationMs = webAudio.duration * 1000;
    onPlaybackTick();
  });

  // Android Native Callbacks
  window.__onNativeAudioState = function (playing, posMs, durMs) {
    state.isPlaying = !!playing;
    state.positionMs = Number(posMs || 0);
    if (durMs > 0) state.durationMs = Number(durMs);
    updatePlayButtons();
    onPlaybackTick();
  };
  window.__onNativeAction = function (action) {
    if (action === "next") nextTrack(false);
    else if (action === "ended") nextTrack(true);
    else if (action === "prev") prevTrack();
  };
  window.__onOAuthComplete = async function (token) {
    if (!token) return;
    showToast("Вход в Яндекс ID…");
    const res = await api("/api/auth/token", { method: "POST", body: JSON.stringify({ token }) });
    if (res.ok && res.data?.ok) {
      showToast("Вы вошли в Яндекс Музыку");
      await bootstrap();
      if (state.tab === "collection") await loadCollection();
    } else {
      showToast(res.data?.error || "Ошибка авторизации");
    }
  };
  window.__openDeviceAuth = function () {
    openDeviceAuthModal();
  };
  window.__onInsets = function (topPx, bottomPx) {
    document.documentElement.style.setProperty("--safe-top", `${topPx}px`);
    document.documentElement.style.setProperty("--safe-bottom", `${bottomPx}px`);
  };
  window.__onBackPressed = function () {
    if (!$("device-auth-modal").classList.contains("hidden")) { closeDeviceAuthModal(); return true; }
    if (!$("token-modal").classList.contains("hidden")) { $("token-modal").classList.add("hidden"); return true; }
    if ($("tune-sheet").classList.contains("open")) { $("tune-sheet").classList.remove("open"); return true; }
    if ($("player-menu-sheet").classList.contains("open")) { $("player-menu-sheet").classList.remove("open"); return true; }
    if (!$("settings-sheet").classList.contains("hidden")) { $("settings-sheet").classList.add("hidden"); return true; }
    if ($("player-sheet").classList.contains("open")) { setPlayerOpen(false); return true; }
    if (state.detail.open) { closeDetail(); return true; }
    if (state.tab !== "home") { switchTab("home"); return true; }
    return false;
  };

  function setPlayerOpen(open) {
    $("player-sheet").classList.toggle("open", open);
    window.LiquidOptics?.setPlayerOpen(open);
  }

  function onPlaybackTick() {
    updateTimeUI();
    syncLyricsHighlight();
    if (
      state.settings.autoLikerEnabled &&
      state.currentTrack &&
      state.durationMs > 15000 &&
      state.positionMs / state.durationMs > 0.75 &&
      state.autoLikedTrackId !== state.currentTrack.id &&
      !state.likedIds.has(state.currentTrack.id)
    ) {
      state.autoLikedTrackId = state.currentTrack.id;
      toggleLike(state.currentTrack.id, true);
    }
  }

  function updatePlayButtons() {
    const svg = state.isPlaying ? PAUSE_SVG : PLAY_SVG;
    $("mini-play-svg").innerHTML = svg;
    $("main-play-svg").innerHTML = svg;
    $("vibe-play-icon").innerHTML = state.isPlaying && state.isVibeMode ? PAUSE_SVG : PLAY_SVG;
    $("fp-cover-box").classList.toggle("paused", !state.isPlaying);
    $("fp-squircle").classList.toggle("paused", !state.isPlaying);
    $("fp-play-wrap").classList.toggle("paused", !state.isPlaying);
    window.LiquidOptics?.setPlaying(state.isPlaying);
  }

  function updateTimeUI() {
    const pct = state.durationMs > 0 ? Math.max(0, Math.min(1, state.positionMs / state.durationMs)) : 0;
    $("mini-progress-fill").style.width = `${(pct * 100).toFixed(2)}%`;
    if (!state.seeking) {
      $("m3-played").style.width = `${(pct * 100).toFixed(2)}%`;
    }
    $("time-current").textContent = fmtTime(state.positionMs);
    $("time-total").textContent = fmtTime(state.durationMs);
  }

  function renderPlayerUI() {
    const tr = state.currentTrack;
    if (!tr) return;
    $("mini-player").classList.remove("hidden");
    $("mini-title").textContent = tr.title;
    $("mini-artist").textContent = artistNames(tr);
    $("fp-cover-img").src = coverUrl(tr.coverUri, "600x600");
    $("fp-title").textContent = tr.title;
    $("fp-artist").textContent = artistNames(tr);
    $("fp-source-title").textContent = state.sourceTitle || "Моя волна";
    $("fp-source-sub").textContent = `Трек ${state.queueIndex + 1} из ${Math.max(1, state.queue.length)}`;
    $("pmenu-title").textContent = tr.title;

    const liked = state.likedIds.has(tr.id);
    $("btn-mini-like").classList.toggle("liked", liked);
    $("btn-fp-like").classList.toggle("liked", liked);
    updateTimeUI();
    updatePlayButtons();
  }

  // =========================================================================
  // Synced Lyrics
  // =========================================================================
  async function loadLyricsForTrack(track) {
    const box = $("lyrics-scroll");
    box.innerHTML = '<div class="empty-msg">Поиск текста…</div>';
    $("lyrics-source-lbl").textContent = "Текст песни";
    const qs = new URLSearchParams({
      trackId: track.id,
      title: track.title || "",
      artist: track.artists?.[0]?.name || "",
      duration: String(track.durationMs || 0),
    });
    const res = await api(`/api/lyrics?${qs.toString()}`);
    if (!res.ok || !res.data || (!res.data.lines?.length && !res.data.plain)) {
      state.lyrics = { synced: false, lines: [], source: "" };
      box.innerHTML = '<div class="empty-msg">Текст для этого трека не найден</div>';
      return;
    }
    state.lyrics = res.data;
    $("lyrics-source-lbl").textContent = res.data.source || "Текст песни";
    const lines = res.data.lines?.length
      ? res.data.lines
      : (res.data.plain || "").split("\n").map((t, i) => ({ timeMs: i * 3000, text: t }));
    state.lyrics.lines = lines;
    box.innerHTML = lines
      .map((l, i) => `<div class="lyric-line" data-lidx="${i}" data-ms="${l.timeMs}">${esc(l.text || "♪")}</div>`)
      .join("");
    box.querySelectorAll(".lyric-line").forEach((el) => {
      el.addEventListener("click", () => { if (state.lyrics.synced) seekToMs(Number(el.dataset.ms || 0)); });
    });
  }

  function syncLyricsHighlight() {
    if (!state.lyrics.synced || !state.lyrics.lines.length) return;
    const ms = state.positionMs + 200;
    let idx = -1;
    for (let i = 0; i < state.lyrics.lines.length; i++) {
      if (state.lyrics.lines[i].timeMs <= ms) idx = i;
      else break;
    }
    if (idx === state.activeLyricIdx) return;
    state.activeLyricIdx = idx;
    const nodes = $("lyrics-scroll").querySelectorAll(".lyric-line");
    nodes.forEach((n, i) => {
      n.classList.toggle("active", i === idx);
      n.classList.toggle("past", i < idx);
    });
    if (idx >= 0 && nodes[idx] && state.playerView === "lyrics") {
      nodes[idx].scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  function setPlayerView(mode) {
    state.playerView = state.playerView === mode ? "art" : mode;
    $("fp-art-view").classList.toggle("hidden", state.playerView !== "art");
    $("fp-lyrics-view").classList.toggle("hidden", state.playerView !== "lyrics");
    $("fp-queue-view").classList.toggle("hidden", state.playerView !== "queue");
    $("btn-fp-lyrics").classList.toggle("active", state.playerView === "lyrics");
    $("btn-fp-queue").classList.toggle("active", state.playerView === "queue");
  }

  // =========================================================================
  // Likes & Offline Downloads
  // =========================================================================
  async function toggleLike(trackId, forceLike = null) {
    if (!trackId) return;
    const want = forceLike !== null ? forceLike : !state.likedIds.has(trackId);
    if (want) state.likedIds.add(trackId);
    else state.likedIds.delete(trackId);

    if (state.currentTrack?.id === trackId) renderPlayerUI();
    document.querySelectorAll(`.row-like-btn[data-tid="${CSS.escape(trackId)}"]`).forEach((b) => b.classList.toggle("liked", want));

    const res = await api(`/api/likes/${encodeURIComponent(trackId)}`, { method: want ? "POST" : "DELETE" });
    if (!res.ok) showToast("Войдите в Яндекс ID для сохранения лайков");
    else if (forceLike === null) showToast(want ? "Добавлено в «Мне нравится»" : "Удалено из «Мне нравится»");
  }

  async function downloadTrack(track) {
    if (!track) return;
    showToast(`Скачивание: ${track.title}`);
    await api("/api/downloads/track", { method: "POST", body: JSON.stringify({ track }) });
  }

  async function downloadBatch(tracks) {
    if (!tracks || !tracks.length) return;
    showToast(`В очереди загрузки: ${tracks.length}`);
    await api("/api/downloads/batch", { method: "POST", body: JSON.stringify({ tracks: tracks.slice(0, 50) }) });
  }

  // =========================================================================
  // Rendering Lists & Cards
  // =========================================================================
  function renderTrackRows(container, tracks, { showRank = false, source = "Чарт", allowDeleteOffline = false } = {}) {
    if (!tracks || !tracks.length) {
      container.innerHTML = '<div class="empty-msg">Здесь пока пусто</div>';
      return;
    }
    container.innerHTML = tracks.map((t, idx) => {
      const playing = state.currentTrack && state.currentTrack.id === t.id;
      const liked = state.likedIds.has(t.id) || t.liked;
      return `
        <div class="track-row ${playing ? "playing" : ""}" data-idx="${idx}" data-tid="${esc(t.id)}">
          ${showRank ? `<span class="track-rank">${t.chartPosition || idx + 1}</span>` : ""}
          <div class="track-thumb-wrap">
            <img class="track-thumb" loading="lazy" src="${coverUrl(t.coverUri, "100x100")}" alt="" />
            ${playing ? '<div class="eq-bars"><i></i><i></i><i></i></div>' : ""}
          </div>
          <div class="track-info">
            <div class="track-title-line">
              <span class="track-name">${esc(t.title)}</span>
              ${t.explicit ? '<span class="explicit-tag">E</span>' : ""}
              ${t.offline ? '<span class="offline-dot"></span>' : ""}
            </div>
            <div class="track-artist">${esc(artistNames(t))}</div>
          </div>
          <div class="track-actions">
            <button class="row-icon-btn row-like-btn ${liked ? "liked" : ""}" data-tid="${esc(t.id)}" aria-label="Нравится">${HEART_SVG}</button>
            ${
              allowDeleteOffline
                ? `<button class="row-icon-btn row-del-btn" data-tid="${esc(t.id)}" aria-label="Удалить">✕</button>`
                : `<button class="row-icon-btn row-dl-btn" data-idx="${idx}" aria-label="Скачать">${DL_SVG}</button>`
            }
          </div>
        </div>`;
    }).join("");

    container.querySelectorAll(".track-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".row-icon-btn")) return;
        playQueue(tracks, Number(row.dataset.idx), { source });
      });
    });
    container.querySelectorAll(".row-like-btn").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); toggleLike(b.dataset.tid); });
    });
    container.querySelectorAll(".row-dl-btn").forEach((b) => {
      b.addEventListener("click", (e) => { e.stopPropagation(); downloadTrack(tracks[Number(b.dataset.idx)]); });
    });
    container.querySelectorAll(".row-del-btn").forEach((b) => {
      b.addEventListener("click", async (e) => {
        e.stopPropagation();
        await api(`/api/downloads/${encodeURIComponent(b.dataset.tid)}`, { method: "DELETE" });
        showToast("Удалено из скачанного");
        loadCollection();
      });
    });
  }

  function highlightPlayingRows() {
    document.querySelectorAll(".track-row").forEach((row) => {
      const isCur = state.currentTrack && row.dataset.tid === state.currentTrack.id;
      row.classList.toggle("playing", !!isCur);
      const wrap = row.querySelector(".track-thumb-wrap");
      if (!wrap) return;
      const eq = wrap.querySelector(".eq-bars");
      if (isCur && !eq) wrap.insertAdjacentHTML("beforeend", '<div class="eq-bars"><i></i><i></i><i></i></div>');
      else if (!isCur && eq) eq.remove();
    });
  }

  function renderAlbumCards(container, items, isPlaylist = false) {
    if (!items || !items.length) {
      container.innerHTML = '<div class="empty-msg">Пусто</div>';
      return;
    }
    container.innerHTML = items.map((item, idx) => `
      <div class="lg album-card" data-idx="${idx}">
        <div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div>
        <div class="lg-body album-card-body">
          <img class="album-cover" loading="lazy" src="${coverUrl(item.coverUri, "400x400")}" alt="" />
          <div class="album-title">${esc(item.title)}</div>
          <div class="album-sub">${
            isPlaylist
              ? `${item.trackCount || 0} треков`
              : esc((item.artists || []).map((a) => a.name).join(", ") || item.year || "")
          }</div>
        </div>
      </div>`).join("");

    container.querySelectorAll(".album-card").forEach((card) => {
      card.addEventListener("click", () => {
        const item = items[Number(card.dataset.idx)];
        if (isPlaylist) openPlaylistDetail(item.uid, item.kind);
        else openAlbumDetail(item.id);
      });
    });
  }

  function renderQueue() {
    $("queue-count-lbl").textContent = String(state.queue.length);
    renderTrackRows($("queue-list"), state.queue, { source: state.sourceTitle });
  }

  // =========================================================================
  // Detail Pages
  // =========================================================================
  function openDetailShell(title) {
    state.detail.open = true;
    $("detail-nav-title").textContent = title;
    $("detail-content").innerHTML = '<div class="empty-msg">Загрузка…</div>';
    $("detail-overlay").classList.remove("hidden");
  }
  function closeDetail() {
    state.detail.open = false;
    $("detail-overlay").classList.add("hidden");
  }

  async function openAlbumDetail(albumId) {
    openDetailShell("Альбом");
    const res = await api(`/api/album/${encodeURIComponent(albumId)}`);
    if (!res.ok || !res.data?.album) { $("detail-content").innerHTML = '<div class="empty-msg">Ошибка загрузки</div>'; return; }
    const { album, tracks } = res.data;
    state.detail.tracks = tracks || [];
    $("detail-nav-title").textContent = album.title;
    $("detail-content").innerHTML = `
      <div class="detail-hero">
        <img src="${coverUrl(album.coverUri, "600x600")}" alt="" />
        <h2>${esc(album.title)}</h2>
        <p>${esc((album.artists || []).map((a) => a.name).join(", "))}${album.year ? " · " + album.year : ""}</p>
        <div class="btn-row" style="width:100%;max-width:300px">
          <button id="d-play" class="ym-btn-primary">Слушать</button>
          <button id="d-shuffle" class="ym-btn-ghost">Перемешать</button>
        </div>
      </div>
      <div class="lg" style="border-radius:22px"><div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div><div id="d-tracks" class="lg-body track-list"></div></div>`;
    renderTrackRows($("d-tracks"), tracks || [], { showRank: true, source: album.title });
    $("d-play").onclick = () => playQueue(tracks || [], 0, { source: album.title });
    $("d-shuffle").onclick = () => {
      state.shuffle = true;
      $("btn-shuffle").classList.add("active");
      playQueue(tracks || [], Math.floor(Math.random() * (tracks || []).length), { source: album.title });
    };
  }

  async function openArtistDetail(artistId) {
    openDetailShell("Исполнитель");
    const res = await api(`/api/artist/${encodeURIComponent(artistId)}`);
    if (!res.ok || !res.data?.artist) { $("detail-content").innerHTML = '<div class="empty-msg">Ошибка загрузки</div>'; return; }
    const { artist, popularTracks, albums } = res.data;
    state.detail.tracks = popularTracks || [];
    $("detail-nav-title").textContent = artist.name;
    $("detail-content").innerHTML = `
      <div class="detail-hero">
        <img class="round" src="${coverUrl(artist.coverUri, "600x600")}" alt="" />
        <h2>${esc(artist.name)}</h2>
        <p>${esc((artist.genres || []).slice(0, 3).join(" · "))}</p>
        <div class="btn-row" style="width:100%;max-width:260px">
          <button id="d-play" class="ym-btn-primary">Слушать</button>
        </div>
      </div>
      <div class="sec-head"><h3>Популярные треки</h3></div>
      <div class="lg" style="border-radius:22px;margin-bottom:18px"><div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div><div id="d-tracks" class="lg-body track-list"></div></div>
      <div class="sec-head"><h3>Альбомы</h3></div>
      <div id="d-albums" class="h-row"></div>`;
    renderTrackRows($("d-tracks"), popularTracks || [], { source: artist.name });
    renderAlbumCards($("d-albums"), albums || []);
    $("d-play").onclick = () => playQueue(popularTracks || [], 0, { source: artist.name });
  }

  async function openPlaylistDetail(uid, kind) {
    openDetailShell("Плейлист");
    const res = await api(`/api/playlist/${encodeURIComponent(uid)}/${encodeURIComponent(kind)}`);
    if (!res.ok || !res.data) { $("detail-content").innerHTML = '<div class="empty-msg">Ошибка загрузки</div>'; return; }
    const pl = res.data;
    state.detail.tracks = pl.tracks || [];
    $("detail-nav-title").textContent = pl.title;
    $("detail-content").innerHTML = `
      <div class="detail-hero">
        <img src="${coverUrl(pl.coverUri, "600x600")}" alt="" />
        <h2>${esc(pl.title)}</h2>
        <p>${esc(pl.description || `${pl.trackCount || (pl.tracks || []).length} треков`)}</p>
        <div class="btn-row" style="width:100%;max-width:300px">
          <button id="d-play" class="ym-btn-primary">Слушать</button>
          <button id="d-dl" class="ym-btn-ghost">Скачать</button>
        </div>
      </div>
      <div class="lg" style="border-radius:22px"><div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div><div id="d-tracks" class="lg-body track-list"></div></div>`;
    renderTrackRows($("d-tracks"), pl.tracks || [], { source: pl.title });
    $("d-play").onclick = () => playQueue(pl.tracks || [], 0, { source: pl.title });
    $("d-dl").onclick = () => downloadBatch(pl.tracks || []);
  }

  // =========================================================================
  // Data Loaders
  // =========================================================================
  async function bootstrap() {
    const res = await api("/api/bootstrap");
    if (res.ok && res.data) {
      state.account = res.data.account || { authenticated: false };
      state.settings = { glassEdge: 39, glassBlur: 1.0, glassDark: 30, ...(res.data.settings || {}) };
      state.likedIds = new Set(res.data.likedIds || []);
      state.offlineTracks = res.data.offlineTracks || [];
      state.searchHistory = res.data.searchHistory || [];
      applySettingsToUI();
      renderAccountUI();
      renderSearchHistory();
    }
    await loadHome();
  }

  function renderAccountUI() {
    const acc = state.account;
    if (acc.authenticated) {
      const letter = (acc.displayName || acc.login || "Я")[0].toUpperCase();
      $("avatar-letter").textContent = letter;
      $("set-avatar").textContent = letter;
      $("set-acc-name").textContent = acc.displayName || acc.login || "Пользователь";
      $("set-acc-sub").textContent = acc.email || `UID ${acc.uid}`;
      $("set-plus-badge").classList.toggle("hidden", !acc.hasPlus);
      $("set-auth-extra").classList.remove("hidden");
      $("col-auth-card").classList.add("hidden");
    } else {
      $("avatar-letter").textContent = "Я";
      $("set-avatar").textContent = "Я";
      $("set-acc-name").textContent = "Гостевой режим";
      $("set-acc-sub").textContent = "Чарты и превью";
      $("set-plus-badge").classList.add("hidden");
      $("set-auth-extra").classList.add("hidden");
      $("col-auth-card").classList.remove("hidden");
    }
  }

  async function loadHome() {
    const res = await api("/api/home");
    if (!res.ok || !res.data) return;
    state.home = res.data;

    $("chart-title").textContent = res.data.chartTitle || "Чарт";
    renderTrackRows($("chart-list"), res.data.chartTracks || [], { showRank: true, source: "Чарт" });
    renderAlbumCards($("releases-row"), res.data.newReleases || []);

    const pPl = res.data.personalPlaylists || [];
    if (pPl.length) {
      $("section-personal").classList.remove("hidden");
      renderAlbumCards($("personal-row"), pPl, true);
    } else {
      $("section-personal").classList.add("hidden");
    }
    updateNextVibeArtists();
  }

  async function loadCollection() {
    const res = await api("/api/collection");
    if (!res.ok || !res.data) return;
    state.collection = res.data;
    renderLikesFiltered();
    renderAlbumCards($("playlists-grid"), res.data.playlists || [], true);

    const off = res.data.offlineTracks || [];
    const totalMb = (off.reduce((a, b) => a + (b.sizeBytes || 0), 0) / (1024 * 1024)).toFixed(1);
    $("offline-meta").textContent = `${off.length} · ${totalMb} МБ`;
    renderTrackRows(
      $("offline-list"),
      off.map((o) => ({ ...o.track, offline: true })),
      { source: "Скачанные", allowDeleteOffline: true }
    );
  }

  function renderLikesFiltered() {
    const all = state.collection.likedTracks || [];
    const q = ($("likes-search-input").value || "").trim().toLowerCase();
    const filtered = q
      ? all.filter((t) => (t.title || "").toLowerCase().includes(q) || artistNames(t).toLowerCase().includes(q))
      : all;
    $("likes-hero-count").textContent = `${all.length} треков`;
    $("btn-dl-likes").classList.toggle("hidden", !all.length);
    renderTrackRows($("likes-list"), filtered, { source: "Мне нравится" });
  }

  function renderSearchHistory() {
    const sec = $("search-history-sec");
    const box = $("search-history-chips");
    if (!state.searchHistory.length) { sec.classList.add("hidden"); return; }
    sec.classList.remove("hidden");
    box.innerHTML = state.searchHistory.map((q) => `<button class="chip" data-hq="${esc(q)}">${esc(q)}</button>`).join("");
    box.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => runSearch(b.dataset.hq)));
  }

  let searchDebounce = null;
  async function runSearch(query) {
    const q = (query || "").trim();
    $("search-input").value = q;
    $("btn-search-clear").classList.toggle("hidden", !q);
    if (!q) {
      $("search-idle").classList.remove("hidden");
      $("search-results-wrap").classList.add("hidden");
      return;
    }
    $("search-idle").classList.add("hidden");
    $("search-results-wrap").classList.remove("hidden");
    $("search-results-body").innerHTML = '<div class="empty-msg">Поиск…</div>';

    const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if (!res.ok || !res.data) { $("search-results-body").innerHTML = '<div class="empty-msg">Ошибка поиска</div>'; return; }
    state.search.query = q;
    state.search.results = res.data;
    renderSearchResults();
  }

  function renderSearchResults() {
    const r = state.search.results;
    const f = state.search.filter;
    const body = $("search-results-body");
    if (!r) return;

    let html = "";
    if ((f === "all" || f === "artists") && r.artists?.length) {
      html += `<div class="sub-sec"><div class="sec-head"><h3>Исполнители</h3></div><div class="h-row" id="sr-artists"></div></div>`;
    }
    if ((f === "all" || f === "tracks") && r.tracks?.length) {
      html += `<div class="sub-sec"><div class="sec-head"><h3>Треки</h3></div><div class="lg" style="border-radius:22px"><div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div><div id="sr-tracks" class="lg-body track-list"></div></div></div>`;
    }
    if ((f === "all" || f === "albums") && r.albums?.length) {
      html += `<div class="sub-sec"><div class="sec-head"><h3>Альбомы</h3></div><div class="album-grid" id="sr-albums"></div></div>`;
    }
    if (!html) html = '<div class="empty-msg">Ничего не найдено</div>';
    body.innerHTML = html;

    const arBox = $("sr-artists");
    if (arBox && r.artists?.length) {
      arBox.innerHTML = r.artists.map((a, i) => `
        <div class="lg artist-card" data-aidx="${i}">
          <div class="lg-lens"></div><div class="lg-tint"></div><div class="lg-caustic"></div>
          <div class="lg-body artist-card-body">
            <img loading="lazy" src="${coverUrl(a.coverUri, "200x200")}" alt="" />
            <div class="album-title">${esc(a.name)}</div>
          </div>
        </div>`).join("");
      arBox.querySelectorAll(".artist-card").forEach((c) => {
        c.addEventListener("click", () => openArtistDetail(r.artists[Number(c.dataset.aidx)].id));
      });
    }
    if ($("sr-tracks")) renderTrackRows($("sr-tracks"), r.tracks || [], { source: `Поиск: ${state.search.query}` });
    if ($("sr-albums")) renderAlbumCards($("sr-albums"), r.albums || []);
  }

  function connectWebSocket() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "download" && msg.payload) handleDownloadEvent(msg.payload);
      } catch {}
    };
    ws.onclose = () => setTimeout(connectWebSocket, 3000);
  }

  function handleDownloadEvent(ev) {
    if (ev.status === "done") {
      state.activeDownloads.delete(ev.trackId);
      showToast(`Скачано: ${ev.title}`);
      if (state.tab === "collection") loadCollection();
    } else if (ev.status === "error") {
      state.activeDownloads.delete(ev.trackId);
      showToast(`Ошибка: ${ev.error || ev.title}`);
    } else {
      state.activeDownloads.set(ev.trackId, ev);
    }
    renderActiveDownloads();
  }

  function renderActiveDownloads() {
    const count = state.activeDownloads.size;
    $("btn-dl-badge").classList.toggle("hidden", count === 0);
    $("dl-badge-num").textContent = String(count);
    const box = $("active-dl-box");
    if (!count) {
      box.innerHTML = '<div style="font-size:0.8rem;color:rgba(255,255,255,0.52)">Нет активных загрузок</div>';
      return;
    }
    box.innerHTML = Array.from(state.activeDownloads.values()).map((d) => `
      <div class="dl-item">
        <div style="display:flex;justify-content:space-between"><span>${esc(d.title)}</span><span>${Math.round((d.progress || 0) * 100)}%</span></div>
        <div class="dl-bar"><i style="width:${Math.round((d.progress || 0) * 100)}%"></i></div>
      </div>`).join("");
  }

  // =========================================================================
  // Navigation & Events
  // =========================================================================
  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll(".dock-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll(".tab-view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
    $("main-scroll").scrollTop = 0;
    window.LiquidOptics?.setScroll(tab === "home" ? 0 : 999);
    if (tab === "collection") loadCollection();
  }

  // =========================================================================
  // OpenStation Device Code OAuth (ya.ru/device) — Serial Polling Flow
  // =========================================================================
  function createDeviceLogin(render) {
    let generation = 0;
    let timer = null;
    let controller = null;

    const stop = () => {
      generation++;
      clearTimeout(timer);
      timer = null;
      if (controller) {
        try { controller.abort(); } catch {}
        controller = null;
      }
    };

    const cancel = () => {
      stop();
      render("idle");
    };

    async function post(action, body) {
      const current = (controller = new AbortController());
      const timeout = setTimeout(() => current.abort(), 20000);
      try {
        const res = await fetch(`/api/auth/device/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: current.signal,
        });
        const text = await res.text();
        let data = {};
        try { data = JSON.parse(text); } catch {}
        if (!res.ok) {
          const err = new Error(data.error || `HTTP ${res.status}`);
          err.status = res.status;
          err.reason = data.reason || "";
          throw err;
        }
        return data;
      } finally {
        clearTimeout(timeout);
        if (current === controller) controller = null;
      }
    }

    async function start() {
      stop();
      const id = generation;
      const active = () => id === generation;
      const finish = (phase, data) => {
        if (active()) {
          stop();
          render(phase, data);
        }
      };

      render("starting");
      try {
        const response = await post("start", {});
        if (!active()) return;
        const code = String(response.user_code || "").trim();
        const device = String(response.device_code || "");
        if (!code || !device) {
          throw new Error(response.error || "Яндекс не прислал код. Повторите попытку.");
        }
        const until = Date.now() + Math.max(1, Number(response.expires_in) || 300) * 1000;
        let interval = Math.max(3, Number(response.interval) || 5) * 1000;
        let failures = 0;
        let verifyUrl = "https://ya.ru/device";
        try {
          const u = new URL(response.verification_url || verifyUrl);
          if (["https://ya.ru", "https://yandex.ru", "https://oauth.yandex.ru", "https://passport.yandex.ru"].includes(u.origin)) {
            verifyUrl = u.href;
          }
        } catch {}

        render("waiting", { code, url: verifyUrl });

        const scheduleNext = () => {
          if (active()) {
            timer = setTimeout(poll, Math.max(0, Math.min(interval, until - Date.now())));
          }
        };

        async function poll() {
          if (!active()) return;
          if (Date.now() >= until) {
            return finish("error", new Error("Срок действия кода истёк. Запросите новый."));
          }
          try {
            const result = await post("poll", { device_code: device });
            if (!active()) return;
            if (result.status === "authorized") return finish("authorized", result);
            if (result.status !== "pending") {
              return finish("error", new Error(result.error || "Яндекс не подтвердил вход."));
            }
            if (result.error === "slow_down") interval = Math.min(20000, interval + 5000);
            if (failures) render("restored");
            failures = 0;
          } catch (error) {
            if (!active()) return;
            if (
              (error.status && error.status < 500 && error.status !== 429) ||
              ++failures > 3
            ) {
              return finish("error", error);
            }
            render("reconnecting");
            if (error.status === 429) interval = Math.min(20000, interval + 5000);
          }
          scheduleNext();
        }

        scheduleNext();
      } catch (error) {
        finish("error", error);
      }
    }

    return { start, cancel };
  }

  let currentDeviceCode = "";
  let currentDeviceUrl = "https://ya.ru/device";

  function formatDeviceCode(raw) {
    const c = String(raw || "").trim();
    return c.length === 8 ? `${c.slice(0, 4)} ${c.slice(4)}` : c;
  }

  const deviceLogin = createDeviceLogin(async (phase, data) => {
    const codeEl = $("device-auth-code");
    const statusEl = $("device-auth-status");
    const actionsEl = $("device-auth-actions");
    const retryBtn = $("btn-device-retry");

    if (phase === "reconnecting" || phase === "restored") {
      statusEl.textContent = phase === "reconnecting"
        ? "Связь прервалась. Пробуем ещё раз…"
        : "Ожидаем подтверждения в Яндексе…";
      return;
    }
    if (phase === "starting") {
      currentDeviceCode = "";
      codeEl.style.display = "none";
      actionsEl.classList.add("hidden");
      retryBtn.classList.add("hidden");
      statusEl.textContent = "Получаем код у Яндекса…";
      return;
    }
    if (phase === "waiting") {
      currentDeviceCode = data.code;
      currentDeviceUrl = data.url || "https://ya.ru/device";
      codeEl.textContent = formatDeviceCode(data.code);
      codeEl.style.display = "block";
      actionsEl.classList.remove("hidden");
      retryBtn.classList.add("hidden");
      statusEl.textContent = "Ожидаем подтверждения в Яндексе…";
      return;
    }
    if (phase === "error") {
      retryBtn.classList.remove("hidden");
      const isNet = data?.reason === "network" || (!data?.reason && (!data?.status || data.status >= 500));
      statusEl.textContent = isNet
        ? "Нет связи с Яндексом. Проверьте подключение к интернету."
        : (data?.message || "Не удалось подтвердить вход.");
      return;
    }
    if (phase === "authorized") {
      statusEl.textContent = "Вход подтверждён!";
      $("device-auth-modal").classList.add("hidden");
      showToast("Вы вошли в Яндекс Музыку");
      await bootstrap();
      if (state.tab === "collection") await loadCollection();
    }
  });

  function openDeviceAuthModal() {
    $("token-modal").classList.add("hidden");
    $("device-auth-modal").classList.remove("hidden");
    deviceLogin.start();
  }

  function closeDeviceAuthModal() {
    deviceLogin.cancel();
    $("device-auth-modal").classList.add("hidden");
  }

  function startOAuthLogin() {
    if (isAndroidNative() && window.AndroidBridge.openOAuthLogin) {
      window.AndroidBridge.openOAuthLogin();
    } else {
      openDeviceAuthModal();
    }
  }

  function bindEvents() {
    $("main-scroll").addEventListener("scroll", () => {
      if (state.tab === "home") window.LiquidOptics?.setScroll($("main-scroll").scrollTop);
    }, { passive: true });

    document.querySelectorAll(".dock-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
    $("btn-top-search").addEventListener("click", () => { switchTab("search"); setTimeout(() => $("search-input").focus(), 100); });
    $("btn-profile").addEventListener("click", () => { renderActiveDownloads(); $("settings-sheet").classList.remove("hidden"); });
    $("btn-dl-badge").addEventListener("click", () => { renderActiveDownloads(); $("settings-sheet").classList.remove("hidden"); });
    $("btn-close-settings").addEventListener("click", () => $("settings-sheet").classList.add("hidden"));

    // Моя волна play + double-tap to like + Настроить sheet
    $("btn-vibe-play").addEventListener("click", () => {
      if (state.isVibeMode && state.currentTrack) togglePlayPause();
      else startMyVibe();
    });
    let lastVibeTap = 0;
    $("vibe-stage").addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      const now = Date.now();
      if (now - lastVibeTap < 320 && state.currentTrack) toggleLike(state.currentTrack.id, true);
      lastVibeTap = now;
    });

    $("btn-open-tune").addEventListener("click", () => $("tune-sheet").classList.add("open"));
    $("btn-close-tune").addEventListener("click", () => $("tune-sheet").classList.remove("open"));
    $("tune-sheet").addEventListener("click", (e) => { if (e.target === $("tune-sheet")) $("tune-sheet").classList.remove("open"); });

    document.querySelectorAll("#vibe-mood-group .chip").forEach((c) => {
      c.addEventListener("click", async () => {
        await saveSettings({ vibeMood: c.dataset.mood });
        startMyVibe();
      });
    });
    document.querySelectorAll("#vibe-div-group .chip").forEach((c) => {
      c.addEventListener("click", async () => {
        await saveSettings({ vibeDiversity: c.dataset.div });
        startMyVibe();
      });
    });

    $("btn-play-chart").addEventListener("click", () => playQueue(state.home.chartTracks, 0, { source: "Чарт" }));

    // Search
    $("search-input").addEventListener("input", (e) => {
      clearTimeout(searchDebounce);
      $("btn-search-clear").classList.toggle("hidden", !e.target.value);
      searchDebounce = setTimeout(() => runSearch(e.target.value), 320);
    });
    $("btn-search-clear").addEventListener("click", () => runSearch(""));
    document.querySelectorAll(".genre-tile").forEach((b) => b.addEventListener("click", () => runSearch(b.dataset.q)));
    document.querySelectorAll("#search-filters .seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll("#search-filters .seg-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        state.search.filter = b.dataset.filter;
        renderSearchResults();
      });
    });

    // Collection
    document.querySelectorAll("#col-tabs .seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll("#col-tabs .seg-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        const col = b.dataset.col;
        $("col-panel-likes").classList.toggle("hidden", col !== "likes");
        $("col-panel-playlists").classList.toggle("hidden", col !== "playlists");
        $("col-panel-offline").classList.toggle("hidden", col !== "offline");
      });
    });
    $("likes-search-input").addEventListener("input", renderLikesFiltered);
    $("btn-play-likes").addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.collection.likedTracks.length) playQueue(state.collection.likedTracks, 0, { source: "Мне нравится" });
    });
    $("btn-dl-likes").addEventListener("click", () => downloadBatch(state.collection.likedTracks));
    $("btn-col-oauth").addEventListener("click", startOAuthLogin);
    $("btn-col-token").addEventListener("click", () => $("token-modal").classList.remove("hidden"));

    // Detail overlay
    $("btn-detail-back").addEventListener("click", closeDetail);
    $("btn-detail-dl").addEventListener("click", () => downloadBatch(state.detail.tracks));

    // Mini Player & Fullscreen Player
    $("mini-tap").addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      setPlayerOpen(true);
    });
    $("btn-player-close").addEventListener("click", () => setPlayerOpen(false));
    $("btn-mini-play").addEventListener("click", togglePlayPause);
    $("btn-play-main").addEventListener("click", togglePlayPause);
    $("btn-next").addEventListener("click", () => nextTrack(false));
    $("btn-prev").addEventListener("click", prevTrack);
    $("btn-mini-like").addEventListener("click", () => state.currentTrack && toggleLike(state.currentTrack.id));
    $("btn-fp-like").addEventListener("click", () => state.currentTrack && toggleLike(state.currentTrack.id));
    $("btn-mini-dl").addEventListener("click", () => state.currentTrack && downloadTrack(state.currentTrack));

    $("btn-shuffle").addEventListener("click", () => {
      state.shuffle = !state.shuffle;
      $("btn-shuffle").classList.toggle("active", state.shuffle);
    });
    $("btn-repeat").addEventListener("click", () => {
      const order = ["off", "all", "one"];
      state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
      $("btn-repeat").classList.toggle("active", state.repeat !== "off");
      showToast(state.repeat === "one" ? "Повтор трека" : state.repeat === "all" ? "Повтор очереди" : "Повтор выключен");
    });

    // Material 3 Vertical-Pill Interactive Touch/Mouse Scrubber
    const scrub = $("m3-scrubber");
    const updateScrubPos = (clientX, commit) => {
      const rect = scrub.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      $("m3-played").style.width = `${(pct * 100).toFixed(2)}%`;
      const targetMs = pct * (state.durationMs || 0);
      $("time-current").textContent = fmtTime(targetMs);
      if (commit) seekToMs(targetMs);
    };
    scrub.addEventListener("pointerdown", (e) => {
      state.seeking = true;
      scrub.setPointerCapture(e.pointerId);
      updateScrubPos(e.clientX, false);
    });
    scrub.addEventListener("pointermove", (e) => {
      if (state.seeking) updateScrubPos(e.clientX, false);
    });
    scrub.addEventListener("pointerup", (e) => {
      if (!state.seeking) return;
      state.seeking = false;
      updateScrubPos(e.clientX, true);
    });

    // Playback Speed 1x..2x
    $("btn-fp-speed").addEventListener("click", () => {
      state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
      const sp = SPEEDS[state.speedIdx];
      $("btn-fp-speed").textContent = `${sp}x`;
      if (isAndroidNative() && window.AndroidBridge.setPlaybackSpeed) {
        window.AndroidBridge.setPlaybackSpeed(sp);
      } else {
        webAudio.playbackRate = sp;
      }
    });

    $("btn-fp-lyrics").addEventListener("click", () => setPlayerView("lyrics"));
    $("btn-fp-queue").addEventListener("click", () => setPlayerView("queue"));

    // Player Menu (⋮)
    $("btn-player-menu").addEventListener("click", () => $("player-menu-sheet").classList.add("open"));
    $("btn-close-pmenu").addEventListener("click", () => $("player-menu-sheet").classList.remove("open"));
    $("player-menu-sheet").addEventListener("click", (e) => { if (e.target === $("player-menu-sheet")) $("player-menu-sheet").classList.remove("open"); });
    $("pmenu-download").addEventListener("click", () => {
      $("player-menu-sheet").classList.remove("open");
      if (state.currentTrack) downloadTrack(state.currentTrack);
    });
    $("pmenu-sleep").addEventListener("click", () => {
      const steps = [0, 15, 30, 60];
      state.sleepMinutes = steps[(steps.indexOf(state.sleepMinutes) + 1) % steps.length];
      clearTimeout(state.sleepTimerId);
      if (state.sleepMinutes > 0) {
        $("pmenu-sleep-val").textContent = `${state.sleepMinutes} мин`;
        showToast(`Таймер сна: ${state.sleepMinutes} мин`);
        state.sleepTimerId = setTimeout(() => {
          if (state.isPlaying) togglePlayPause();
          state.sleepMinutes = 0;
          $("pmenu-sleep-val").textContent = "Выкл";
        }, state.sleepMinutes * 60_000);
      } else {
        $("pmenu-sleep-val").textContent = "Выкл";
      }
    });
    $("pmenu-eq").addEventListener("click", () => {
      $("player-menu-sheet").classList.remove("open");
      setPlayerOpen(false);
      $("settings-sheet").classList.remove("hidden");
    });

    // Swipe down to collapse fullscreen player
    let touchY = 0;
    $("player-sheet").addEventListener("touchstart", (e) => {
      if (e.target.closest(".lyrics-scroll, .queue-scroll, .m3-scrubber")) return;
      touchY = e.touches[0].clientY;
    }, { passive: true });
    $("player-sheet").addEventListener("touchend", (e) => {
      if (touchY && e.changedTouches[0].clientY - touchY > 95) setPlayerOpen(false);
      touchY = 0;
    }, { passive: true });

    // Settings bindings
    $("btn-set-oauth").addEventListener("click", startOAuthLogin);
    $("btn-set-token").addEventListener("click", () => $("token-modal").classList.remove("hidden"));
    $("btn-copy-token").addEventListener("click", async () => {
      const res = await api("/api/auth/export");
      if (res.data?.token && (await copyTextSafe(res.data.token))) {
        showToast("OAuth-токен скопирован");
      }
    });
    $("btn-logout").addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST" });
      if (isAndroidNative() && window.AndroidBridge.clearOAuthCookies) {
        window.AndroidBridge.clearOAuthCookies();
      }
      showToast("Вы вышли из аккаунта");
      await bootstrap();
      if (state.tab === "collection") await loadCollection();
    });

    $("opt-auto-quality").addEventListener("change", (e) => saveSettings({ autoBestQuality: e.target.checked }));
    document.querySelectorAll("#opt-quality-pills .chip").forEach((b) => {
      b.addEventListener("click", () => saveSettings({ quality: b.dataset.quality, autoBestQuality: b.dataset.quality === "lossless" }));
    });
    $("opt-auto-liker").addEventListener("change", (e) => saveSettings({ autoLikerEnabled: e.target.checked }));

    $("opt-glass-edge").addEventListener("input", (e) => saveSettings({ glassEdge: Number(e.target.value) }));
    $("opt-glass-blur").addEventListener("input", (e) => saveSettings({ glassBlur: Number(e.target.value) }));
    $("opt-glass-dark").addEventListener("input", (e) => saveSettings({ glassDark: Number(e.target.value) }));
    $("opt-ui-scale").addEventListener("input", (e) => saveSettings({ uiScale: Number(e.target.value) / 100 }));
    document.querySelectorAll("#opt-font-chips .chip").forEach((b) => {
      b.addEventListener("click", () => saveSettings({ fontFamily: b.dataset.font }));
    });

    document.querySelectorAll("#opt-eq-presets .chip").forEach((b) => {
      b.addEventListener("click", () => saveSettings({ eqPreset: b.dataset.eq, eqBands: EQ_PRESETS[b.dataset.eq] || [0,0,0,0,0] }));
    });
    document.querySelectorAll(".eq-range").forEach((inp) => {
      inp.addEventListener("change", () => {
        const bands = Array.from(document.querySelectorAll(".eq-range")).map((el) => Number(el.value));
        saveSettings({ eqPreset: "custom", eqBands: bands });
      });
    });

    $("btn-clear-cache").addEventListener("click", async () => {
      const res = await api("/api/cache/clear", { method: "POST" });
      showToast(`Кэш очищен (${((res.data?.freedBytes || 0) / 1048576).toFixed(1)} МБ)`);
    });

    $("btn-author-link").addEventListener("click", () => {
      const url = "https://github.com/Olegu621";
      if (isAndroidNative() && window.AndroidBridge.openExternalUrl) window.AndroidBridge.openExternalUrl(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    });

    $("btn-token-cancel").addEventListener("click", () => $("token-modal").classList.add("hidden"));
    $("btn-token-device").addEventListener("click", openDeviceAuthModal);
    $("btn-token-submit").addEventListener("click", async () => {
      const tok = $("token-input").value.trim();
      if (!tok) return;
      $("token-modal").classList.add("hidden");
      $("token-input").value = "";
      await window.__onOAuthComplete(tok);
    });

    $("btn-device-copy").addEventListener("click", async () => {
      if (!currentDeviceCode) return;
      const ok = await copyTextSafe(currentDeviceCode);
      showToast(ok ? "Код скопирован" : "Выделите код вручную");
    });
    $("btn-device-open").addEventListener("click", async () => {
      if (currentDeviceCode) await copyTextSafe(currentDeviceCode);
      openExternalSafe(currentDeviceUrl);
    });
    $("btn-device-cancel").addEventListener("click", closeDeviceAuthModal);
    $("btn-device-retry").addEventListener("click", () => deviceLogin.start());
  }

  bindEvents();
  connectWebSocket();
  bootstrap();
})();
