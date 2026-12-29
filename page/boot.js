(async () => {
  const DEFAULT_PORT = 3479;
  let port = DEFAULT_PORT;
  let theme = "";
  let tokens = null;
  let service = "";

  try {
    const t = await window.magpie?.ready;
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch { /* fallback theme */ }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* fallback to localhost */ }

  try {
    const o = await window.magpie?.options?.get?.();
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) {
      port = Number(o.port);
    }
  } catch { /* default port */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  q.set("_v", String(Date.now()));
  if (tokens) {
    const slim = {};
    for (const [k, v] of Object.entries(tokens)) {
      const s = String(v ?? "").trim();
      if (s) slim[k] = s;
    }
    if (Object.keys(slim).length) {
      try {
        q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
      } catch { /* ignore */ }
    }
  }

  function armTimeout(p) {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = "前置翻译配置服务未响应（127.0.0.1:" + p + "），请确认插件已启用。";
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = "重试";
      btn.addEventListener("click", () => location.reload());
      said.parentNode.appendChild(btn);
    }, 5000);
  }

  const query = q.toString();
  if (service) {
    armTimeout(port);
    const u = new URL(service);
    if (!u.pathname.endsWith("/")) u.pathname += "/";
    if (query) {
      for (const [k, v] of q.entries()) u.searchParams.set(k, v);
    }
    location.replace(u.toString());
    return;
  }

  armTimeout(port);
  location.replace("http://127.0.0.1:" + port + "/" + (query ? "?" + query : ""));
})();
