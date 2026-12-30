// Press, slide and release anywhere on the same captured pointer.
// A tap still opens a persistent panel for combining effects and keyboard use.
(function () {
  "use strict";
  const defaults = { room: 32, bass: 54, night: 125, slow: 80 };
  const bounds = { room: [0,100], bass: [0,100], night: [105,150], slow: [75,98] };
  const limit = (n, min, max) => Math.min(max, Math.max(min, n));
  const isRate = name => name === "night" || name === "slow";
  const format = (name, value) => isRate(name)
    ? (value / 100).toFixed(2).replace(".", ",") + "×" : value + "%";

  // Preserve the starting value on entry, even on a tile far from the thumb.
  // Both ends stay reachable from either column.
  function slideValue(origin, x, left, right, value, min, max) {
    const start = limit(origin, left + 1, right - 1);
    const delta = x - origin;
    if (Math.abs(delta) < 3) return value;
    const gain = delta > 0 ? (max - value) / (right - start) : (value - min) / (start - left);
    return limit(Math.round(value + delta * gain), min, max);
  }

  window.createEffectPicker = function ({onChange, onSpeedTap, haptic}) {
    const $ = id => document.getElementById(id);
    const sheet = $("player-sheet"), panel = $("fx-panel"), guide = $("fx-guide");
    const trigger = $("fx-open"), speed = $("btn-fp-speed");
    const adjust = $("fx-adjust"), range = $("fx-range"), output = $("fx-value");
    const tiles = Array.from(panel.querySelectorAll("[data-fx]"));
    const grid = panel.querySelector(".fx-grid");
    const buttons = Object.fromEntries(tiles.map(b => [b.dataset.fx, b]));
    const titles = Object.fromEntries(tiles.map(b => [b.dataset.fx, b.querySelector("span").textContent]));
    const state = {room:false, bass:false, night:false, slow:false};
    const values = {...defaults};
    let open = false, pointer = null, editing = null, hover = "", blockClick = false;
    let openTimer, dwellTimer, dwellFrame, audioTimer, lastAudio = -Infinity;

    function display() {
      for (const tile of tiles) {
        const name = tile.dataset.fx;
        tile.setAttribute("aria-pressed", String(state[name]));
        tile.querySelector("small").textContent = format(name, values[name]);
      }
      trigger.classList.toggle("active", Object.values(state).some(Boolean));
    }
    function send() {
      clearTimeout(audioTimer);
      audioTimer = null;
      lastAudio = performance.now();
      onChange();
    }
    function change(name, enabled) {
      if (enabled && name === "night") state.slow = false;
      if (enabled && name === "slow") state.night = false;
      if (enabled && !values[name]) values[name] = defaults[name];
      state[name] = enabled;
      display();
      send();
    }
    function show() {
      open = true;
      for (const b of [speed, trigger]) b.setAttribute("aria-expanded", "true");
      panel.inert = false;
      panel.setAttribute("aria-hidden", "false");
      sheet.classList.add("fx-active");
      for (const row of sheet.querySelectorAll(".fp-transport,.fp-bottom-utils,.fp-scrub")) row.inert = true;
      guide.textContent = pointer ? "Ведите к эффекту и отпустите" : "Удерживайте эффект для настройки";
      if (!pointer) $("fx-close").focus({preventScroll:true});
    }
    function hide() {
      open = false;
      sheet.classList.remove("fx-active");
      for (const b of [speed, trigger]) b.setAttribute("aria-expanded", "false");
      for (const row of sheet.querySelectorAll(".fp-transport,.fp-bottom-utils,.fp-scrub")) row.inert = false;
      if (panel.contains(document.activeElement)) trigger.focus({preventScroll:true});
      panel.inert = true;
      panel.setAttribute("aria-hidden", "true");
    }
    function paintValue(value) {
      const [min,max] = bounds[editing.name];
      const text = format(editing.name, value);
      adjust.style.setProperty("--amount", (value - min) / (max - min) * 100 + "%");
      output.textContent = text;
      range.value = value;
      range.setAttribute("aria-valuetext", text);
    }
    function edit(name) {
      const button = buttons[name];
      const [min,max] = bounds[name];
      const initial = values[name];
      const rect = panel.getBoundingClientRect();
      editing = {name, initial, before:{...state}, x:pointer?.x, left:rect.left+30, right:rect.right-30};
      range.min = min;
      range.max = max;
      $("fx-name").textContent = titles[name];
      adjust.hidden = false;
      grid.inert = true;
      panel.classList.add("adjusting");
      adjust.classList.toggle("upper", tiles.indexOf(button) < 2);
      guide.textContent = pointer ? "Ведите влево или вправо" : "Стрелки для настройки · Enter для выбора";
      paintValue(initial);
      if (!state[name]) change(name, true);
      haptic("confirm");
      if (!pointer) range.focus({preventScroll:true});
    }
    function adjustTo(value) {
      const {name} = editing;
      if (values[name] === value) return;
      const [min, max] = bounds[name];
      const tick = n => Math.floor((n - min) * 10 / (max - min));
      if (tick(values[name]) !== tick(value)) haptic();
      values[name] = value;
      state[name] = value > 0;
      paintValue(value);
      // Paint the thumb immediately. Coalesce audio commands and flush on release.
      if (performance.now() - lastAudio >= 48) send();
      else if (!audioTimer) audioTimer = setTimeout(send, 48);
    }
    function finishEdit(cancel) {
      if (!editing) return;
      const {name, before, initial} = editing;
      editing = null;
      if (cancel) {
        Object.assign(state, before);
        values[name] = initial;
      }
      panel.classList.remove("adjusting");
      adjust.hidden = true;
      grid.inert = false;
      guide.textContent = "Удерживайте эффект для настройки";
      display();
      send();
      if (open && !pointer) buttons[name].focus({preventScroll:true});
    }
    function focusTile(name) {
      if (hover === name || editing) return;
      clearTimeout(dwellTimer);
      cancelAnimationFrame(dwellFrame);
      if (hover) buttons[hover].classList.remove("hovered");
      hover = name;
      if (!name) {
        guide.textContent = "Ведите к эффекту и отпустите";
        return;
      }
      buttons[name].classList.add("hovered");
      guide.textContent = "Отпустите для выбора · Удерживайте для настройки";
      haptic();
      // Let queued pointer moves run before entering fine control on a busy frame.
      dwellTimer = setTimeout(() => {
        dwellFrame = requestAnimationFrame(() => {
          if (pointer && hover === name) edit(name);
        });
      }, 450);
    }
    function capture(e, fromTile) {
      if (pointer || editing || !e.isPrimary || e.button !== 0) return;
      blockClick = false;
      e.currentTarget.setPointerCapture(e.pointerId);
      pointer = {id:e.pointerId, x:e.clientX, y:e.clientY, x0:e.clientX, y0:e.clientY,
        transient:!fromTile, moved:false, entered:false};
      if (fromTile) {
        activate();
        focusTile(fromTile);
      } else {
        openTimer = setTimeout(activate, 310);
      }
    }
    function activate() {
      if (!pointer) return;
      clearTimeout(openTimer);
      // Capture on the stationary sheet. The original trigger is about to become inert.
      sheet.setPointerCapture(pointer.id);
      if (!open) { show(); haptic("confirm"); }
      // Read the hit map once before CSS scales the highlighted tile.
      pointer.rects = tiles.map(b => [b.dataset.fx, b.getBoundingClientRect()]);
    }
    function move(e) {
      if (!pointer || e.pointerId !== pointer.id) return;
      const p = pointer;
      p.x = e.clientX;
      p.y = e.clientY;
      if (editing) {
        const {x, left, right, initial, name} = editing;
        adjustTo(slideValue(x, p.x, left, right, initial, ...bounds[name]));
        return;
      }
      const dx = p.x - p.x0, dy = p.y - p.y0;
      if (Math.hypot(dx, dy) > 10) p.moved = true;
      if (!open && (dy < -22 || dx > 32)) activate();
      if (!open || !p.moved) return;
      // The bottom row overlaps the original trigger. A horizontal reveal
      // must not toggle the effect that happens to lie under the finger.
      if (p.transient && !p.entered && dy > -14) return;
      const hit = p.rects.find(([,r]) => p.x >= r.left-2 && p.x <= r.right+2 &&
        p.y >= r.top-2 && p.y <= r.bottom+2);
      if (hit) p.entered = true;
      focusTile(hit?.[0] || "");
    }
    function end(cancel) {
      clearTimeout(dwellTimer);
      cancelAnimationFrame(dwellFrame);
      clearTimeout(openTimer);
      const p = pointer;
      if (!p) { finishEdit(cancel); return; }
      blockClick = open || p.moved || cancel;
      const name = hover, wasEditing = !!editing;
      if (wasEditing) finishEdit(cancel);
      focusTile("");
      pointer = null;
      if (sheet.hasPointerCapture(p.id)) sheet.releasePointerCapture(p.id);
      if (!open) return;
      if (!cancel && !wasEditing && name) {
        change(name, !state[name]);
        haptic("confirm");
      }
      if (p.transient && (name || p.entered || cancel)) hide();
      else guide.textContent = "Удерживайте эффект для настройки";
    }
    function close() {
      if (pointer || editing) end(true);
      if (open) hide();
    }

    for (const b of [speed, trigger, ...tiles]) {
      b.addEventListener("pointerdown", e => capture(e, b.dataset.fx));
      b.addEventListener("contextmenu", e => e.preventDefault());
    }
    sheet.addEventListener("pointermove", move, {passive:true});
    sheet.addEventListener("pointerup", e => {
      if (pointer?.id !== e.pointerId) return;
      if (pointer.moved || editing) move(e);
      end(false);
    });
    for (const event of ["pointercancel", "lostpointercapture"]) {
      sheet.addEventListener(event, e => {
        if (pointer?.id === e.pointerId && (event === "pointercancel" || e.target === sheet)) end(true);
      });
    }
    // A captured pointer can still synthesize a click on release.
    sheet.addEventListener("pointerdown", () => { if (!pointer) blockClick = false; }, true);
    sheet.addEventListener("click", e => {
      if (!blockClick || !e.detail) return;
      blockClick = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    }, true);
    window.addEventListener("blur", () => { if (pointer || editing) end(true); });
    window.addEventListener("resize", () => { if (pointer) end(true); });
    document.addEventListener("visibilitychange", () => { if (document.hidden) close(); });

    speed.onclick = () => {
      if (open) return;
      state.night = state.slow = false;
      onSpeedTap();
      display();
      send();
    };
    trigger.onclick = show;
    $("fx-close").onclick = close;
    $("fx-reset").onclick = () => {
      if (editing) finishEdit(true);
      Object.assign(values, defaults);
      for (const name in state) state[name] = false;
      display();
      send();
    };
    for (const button of tiles) {
      const name = button.dataset.fx;
      button.onclick = () => change(name, !state[name]);
      button.addEventListener("keydown", e => {
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          e.preventDefault();
          edit(name);
        }
      });
    }
    range.oninput = () => { if (editing) adjustTo(+range.value); };
    range.onkeydown = e => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      finishEdit(e.key === "Escape");
    };
    display();
    return {
      get open() { return open; },
      get pitch() { return state.night ? values.night / 100 : state.slow ? values.slow / 100 : 1; },
      get room() { return state.room ? values.room : 0; },
      get bass() { return state.bass ? values.bass : 0; },
      unavailable(name) {
        if (editing) end(true);
        if (name === "pitch") state.night = state.slow = false;
        else if (Object.prototype.hasOwnProperty.call(state, name)) state[name] = false;
        display();
      },
      close,
    };
  };
})();
