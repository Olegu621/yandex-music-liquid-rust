"use strict";
window.createDeviceLogin = function (engineBase, render) {
    let generation = 0, timer = null, controller = null, triggerPoll = null;
    const stop = () => {
      generation++;
      clearTimeout(timer);
      timer = null;
      triggerPoll = null;
      if (controller) { try { controller.abort(); } catch {} controller = null; }
    };
    const cancel = () => { stop(); render("idle"); };
    const pollNow = () => {
      if (triggerPoll && !controller) {
        clearTimeout(timer);
        timer = null;
        triggerPoll();
      }
    };

    async function post(action, body) {
      const current = (controller = new AbortController());
      const timeout = setTimeout(() => current.abort(), 20000);
      try {
        const res = await fetch(engineBase + `/api/auth/device/${action}`, {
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
      const finish = (phase, data) => { if (active()) { stop(); render(phase, data); } };
      render("starting");
      try {
        const response = await post("start", {});
        if (!active()) return;
        const code = String(response.user_code || "").trim();
        const device = String(response.device_code || "");
        if (!code || !device) throw new Error(response.error || "Яндекс не прислал код. Повторите попытку.");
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
          if (active()) timer = setTimeout(poll, Math.max(0, Math.min(interval, until - Date.now())));
        };
        async function poll() {
          if (!active()) return;
          if (Date.now() >= until) return finish("error", new Error("Срок действия кода истёк. Запросите новый."));
          try {
            const result = await post("poll", { device_code: device });
            if (!active()) return;
            if (result.status === "authorized") return finish("authorized", result);
            if (result.status !== "pending") return finish("error", new Error(result.error || "Яндекс не подтвердил вход."));
            if (result.error === "slow_down") interval = Math.min(20000, interval + 5000);
            if (failures) render("restored");
            failures = 0;
          } catch (error) {
            if (!active()) return;
            if ((error.status && error.status < 500 && error.status !== 429) || ++failures > 3) {
              return finish("error", error);
            }
            render("reconnecting");
            if (error.status === 429) interval = Math.min(20000, interval + 5000);
          }
          scheduleNext();
        }
        triggerPoll = poll;
        scheduleNext();
      } catch (error) {
        finish("error", error);
      }
    }
    return { start, cancel, pollNow };
  };
